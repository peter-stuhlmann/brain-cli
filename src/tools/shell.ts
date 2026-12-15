import { spawn, type ChildProcess } from 'node:child_process';

export const IS_WINDOWS = process.platform === 'win32';

/** The shell that runs the commands of the model: PowerShell on Windows, sh everywhere else. */
export function shellName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'PowerShell' : 'sh';
}

export const SHELL_NAME = shellName();

/** What is kept of a command's output; the rest is dropped so that one command cannot fill the memory. */
const MAX_OUTPUT_CHARS = 200_000;
/** What a command in the background keeps once it has printed more than `MAX_OUTPUT_CHARS` that nobody read. */
const KEPT_WHEN_DROPPING = 150_000;
/**
 * How long the output of a stopped command may stay open once its shell has ended. What still
 * holds it then was left over by the stop: it is ended where it can be found, and its output is
 * no longer waited for.
 */
export const STOP_GRACE_MS = 1000;

export interface ShellResult {
  code: number | null;
  /** stdout and stderr in the order they arrived. */
  output: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The command was let go of before it ended; it keeps running. */
  letGo?: boolean;
}

/**
 * Turns the program and arguments of a command into others, e.g. to run it inside a sandbox.
 * `release` takes down what was set up for it, once the command ended or could not start.
 */
export type ShellWrap = (file: string, args: string[]) => { file: string; args: string[]; release?: () => void };

export interface ShellOptions {
  /** Text passed to the command on its standard input. */
  input?: string;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** Wraps the shell invocation, e.g. to run it inside a sandbox. */
  wrap?: ShellWrap;
  /** Start this program with these arguments instead of handing the command to the shell. */
  direct?: { file: string; args: string[] };
  /**
   * Called once the command runs, with a way to let go of it: `letGo` ends the waiting at
   * once and hands over the process, which keeps running, with what it has printed so far.
   * It returns undefined when the command has ended already.
   */
  onStart?: (handle: { letGo: () => { child: ChildProcess; output: string } | undefined }) => void;
}

/** The program and arguments that run `command` in PowerShell (Windows) or sh (macOS/Linux). */
export function shellInvocation(command: string, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // UTF-8 output, and pass on the exit code of the last native program.
        `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\n${command}\nif ($LASTEXITCODE) { exit $LASTEXITCODE }`,
      ],
    };
  }
  return { file: 'sh', args: ['-c', command] };
}

