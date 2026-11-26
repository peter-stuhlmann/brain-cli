import { MODES } from './approval.js';
import { EFFORTS, loadConfig } from './config.js';
import { SETTINGS } from './settings.js';
import { themeNames } from './theme.js';
import { PERIODS } from './usage.js';
import { VOICE_MODES } from './voice.js';
import { pc, theme } from './ui.js';

/**
 * The commands of the interactive session: lines that start with "/". Most of them are
 * the ones Claude Code has, with the same names and the same other names.
 */

interface CommandSpec<Name extends string = string> {
  name: Name;
  args?: string;
  description: string;
  /** Values the argument can take, offered while typing. */
  options?: () => string[];
}

const onOff = () => ['on', 'off'];

/** The colours the input line can have (/color). */
export const PROMPT_COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan'];

const COMMAND_LIST = [
  { name: 'help', description: 'show this help' },
  { name: 'add-dir', args: '<folder>', description: 'let another folder count as part of the project' },
  { name: 'agents', args: '[new <name>]', description: 'show the sub-agents, or write a new one' },
  { name: 'audit', description: 'what this session did: tool calls, approvals, file changes' },
  { name: 'branch', args: '[name]', description: 'go on in a copy of this conversation; the original stays as it is' },
  { name: 'btw', args: '<question>', description: 'ask something on the side; it does not become part of the conversation' },
  { name: 'cd', args: '<folder>', description: 'move the session to another folder' },
  { name: 'clear', description: 'start a new conversation (the old one stays saved)' },
  { name: 'color', args: '[name]', description: 'the colour of the input line', options: () => [...PROMPT_COLORS, 'default'] },
  { name: 'compact', args: '[focus]', description: 'summarize the conversation to free up context' },
  { name: 'config', args: '[setting [value]]', description: 'show the settings, or change one', options: () => SETTINGS.map((setting) => setting.key) },
  { name: 'context', description: 'what the model is told about this computer, and how full its context is' },
  { name: 'copy', args: '[n]', description: 'copy the last answer (or the n-th last) to the clipboard' },
  { name: 'diff', description: 'show what was changed: uncommitted changes, or the files changed in this session' },
  { name: 'doctor', description: 'check that everything brain needs works' },
  { name: 'effort', args: '[level]', description: 'how hard the model is asked to think', options: () => [...EFFORTS, 'auto'] },
  { name: 'exit', description: 'quit (also Ctrl+D twice)' },
  { name: 'export', args: '[file]', description: 'save the conversation as text, or copy it' },
  { name: 'goal', args: '[condition|clear]', description: 'let the model work until a condition is met' },
  { name: 'hooks', description: 'show the hooks that run in this session' },
  { name: 'ide', description: 'connect to the editor this session runs next to' },
  { name: 'init', description: 'let the model write an AGENTS.md for this project' },
  { name: 'keybindings', description: 'open the file of your key bindings' },
  { name: 'loop', args: '[interval] <prompt>', description: 'send a prompt again and again: every 5m, 1h …, or as the model sees fit' },
  { name: 'mcp', args: '[server | reconnect|enable|disable <server>]', description: 'show MCP servers with their tools, resources and prompts, or manage one' },
  { name: 'memory', description: 'show and edit the instruction files and the notes of the model' },
  { name: 'mode', args: '[ask|edits|plan]', description: 'what may happen without asking (also Shift+Tab)', options: () => [...MODES] },
  { name: 'model', args: '[name]', description: 'choose the model' },
  { name: 'output-style', args: '[name]', description: 'how answers are written' },
  { name: 'paste', description: 'put the image in the clipboard into your message (also Ctrl+V, on Windows Alt+V)' },
  { name: 'permissions', args: '[allow|ask|deny <rule>]', description: 'show the rules for what may happen without asking, or add one' },
  { name: 'plan', args: '[task]', description: 'switch to plan mode, and hand the model a task to plan' },
  { name: 'plugins', description: 'show the plugins in use and what they bring along' },
  { name: 'pr-comments', args: '[number]', description: 'let the model fetch and go through the comments of a pull request' },
  { name: 'profile', args: '[name]', description: 'list profiles or switch to one', options: () => Object.keys(loadConfig().profiles) },
  { name: 'recap', description: 'a short summary of where the conversation stands' },
  { name: 'reload-plugins', description: 'read the plugins again' },
  { name: 'reload-skills', description: 'read the skills again' },
  { name: 'rename', args: '<name>', description: 'name this conversation, to resume it by name' },
  { name: 'resume', description: 'continue an earlier conversation from this folder' },
  { name: 'review', args: '[pull request]', description: 'let the model review a change' },
  { name: 'rewind', description: 'go back to the state before one of your messages: the code, the conversation or both (also Esc Esc)' },
  { name: 'sandbox', description: 'whether commands run in a sandbox' },
  { name: 'security-review', description: 'let the model look at the pending changes for security problems' },
  { name: 'simplify', description: 'let the model clean up the code it changed' },
  { name: 'skills', description: 'show the skills: prepared instructions that you run as commands or the model loads' },
  { name: 'status', description: 'version, model, session and settings in force' },
  { name: 'statusline', args: '[command]', description: 'set the command whose output is shown under the input' },
  { name: 'stop', description: 'stop everything that runs in the background' },
  { name: 'subtask', args: '<task>', description: 'hand a task to a sub-agent in the background' },
  { name: 'tasks', args: '[stop <id>]', description: 'show what runs in the background (sub-agents and commands), or stop one of them' },
  { name: 'terminal-setup', description: 'make Shift+Enter start a new line in this terminal' },
  { name: 'theme', args: '[name]', description: 'the colours', options: () => themeNames() },
  { name: 'todos', description: "show the model's task list (also Ctrl+T)" },
  { name: 'tools', args: 'on|off', description: 'enable or disable tools (plain chat when off)', options: onOff },
  { name: 'usage', args: '[today|week|month|all]', description: 'tokens used and what they cost: this session, today, this week, this month, in all', options: () => [...PERIODS] },
  { name: 'vim', description: 'switch vim keys in the input line on or off' },
  { name: 'voice', args: '[hold|tap|off]', description: 'speech input: hold Space (or tap it) on an empty line and talk', options: () => [...VOICE_MODES, 'off'] },
  { name: 'yes', args: 'on|off', description: 'allow everything without asking', options: onOff },
] as const satisfies readonly CommandSpec[];

