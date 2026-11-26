import type { Approver } from '../approval.js';
import { describeCron, type Job, type Scheduler } from '../cron.js';
import { showable, truncate } from '../text.js';
import type { BackgroundShells } from '../tools/shell.js';
import type { Question, SessionToolHost } from '../tools/session.js';
import { GLYPH, pc, theme, type Terminal } from '../ui.js';

/**
 * What the tools of the session (tools/session.ts) do in the terminal: questions for the user,
 * plan mode, scheduled prompts and watched commands.
 */

/** The value of the choice "Something else", which then asks for an answer of one's own. */
const OTHER = '\u0000other';

/** Puts questions of the model to the user, one after the other. Undefined when the turn was stopped meanwhile. */
export async function askUser(term: Terminal, questions: Question[], signal?: AbortSignal): Promise<string[] | undefined> {
  const answers: string[] = [];
  for (const question of questions) {
    if (signal?.aborted) return undefined;
    term.section();
    if (question.header) term.log(`  ${theme.accent(showable(question.header))}`);
    const choices = [
      ...question.options.map((option, i) => ({ label: showable(option.label), hint: option.description === undefined ? undefined : showable(option.description), value: option.label, key: String(i + 1) })),
      { label: 'Something else: type it', value: OTHER, key: 'o' },
    ];
    const asked = showable(question.question);
    const picked = question.multiSelect ? await term.multiSelect(asked, choices, '  ') : await term.select(asked, choices, 0, '  ').then((one) => (one === null ? null : [one]));
    if (picked === null) {
      answers.push('(the user did not answer)');
      continue;
    }
    const chosen = picked.filter((value) => value !== OTHER);
    if (picked.includes(OTHER)) {
      const own = (await term.question('  Your answer: '))?.trim();
      if (own) chosen.push(own);
    }
    answers.push(chosen.join(', ') || '(nothing chosen)');
  }
  return answers;
}

/** The model asks to switch to plan mode; the user agrees, or nobody can be asked. Returns what the model is told. */
export async function enterPlanMode(term: Terminal, approver: Approver, reason: string | undefined): Promise<string> {
  if (approver.mode === 'plan') return 'Plan mode is on already.';
  if (term.interactive) {
    term.stopSpinner();
    term.section();
    const question = `The model wants to switch to plan mode${reason ? `: ${showable(reason)}` : ''}. In plan mode it only reads and searches.`;
    const answer = await term.select(question, [
      { label: 'Yes, switch to plan mode', value: true, key: 'y' },
      { label: 'No, go on as before', value: false, key: 'n' },
    ], 0, '  ');
    if (answer !== true) return 'The user wants you to go on without plan mode.';
  }
  approver.mode = 'plan';
  return 'Plan mode is on: you can read and search, but change nothing. Work out the plan, then present it with exit_plan_mode.';
}

/**
 * The model presents its plan. The user approves it (and says how much is asked from then on),
 * or says what should change. Nobody to ask counts as approval. Returns what the model is told.
 */
export async function exitPlanMode(term: Terminal, approver: Approver, plan: string, notify: (message: string) => void): Promise<string> {
  if (approver.mode !== 'plan') return 'Plan mode is not on; carry on.';
  term.stopSpinner();
  term.section();
  term.log(`${theme.accent(GLYPH.bullet)} ${pc.bold('Plan')}`);
  term.out(plan.trim());
  term.endLine();
  if (!term.interactive) {
    approver.mode = 'ask';
    return 'Nobody can be asked here, so the plan counts as approved. Plan mode is off: carry the plan out.';
  }
  notify('brain has a plan for you to approve');
  const answer = await term.select('Go ahead with this plan?', [
    { label: 'Yes, and change files without asking', value: 'edits' as const, key: 'y' },
    { label: 'Yes, and ask before each change', value: 'ask' as const, key: 'a' },
    { label: 'No, keep planning', value: 'no' as const, key: 'n' },
  ], 0, '  ');
  if (answer === 'edits' || answer === 'ask') {
    approver.mode = answer;
    return `The user approved the plan. Plan mode is off${answer === 'edits' ? ' and file changes need no approval' : ''}: carry the plan out now.`;
  }
  const feedback = (await term.question('  What should change in the plan? '))?.trim();
  return `The user does not approve the plan yet${feedback ? `. They say: ${feedback}` : '.'} Stay in plan mode and work it over.`;
}

