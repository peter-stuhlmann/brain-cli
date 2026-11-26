import { isAbsolute, relative, resolve } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { realPath } from '../approval.js';
import type { LspDiagnostic, LspHub, LspLocation, LspSymbol } from '../lsp.js';
import { ToolError } from './files.js';

/**
 * Tools that act on the session rather than on files: asking the user, plan mode, a worktree
 * for the session, commands watched in the background, prompts on a schedule, notifications,
 * continuing a sub-agent, and the language servers. What they act on is provided by the
 * session (`SessionToolHost`).
 */

/** A question for the user, with the answers to choose from. "Other" with free text is always offered as well. */
export interface Question {
  question: string;
  /** A short label for the question, e.g. "Database". */
  header?: string;
  options: Array<{ label: string; description?: string }>;
  /** More than one answer may be chosen. */
  multiSelect?: boolean;
}

/** What the lsp tool asks of the language servers of the session. */
export type LanguageServers = Pick<LspHub, 'names' | 'handles' | 'workspaceSymbols' | 'documentSymbols' | 'diagnostics' | 'definition' | 'references' | 'hover'>;

export interface SessionToolHost {
  /** The working directory, to show paths relative to it. */
  cwd: () => string;
  /** Puts the questions to the user and returns one answer per question; undefined when nobody can be asked. */
  ask?: (questions: Question[], signal?: AbortSignal) => Promise<string[] | undefined>;
  /** Plan mode: entering it, and leaving it with a plan the user approves. Each returns what the model is told. */
  plan?: { enter: (reason: string | undefined, signal?: AbortSignal) => Promise<string>; exit: (plan: string, signal?: AbortSignal) => Promise<string> };
  /** Moves the session into a worktree of its own and back. */
  worktree?: { enter: (name: string | undefined) => Promise<string>; exit: (action: 'keep' | 'remove', discard: boolean) => Promise<string> };
  /** Starts a command whose output lines reach the model as they come. */
  monitor?: (command: string, description: string, timeoutMs: number | undefined) => Promise<string>;
  /** Prompts that come back on a schedule. */
  schedule?: {
    create: (cron: string, prompt: string, recurring: boolean, durable: boolean) => string;
    list: () => string;
    remove: (id: string) => string;
    wakeup: (seconds: number, prompt: string, reason: string) => string;
  };
  /** Draws the user's attention, e.g. when a long task is done. */
  notify?: (message: string) => string;
  /** Gives a finished sub-agent a further message. */
  sendMessage?: (to: string, message: string, signal?: AbortSignal) => Promise<string>;
  /** The language servers of the session, if any are configured. */
  lsp?: LanguageServers;
}

/** A place as the model is shown it: "src/app.ts:12:5". */
function place(cwd: string, item: { file: string; line: number; column: number }): string {
  const path = relative(cwd, item.file).replace(/\\/g, '/') || item.file;
  return `${path.startsWith('..') ? item.file : path}:${item.line}:${item.column}`;
}

/** Problems as the model is shown them: errors first, one per line. */
export function renderProblems(problems: LspDiagnostic[], cwd: string): string {
  if (!problems.length) return 'No problems.';
  const rank = { error: 0, warning: 1, info: 2, hint: 3 };
  return [...problems]
    .sort((a, b) => rank[a.severity] - rank[b.severity] || a.file.localeCompare(b.file) || a.line - b.line)
    .slice(0, 200)
    .map((problem) => `${place(cwd, problem)} ${problem.severity}: ${problem.message.replace(/\s+/g, ' ')}${problem.source || problem.code ? ` [${[problem.source, problem.code].filter(Boolean).join(' ')}]` : ''}`)
    .join('\n');
}

const locations = (cwd: string, found: LspLocation[]) => (found.length ? found.slice(0, 200).map((item) => place(cwd, item)).join('\n') : 'Nothing found.');
const symbols = (cwd: string, found: LspSymbol[]) =>
  found.length ? found.slice(0, 300).map((item) => `${item.kind} ${item.name}${item.container ? ` (in ${item.container})` : ''}  ${place(cwd, item)}`).join('\n') : 'No symbols.';