/** Starts a command with stdout and stderr as pipes. */
export function startShell(command: string, cwd: string, options: ShellOptions = {}): ChildProcess {
  const plain = options.direct ?? shellInvocation(command);
  const { file, args, release }: ReturnType<ShellWrap> = options.wrap ? options.wrap(plain.file, plain.args) : plain;
  const child = spawn(file, args, {
    cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    windowsHide: true,
    // Its own process group on POSIX, so the whole tree can be stopped at once.
    detached: !IS_WINDOWS,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  // "close" comes once, also after a start that failed.
  if (release) child.once('close', release);
  return child;
}

/** Stops a process group on POSIX: the negative id names the group. */
const killGroup = (pid: number) => process.kill(-pid, 'SIGKILL');

/** Has taskkill stop a process and everything it started (Windows). A taskkill that cannot be started changes nothing. */
export function killWindowsTree(pid: number): void {
  spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).once('error', () => undefined);
}

/**
 * Stops a process started with `startShell`, including everything it started itself: `stop`
 * does it, by default with taskkill on Windows and by its process group elsewhere. The group is
 * signalled also once the shell itself has ended: what it started may live on in it, and the id
 * stays the group's while it has members. On Windows the id of an ended process may be another's.
 */
export function killTree(child: ChildProcess, platform: NodeJS.Platform = process.platform, stop: (pid: number) => void = platform === 'win32' ? killWindowsTree : killGroup): void {
  if (child.pid === undefined || (platform === 'win32' && child.exitCode !== null)) return;
  try {
    stop(child.pid);
  } catch {
    // already gone
  }
}

/** Runs a PowerShell script in the background; one that cannot be started changes nothing. */
function runPowerShell(script: string): void {
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' }).once('error', () => undefined);
}

/**
 * Ends what a command left running after its shell ended at `endedAt`. Elsewhere that is in the
 * shell's process group, which `killTree` signals. On Windows a child the shell started as it was
 * stopped can escape taskkill, which ends the tree as it found it: the leftovers are the children of
 * the shell that came before its end (a later one is another's, whose parent was given the shell's
 * id again), each ended with its own tree.
 */
export function killLeftovers(child: ChildProcess, endedAt: number, platform: NodeJS.Platform = process.platform, run: (script: string) => void = runPowerShell): void {
  if (platform !== 'win32' || child.pid === undefined) return;
  const ended = `[DateTimeOffset]::FromUnixTimeMilliseconds(${endedAt}).LocalDateTime`;
  run(`Get-CimInstance Win32_Process -Filter "ParentProcessId=${child.pid}" | Where-Object { $_.CreationDate -le ${ended} } | ForEach-Object { taskkill /pid $_.ProcessId /T /F }`);
}

/** For a command that does not read its input: writing to it then fails, which does not matter. */
const ignoreClosedInput = () => undefined;

/** Runs a command to its end and collects what it prints. */
export function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, options: ShellOptions = {}): Promise<ShellResult> {
  const result: ShellResult = { code: null, output: '', stdout: '', stderr: '', timedOut: false };
  // Stopped before it started: it is not started at all. Ended right after its start, what the shell
  // started meanwhile could escape the stop (taskkill ends the tree as it finds it) and act later.
  if (signal?.aborted) return Promise.resolve(result);
  return new Promise((resolve) => {
    const child = startShell(command, cwd, options);
    let done = false;
    const collect = (key: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (result.output.length >= MAX_OUTPUT_CHARS) return;
      const text = chunk.toString('utf8');
      result.output += text;
      result[key] += text;
    };
    child.stdout?.on('data', collect('stdout'));
    child.stderr?.on('data', collect('stderr'));
    if (options.input !== undefined) {
      child.stdin?.on('error', ignoreClosedInput);
      child.stdin?.end(options.input);
    }

    // A stop ends the tree. Once the shell has ended as well, what still holds its output is
    // waited for a moment only: then it is ended where it can be found, and let go of.
    let stopped = false;
    let endedAt: number | undefined;
    let grace: NodeJS.Timeout | undefined;
    const waitForOutput = () => {
      const at = endedAt;
      if (!stopped || at === undefined || grace) return;
      grace = setTimeout(() => {
        killLeftovers(child, at);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, STOP_GRACE_MS);
    };
    const kill = () => {
      stopped = true;
      killTree(child);
      waitForOutput();
    };
    const exited = () => {
      endedAt = Date.now();
      waitForOutput();
    };
    child.on('exit', exited);
    const timer = setTimeout(() => {
      result.timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });

    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Nobody waits any more: a command let go of keeps its output, also once its shell ends.
      clearTimeout(grace);
      child.off('exit', exited);
      signal?.removeEventListener('abort', kill);
      result.code = code;
      resolve(result);
    };
    child.on('error', (err) => {
      result.output += `Failed to start: ${err.message}`;
      result.stderr += `Failed to start: ${err.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));
    options.onStart?.({
      letGo: () => {
        if (done) return undefined;
        // From here on nobody waits for it: neither the time limit nor a stop of the turn ends it.
        result.letGo = true;
        finish(null);
        return { child, output: result.output };
      },
    });
  });
}

interface BackgroundTask {
  command: string;
  child: ChildProcess;
  /** Output that has not been handed out yet. */
  unread: string;
  /** Exit code once the process has ended; undefined while it runs. */
  exit?: number | null;
  started: number;
}

/**
 * Long-running commands such as a dev server or a file watcher. They keep running
 * while the conversation goes on, and are stopped when brain exits.
 */
export class BackgroundShells {
  /** Everything that has to be stopped when brain exits; one listener serves all of them. */
  private static all = new Set<BackgroundShells>();
  private tasks = new Map<string, BackgroundTask>();
  private count = 0;

  /** Stops the commands of every instance; runs when brain exits. */
  static stopEverything(): void {
    for (const shells of BackgroundShells.all) shells.stopAll();
  }

  constructor() {
    if (!BackgroundShells.all.size) process.once('exit', BackgroundShells.stopEverything);
    BackgroundShells.all.add(this);
  }

  start(command: string, cwd: string, options: ShellOptions = {}): string {
    return this.adopt(startShell(command, cwd, options), command);
  }

  /** Takes over a command that is running already, with what it has printed so far. */
  adopt(child: ChildProcess, command: string, output = ''): string {
    const id = `bg${++this.count}`;
    const task: BackgroundTask = { command, child, unread: output, started: Date.now() };
    const collect = (chunk: Buffer) => {
      task.unread += chunk.toString('utf8');
      if (task.unread.length > MAX_OUTPUT_CHARS) task.unread = `… [older output dropped]\n${task.unread.slice(-KEPT_WHEN_DROPPING)}`;
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (err) => {
      task.unread += `Failed to start: ${err.message}\n`;
      task.exit = null;
    });
    // A command that could not start has ended already, with no exit code of its own.
    child.on('close', (code) => {
      if (task.exit === undefined) task.exit = code;
    });
    this.tasks.set(id, task);
    return id;
  }

  /** New output since the last call, plus whether the command still runs. Undefined for an unknown id. */
  read(id: string): { output: string; status: string } | undefined {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    const output = task.unread;
    task.unread = '';
    const status = task.exit === undefined ? 'still running' : `exited with code ${task.exit ?? 'unknown'}`;
    return { output, status };
  }

  stop(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    killTree(task.child);
    return true;
  }

  /** The commands that are still running. */
  running(): Array<{ id: string; command: string; seconds: number }> {
    return [...this.tasks]
      .filter(([, task]) => task.exit === undefined)
      .map(([id, task]) => ({ id, command: task.command, seconds: Math.round((Date.now() - task.started) / 1000) }));
  }

  stopAll(): void {
    for (const task of this.tasks.values()) killTree(task.child);
  }
}
