import { homedir } from 'node:os';
import { dirname } from 'node:path';
import type { Mode } from './approval.js';
import { copyToClipboard } from './clipboard.js';
import { runCommand, statusLine, suggestFor, type ReplContext } from './commands.js';
import { ConfigError } from './config.js';
import { renderTodos } from './display.js';
import { messageOf } from './error-text.js';
import { clipboardImage } from './images.js';
import { findRecorder, Recording, VoiceInput, voiceModeOf, type RecorderSpec } from './voice.js';
import type { PastedImage } from './mentions.js';
import type { Skill } from './skills.js';
import { listFiles } from './tools/files.js';
import { runShell, SHELL_NAME } from './tools/shell.js';
import { pc, type UiAction } from './ui.js';

export { chooseSession, describeEndpoint, describeProfile, recap, statusLine, suggestFor, usageReport, type McpSuggestions, type ReplContext } from './commands.js';

/** How long the session waits for things. */
export interface ReplTiming {
  /** After this long without input, the hooks for notifications are told that brain waits (idle_prompt). */
  idleMs: number;
  /** How often the scheduled prompts are looked at. */
  scheduleTickMs: number;
  /** Ctrl+C twice within this time exits. */
  exitPressMs: number;
  /** How long a command run with "!" may take. */
  commandTimeoutMs: number;
}

const TIMING: ReplTiming = { idleMs: 60_000, scheduleTickMs: 5_000, exitPressMs: 2_000, commandTimeoutMs: 600_000 };

/** The most of the output of a command run with "!" that the model is given. */
const SHELL_OUTPUT_CHARS = 30_000;
/** The most files of the project that are offered for "@" completion. */
const MAX_COMPLETION_FILES = 20_000;

/** What the session is given: the context of the commands, and what the tests replace. */
export type ReplOptions = Omit<ReplContext, 'pasteImage' | 'copy'> & {
  /** Puts text into the clipboard; the system's clipboard by default. */
  copy?: ReplContext['copy'];
  /** Reads the image in the clipboard into a file; replaced in tests. */
  clipboard?: () => Promise<string | undefined>;
  /** Lines shown under the status line: the user's status line command, the selection in the editor. */
  statusExtra?: () => string[];
  /** Replaces some of the times the session waits; for tests. */
  timing?: Partial<ReplTiming>;
  /** Runs a command typed with "!"; `runShell` by default. */
  shell?: typeof runShell;
  /** Starts a recording from the microphone, for speech input; replaced in tests. */
  record?: (spec: RecorderSpec) => Recording;
};

interface Queued {
  text: string;
  /** Clipboard images that go with it. */
  images: PastedImage[];
  /** Handed to the running turn; whether it arrives is not known yet. */
  sent: boolean;
  /**
   * The user did not type it: a job the model scheduled, or the first prompt of an agent file. It
   * goes to the model; it cannot run a command of the user's own ("!") or one of the session's
   * commands, only a skill or a prompt of an MCP server, as the model could ask for itself.
   */
  untyped?: boolean;
}

/** The command a key stands for. */
const KEY_COMMANDS: Record<Extract<UiAction, 'model' | 'rewind' | 'help'>, string> = { model: '/model', rewind: '/rewind', help: '/help' };

/** The mode Shift+Tab switches to. */
const NEXT_MODE: Record<Mode, Mode> = { ask: 'edits', edits: 'plan', plan: 'ask' };

/**
 * The interactive session. The input line is always there: a line entered while
 * nothing runs starts a turn; a line entered while the model works is passed into
 * that turn (the model gets it after its current step) or, if that is not
 * possible, waits until the turn is over.
 */
