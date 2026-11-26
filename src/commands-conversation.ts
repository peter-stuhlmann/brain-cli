import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { CommandName } from './command-list.js';
import { finishTyping, type CommandCall, type CommandHandler, type CommandResult } from './command-types.js';
import { describeCron, intervalToCron, parseLoopArgs } from './cron.js';
import { renderTodos } from './display.js';
import { ago } from './session.js';
import { chooseSession, recap, textOf, transcriptText } from './session-reports.js';
import { truncate } from './text.js';
import { GLYPH, pc, theme, type Choice } from './ui.js';
import { messageOf } from './error-text.js';

/** The commands about the conversation: starting over, going back, summing up, saving, and the work in the background. */

/** What the model is asked to do by the commands that stand for a prompt. */
export const PROMPTS = {
  init:
    'Look through this project and write an AGENTS.md file in its root for AI coding assistants who will work here. ' +
    'Cover what the project is, how it is laid out, the commands to install, build, test and lint (take them from the ' +
    'project files, do not guess), the conventions the code follows, and anything that is easy to get wrong. Keep it short ' +
    'and specific to this project. If an AGENTS.md already exists, improve it instead of replacing it.',
  review: (target: string) =>
    `Review ${target || 'the pending changes of this repository (git diff against the base branch, plus what is not committed)'}. ` +
    'Read the changed code and what it touches. Report real problems: bugs, wrong edge cases, broken error handling, race conditions, ' +
    'missing tests for risky parts, and places where the change does not do what it claims. For each: file and line, what goes wrong ' +
    'in which situation, and how to fix it. Leave out style preferences. If you find nothing that matters, say so. Change nothing.',
  security:
    'Do a security review of the pending changes of this repository (git diff against the base branch, plus what is not committed). ' +
    'Look for injection (SQL, shell, path, template), missing or wrong authentication and authorization, secrets in code or logs, ' +
    'unsafe deserialization, cross-site scripting, server-side request forgery, weak cryptography, unsafe file handling, and ' +
    'dependencies with known problems. Report only findings you are confident about, each with file, line, how it could be exploited, ' +
    'its severity, and the fix. Change nothing.',
  simplify:
    'Look at the code changed in this session (or, if nothing was changed here, the uncommitted changes) and make it simpler where that is ' +
    'clearly better: remove duplication, use what the project already has instead of new helpers, take out code that is not needed, ' +
    'and make names say what things are. Keep the behaviour exactly the same, keep to the style of the project, and run the checks afterwards.',
  prComments: (number: string) =>
    `Fetch the review comments of ${number ? `pull request ${number}` : 'the pull request of the current branch'} with the GitHub CLI ` +
    '(gh pr view --comments, and gh api repos/{owner}/{repo}/pulls/{number}/comments for comments on lines). List each comment with ' +
    'its file and line and what it asks for, then say which ones you would change and how. Change nothing yet.',
  loopByItself: (prompt: string) =>
    `${prompt}\n\n(This runs as a loop: when you are done with this round, decide when it is worth looking again and call schedule_wakeup with this same task as the prompt. Stop the loop by not scheduling again once there is nothing more to do.)`,
};

/** "1 file", "2 files". */
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;


/** Asks the model something on the side and shows its answer; `failed` says what there is not, should it fail. */
async function aside({ context: { agent, term }, signal, say }: CommandCall, question: string, spinner: string, failed: string, intro?: string): Promise<void> {
  term.startSpinner(spinner);
  try {
    const answer = await agent.aside(question, signal);
    term.stopSpinner();
    if (intro) term.log(intro);
    term.out(answer);
    term.endLine();
  } catch (err) {
    term.stopSpinner();
    say(pc.yellow(`${failed}: ${messageOf(err)}`));
  }
}

/** The menu of /rewind: which message to go back to, and what to put back. */
async function rewind({ context: { agent, term }, signal, say }: CommandCall): Promise<CommandResult> {
  if (!agent.checkpoints.length) {
    say(pc.dim('There is nothing to go back to yet: checkpoints are made with each of your messages.'));
    return {};
  }
  const choices = agent.checkpoints
    .map((checkpoint, index) => {
      const files = agent.changedSince(index).length;
      return { label: truncate(checkpoint.prompt, 60), hint: `${ago(checkpoint.time)}${files ? ` · ${count(files, 'file')} changed since` : ''}`, value: index };
    })
    .reverse();
  const index = await term.select('Go back to the state before which message?', choices, 0, '  ');
  if (index === null) return {};
  const changed = agent.changedSince(index);
  const actions: Array<Choice<'both' | 'conversation' | 'code' | 'from' | 'upTo' | 'cancel'>> = [
    ...(changed.length ? [{ label: 'Restore the code and the conversation', value: 'both' as const, key: 'b' }] : []),
    { label: 'Restore the conversation', hint: 'the files stay as they are', value: 'conversation', key: 'c' },
    ...(changed.length ? [{ label: 'Restore the code', hint: `puts back ${count(changed.length, 'file')}; the conversation stays`, value: 'code' as const, key: 'o' }] : []),
    { label: 'Summarize from here', hint: 'the messages from here on become a summary', value: 'from', key: 's' },
    { label: 'Summarize up to here', hint: 'the messages before become a summary', value: 'upTo', key: 'u' },
    { label: 'Never mind', value: 'cancel', key: 'n' },
  ];
  const action = await term.select('What should be put back?', actions, 0, '  ');
  if (!action || action === 'cancel') return {};
  if (action === 'from' || action === 'upTo') {
    term.startSpinner('Summarizing');
    const done = await agent.summarizePart(index, action, signal).catch((err: unknown) => {
      say(pc.yellow(`Could not summarize: ${messageOf(err)}`));
      return false;
    });
    term.stopSpinner();
    if (done) say(action === 'from' ? 'The messages from there on are a summary now.' : 'The messages before it are a summary now.');
    return {};
  }
  const result = agent.rewind(index, action);
  if (result.files.length) say(`Put back ${count(result.files.length, 'file')}: ${result.files.join(', ')}`);
  if (action === 'code') {
    say(pc.dim('Commands that the model ran are not undone, only its file changes.'));
    return {};
  }
  say(pc.dim('The conversation is back to before that message. It is in the input line again, to change or send.'));
  return { prefill: result.text };
}