/** The time a wake-up `seconds` from `now` fires: cron fires at the start of a minute, so it is rounded up, never early. */
export function wakeupTime(seconds: number, now = Date.now()): Date {
  const at = new Date(now + seconds * 1000);
  if (at.getSeconds() || at.getMilliseconds()) at.setMinutes(at.getMinutes() + 1, 0, 0);
  return at;
}

/** The scheduled prompts as the tools of the model see them. The session sends a prompt when its time has come and nothing else runs. */
export function scheduleTools(scheduler: Scheduler): NonNullable<SessionToolHost['schedule']> {
  const when = (job: Job) => new Date(job.next).toLocaleString();
  return {
    create: (cron, prompt, recurring, durable) => {
      const job = scheduler.create({ cron, prompt, recurring, durable });
      return `Scheduled ${job.id}: ${describeCron(job.cron)}${recurring ? '' : ', once'}; next time ${when(job)}.${recurring ? ' It ends after seven days.' : ''} It is sent when no turn runs then.`;
    },
    list: () => {
      const jobs = scheduler.list();
      if (!jobs.length) return 'No prompts are scheduled.';
      return jobs.map((job) => `${job.id}  ${describeCron(job.cron)}${job.recurring ? '' : ' (once)'}  next ${when(job)}${job.durable ? '  kept across restarts' : ''}\n  ${truncate(job.prompt.replace(/\s+/g, ' '), 200)}`).join('\n');
    },
    remove: (id) => (scheduler.delete(id) ? `Removed ${id}.` : `There is no scheduled prompt "${id}".`),
    wakeup: (seconds, prompt, reason) => {
      const at = wakeupTime(seconds);
      const cron = `${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth() + 1} *`;
      const job = scheduler.create({ cron, prompt, recurring: false });
      return `You will be told "${truncate(prompt, 80)}" again at about ${at.toLocaleTimeString()} (${job.id}; ${reason}).`;
    },
  };
}

/** How often a watched command is looked at, and how long new output may wait before it is passed on. */
const WATCH_EVERY_MS = 1000;
const PASS_ON_AFTER_MS = 2000;
/** The most output of a watched command passed on at once; older output is dropped. */
const MAX_PASSED_ON = 4000;

/**
 * Watches a command that runs in the background (`id`): its new output is passed on (`deliver`) as
 * it comes, at most every two seconds, until it ends or its time is up; then it is stopped.
 */
export function watchCommand(background: Pick<BackgroundShells, 'read' | 'stop'>, id: string, description: string, timeoutMs: number, deliver: (text: string) => void): void {
  let pending = '';
  let last = 0;
  const started = Date.now();
  const look = () => {
    const state = background.read(id);
    if (!state) return clearInterval(timer);
    pending += state.output;
    const ended = state.status !== 'still running';
    const late = Date.now() - started > timeoutMs;
    if (late && !ended) background.stop(id);
    if (pending && (ended || late || Date.now() - last >= PASS_ON_AFTER_MS)) {
      const text = pending.length > MAX_PASSED_ON ? `… ${pending.slice(-MAX_PASSED_ON)}` : pending;
      pending = '';
      last = Date.now();
      deliver(`This message comes from brain, not from the user: new output of the command you watch as ${id} ("${description}"):\n${text.trimEnd()}`);
    }
    if (ended || late) {
      clearInterval(timer);
      deliver(`This message comes from brain, not from the user: the command you watched as ${id} ("${description}") ${late && !ended ? 'was stopped after its time limit' : `has ended (${state.status})`}.`);
    }
  };
  const timer = setInterval(look, WATCH_EVERY_MS);
  timer.unref();
}
