import { homedir } from 'node:os';
import { loadPolicy, type Policy } from './policy.js';
import { detectSandbox, type SandboxKind } from './sandbox.js';
import { findRecorder, type RecorderSpec } from './voice.js';
import { columnsOf, resolveIO, type ResolvedIO, type TerminalIO } from './terminal-io.js';

/**
 * What the program works on besides the terminal: the folder it was started in, the process
 * it runs in, the home folder and the administrator's settings. The program passes nothing and
 * gets the real ones; a test passes its own and runs `main` in its own process.
 */
export interface MainIO extends Partial<TerminalIO> {
  /** The folder brain was started in. Default `process.cwd()`. */
  cwd?: string;
  /** Moves the process into another folder (the worktree of the session). Default `process.chdir`. */
  chdir?: (dir: string) => void;
  /** The home folder, which the banner shows as "~". Default `os.homedir()`. */
  home?: string;
  /** Reads the administrator's settings. Default `loadPolicy()`. */
  loadPolicy?: () => Policy | undefined;
  /** The sandbox this system offers for commands, or why there is none. Default `detectSandbox(platform)`. */
  findSandbox?: () => SandboxFound;
  /** How long a one-shot run waits for sub-agents that work in the background. Default ten minutes. */
  backgroundWaitMs?: number;
  /** The way to record from the microphone, for the chat window of the editor. Default `findRecorder(platform)`. */
  findRecorder?: () => RecorderSpec | undefined;
}

/** How long a one-shot run waits for sub-agents that work in the background, by default. */
const BACKGROUND_WAIT_MS = 10 * 60_000;

/** A sandbox that was found, or why none was. */
export type SandboxFound = { kind: SandboxKind } | { reason: string };

/** A `MainIO` with every default filled in. The environment is the one the Terminal uses too. */
export interface AppIO extends ResolvedIO {
  cwd: string;
  chdir: (dir: string) => void;
  home: string;
  loadPolicy: () => Policy | undefined;
  findSandbox: () => SandboxFound;
  backgroundWaitMs: number;
  findRecorder: () => RecorderSpec | undefined;
  /** The width of the screen of the session. */
  columns: () => number;
}

export function resolveMainIO(io: MainIO = {}): AppIO {
  const resolved = resolveIO({ ...io, stdin: io.stdin ?? process.stdin, stdout: io.stdout ?? process.stdout, stderr: io.stderr ?? process.stderr });
  return {
    ...resolved,
    cwd: io.cwd ?? process.cwd(),
    chdir: io.chdir ?? ((dir) => process.chdir(dir)),
    home: io.home ?? homedir(),
    loadPolicy: io.loadPolicy ?? (() => loadPolicy()),
    findSandbox: io.findSandbox ?? (() => detectSandbox(resolved.platform)),
    backgroundWaitMs: io.backgroundWaitMs ?? BACKGROUND_WAIT_MS,
    findRecorder: io.findRecorder ?? (() => findRecorder(resolved.platform)),
    columns: () => columnsOf(resolved.stderr),
  };
}