/** /export: the conversation as text, into the clipboard or a file. */
async function exportConversation({ context, arg, say }: CommandCall): Promise<CommandResult | void> {
  const { agent, term } = context;
  const cwd = agent.cwd;
  if (agent.messages.length === 0) return say(pc.dim('There is nothing to export yet.'));
  const text = transcriptText(agent.messages);
  if (!arg) {
    const how = await term.select('Export the conversation', [
      { label: 'Copy to the clipboard', value: 'copy', key: 'c' },
      { label: 'Save to a file', value: 'file', key: 's' },
    ], 0, '  ');
    if (how === 'file') return finishTyping(say, '/export', 'the name of the file');
    if (how === 'copy') say((await context.copy(text)) ? 'Copied the conversation.' : pc.yellow('The clipboard could not be reached.'));
    return;
  }
  const file = isAbsolute(arg) ? arg : resolve(cwd, arg);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  say(`Saved the conversation to ${relative(cwd, file).startsWith('..') ? file : relative(cwd, file)}.`);
}

/** /loop: a prompt on a schedule, or one the model comes back to by itself. */
function loop({ context, arg, say }: CommandCall): CommandResult | void {
  const scheduler = context.scheduler;
  if (!scheduler) {
    say(pc.yellow('Scheduled prompts are not available in this session.'));
    return;
  }
  if (!arg || /^(list|ls)$/i.test(arg)) {
    const jobs = scheduler.list();
    if (!jobs.length) say(pc.dim('Nothing is scheduled. /loop 5m <prompt> sends a prompt every five minutes.'));
    for (const job of jobs) say(`${theme.tool(job.id)}  ${describeCron(job.cron)}${job.recurring ? '' : ' (once)'}  ${pc.dim(truncate(job.prompt, 60))}`);
    return;
  }
  const stop = /^(stop|cancel|delete)(?:\s+(\S+))?$/i.exec(arg);
  if (stop) {
    const ids = stop[2] ? [stop[2]] : scheduler.list().map((job) => job.id);
    for (const id of ids) scheduler.delete(id);
    say(ids.length ? `Stopped ${ids.join(', ')}.` : pc.dim('Nothing was scheduled.'));
    return;
  }
  const { interval, prompt } = parseLoopArgs(arg);
  if (!prompt) {
    say(pc.yellow('Say what to send: /loop [interval] <prompt>'));
    return;
  }
  // Without an interval (parseLoopArgs gives only those brain understands) the model paces itself, coming back with schedule_wakeup.
  const cron = interval === undefined ? undefined : intervalToCron(interval);
  if (!cron) return { send: PROMPTS.loopByItself(prompt) };
  try {
    const job = scheduler.create({ cron: cron.cron, prompt, recurring: true, fromUser: true });
    if (cron.note) say(pc.dim(cron.note));
    say(`${job.id}: "${truncate(prompt, 50)}" ${describeCron(job.cron)}, while this session is open (for at most seven days). /loop stop ends it.`);
  } catch (err) {
    say(pc.yellow(messageOf(err)));
    return;
  }
  return { send: prompt };
}