/** `firstUntyped`: the first prompt comes from an agent file, not from the user's command line. */
export async function runRepl(ctx: ReplOptions, firstPrompt?: string, firstUntyped = false): Promise<void> {
  const { agent, approver, term, hub } = ctx;
  const timing: ReplTiming = { ...TIMING, ...ctx.timing };
  /** Set while the model works or a command runs. */
  let turn: AbortController | undefined;
  let busy = false;
  let exiting = false;
  let work: Promise<void> = Promise.resolve();
  /** What was entered while busy, in order. */
  const queue: Queued[] = [];
  /** The messages on their way into the running turn. */
  const underway = new Set<Promise<void>>();
  /** Images pasted from the clipboard, by the placeholder that stands for them in the input ("[Image #1]"). */
  const pasted = new Map<string, string>();
  const clipboard = ctx.clipboard ?? clipboardImage;
  /** The task list of the model is shown under the input (Ctrl+T). */
  let showTodos = false;
  /** When Ctrl+C was last pressed on an empty line, to exit on the second press. */
  let interruptedAt = 0;
  let pasting = false;
  const pasteImage = async (announce: boolean): Promise<void> => {
    if (pasting) return;
    pasting = true;
    try {
      const file = await clipboard();
      if (!file) {
        if (announce) term.log(pc.dim('  The clipboard holds no image.'));
        return;
      }
      // The image is not put in when the model cannot read it.
      if (!ctx.agent.seesImages) {
        term.log(pc.yellow(`  The model ${ctx.agent.profile.model} cannot read images, so the image was not pasted.`));
        term.log(pc.dim('  Choose one that can with /model, or check the model again: brain config check.'));
        return;
      }
      const token = `[Image #${pasted.size + 1}]`;
      pasted.set(token, file);
      const line = term.currentLine;
      term.typeInto(`${line && !/\s$/.test(line) ? ' ' : ''}${token} `);
    } catch {
      if (announce) term.log(pc.dim('  The clipboard could not be read.'));
    } finally {
      pasting = false;
    }
  };
  term.onPasteImage = (byKey) => void pasteImage(byKey);
  const context: ReplContext = { ...ctx, copy: ctx.copy ?? copyToClipboard, pasteImage };
  /** Text for the next input line, e.g. a message taken back by /rewind. */
  let prefill: string | undefined;

  const stop = () => {
    if (!turn) return;
    turn.abort();
    // What was queued is not sent after a stop. It goes back into the input line, each message a
    // line of its own before what is typed there, instead of being lost.
    const waiting = queue.splice(0).map((entry) => entry.text);
    if (!waiting.length) return;
    const draft = term.currentLine;
    term.clearLine();
    term.typeInto([...waiting, draft].filter(Boolean).join('\n'));
  };
  // Speech input: Space on an empty line records, Esc throws a recording away (see voice.ts).
  const voice = new VoiceInput({
    transcriber: () => agent.transcriber,
    recorder: ctx.recorder ?? findRecorder,
    record: ctx.record ?? ((spec) => Recording.start(spec)),
    flash: (text, ms) => term.flash(text, ms),
    say: (text) => term.log(pc.yellow(`  ${text}`)),
    deliver: (text) => (ctx.settings?.voice?.autoSubmit === true ? submit(text) : term.typeInto(text)),
    clearLine: () => term.clearLine(),
  });
  voice.mode = voiceModeOf(ctx.settings?.voice);
  context.voice = voice;
  term.onVoiceKey = (draft) => voice.space(draft);
  term.onEscape = () => {
    if (!voice.escape()) stop();
  };
  /** Ends the session: the input line is closed, and nothing is waited for any more. */
  let idleTimer: NodeJS.Timeout | undefined;
  const leave = () => {
    exiting = true;
    clearTimeout(idleTimer);
    term.cancelQuestion();
  };
  term.onInterrupt = (at) => {
    // Ctrl+C throws a recording away, as Esc does.
    if (voice.escape()) return;
    // It cancelled a question of the turn: the turn stops, and the draft below stays as it is.
    if (at === 'question') {
      stop();
      return;
    }
    if (term.currentLine) term.clearLine();
    else if (busy) stop();
    else if (Date.now() - interruptedAt < timing.exitPressMs) leave();
    else {
      interruptedAt = Date.now();
      term.flash('Press Ctrl+C again to exit', timing.exitPressMs);
    }
  };
  term.stopHint = 'Esc to stop';

  // The project's files, for completing "@" paths. Not in the home folder or a drive root: that is no project.
  let files: string[] = [];
  const cwd = agent.cwd;
  const listProjectFiles = (respectGitignore: boolean) => {
    if (cwd === (ctx.home ?? homedir()) || dirname(cwd) === cwd) return;
    // Without the list, "@" completes nothing; that is all that goes wrong when it cannot be made.
    void Promise.allSettled([
      listFiles(cwd, MAX_COMPLETION_FILES, respectGitignore).then((found) => {
        files = found;
        // What is typed already is completed from the new list.
        term.refresh();
      }),
    ]);
  };
  listProjectFiles(ctx.settings?.respectGitignore !== false);
  context.listProjectFiles = listProjectFiles;

  /** The guess at the next message (the setting "promptSuggestionEnabled"), and the request for it while it runs. */
  let guess: string | undefined;
  let guessing: AbortController | undefined;
  const forgetGuess = () => {
    guessing?.abort();
    guessing = undefined;
    guess = undefined;
  };
  const guessNext = () => {
    if (ctx.settings?.promptSuggestionEnabled !== true) return;
    guessing = new AbortController();
    // Without a guess nothing is offered; a failed or stopped request is no reason to bother the user.
    void agent
      .guessNext(guessing.signal)
      .then((found) => {
        guess = found || undefined;
        term.refresh();
      })
      .catch(() => undefined);
  };

  /** The lines under the status line: the status line command, and the task list when it is shown. */
  const extra = (): string[] => {
    const lines = [...(ctx.statusExtra?.() ?? [])];
    if (showTodos && agent.todos.length) lines.push(...renderTodos(agent.todos).split('\n'));
    else if (showTodos) lines.push(pc.dim('  The model has no task list. (Ctrl+T hides this.)'));
    return lines;
  };

  const ask = (preface: string[] = []) => {
    const asking = term.prompt({
      status: () => statusLine(agent, approver, ctx.columns?.()),
      continuation: preface.length > 0,
      preface,
      suggest: (line) => suggestFor(line, files, { resources: hub?.resourceMentions() ?? [], prompts: hub?.prompts() ?? [], skills: agent.skills }),
      queued: () => queue.map((entry) => entry.text),
      onShiftTab: () => (approver.mode = NEXT_MODE[approver.mode]),
      guess: () => guess,
      extra,
    });
    if (prefill !== undefined && !preface.length) {
      term.typeInto(prefill);
      prefill = undefined;
    }
    return asking;
  };

  /** A command the user runs with "!": it runs here, and the model is given its output and answers. */
  const runOwnCommand = async (command: string, signal: AbortSignal): Promise<string | undefined> => {
    term.startSpinner('Running', true);
    const result = await (ctx.shell ?? runShell)(command, agent.cwd, timing.commandTimeoutMs, signal);
    term.stopSpinner();
    agent.auditLog?.record({ event: 'user_command', command, code: result.code });
    const output = result.output.trimEnd();
    if (output) term.log(pc.dim(output.split('\n').map((line) => `  ${line}`).join('\n')));
    const status = result.timedOut ? 'it took too long and was stopped' : `exit code ${result.code ?? 'unknown'}`;
    term.log(pc.dim(`  (${status})`));
    if (signal.aborted) return undefined;
    const shown = output.length > SHELL_OUTPUT_CHARS ? `… ${output.slice(-SHELL_OUTPUT_CHARS)}` : output;
    return `I ran this ${SHELL_NAME} command myself:\n$ ${command}\n${shown || '(no output)'}\n(${status})`;
  };

  /** The last line that was run got an answer of the model. */
  let answered = false;

  /** Says that a turn was stopped. */
  const stopped = () => {
    term.section();
    term.log(pc.dim('  Stopped.'));
  };

  /** Runs one entered line: a command, or a message to the model. */
  const run = async (entry: Queued): Promise<void> => {
    turn = new AbortController();
    try {
      let text = entry.text;
      let images = entry.images;
      let grant: string[] | undefined;
      let skill: Skill | undefined;
      // What the model is given that the user did not type: the output of a command, a skill, a scheduled prompt.
      let untyped = Boolean(entry.untyped);
      if (text.startsWith('!') && !entry.untyped) {
        const own = await runOwnCommand(text.slice(1).trim(), turn.signal);
        if (own === undefined) return;
        text = own;
        untyped = true;
      } else if (text.startsWith('/')) {
        term.section();
        const result = await runCommand(text, context, turn.signal, entry.untyped);
        // The input line is open already while a command runs: the text goes there now, or into the next one.
        if (result.prefill !== undefined) {
          if (!term.currentLine) term.typeInto(result.prefill);
          else prefill = result.prefill;
        }
        if (result.exit) return leave();
        if (result.send === undefined) return;
        text = result.send;
        images = [...images, ...(result.images ?? [])];
        grant = result.grant;
        skill = result.skill;
        untyped = true;
      }
      // The transcript shows the short placeholder of a paste; the model gets the pasted text.
      if ((await agent.send(term.expandPastes(text), turn.signal, { images, grant, skill, ...(untyped ? { untyped } : {}) })) === 'aborted') stopped();
      else answered = true;
    } catch (err) {
      term.section();
      term.error(`  ${err instanceof ConfigError ? err.message : `Something went wrong: ${messageOf(err)}`}`);
    } finally {
      turn = undefined;
    }
  };

  /**
   * Gives the reports of sub-agents that finished in the background to the model, which then says
   * what came of them. False when that failed: the reports are left for the next turn then.
   */
  const deliverReports = async (): Promise<boolean> => {
    turn = new AbortController();
    try {
      if ((await agent.sendReports(turn.signal)) === 'aborted') stopped();
      return true;
    } catch (err) {
      term.section();
      term.error(`  Something went wrong: ${messageOf(err)}`);
      return false;
    } finally {
      turn = undefined;
    }
  };

  /**
   * Tells the hooks that brain waits for the user, once, when nothing was typed for a while after a
   * turn. A turn that starts and the end of the session take the timer away.
   */
  const waitForUser = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!term.currentLine) agent.notify('idle_prompt', 'brain is waiting for your input');
    }, timing.idleMs);
    idleTimer.unref();
  };

  /** Works through an entered line and everything that is entered meanwhile, then through reports from the background. */
  const start = (first?: Queued): void => {
    busy = true;
    clearTimeout(idleTimer);
    forgetGuess();
    work = (async () => {
      let entry = first;
      for (;;) {
        if (entry) {
          answered = false;
          await run(entry);
          // Messages handed to the turn that just ended learn now whether they arrived.
          await Promise.allSettled([...underway]);
        }
        if (exiting) break;
        entry = queue.shift();
        if (entry) term.userMessage(entry.text);
        else if (!agent.hasReports || !(await deliverReports())) break;
      }
      busy = false;
      term.refresh();
      waitForUser();
      // After an answer of the model, not after a command or a stop.
      if (answered) guessNext();
    })();
  };
  // Ctrl+B: what the model is waiting for (a sub-agent, a command) goes on in the background, and the model carries on.
  term.onBackground = () => {
    const moved = agent.moveToBackground();
    if (!moved.length) return false;
    term.log(pc.dim(`  Moved to the background: ${moved.join(', ')}. /tasks shows what runs there.`));
    return true;
  };
  // A sub-agent finished in the background while nothing else was going on: the model is told right away.
  agent.onReportWaiting = () => {
    if (!busy && !exiting) start();
  };

  /** Takes an entry out of the queue, if it is still there. */
  const unqueue = (entry: Queued) => void queue.splice(0, queue.length, ...queue.filter((other) => other !== entry));

  /** Hands a message to the running turn; if the turn ends first, it is sent as the next message. */
  const steer = (entry: Queued): void => {
    entry.sent = true;
    const delivery: Promise<void> = agent
      .steer(term.expandPastes(entry.text), entry.images)
      .then((delivered) => {
        if (!delivered) entry.sent = false;
        else unqueue(entry);
      })
      .catch(() => {
        entry.sent = false;
      })
      .finally(() => {
        underway.delete(delivery);
        term.refresh();
      });
    underway.add(delivery);
  };

  const submit = (line: string, quiet = false, untyped = false): void => {
    const text = line.trim();
    if (!text) return;
    // The images whose placeholder still stands in the message go with it.
    const images = [...pasted].filter(([token]) => text.includes(token)).map(([label, file]) => ({ label, file }));
    const entry: Queued = { text, images, sent: false, ...(untyped ? { untyped } : {}) };
    if (!busy) {
      if (!quiet) term.userMessage(text);
      start(entry);
      return;
    }
    // A message goes straight into the running turn, unless something entered before it still waits.
    const waiting = queue.some((other) => !other.sent);
    queue.push(entry);
    if (agent.canSteer && !text.startsWith('/') && !text.startsWith('!') && !waiting) steer(entry);
  };

  // Keys that ask the session for something.
  term.onAction = (action) => {
    switch (action) {
      case 'tasks':
        showTodos = !showTodos;
        term.refresh();
        return true;
      case 'thinking':
        agent.thinking = !agent.thinking;
        term.flash(agent.thinking ? 'Extended thinking is on' : 'Extended thinking is off');
        return true;
      case 'stopBackground': {
        const count = agent.backgroundTasks.length;
        for (const task of agent.backgroundTasks) agent.stopBackground(task.id);
        term.flash(count ? `Stopped ${count} ${count === 1 ? 'sub-agent' : 'sub-agents'} in the background` : 'No sub-agent works in the background');
        return true;
      }
      case 'takeQueued': {
        // The last message that waits and has not reached the model yet comes back into the input line.
        const entry = [...queue].reverse().find((item) => !item.sent);
        if (!entry) return false;
        unqueue(entry);
        term.typeInto(entry.text);
        return true;
      }
      case 'model':
      case 'rewind':
      case 'help':
        if (busy && action !== 'help') term.flash('Wait until the model is done, or stop it with Esc');
        else submit(KEY_COMMANDS[action], true);
        return true;
    }
  };

  // Scheduled prompts (/loop, cron_create) are sent when their time has come and nothing else runs.
  const scheduler = ctx.scheduler;
  const ticker = scheduler
    ? setInterval(() => {
        if (busy || exiting || term.currentLine) return;
        for (const job of scheduler.due()) {
          term.log(pc.dim(`  ${job.id}: scheduled${scheduler.expired(job) ? ', for the last time (seven days are over)' : ''}`));
          submit(job.prompt, false, !job.fromUser);
        }
      }, timing.scheduleTickMs)
    : undefined;
  ticker?.unref();

  if (firstPrompt?.trim()) submit(firstPrompt, false, firstUntyped);
  else waitForUser();
  while (!exiting) {
    let answer = await ask();
    // A trailing backslash continues the message on the next line.
    const lines: string[] = [];
    while (answer !== null && answer.endsWith('\\')) {
      lines.push(answer.slice(0, -1));
      answer = await ask(lines);
    }
    if (answer === null) break;
    submit([...lines, answer].join('\n'));
  }

  // Leaving: stop what is running and let it finish cleanly. A recording that runs ends, so the microphone is not left on.
  exiting = true;
  clearInterval(ticker);
  clearTimeout(idleTimer);
  voice.dispose();
  turn?.abort();
  await work;
  // A guess the last answer asked for is not waited for.
  forgetGuess();
}
