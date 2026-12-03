import { errorText } from './agent/errors.js';
import { commandPrefixes } from './approval.js';
import { toolNames } from './compat.js';
import { debug } from './debug.js';
import { globMatcher } from './tools/files.js';
import { runShell, type ShellResult } from './tools/shell.js';

/**
 * Hooks: things that run at fixed points of a session, e.g. a formatter after every file
 * change, a check before every shell command, or a test run when the model wants to stop.
 * They come from the user's config, from plugins, from an administrator and, once the
 * user agreed, from the project (see project.ts).
 *
 * A hook is told about the event as JSON. It answers through its exit code (0 lets things
 * go on, 2 blocks where blocking makes sense, anything else is reported and ignored) and
 * may print JSON to say more: see `HookOutcome`. Besides commands there are hooks that
 * post to a web address, that ask the model for a verdict, and that call a tool of an
 * MCP server.
 */

export const HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'Setup',
  'UserPromptSubmit',
  'UserPromptExpansion',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'PreModelSwitch',
  'PostModelSwitch',
  'InstructionsLoaded',
  'CwdChanged',
  'DirectoryAdded',
  'WorktreeCreate',
  'WorktreeRemove',
  'TaskCreated',
  'TaskCompleted',
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Events at which a hook can stop what is about to happen (exit code 2, or a decision in its answer). */
const CAN_BLOCK = new Set<HookEvent>(['UserPromptSubmit', 'UserPromptExpansion', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop', 'PreCompact', 'PreModelSwitch', 'WorktreeCreate', 'TaskCreated', 'TaskCompleted']);
/** Events at which what a hook simply prints is given to the model. */
const STDOUT_IS_CONTEXT = new Set<HookEvent>(['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion', 'PostModelSwitch', 'PreCompact', 'WorktreeCreate', 'Setup']);
/** What the matcher of a hook is compared with, per event: the name of the field in the event's details. */
const MATCH_FIELD: Partial<Record<HookEvent, string>> = {
  PreToolUse: 'tool_name',
  PostToolUse: 'tool_name',
  PostToolUseFailure: 'tool_name',
  PermissionRequest: 'tool_name',
  SessionStart: 'source',
  SessionEnd: 'reason',
  Setup: 'trigger',
  Notification: 'notification_type',
  SubagentStart: 'agent_type',
  SubagentStop: 'agent_type',
  PreCompact: 'trigger',
  PostCompact: 'trigger',
  PreModelSwitch: 'to_model',
  PostModelSwitch: 'to_model',
  UserPromptExpansion: 'command_name',
  DirectoryAdded: 'source',
  StopFailure: 'error',
  InstructionsLoaded: 'load_reason',
};
const TOOL_EVENTS = new Set<HookEvent>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest']);

const DEFAULT_TIMEOUT_S = 600;
/** Hooks on these events hold up the user or the exit, so they get less time unless they ask for more. */
const SHORT_TIMEOUT_S: Partial<Record<HookEvent, number>> = { UserPromptSubmit: 30, PreModelSwitch: 30, PostModelSwitch: 30, SessionEnd: 5, Notification: 30 };
const MAX_CONTEXT_CHARS = 10_000;

export interface Hook {
  /** Which tool (or kind of event) the hook is for: a name, a list like "edit_file|write_file", or a pattern. Empty or "*" means all. */
  matcher?: string;
  /** What runs. Without it: a command. */
  type?: 'http' | 'prompt' | 'agent' | 'mcp_tool';
  /** The command line; with `args`, the program to start without a shell. */
  command?: string;
  args?: string[];
  /** "bash" runs the command with bash where there is one; otherwise the shell brain uses anyway. */
  shell?: string;
  /** Do not wait for the command. What it reports reaches the model with the next message. */
  async?: boolean;
  /** For "http": the address the event is posted to, and headers to send. */
  url?: string;
  headers?: Record<string, string>;
  /** For "http": the environment variables that may be put into the headers. */
  allowedEnvVars?: string[];
  /** For "prompt" and "agent": what the model is asked; "$ARGUMENTS" stands for the event. */
  prompt?: string;
  model?: string;
  /** For "mcp_tool": the server, its tool, and what to call it with ("${tool_input.path}" takes a value from the event). */
  server?: string;
  tool?: string;
  input?: Record<string, unknown>;
  /** Seconds it may run. */
  timeout?: number;
  /** A further condition for tool events, written like a permission rule: "shell:git", "Bash(git *)", "Edit(*.ts)". */
  if?: string;
  /** Shown while the hook runs. */
  statusMessage?: string;
  /** Run only once in a session. */
  once?: boolean;
  /** "block": a hook that fails (cannot start, times out, exits with an error) blocks like exit code 2. */
  onFailure?: 'continue' | 'block';
  /** Further environment variables of its command, e.g. those a plugin gives its programs. Not read from settings. */
  env?: Record<string, string>;
}

export type HookConfig = Partial<Record<HookEvent, Hook[]>>;

export interface HookOutcome {
  /** A hook stopped what was about to happen. */
  blocked: boolean;
  /** Why: what the blocking hook wrote to stderr, or the reason it gave. */
  reason: string;
  /** What the hooks want the model to know. */
  output: string;
  /** Hooks that failed in a way that does not block; shown to the user, otherwise ignored. */
  warnings: string[];
  /** A hook wants everything to stop; the text says why. */
  halt?: string;
  /** For a tool call: what the hooks decided about it. "deny" wins over "ask", "ask" over "allow". */
  permission?: 'allow' | 'deny' | 'ask';
  /** For a tool call: the input to use instead of the model's. */
  updatedInput?: unknown;
  /** After a tool call: what the model is given instead of the tool's result. */
  updatedOutput?: string;
  /** Messages of the hooks for the user. */
  notices?: string[];
}

const KINDS = ['command', 'http', 'prompt', 'agent', 'mcp_tool'] as const;
type HookKind = (typeof KINDS)[number];
const isKind = (value: string): value is HookKind => (KINDS as readonly string[]).includes(value);
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** What each kind of hook cannot do without. */
const REQUIRED: Record<HookKind, ReadonlyArray<'command' | 'url' | 'prompt' | 'server' | 'tool'>> = {
  command: ['command'],
  http: ['url'],
  prompt: ['prompt'],
  agent: ['prompt'],
  mcp_tool: ['server', 'tool'],
};

/** Reads one handler; undefined when it lacks what its kind needs. */
function readHandler(source: Record<string, unknown>, matcher: string | undefined): Hook | undefined {
  const kind = typeof source.type === 'string' ? source.type : 'command';
  if (!isKind(kind) || REQUIRED[kind].some((key) => !text(source[key]))) return undefined;
  const hook: Hook = { matcher, ...(kind === 'command' ? {} : { type: kind }) };
  hook.timeout = typeof source.timeout === 'number' && source.timeout > 0 ? source.timeout : undefined;
  if (Array.isArray(source.args)) hook.args = source.args.map(String);
  const fields = ['shell', 'url', 'prompt', 'model', 'server', 'tool', 'if', 'statusMessage'] as const;
  for (const key of kind === 'command' ? (['command', ...fields] as const) : fields) {
    const value = text(source[key]);
    if (value) hook[key] = value;
  }
  for (const key of ['async', 'once'] as const) if (source[key] === true) hook[key] = true;
  if (source.onFailure === 'block') hook.onFailure = 'block';
  if (isObject(source.headers)) hook.headers = Object.fromEntries(Object.entries(source.headers).map(([key, value]) => [key, String(value)]));
  if (Array.isArray(source.allowedEnvVars)) hook.allowedEnvVars = source.allowedEnvVars.map(String);
  if (isObject(source.input)) hook.input = source.input;
  return hook;
}

/**
 * Reads the "hooks" setting. Each event has a list of hooks. Besides the plain
 * form `{ matcher, command }` the nested form of Claude Code is understood:
 * `{ matcher, hooks: [{ type: "command", command }] }`.
 */
export function normalizeHooks(raw: unknown): HookConfig {
  const config: HookConfig = {};
  if (!isObject(raw)) return config;
  for (const event of HOOK_EVENTS) {
    const entries = raw[event];
    if (!Array.isArray(entries)) continue;
    const hooks: Hook[] = [];
    for (const entry of entries.filter(isObject)) {
      const matcher = typeof entry.matcher === 'string' ? entry.matcher : undefined;
      const sources: unknown[] = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const source of sources.filter(isObject)) {
        const hook = readHandler(source, matcher);
        if (hook) hooks.push(hook);
      }
    }
    if (hooks.length) config[event] = hooks;
  }
  return config;
}

/** Puts hooks from several places together. The same hook named twice runs once. */
export function mergeHooks(...configs: HookConfig[]): HookConfig {
  const merged: HookConfig = {};
  for (const config of configs) {
    for (const event of HOOK_EVENTS) {
      for (const hook of config[event] ?? []) {
        const list = (merged[event] ??= []);
        const same = JSON.stringify({ ...hook, matcher: hook.matcher ?? '' });
        if (!list.some((other) => JSON.stringify({ ...other, matcher: other.matcher ?? '' }) === same)) list.push(hook);
      }
    }
  }
  return merged;
}

/** A short text that says what a hook does, for showing it to the user. */
export function describeHook(hook: Hook): string {
  if (hook.type === 'http') return `POST ${hook.url}`;
  if (hook.type === 'prompt' || hook.type === 'agent') return `asks the model: ${(hook.prompt ?? '').replace(/\s+/g, ' ')}`;
  if (hook.type === 'mcp_tool') return `calls ${hook.server}/${hook.tool}`;
  return [hook.command ?? '', ...(hook.args ?? [])].join(' ').replace(/\s+/g, ' ');
}

/**
 * True when `matcher` covers `subject` (the name of the tool, or what else the event is
 * matched by). A matcher of letters, digits, "_", "-", spaces, "," and "|" is a name or a
 * list of names and has to match in full. Anything else is a pattern that may match any part;
 * one that is not valid matches nothing.
 */
export function hookMatches(matcher: string | undefined, subject: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  if (!subject) return false;
  if (/^[A-Za-z0-9_\- ,|]+$/.test(matcher)) {
    return matcher
      .split(/[|,]/)
      .map((name) => name.trim())
      .includes(subject);
  }
  try {
    return new RegExp(matcher).test(subject);
  } catch {
    return false;
  }
}

/** The tools a condition can name by the kind of action they do. */
const ACTION_TOOLS = new Map([
  ['edit', ['edit_file', 'write_file', 'notebook_edit']],
  ['web', ['web_fetch', 'web_search']],
  ['read', ['read_file', 'list_dir', 'glob', 'grep']],
]);

/**
 * The further condition of a hook on a tool call: "shell:git push", "Bash(git *)",
 * "edit", "Edit(*.ts)", "mcp:github". Without a condition every call passes.
 */
export function hookCondition(condition: string | undefined, tool: string | undefined, input: unknown): boolean {
  if (!condition) return true;
  if (!tool) return false;
  const args = isObject(input) ? input : {};
  const call = /^([A-Za-z_]+)(?:\((.*)\)|:(.*))?$/.exec(condition.trim());
  if (!call) return false;
  const named = call[1]!;
  const detail = (call[2] ?? call[3] ?? '').trim();
  if (named === 'mcp') {
    if (!tool.startsWith('mcp__')) return false;
    return !detail || tool.toLowerCase().startsWith(`mcp__${detail.toLowerCase().replace('/', '__')}`);
  }
  // The condition names a tool the way brain or Claude Code names it, or a kind of action ("edit", "web", "read").
  const tools = new Set(ACTION_TOOLS.get(named) ?? toolNames([named]));
  if (!tools.has(tool)) return false;
  if (!detail || detail === '*') return true;
  if (tool === 'shell') {
    const wanted = detail.replace(/[:\s]*\*\s*$/, '').toLowerCase();
    return typeof args.command === 'string' && (commandPrefixes(args.command).includes(wanted) || args.command.trim().toLowerCase().startsWith(wanted));
  }
  const path = typeof args.path === 'string' ? args.path.replace(/\\/g, '/') : typeof args.url === 'string' ? args.url : '';
  if (!path) return false;
  const pattern = detail.replace(/^domain:/, '');
  if (globMatcher(pattern.replace(/^\.?\//, ''))(path.replace(/^\.?\//, ''))) return true;
  // A pattern without wildcards also names a file by the end of its path, or a host by a part of an address.
  return !/[*?[{]/.test(pattern) && (path.endsWith(`/${pattern}`) || path.includes(pattern));
}

export interface HookContext {
  cwd: string;
  sessionId: string;
  signal?: AbortSignal;
  /** Where the conversation is saved. */
  transcriptPath?: string;
  /** "default", "acceptEdits", "plan" or "bypassPermissions". */
  permissionMode?: string;
  /** The level of reasoning effort in force, if one was set. */
  effort?: string;
  /** For hooks that ask the model: gets its verdict. Without it such hooks are skipped. */
  judge?: (kind: 'prompt' | 'agent', prompt: string, model: string | undefined, signal: AbortSignal | undefined) => Promise<{ ok: boolean; reason?: string }>;
  /** For hooks that call a tool of an MCP server. Without it such hooks are skipped. */
  callMcp?: (server: string, tool: string, input: Record<string, unknown>) => Promise<string>;
  /** Shows that a hook with a status message is running. */
  busy?: (label: string) => void;
  /** Takes what a hook that was not waited for reported, to pass it on with the next message. */
  later?: (text: string) => void;
  /** Hooks marked "once" that ran already; shared by all calls of a session. */
  ran?: Set<Hook>;
}

/** What one hook came to. */
interface Verdict {
  blocked?: string;
  context?: string;
  warning?: string;
  halt?: string;
  permission?: 'allow' | 'deny' | 'ask';
  updatedInput?: unknown;
  updatedOutput?: string;
  notice?: string;
}

/** A value from the event by its path, e.g. "tool_input.path". */
function pick(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (isObject(value) ? value[key] : undefined), source);
}

/** Reads what a hook printed. One JSON object is taken as its answer; anything else is plain text. */
function readAnswer(event: HookEvent, stdout: string): Verdict {
  const printed = stdout.trim();
  let answer: Record<string, unknown> | undefined;
  if (printed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(printed);
      if (isObject(parsed)) answer = parsed;
    } catch {
      // not JSON after all
    }
  }
  if (!answer) return STDOUT_IS_CONTEXT.has(event) && printed ? { context: printed } : {};

  const verdict: Verdict = {};
  const specific = isObject(answer.hookSpecificOutput) ? answer.hookSpecificOutput : {};
  const reason = text(answer.reason) ?? text(specific.permissionDecisionReason);
  if (answer.continue === false) verdict.halt = text(answer.stopReason) ?? 'A hook asked to stop.';
  const notice = text(answer.systemMessage);
  if (notice) verdict.notice = notice;
  const context = text(specific.additionalContext);
  if (context) verdict.context = context;

  if (event === 'PreToolUse') {
    // The older way of writing the decision is understood too.
    const decision = text(specific.permissionDecision) ?? (answer.decision === 'approve' ? 'allow' : answer.decision === 'block' ? 'deny' : undefined);
    if (decision === 'allow' || decision === 'deny' || decision === 'ask') verdict.permission = decision;
    if (decision === 'deny') verdict.blocked = reason ?? 'a hook denied it';
    if (isObject(specific.updatedInput)) verdict.updatedInput = specific.updatedInput;
  } else if (event === 'PermissionRequest') {
    const decision = isObject(specific.decision) ? specific.decision : {};
    if (decision.behavior === 'allow' || decision.behavior === 'deny') verdict.permission = decision.behavior;
    if (decision.behavior === 'deny') verdict.blocked = text(decision.message) ?? reason ?? 'a hook denied it';
    // Other input for the tool is not taken here: the question is put while the tool already runs with its input.
  } else if (answer.decision === 'block' && CAN_BLOCK.has(event)) {
    verdict.blocked = reason ?? 'no reason given';
  }
  if (event === 'PostToolUse' && typeof specific.updatedToolOutput === 'string') verdict.updatedOutput = specific.updatedToolOutput;
  return verdict;
}

/** What a hook that could not do its work comes to: it blocks where it is meant to, otherwise the user is warned. */
function failed(hook: Hook, event: HookEvent, err: unknown): Verdict {
  const why = errorText(err);
  if (hook.onFailure === 'block' && CAN_BLOCK.has(event)) return { blocked: `the hook ${describeHook(hook)} failed: ${why}` };
  return { warning: `Hook "${describeHook(hook)}" failed: ${why}` };
}

/** Runs a hook that is a command and reads its exit code and what it printed. */
async function runCommand(hook: Hook, event: HookEvent, input: string, env: Record<string, string>, context: HookContext, timeoutMs: number): Promise<Verdict> {
  const command = hook.command;
  if (!command) return { warning: `Hook "${describeHook(hook)}" has no command to run.` };
  const direct = hook.args ? { file: command, args: hook.args } : hook.shell === 'bash' ? { file: 'bash', args: ['-c', command] } : undefined;
  const result: ShellResult = await runShell(command, context.cwd, timeoutMs, context.signal, { input, env: { ...env, ...hook.env }, direct });
  const said = (result.stderr.trim() || result.stdout.trim()).slice(0, 4000);
  if (result.code === 0) return readAnswer(event, result.stdout);
  if (result.code === 2 || (hook.onFailure === 'block' && CAN_BLOCK.has(event))) {
    // The answer may still say more, e.g. that everything is to stop.
    const answer = result.code === 2 ? readAnswer(event, result.stdout) : {};
    if (CAN_BLOCK.has(event)) return { ...answer, blocked: said || (result.timedOut ? 'the hook took too long' : 'no reason given') };
    return { ...answer, notice: said || undefined };
  }
  const why = result.timedOut ? 'timed out' : `exited with code ${result.code ?? 'unknown'}`;
  return { warning: `Hook "${describeHook(hook)}" ${why}${said ? `: ${said.split('\n')[0]!.slice(0, 200)}` : ''}` };
}

/** Posts the event to a web address and reads the answer like what a command prints. */
async function runHttp(hook: Hook, event: HookEvent, input: string, context: HookContext, timeoutMs: number): Promise<Verdict> {
  // Only the variables the hook names may end up in a header, so that a config cannot leak others.
  const allowed = new Set(hook.allowedEnvVars);
  const fill = (value: string) => value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name: string) => (allowed.has(name) ? (process.env[name] ?? '') : whole));
  const headers = Object.fromEntries(Object.entries(hook.headers ?? {}).map(([key, value]) => [key, fill(value)]));
  const limit = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(hook.url ?? '', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: input,
      signal: context.signal ? AbortSignal.any([context.signal, limit]) : limit,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`answered with status ${response.status}`);
    return readAnswer(event, body);
  } catch (err) {
    return failed(hook, event, err);
  }
}

/** Asks the model whether the condition of a "prompt" or "agent" hook holds. Without a way to ask, the hook is skipped. */
async function runJudge(hook: Hook, kind: 'prompt' | 'agent', event: HookEvent, input: string, context: HookContext): Promise<Verdict> {
  if (!context.judge) return {};
  const question = hook.prompt ?? '';
  const prompt = question.includes('$ARGUMENTS') ? question.split('$ARGUMENTS').join(input) : `${question}\n\n${input}`;
  try {
    const verdict = await context.judge(kind, prompt, hook.model, context.signal);
    if (verdict.ok) return {};
    return CAN_BLOCK.has(event) ? { blocked: verdict.reason ?? 'the check did not pass' } : { notice: verdict.reason };
  } catch (err) {
    // A check that could not be made blocks where it is meant to, as a command or web hook does.
    return failed(hook, event, err);
  }
}

/** Fills "${tool_input.path}" and the like in the input of an "mcp_tool" hook with values from the event. */
function fillInput(value: unknown, event: Record<string, unknown>): unknown {
  if (typeof value === 'string') return value.replace(/\$\{([\w.]+)\}/g, (_whole, path: string) => String(pick(event, path) ?? ''));
  if (Array.isArray(value)) return value.map((item) => fillInput(item, event));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fillInput(inner, event)]));
  return value;
}

