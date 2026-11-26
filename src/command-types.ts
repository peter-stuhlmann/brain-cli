import type { Agent } from './agent.js';
import type { RecorderSpec, VoiceInput } from './voice.js';
import type { Approver } from './approval.js';
import type { Scheduler } from './cron.js';
import type { McpHub } from './mcp.js';
import type { StandingInstructions } from './memory.js';
import type { PastedImage } from './mentions.js';
import type { Plugin } from './plugins.js';
import type { Settings } from './settings.js';
import type { Skill } from './skills.js';
import type { OutputStyle } from './styles.js';
import { pc, type Terminal } from './ui.js';

/** What the commands of the session work with. */
export interface ReplContext {
  agent: Agent;
  approver: Approver;
  term: Terminal;
  hub?: McpHub;
  /** The plugins in use, for `/plugins`. */
  plugins?: Plugin[];
  /** Puts the image in the clipboard into the input line, as "[Image #1]". With `announce` it says so when there is none. */
  pasteImage: (announce: boolean) => Promise<void>;
  /** The output styles there are. */
  styles?: OutputStyle[];
  /** Prompts on a schedule (/loop). */
  scheduler?: Scheduler;
  /** The instruction files and notes of the session (/memory). */
  standing?: StandingInstructions;
  /** The settings in force, for /config and /status. */
  settings?: Settings;
  /** Speech input at the input line (/voice); only in an interactive session. */
  voice?: VoiceInput;
  /** Finds the program that records from the microphone; `findRecorder` by default. */
  recorder?: () => RecorderSpec | undefined;
  /** What `/status` says about where settings come from. */
  settingSources?: string[];
  /** What the sandbox does, for /sandbox. */
  sandbox?: string;
  /** Reads skills or plugins again; returns what changed, in words. */
  reload?: { skills?: () => string; plugins?: () => string };
  /** Sets a new status line command. */
  setStatusLine?: (command: string | undefined) => void;
  /** Connects to the editor (/ide); returns what to show. */
  ide?: () => Promise<string>;
  /** Makes Shift+Enter work (/terminal-setup); returns what was done. */
  terminalSetup?: () => string[];
  /** Opens the key bindings file (/keybindings); returns its path. */
  keybindings?: () => Promise<string>;
  /** Problems found while loading, for /doctor. */
  problems?: string[];
  /** Language servers, for /doctor. */
  languageServers?: Array<{ name: string; command: string }>;
  /** The version of brain. */
  version?: string;
  /** Puts text into the clipboard (`copyToClipboard`); true when it got there. */
  copy: (text: string) => Promise<boolean>;
  /** The width of the screen; 80 columns when not given. */
  columns?: () => number;
  /** Whether answers go to a terminal, where a resumed conversation is recapped; that of stdout by default. */
  answersOnScreen?: boolean;
  /** The home folder, which "~" in a folder stands for; `os.homedir()` by default. */
  home?: string;
  /** Lists the project's files for the "@" completion again, with or without those Git ignores (the setting "respectGitignore"). */
  listProjectFiles?: (respectGitignore: boolean) => void;
}

/**
 * `send` is a message for the model that the command stands for, `images` what goes with it,
 * and `grant` what may happen without asking while the model works on it. `prefill` is put
 * into the input line, e.g. the message that was taken back by /rewind.
 */
export type CommandResult = { exit?: boolean; send?: string; images?: PastedImage[]; grant?: string[]; prefill?: string; skill?: Skill };

/** One command as it was typed, with what it works on. */
export interface CommandCall {
  context: ReplContext;
  /** Everything after the name of the command, trimmed. */
  arg: string;
  /** The same, as words. */
  words: string[];
  signal: AbortSignal;
  /** Writes a line of the answer, indented. */
  say: (text: string) => void;
}

/** What a command does. Nothing returned means it is done and nothing goes to the model. */
export type CommandHandler = (call: CommandCall) => Promise<CommandResult | void> | CommandResult | void;

/** The width of the screen the commands write to. */
export const screenWidth = (context: ReplContext): number => context.columns?.() ?? 80;

/**
 * Puts a command into the input line for the user to finish, e.g. "/rename " to type the name after.
 * The input line is open while a command runs, so a command asks no question of its own.
 */
export function finishTyping(say: CommandCall['say'], command: string, what: string): CommandResult {
  say(pc.dim(`Type ${what} after ${command} and press Enter.`));
  return { prefill: `${command} ` };
}