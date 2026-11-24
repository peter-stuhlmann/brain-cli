import { join } from 'node:path';
import { configDir } from './config.js';
import { runEditor } from './external-editor.js';

/**
 * What the Terminal class works on: the keyboard, the two output streams, the environment and the
 * few things it asks of the process. A program passes nothing and gets the real ones; a test passes
 * streams of its own and watches what is written to them.
 */

/** The keyboard: a terminal, which is read in raw mode, or a pipe when there is no terminal. */
export interface KeyboardStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
  /** Called only while `isTTY` is true, as only a terminal has it. */
  setRawMode(on: boolean): unknown;
}

/** Where output goes: a terminal (which knows its size and says when it changes), a pipe or a file. */
export interface ScreenStream extends NodeJS.WritableStream {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

/** The events of the process the Terminal listens to. */
export type ProcessEvent = 'exit' | 'SIGCONT' | 'SIGINT';

/** Where those events are heard; `process` itself by default. */
export interface ProcessEvents {
  on(event: ProcessEvent, listener: () => void): unknown;
  off(event: ProcessEvent, listener: () => void): unknown;
}

export interface TerminalIO {
  stdin: KeyboardStream;
  /** The answer of the model; a file or pipe when the output is redirected. */
  stdout: ScreenStream;
  /** Everything else: the input area, menus, tool calls, the spinner. */
  stderr: ScreenStream;
  /** Default `process.env`: TERM_PROGRAM, KITTY_WINDOW_ID, TMUX, VISUAL, … */
  env?: NodeJS.ProcessEnv;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default `process`: SIGCONT after Ctrl+Z, SIGINT while the editor has the terminal, and the end of the program. */
  events?: ProcessEvents;
  /** Stops the program the way the shell's job control expects it (Ctrl+Z). Default: SIGTSTP to this process. */
  suspend?: () => void;
  /** Runs the user's editor on a file with the terminal as its own; resolves with true when it ended without an error. */
  runEditor?: (command: string, file: string) => Promise<boolean>;
  /** The keybindings file to read. Default: keybindings.json in the configuration folder, as it is when it is read. */
  keybindingsFile?: () => string;
}

/** A `TerminalIO` with every default filled in. */
export type ResolvedIO = Required<TerminalIO>;

/** Fills in what `io` leaves out with the real terminal, environment and process. */
export function resolveIO(io: TerminalIO | undefined): ResolvedIO {
  const env = io?.env ?? process.env;
  const platform = io?.platform ?? process.platform;
  return {
    stdin: io?.stdin ?? process.stdin,
    stdout: io?.stdout ?? process.stdout,
    stderr: io?.stderr ?? process.stderr,
    env,
    platform,
    events: io?.events ?? process,
    suspend: io?.suspend ?? (() => process.kill(process.pid, 'SIGTSTP')),
    runEditor: io?.runEditor ?? ((command, file) => runEditor(command, file, platform)),
    keybindingsFile: io?.keybindingsFile ?? (() => join(configDir(), 'keybindings.json')),
  };
}

/** The width of a screen; 80 when it does not say. */
export const columnsOf = (screen: ScreenStream): number => screen.columns || 80;
/** The height of a screen; 24 when it does not say. */
export const rowsOf = (screen: ScreenStream): number => screen.rows || 24;
