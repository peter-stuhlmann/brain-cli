import { resolve } from 'node:path';
import type { ToolSet } from 'ai';
import { shellRequest } from '../approval.js';
import { describeCall, renderError, renderResult } from '../display.js';
import type { HookConfig, HookEvent, HookOutcome } from '../hooks.js';
import type { ImageSink } from '../images.js';
import type { Skill } from '../skills.js';
import { createTools, type Todo, type ToolContext } from '../tools/index.js';
import { createSessionTools, renderProblems, type SessionToolHost } from '../tools/session.js';
import type { BackgroundShells } from '../tools/shell.js';
import { pc } from '../ui.js';
import type { CallLock, ToolCallGate } from './call-lock.js';
import type { AgentOptions, NotificationType } from './options.js';
import { askUser, enterPlanMode, exitPlanMode, scheduleTools, watchCommand } from './session-tools.js';
import type { SessionWorktree } from './session-worktree.js';
import type { SessionSkills } from './skills.js';
import type { ImageMaker } from '../media.js';
import type { Task } from '../tasks.js';
import { imageFiles } from './steering.js';
import type { SubAgents } from './subagents.js';
import { tooManyMcpTools, toolSearchTool } from './tool-search.js';
import { wrapTools, type CallDisplay, type ToolWrapHost } from './tool-wrapper.js';

/** The tools of the main assistant: built for the session, narrowed by the settings, and wrapped for approval, hooks and display. */

/** The tools whose `path` (or `notebook_path`) names a file the model works with. */
const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'notebook_edit', 'list_dir', 'glob', 'grep', 'view_image']);

/** How many problems of a changed file the model is told about at most. */
const MAX_PROBLEMS = 20;

/** The file a tool call worked with, if it names one. */
export function touchedFile(name: string, input: unknown, cwd: string): string | undefined {
  if (!FILE_TOOLS.has(name) || typeof input !== 'object' || input === null) return undefined;
  const path = 'path' in input && typeof input.path === 'string' ? input.path : 'notebook_path' in input && typeof input.notebook_path === 'string' ? input.notebook_path : undefined;
  return path ? resolve(cwd, path) : undefined;
}

/** The session, as far as its tools read and change it. */
export interface ToolsetSession {
  /** The model's task list (todo_write). */
  todos: Todo[];
  readonly background: BackgroundShells;
  /** Further folders that count as part of the project. */
  readonly directories: string[];
  readonly skills: Skill[];
  /** Show the whole output of each tool, not a summary. */
  readonly verbose: boolean;
  /** False when the model cannot read images: it is then offered no tool to look at one. */
  readonly seesImages: boolean;
  /** Tools switched off for now (`Agent.switchTools`), which can come back, unlike those of --disallowedTools. */
  readonly switchedOff: ReadonlySet<string>;
  /** Asks the hooks of the user about a new task or the end of one; returns their reason when they refuse. */
  taskHook(event: 'TaskCreated' | 'TaskCompleted', task: Task): Promise<string | undefined>;
  /** What makes images in this session, if anything does: then the model is offered create_image. */
  readonly imageMaker: ImageMaker | undefined;
  notify(type: NotificationType, message: string): void;
  hook(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal, extra?: HookConfig): Promise<HookOutcome>;
}

/** What the tools need of the session. */
export interface ToolsetHost {
  readonly opts: AgentOptions;
  readonly session: ToolsetSession;
  readonly tasks: SubAgents;
  readonly skillRunner: Pick<SessionSkills, 'tool'>;
  readonly worktree: Pick<SessionWorktree, 'enter' | 'exit'>;
  /** Files the model has read, with their modification time then. */
  readonly seen: Map<string, number>;
  readonly lock: CallLock;
  readonly gate: ToolCallGate;
  /** MCP tools the model found with tool_search. */
  readonly found: Set<string>;
  /** Files the model worked with in this conversation. */
  readonly touchedFiles: Set<string>;
  /** What runs in the foreground and can be moved to the background. */
  readonly detachables: Set<() => string | undefined>;
  /** How images reach the main assistant. */
  readonly images: ImageSink;
  /** Where the running turn records the files it changes, if a turn runs that records them. */
  turnFiles(): Record<string, string | null> | undefined;
  saveCheckpoints(): void;
  /** Stops the running turn because a hook asked for it. */
  halt(why: string): never;
  /** Gives a report (of a sub-agent, or of a watched command) to the model. */
  deliverReport(text: string): void;
  /** The tools as the session offers them: none while tools are off. */
  tools(): ToolSet | undefined;
}

