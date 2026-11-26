import { isAbsolute, relative } from 'node:path';
import { DENIED, FORBIDDEN, PLAN_DENIED } from './approval.js';
import { showable, truncate } from './text.js';
import type { Todo } from './tools/index.js';
import { preview } from './layout.js';
import { GLYPH, pc, theme } from './theme.js';

/** How tool calls and their results appear in the transcript. */

const TOOL_TITLE: Record<string, string> = {
  read_file: 'Read',
  list_dir: 'List',
  glob: 'Find',
  grep: 'Search',
  write_file: 'Write',
  edit_file: 'Edit',
  shell: 'Run',
  shell_output: 'Output of',
  shell_stop: 'Stop',
  todo_write: 'Tasks',
  task_create: 'Add task',
  task_update: 'Update task',
  task_get: 'Look at task',
  task_list: 'Tasks',
  web_fetch: 'Fetch',
  web_search: 'Search the web for',
  view_image: 'Look at',
  task: 'Task',
  list_mcp_resources: 'List resources',
  read_mcp_resource: 'Read resource',
  skill: 'Skill',
  task_stop: 'Stop sub-agent',
};

/** Tools from MCP servers are named "mcp__server__tool". */
export function parseMcpName(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1]!, tool: match[2]! } : undefined;
}

/** Shows a path inside the working directory relative to it, as the user knows it. */
function shortPath(path: string, cwd = process.cwd()): string {
  if (!isAbsolute(path)) return path;
  const fromCwd = relative(cwd, path);
  if (!fromCwd) return '.';
  return fromCwd.startsWith('..') || isAbsolute(fromCwd) ? path : fromCwd.replace(/\\/g, '/');
}

/**
 * Shortens what a call is about to fit `room`, unless it held control characters: then all of it is
 * shown, so that no part of a command that hides something is cut away.
 */
function fit(text: string, room: number, odd: boolean): string {
  return odd ? text : truncate(text, room);
}

/** One line that says what a tool call does, e.g. "● Read src/cli.ts". */
export function describeCall(name: string, input: unknown, columns = process.stderr.columns || 80): string {
  const { title, detail, odd } = callLabel(name, input);
  const room = Math.max(20, columns - title.length - 4);
  return `${theme.tool(GLYPH.bullet)} ${pc.bold(title)} ${fit(detail, room, odd)}`.trimEnd();
}

/**
 * The same for a call made by a sub-agent: one dimmed line under the task. With `whose`
 * the line names the task it belongs to, for when several sub-agents work at once.
 * `depth` is the level of the sub-agent; the calls of a sub-agent's sub-agent stand further in.
 */
export function describeNestedCall(name: string, input: unknown, whose = '', depth = 1, columns = process.stderr.columns || 80): string {
  const { title, detail, odd } = callLabel(name, input);
  const owner = showable(whose);
  const margin = `  ${`${GLYPH.bar}   `.repeat(Math.max(0, depth - 1))}${GLYPH.bar} `;
  const line = `${owner ? `${owner}: ` : ''}${title} ${detail}`.trim();
  return pc.dim(`${margin}${fit(line, Math.max(20, columns - margin.length - 2), odd || owner !== whose)}`);
}

/** The arguments of a call as the model gave them: an object, or nothing usable. */
function argumentsOf(input: unknown): object {
  return typeof input === 'object' && input !== null ? input : {};
}

/**
 * The title and the detail of a call, e.g. "Run" and the command, as they can be shown: what the
 * model wrote with its control characters made visible. `odd` says that it held some.
 */
function callLabel(name: string, input: unknown): { title: string; detail: string; odd: boolean } {
  const args = argumentsOf(input);
  const field = (key: string): unknown => Reflect.get(args, key);
  const str = (key: string) => {
    const raw = field(key);
    const value = typeof raw === 'string' ? raw : undefined;
    return key === 'path' && value ? shortPath(value) : value;
  };
  const where = str('path') ? ` in ${str('path')}` : '';
  let title = TOOL_TITLE[name] ?? name;
  let detail: string;
  switch (name) {
    case 'read_file':
      detail = `${str('path') ?? ''}${typeof field('offset') === 'number' ? ` from line ${String(field('offset'))}` : ''}`;
      break;
    case 'list_dir':
      detail = str('path') ?? '.';
      break;
    case 'glob':
      detail = `${str('pattern') ?? ''}${where}`;
      break;
    case 'grep':
      detail = `"${str('pattern') ?? ''}"${where}${str('glob') ? ` (${str('glob')})` : ''}`;
      break;
    case 'write_file':
    case 'edit_file':
      detail = str('path') ?? '';
      break;
    case 'shell':
      if (field('background')) title = 'Run in background';
      detail = str('command') ?? '';
      break;
    case 'shell_output':
    case 'shell_stop':
      detail = str('id') ?? '';
      break;
    case 'todo_write':
    case 'task_list':
      detail = '';
      break;
    case 'task_create':
      detail = str('subject') ?? '';
      break;
    case 'task_update':
    case 'task_get':
      detail = `#${str('taskId') ?? '?'}${str('status') ? ` ${str('status')}` : ''}`;
      break;
    case 'web_fetch':
      detail = str('url') ?? '';
      break;
    case 'web_search':
      detail = `"${str('query') ?? ''}"`;
      break;
    case 'view_image':
      detail = str('path') ?? '';
      break;
    case 'task': {
      const type = str('type') ?? 'explore';
      const notes = [type === 'general' ? 'may change things' : type === 'explore' ? '' : type, field('background') ? 'in the background' : '', field('isolation') === 'worktree' ? 'in a worktree of its own' : ''];
      detail = `${str('description') ?? ''}${notes.some(Boolean) ? ` (${notes.filter(Boolean).join(', ')})` : ''}`;
      break;
    }
    case 'skill':
      detail = `${str('name') ?? ''}${str('arguments') ? ` ${str('arguments')}` : ''}`;
      break;
    case 'task_stop':
      detail = str('id') ?? '';
      break;
    case 'list_mcp_resources':
      detail = str('server') ? `of ${str('server')}` : '';
      break;
    case 'read_mcp_resource':
      detail = `${str('server') ?? ''}:${str('uri') ?? ''}`;
      break;
    default: {
      const mcp = parseMcpName(name);
      if (mcp) title = `${mcp.server} · ${mcp.tool}`;
      detail = Object.keys(args).length ? JSON.stringify(args) : '';
    }
  }
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const shown = oneLine(showable(detail));
  return { title: showable(title), detail: shown, odd: shown !== oneLine(detail) };
}