/** Calls the tool of an MCP server that an "mcp_tool" hook names and reads its answer like what a command prints. */
async function runMcpTool(hook: Hook, event: HookEvent, details: Record<string, unknown>, context: HookContext): Promise<Verdict> {
  if (!context.callMcp) return {};
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hook.input ?? {})) input[key] = fillInput(value, { ...details, cwd: context.cwd });
  try {
    return readAnswer(event, await context.callMcp(hook.server ?? '', hook.tool ?? '', input));
  } catch (err) {
    return failed(hook, event, err);
  }
}

/** Runs one hook, whatever its kind. */
async function runOne(hook: Hook, event: HookEvent, details: Record<string, unknown>, input: string, env: Record<string, string>, context: HookContext): Promise<Verdict> {
  const timeoutMs = (hook.timeout ?? SHORT_TIMEOUT_S[event] ?? DEFAULT_TIMEOUT_S) * 1000;
  if (hook.statusMessage) context.busy?.(hook.statusMessage);
  switch (hook.type) {
    case 'http':
      return runHttp(hook, event, input, context, timeoutMs);
    case 'prompt':
    case 'agent':
      return runJudge(hook, hook.type, event, input, context);
    case 'mcp_tool':
      return runMcpTool(hook, event, details, context);
    default:
      return runCommand(hook, event, input, env, context, timeoutMs);
  }
}