export const CONVERSATION_COMMANDS = {
  exit: () => ({ exit: true }),
  clear: async ({ context, say }) => {
    await context.agent.endSession('clear');
    context.agent.clear();
    context.standing?.forget();
    say(pc.dim('Started a new conversation. The previous one can be continued with /resume.'));
  },
  compact: async ({ context: { agent }, arg, signal, say }) => {
    if (agent.messages.length < 2) say(pc.dim('There is nothing to summarize yet.'));
    else await agent.compact(signal, arg || undefined);
  },
  paste: ({ context }) => context.pasteImage(true),
  branch: ({ context: { agent }, arg, say }) => {
    const original = agent.branch();
    if (arg) agent.rename(arg);
    say(`You go on in a copy of the conversation${arg ? ` named "${arg}"` : ''}. The original (${original}) stays as it was: /resume takes it up.`);
  },
  btw: (call) => {
    if (!call.arg) return call.say(pc.yellow('Ask something: /btw <question>'));
    return aside(call, call.arg, 'Thinking', 'No answer', pc.dim(`  ${GLYPH.corner} on the side, not part of the conversation:`));
  },
  recap: (call) => {
    if (call.context.agent.messages.length < 2) return call.say(pc.dim('There is nothing to sum up yet.'));
    return aside(call, 'Sum up in three to six short lines where we stand: what was asked, what is done, what is open, and what comes next.', 'Summing up', 'No summary');
  },
  copy: async ({ context, arg, say }) => {
    const answers = context.agent.messages.filter((message) => message.role === 'assistant').map((message) => textOf(message).trim()).filter(Boolean);
    const n = Math.max(1, Number(arg) || 1);
    const text = answers[answers.length - n];
    if (!text) return say(pc.dim('There is no answer to copy.'));
    const done = await context.copy(text);
    say(done ? `Copied the ${n === 1 ? 'last answer' : `answer number ${n} from the end`} (${text.split('\n').length} lines).` : pc.yellow('The clipboard could not be reached.'));
  },
  export: exportConversation,
  goal: ({ context: { agent }, arg, say }) => {
    if (!arg) return say(agent.goal ? `The goal: ${agent.goal}` : pc.dim('There is no goal. /goal <condition> sets one: the model then works until it is met.'));
    if (/^(clear|off|none|stop)$/i.test(arg)) {
      agent.setGoal(undefined);
      return say('The goal is cleared.');
    }
    agent.setGoal(arg);
    say(pc.dim('After each answer a check decides whether the goal is met; until it is, the model goes on (at most 8 times in a row).'));
    return { send: `Work towards this goal until it is met: ${arg}` };
  },
  loop,
  rename: ({ context: { agent }, arg, say }) => {
    if (!arg) return finishTyping(say, '/rename', 'the name');
    agent.rename(arg);
    return say(`This conversation is called "${arg}". brain --resume ${arg} takes it up again.`);
  },
  resume: async ({ context, say }) => {
    const { agent, term } = context;
    const session = await chooseSession(agent.cwd, term, agent.sessionId);
    if (session === 'none') return say(pc.dim('No other saved conversations from this folder.'));
    if (!session) return;
    await agent.endSession('resume');
    agent.resume(session);
    context.standing?.forget();
    recap(agent, term, context.answersOnScreen);
  },
  rewind,
  init: () => ({ send: PROMPTS.init }),
  review: ({ arg }) => ({ send: PROMPTS.review(arg ? `pull request ${arg} (fetch it with the GitHub CLI: gh pr view and gh pr diff)` : '') }),
  'security-review': () => ({ send: PROMPTS.security }),
  simplify: () => ({ send: PROMPTS.simplify }),
  'pr-comments': ({ arg }) => ({ send: PROMPTS.prComments(arg) }),
  subtask: ({ context: { agent }, arg, say }) => {
    if (!arg) return say(pc.yellow('Say what to do: /subtask <task>'));
    // What the delegation says, up to its first full stop.
    say(pc.dim(agent.delegate(arg, truncate(arg, 40)).split('.', 1).join('')));
  },
  stop: ({ context: { agent }, say }) => {
    const agents = agent.backgroundTasks.length;
    const jobs = agent.background.running().length;
    agent.stopAllBackground();
    say(agents || jobs ? `Stopped ${count(agents, 'sub-agent')} and ${count(jobs, 'command')}.` : pc.dim('Nothing runs in the background.'));
  },
  tasks: ({ context, words, say }) => {
    const { agent } = context;
    const [action, id] = words;
    if (action === 'stop') {
      if (!id) say(pc.yellow('Say which one to stop: /tasks stop <id>'));
      else if (agent.stopBackground(id) || agent.background.stop(id)) say(`Stopped ${id}.`);
      else say(pc.yellow(`Nothing with the id "${id}" is running in the background.`));
      return;
    }
    const agents = agent.backgroundTasks;
    const jobs = agent.background.running();
    const scheduled = context.scheduler?.list() ?? [];
    if (!agents.length && !jobs.length && !scheduled.length) say(pc.dim('Nothing is running in the background.'));
    for (const task of agents) say(`${theme.tool(task.id)}  sub-agent (${task.type}): ${truncate(task.description, 60)}  ${pc.dim(`${task.seconds}s`)}`);
    for (const job of jobs) say(`${theme.tool(job.id)}  command: ${truncate(job.command.replace(/\s+/g, ' '), 60)}  ${pc.dim(`${job.seconds}s`)}`);
    for (const job of scheduled) say(`${theme.tool(job.id)}  scheduled ${describeCron(job.cron)}: ${truncate(job.prompt, 50)}`);
    if (agents.length || jobs.length) say(pc.dim('/tasks stop <id> stops one of them.'));
  },
  todos: ({ context: { agent, term }, say }) => {
    if (!agent.todos.length) say(pc.dim('The model has no task list at the moment.'));
    else term.log(renderTodos(agent.todos));
  },
} satisfies Partial<Record<CommandName, CommandHandler>>;