/** The name of one of the commands. */
export type CommandName = (typeof COMMAND_LIST)[number]['name'];

export type Command = CommandSpec<CommandName>;

export const COMMANDS: readonly Command[] = COMMAND_LIST;

/** Other names commands are known by; most of them are the ones Claude Code uses. */
export const ALIASES: Record<string, CommandName> = {
  quit: 'exit',
  reset: 'clear',
  new: 'clear',
  jobs: 'tasks',
  bashes: 'tasks',
  plugin: 'plugins',
  cost: 'usage',
  stats: 'usage',
  continue: 'resume',
  settings: 'config',
  'allowed-tools': 'permissions',
  checkup: 'doctor',
  checkpoint: 'rewind',
  undo: 'rewind',
  fork: 'branch',
  styles: 'output-style',
  'pr_comments': 'pr-comments',
  'bug-review': 'review',
};

/** The command of exactly that name, if there is one. */
export const exactCommand = (name: string): Command | undefined => COMMANDS.find((command) => command.name === (ALIASES[name] ?? name));

/** Finds the command a typed name stands for; a unique beginning is enough. A text says why there is none. */
export function resolveCommand(name: string): Command | string {
  const exact = exactCommand(name);
  if (exact) return exact;
  const matches = name ? COMMANDS.filter((command) => command.name.startsWith(name)) : [];
  const [only, ...more] = matches;
  if (only && !more.length) return only;
  if (only) return `/${name} could mean ${matches.map((command) => `/${command.name}`).join(', ')}.`;
  return `Unknown command /${name}. Type /help.`;
}

/** The text of /help: the commands and the keys. */
export function help(): string {
  const usage = (command: Command) => `/${command.name}${command.args ? ` ${command.args}` : ''}`;
  const pad = Math.min(34, Math.max(...COMMANDS.map((command) => usage(command).length)));
  return [
    pc.bold('Commands'),
    ...COMMANDS.map((command) => `  ${theme.accent(usage(command).padEnd(pad))}  ${pc.dim(command.description)}`),
    '',
    pc.bold('Keys'),
    pc.dim('  Tab completes commands and @files · Shift+Tab switches the mode · ↑ recalls earlier input · Ctrl+R searches it'),
    pc.dim('  Esc stops a running answer · Esc Esc goes back to an earlier message · Ctrl+C clears the line, twice exits'),
    pc.dim('  Shift+Enter, Ctrl+J or \\ at the end of a line: a new line · Ctrl+G edits the message in your editor'),
    pc.dim('  Ctrl+B moves a running command or sub-agent to the background · Ctrl+X Ctrl+K stops the sub-agents there'),
    pc.dim('  Ctrl+T shows the task list · Ctrl+O the whole transcript · Ctrl+L redraws · Ctrl+S puts the message aside'),
    pc.dim('  Alt+P chooses the model · Alt+T switches extended thinking · ? on an empty line shows this help'),
    pc.dim('  ! at the start runs a command yourself; its output goes to the model'),
    pc.dim('  @path attaches a file, folder or image · @server:uri a resource of an MCP server'),
    pc.dim('  Ctrl+V pastes an image from the clipboard (Alt+V where the terminal uses Ctrl+V itself, as on Windows)'),
    pc.dim('  /name runs a skill of that name · /mcp__server__prompt runs a prompt of an MCP server'),
    pc.dim('  You can type while the model works: the message reaches it after its current step (↑ takes it back)'),
  ].join('\n');
}