/** The text before its last line (trimmed), and the last line, e.g. the output of a command and its exit code. */
function splitLastLine(text: string): [body: string, last: string] {
  const at = text.lastIndexOf('\n');
  return [text.slice(0, Math.max(0, at)).trim(), text.slice(at + 1)];
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A short account of a tool result; the model gets the full output. The output comes from outside
 * brain (a command, a file, a server), so its control characters are shown, not obeyed.
 */
export function summarize(name: string, result: string): string {
  const output = showable(result);
  if (output === DENIED) return pc.yellow('Denied');
  if (output === PLAN_DENIED) return pc.yellow('Not done: plan mode is on');
  if (output.startsWith(FORBIDDEN)) return pc.yellow(`Forbidden by the rule ${/\(([^)]*)\)/.exec(output)?.[1] ?? ''}`.trimEnd());
  const lines = output.split('\n');
  const results = lines.filter((line) => !line.startsWith('…')).length;
  switch (name) {
    case 'read_file':
      return pc.dim(count(lines.filter((line) => /^\d+\t/.test(line)).length, 'line', 'lines'));
    case 'list_dir':
      return pc.dim(output.startsWith('(empty') ? 'empty' : count(lines.length, 'entry', 'entries'));
    case 'glob':
      return pc.dim(output.startsWith('No files') ? 'no files' : count(results, 'file', 'files'));
    case 'grep': {
      if (output.startsWith('No matches')) return pc.dim('no matches');
      const matches = lines.filter((line) => /:\d+:/.test(line)).length;
      return pc.dim(matches ? count(matches, 'match', 'matches') : count(results, 'file', 'files'));
    }
    case 'shell': {
      if (output.startsWith('Started in the background')) return pc.dim(output);
      const [body, status] = splitLastLine(output);
      const failed = !/^Exit code: 0$/.test(status);
      const shown = body && body !== '(no output)' ? pc.dim(preview(body, 5)) : '';
      return [shown, failed ? pc.red(status) : shown ? '' : pc.dim('done')].filter(Boolean).join('\n');
    }
    case 'shell_output': {
      const [body, status] = splitLastLine(output);
      return [pc.dim(preview(body || '(no new output)', 5)), pc.dim(status)].join('\n');
    }
    case 'web_fetch': {
      const [head = '', ...rest] = lines;
      const size = rest.join('\n').trim().length;
      return pc.dim(/\(status \d+\)$/.test(head) ? `${/status \d+/.exec(head)![0]}, ${count(size, 'character', 'characters')}` : preview(output, 2));
    }
    case 'web_search':
      return pc.dim(output === 'No results.' ? 'no results' : count(lines.filter((line) => /^\d+\. /.test(line)).length, 'result', 'results'));
    case 'view_image': {
      const size = /^The image .* \(([^)]+)\) is shown/.exec(output)?.[1];
      return pc.dim(size ? `shown to the model (${size})` : preview(output, 3));
    }
    default:
      return pc.dim(preview(output, 3));
  }
}

/** The task list as a checklist. The model wrote the tasks, so their control characters are shown, not obeyed. */
export function renderTodos(todos: Todo[]): string {
  return todos
    .map((todo) => {
      const content = showable(todo.content);
      if (todo.status === 'completed') return `  ${pc.green(GLYPH.done)} ${pc.dim(pc.strikethrough(content))}`;
      if (todo.status === 'in_progress') return `  ${theme.accent(GLYPH.doing)} ${pc.bold(content)}`;
      return `  ${pc.dim(GLYPH.todo)} ${content}`;
    })
    .join('\n');
}

/** Indents text under a call: "  └ 12 lines". */
export function underCall(text: string): string {
  const [first = '', ...rest] = text.split('\n');
  return [`  ${pc.dim(GLYPH.corner)} ${first}`, ...rest.map((line) => `    ${line}`)].join('\n');
}

/** What is printed below a call once it has returned: a summary, or with `full` (the setting "verbose") the whole output. */
export function renderResult(name: string, input: unknown, output: string, full = false): string {
  if (name === 'todo_write' && output.startsWith('Task list updated')) {
    const given: unknown = Reflect.get(argumentsOf(input), 'todos');
    const todos: Todo[] = Array.isArray(given) ? given : [];
    return todos.length ? renderTodos(todos) : underCall(pc.dim('empty'));
  }
  return underCall(full ? pc.dim(showable(output).trimEnd() || '(no output)') : summarize(name, output));
}

/** What is printed below a call that failed. The message may come from outside brain, e.g. a server: its control characters are shown. */
export function renderError(message: string): string {
  return underCall(pc.red(preview(showable(message), 3)));
}