/**
 * Runs the hooks of an event, all at the same time, and puts what they came to together.
 * `details` is added to the JSON the hooks receive (tool_name, tool_input, prompt …).
 */
export async function runHooks(config: HookConfig, event: HookEvent, details: Record<string, unknown>, context: HookContext): Promise<HookOutcome> {
  const outcome: HookOutcome = { blocked: false, reason: '', output: '', warnings: [] };
  const field = MATCH_FIELD[event];
  const matched = field ? details[field] : undefined;
  const subject = typeof matched === 'string' ? matched : undefined;
  const tool = TOOL_EVENTS.has(event) && typeof details.tool_name === 'string' ? details.tool_name : undefined;
  const hooks = (config[event] ?? []).filter(
    (hook) => hookMatches(hook.matcher, subject) && (!TOOL_EVENTS.has(event) || hookCondition(hook.if, tool, details.tool_input)) && !(hook.once && context.ran?.has(hook)),
  );
  if (!hooks.length) return outcome;

  const input = JSON.stringify({
    hook_event_name: event,
    session_id: context.sessionId,
    cwd: context.cwd,
    ...(context.transcriptPath ? { transcript_path: context.transcriptPath } : {}),
    ...(context.permissionMode ? { permission_mode: context.permissionMode } : {}),
    ...(context.effort ? { effort: { level: context.effort } } : {}),
    ...details,
  });
  const toolInput = isObject(details.tool_input) ? details.tool_input : {};
  // The project folder is known to the hook under the name Claude Code uses too, so that hooks written for it find it.
  const env: Record<string, string> = { BRAIN_EVENT: event, BRAIN_CWD: context.cwd, BRAIN_PROJECT_DIR: context.cwd, CLAUDE_PROJECT_DIR: context.cwd };
  if (tool) env.BRAIN_TOOL = tool;
  if (typeof toolInput.path === 'string') env.BRAIN_FILE = toolInput.path;
  if (context.effort) env.BRAIN_EFFORT = context.effort;

  const waited: Array<Promise<Verdict>> = [];
  debug('hooks', `${event}: ${hooks.map(describeHook).join(' | ')}`);
  for (const hook of hooks) {
    if (hook.once) context.ran?.add(hook);
    const running = runOne(hook, event, details, input, env, context);
    if (!hook.async) {
      waited.push(running);
      continue;
    }
    // Not waited for: it cannot decide anything any more, but what it has to say is passed on later.
    void running.then((verdict) => {
      const said = [verdict.context, verdict.blocked, verdict.notice].filter(Boolean).join('\n');
      if (said) context.later?.(`A hook of the user that ran in the background (${describeHook(hook)}) reported:\n${said.slice(0, MAX_CONTEXT_CHARS)}`);
    });
  }

  const contexts: string[] = [];
  const rank = { allow: 1, ask: 2, deny: 3 };
  for (const verdict of await Promise.all(waited)) {
    if (verdict.warning) outcome.warnings.push(verdict.warning);
    if (verdict.notice) (outcome.notices ??= []).push(verdict.notice);
    if (verdict.context) contexts.push(verdict.context);
    if (verdict.halt && !outcome.halt) outcome.halt = verdict.halt;
    if (verdict.blocked && !outcome.blocked) {
      outcome.blocked = true;
      outcome.reason = verdict.blocked.slice(0, 4000);
    }
    if (verdict.permission && (!outcome.permission || rank[verdict.permission] > rank[outcome.permission])) outcome.permission = verdict.permission;
    if (verdict.updatedInput !== undefined) outcome.updatedInput = verdict.updatedInput;
    if (verdict.updatedOutput !== undefined) outcome.updatedOutput = verdict.updatedOutput;
  }
  outcome.output = contexts.join('\n').slice(0, MAX_CONTEXT_CHARS);
  return outcome;
}