export class SessionToolset {
  /** What the wrapped tools (of the main assistant and of sub-agents) need of the session. */
  readonly wrapHost: ToolWrapHost;
  private toolset?: ToolSet;

  constructor(private host: ToolsetHost) {
    const { opts, session } = host;
    this.wrapHost = {
      hook: (event, details, signal, extra) => session.hook(event, details, signal, extra),
      halt: (why) => host.halt(why),
      instructionsAfter: (name, input) => {
        // Instruction files of a sub-folder, and rules for the path, apply once the model works there.
        const file = touchedFile(name, input, opts.cwd);
        if (!file) return undefined;
        host.touchedFiles.add(file);
        return opts.standing?.forFile(file);
      },
      warn: (text) => opts.term.log(pc.yellow(text)),
      audit: (entry) => opts.audit?.record(entry),
    };
  }

  /** The tools are built again when they are next needed, e.g. after an MCP server came or went. */
  refresh(): void {
    this.toolset = undefined;
  }

  /** The tools of the main assistant, wrapped. */
  get(): ToolSet {
    this.toolset ??= this.build();
    return this.toolset;
  }

  /** What the tools work with; sub-agents change parts of it. */
  context(overrides: Partial<ToolContext> = {}): ToolContext {
    const { host } = this;
    const { term, approver, search, sandbox } = host.opts;
    const opts = host.opts;
    return {
      // Read at each call: the session can move to another folder in the middle of a turn (enter_worktree, /cd).
      get cwd() {
        return opts.cwd;
      },
      approver,
      search,
      sandbox,
      busy: (label) => term.startSpinner(label, true),
      seen: host.seen,
      backup: (file, before) => {
        // A file counts with the content it had before its first change in this turn.
        opts.audit?.record({ event: 'file', path: file, change: before === null ? 'created' : 'changed' });
        const files = host.turnFiles();
        if (files && !(file in files)) {
          files[file] = before;
          host.saveCheckpoints();
        }
      },
      background: host.session.background,
      todos: (items) => (host.session.todos = items),
      tasks: host.opts.taskList ? { list: host.opts.taskList, hook: (event, task) => host.session.taskHook(event, task) } : undefined,
      showImage: host.session.seesImages ? imageFiles(host.images) : undefined,
      makeImage: host.session.imageMaker,
      detachable: (move) => {
        host.detachables.add(move);
        return () => host.detachables.delete(move);
      },
      directories: () => host.session.directories,
      afterChange: (file) => this.problemsIn(file),
      ...overrides,
    };
  }

  private build(): ToolSet {
    const { opts, tasks } = this.host;
    const loadable = this.host.session.skills.filter((skill) => skill.modelInvocable);
    const { task_output, task_stop } = tasks.backgroundTools();
    const extras: ToolSet = {
      task: tasks.taskTool(1),
      task_output,
      ...(tooManyMcpTools(opts.extraTools, opts.deferToolsAbove) ? { tool_search: toolSearchTool(() => this.host.tools(), this.host.found) } : {}),
      task_stop,
      ...(loadable.length ? { skill: this.host.skillRunner.tool() } : {}),
      ...createSessionTools(this.sessionHost()),
    };
    // Which tools there are can be narrowed: by `--tools` and `--disallowedTools`, and by the definition of the agent the session runs as.
    const every: ToolSet = { ...createTools(this.context()), ...extras, ...opts.extraTools };
    const only = opts.onlyTools ?? opts.mainAgent?.tools;
    const banned = new Set([...(opts.withoutTools ?? []), ...(opts.mainAgent?.disallowedTools ?? []), ...this.host.session.switchedOff]);
    const offered = (name: string) => !banned.has(name) && (!only || only.includes(name) || (name.startsWith('mcp__') && only.some((wanted) => name.startsWith(wanted))));
    const kept = Object.fromEntries(Object.entries(every).filter(([name]) => offered(name)));
    return wrapTools(kept, this.display(), { lock: this.host.lock, images: this.host.images, gate: this.host.gate }, this.wrapHost);
  }