export function createSessionTools(host: SessionToolHost): ToolSet {
  const tools: ToolSet = {};

  if (host.ask) {
    const ask = host.ask;
    tools.ask_user = tool({
      description:
        'Ask the user one to four questions with answers to choose from, when you need a decision that is genuinely theirs: a choice between approaches, ' +
        'a preference, a missing requirement. Give two to four options per question; the user can always write an answer of their own instead. ' +
        'Do not ask what you can find out yourself, and do not ask for permission to go on.',
      inputSchema: z.object({
        questions: z
          .array(
            z.object({
              question: z.string().describe('The complete question, ending with a question mark'),
              header: z.string().max(30).optional().describe('A label of one or two words, e.g. "Database"'),
              options: z.array(z.object({ label: z.string(), description: z.string().optional() })).min(2).max(4),
              multiSelect: z.boolean().optional().describe('The user may choose more than one answer'),
            }),
          )
          .min(1)
          .max(4),
      }),
      execute: async ({ questions }, { abortSignal }) => {
        const answers = await ask(questions, abortSignal);
        if (!answers) return 'The user cannot be asked here (there is no terminal). Decide yourself, in the way that is easiest to change later, and say what you assumed.';
        return questions.map((question, i) => `${question.question}\n→ ${answers[i] ?? '(no answer)'}`).join('\n\n');
      },
    });
  }

  if (host.plan) {
    const plan = host.plan;
    tools.enter_plan_mode = tool({
      description:
        'Switch to plan mode before a larger change, when the user should agree to the approach first: you can then only read and search. ' +
        'The user is asked whether to switch. Work out the plan, then present it with exit_plan_mode.',
      inputSchema: z.object({ reason: z.string().optional().describe('Why a plan comes first, in one sentence') }),
      execute: ({ reason }, { abortSignal }) => plan.enter(reason, abortSignal),
    });
    tools.exit_plan_mode = tool({
      description:
        'In plan mode: present your plan to the user for approval. When they approve, plan mode ends and you carry the plan out; ' +
        'otherwise you get their feedback and keep planning. The plan is Markdown: the steps in order, the files each touches, and how you will check the result.',
      inputSchema: z.object({ plan: z.string().describe('The plan, in Markdown') }),
      execute: ({ plan: text }, { abortSignal }) => plan.exit(text, abortSignal),
    });
  }

  if (host.worktree) {
    const worktree = host.worktree;
    tools.enter_worktree = tool({
      description:
        'Move this session into a Git worktree of its own (a copy of the repository on a new branch), so that the work stays apart from the project folder. ' +
        'Only when the user asks for a worktree. Everything from then on happens there.',
      inputSchema: z.object({ name: z.string().optional().describe('A short name for it; one is made up without') }),
      execute: ({ name }) => worktree.enter(name),
    });
    tools.exit_worktree = tool({
      description: 'Leave the worktree the session moved into with enter_worktree and go back to the project folder. "keep" leaves the worktree and its branch; "remove" deletes them.',
      inputSchema: z.object({
        action: z.enum(['keep', 'remove']),
        discard_changes: z.boolean().optional().describe('With "remove": remove it even though it holds changes; they are lost'),
      }),
      execute: ({ action, discard_changes }) => worktree.exit(action, Boolean(discard_changes)),
    });
  }

  if (host.monitor) {
    const monitor = host.monitor;
    tools.monitor = tool({
      description:
        'Start a command in the background and get its output as it comes: new lines reach you as messages while you go on with other work or end your turn, ' +
        'until the command ends. For watching a log, a test run in watch mode, or a deployment. The command needs the same approval as with shell.',
      inputSchema: z.object({
        command: z.string(),
        description: z.string().describe('What is watched, in a few words'),
        timeout_ms: z.number().int().min(1000).max(3_600_000).optional().describe('Stop it after this long (default 30 minutes)'),
      }),
      execute: ({ command, description, timeout_ms }) => monitor(command, description, timeout_ms),
    });
  }

  if (host.schedule) {
    const schedule = host.schedule;
    tools.cron_create = tool({
      description:
        'Schedule a prompt that is sent to you again at set times while this session is open, e.g. to check something every hour. ' +
        'The time is a cron expression in local time (minute hour day-of-month month day-of-week), e.g. "*/10 * * * *" or "0 9 * * 1-5". ' +
        'Recurring tasks end after seven days. A prompt may be a command of the session such as "/review".',
      inputSchema: z.object({
        cron: z.string(),
        prompt: z.string(),
        recurring: z.boolean().optional().describe('false: only once, at the next matching time (default true)'),
        durable: z.boolean().optional().describe('Keep it across restarts of brain (default false)'),
      }),
      execute: async ({ cron, prompt, recurring, durable }) => schedule.create(cron, prompt, recurring ?? true, durable ?? false),
    });
    tools.cron_list = tool({ description: 'List the scheduled prompts of this session.', inputSchema: z.object({}), execute: async () => schedule.list() });
    tools.cron_delete = tool({
      description: 'Remove a scheduled prompt.',
      inputSchema: z.object({ id: z.string().describe('Its id, e.g. "job1"') }),
      execute: async ({ id }) => schedule.remove(id),
    });
    tools.schedule_wakeup = tool({
      description:
        'Come back to a task later: the prompt is sent to you again after the delay, once. Use it to pace a repeated check yourself (with /loop without an interval), ' +
        'e.g. to look at a build again in five minutes. Pick the delay from how fast the thing changes.',
      inputSchema: z.object({
        delay_seconds: z.number().int().min(60).max(3600),
        prompt: z.string().describe('What you will be told then'),
        reason: z.string().describe('Why this delay, in one short sentence'),
      }),
      execute: async ({ delay_seconds, prompt, reason }) => schedule.wakeup(delay_seconds, prompt, reason),
    });
  }

  if (host.notify) {
    const notify = host.notify;
    tools.notify = tool({
      description: 'Draw the attention of the user, e.g. when a long task is done or you need them. Shown as a notification of the terminal where it can show one.',
      inputSchema: z.object({ message: z.string().max(200) }),
      execute: async ({ message }) => notify(message),
    });
  }

  if (host.sendMessage) {
    const send = host.sendMessage;
    tools.send_message = tool({
      description:
        'Give a sub-agent that finished a further message: it continues with everything it learned on its task, which saves doing the work again. ' +
        'Its id ("agent3") is at the end of its report.',
      inputSchema: z.object({ to: z.string().describe('The id of the sub-agent'), message: z.string() }),
      execute: ({ to, message }, { abortSignal }) => send(to, message, abortSignal),
    });
  }

  if (host.lsp) {
    const lsp = host.lsp;
    const cwd = host.cwd;
    tools.lsp = tool({
      description:
        `Ask the language servers of the project (${lsp.names.join(', ')}): where a name is defined, where it is used, what its type is (hover), the symbols of a file ` +
        'or of the project, and the problems the compiler sees in a file. Lines and columns start at 1. More precise than searching for text.',
      inputSchema: z.object({
        operation: z.enum(['definition', 'references', 'hover', 'symbols', 'workspace_symbols', 'diagnostics']),
        path: z.string().optional().describe('The file (all operations but workspace_symbols)'),
        line: z.number().int().min(1).optional(),
        column: z.number().int().min(1).optional(),
        query: z.string().optional().describe('For workspace_symbols: the name or part of it'),
      }),
      execute: async ({ operation, path, line, column, query }) => {
        if (operation === 'workspace_symbols') return symbols(cwd(), await lsp.workspaceSymbols(query ?? ''));
        if (!path) throw new ToolError(`${operation} needs path.`);
        // The server reads the file: one outside the project would reach the model without the question read_file asks.
        const inside = relative(realPath(cwd()), realPath(resolve(cwd(), path)));
        if (inside.startsWith('..') || isAbsolute(inside)) throw new ToolError(`${path} is outside the project; the lsp tool works on the files of the project only.`);
        if (!lsp.handles(path)) throw new ToolError(`No language server handles ${path}. The servers: ${lsp.names.join(', ')}.`);
        if (operation === 'symbols') return symbols(cwd(), await lsp.documentSymbols(path));
        if (operation === 'diagnostics') return renderProblems(await lsp.diagnostics(path), cwd());
        if (!line || !column) throw new ToolError(`${operation} needs line and column.`);
        if (operation === 'definition') return locations(cwd(), await lsp.definition(path, line, column));
        if (operation === 'references') return locations(cwd(), await lsp.references(path, line, column));
        return (await lsp.hover(path, line, column)) || 'Nothing to show there.';
      },
    });
  }
  return tools;
}