  /** How the calls of the main assistant are shown. */
  private display(): CallDisplay {
    const { term } = this.host.opts;
    const { tasks, session } = this.host;
    return {
      call: (name, input) => {
        term.section();
        term.log(describeCall(name, input));
      },
      result: (name, input, output) => {
        // The report of a sub-agent that worked next to another says whose it is: it may stand far from its headline.
        const whose = name === 'task' && tasks.isSideBySide(input) ? `${input.description}: ` : '';
        term.log(renderResult(name, input, whose + output, session.verbose));
        // The whole output is kept for the transcript (Ctrl+O); the screen shows a summary.
        term.detail(output);
      },
      error: (message) => term.log(renderError(message)),
      after: () => tasks.showWorking(),
    };
  }

  /** What the language server says about a file that was just changed: its errors and warnings, for the model. */
  private async problemsIn(file: string): Promise<string | undefined> {
    const { lsp, cwd } = this.host.opts;
    if (!lsp?.handles(file)) return undefined;
    const problems = (await lsp.diagnostics(file, 3000)).filter((problem) => problem.severity === 'error' || problem.severity === 'warning');
    if (!problems.length) return undefined;
    const shown = renderProblems(problems.slice(0, MAX_PROBLEMS), cwd);
    return `The language server reports these problems in the file now${problems.length > MAX_PROBLEMS ? ` (the first ${MAX_PROBLEMS} of ${problems.length})` : ''}:\n${shown}`;
  }

  /** What the tools of the session (tools/session.ts) act on. */
  private sessionHost(): SessionToolHost {
    const { opts, session, worktree, tasks } = this.host;
    const { term, approver, scheduler } = opts;
    return {
      cwd: () => opts.cwd,
      ask: term.interactive
        ? (questions, signal) =>
            approver.exclusive(() => {
              term.stopSpinner();
              session.notify('elicitation_dialog', questions.map((question) => question.question).join(' '));
              return askUser(term, questions, signal);
            })
        : undefined,
      plan: {
        enter: (reason) => approver.exclusive(() => enterPlanMode(term, approver, reason)),
        exit: (plan) => approver.exclusive(() => exitPlanMode(term, approver, plan, (message) => session.notify('permission_prompt', message))),
      },
      worktree: { enter: (name) => worktree.enter(name), exit: (action, discard) => worktree.exit(action, discard) },
      monitor: (command, description, timeoutMs) => this.startMonitor(command, description, timeoutMs),
      schedule: scheduler ? scheduleTools(scheduler) : undefined,
      notify: (message) => {
        term.attention(message);
        session.notify('message', message);
        return 'The user was notified.';
      },
      sendMessage: (to, message, signal) => tasks.run({ description: `message to ${to}`, prompt: message, resume: to }, signal, 1),
      lsp: opts.lsp,
    };
  }

  /** Watches a command: its new output reaches the model as messages until it ends. */
  private async startMonitor(command: string, description: string, timeoutMs = 30 * 60_000): Promise<string> {
    const { opts, session } = this.host;
    const { approver, sandbox } = opts;
    const denial = await approver.request(shellRequest(command, opts.cwd, { sandboxed: Boolean(sandbox) }));
    if (denial) return denial;
    const id = session.background.start(command, opts.cwd, sandbox ? { wrap: sandbox.wrap } : {});
    watchCommand(session.background, id, description, timeoutMs, (text) => this.host.deliverReport(text));
    return `Watching "${description}" as ${id}. New output reaches you as messages; shell_stop ${id} ends it.`;
  }
}
