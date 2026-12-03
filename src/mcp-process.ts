import { ChildProcess, execFile, spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';

/**
 * The programs that MCP servers run as, and the time limits for waiting on servers:
 * a server that does not answer, or a program that does not end, must not hold brain up.
 */

/** How long a program may take to end once it was asked to, in milliseconds. */
export const EXIT_WAIT_MS = 3000;

/** For a promise whose failure does not matter: `.catch(ignore)`, or an error listener that only keeps the error from being thrown. */
export const ignore = (): undefined => undefined;

/** Rejects with `message` when `promise` has not settled within `ms` milliseconds. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * The program a stdio transport of the MCP client started. The transport keeps it in a private
 * field (`process`) that its type does not show, so it is read by name and checked to be one.
 * Anything else (a transport for an address, or one whose program is already gone) has none.
 */
export function startedProgram(transport: object): ChildProcess | undefined {
  const program: unknown = Reflect.get(transport, 'process');
  return program instanceof ChildProcess ? program : undefined;
}

/** True while a program that was started has not ended: it got a process id and neither exited nor was killed. */
export function isRunning(program: ChildProcess): boolean {
  return program.pid !== undefined && program.exitCode === null && program.signalCode === null;
}

/** The processes of the computer as `ps` lists them, one "pid parent" a line. Without `ps` the list is empty. */
export function processTable(): Promise<string> {
  // Where ps is missing or fails, what it printed (nothing, or part of the list) is all there is.
  return new Promise((done) => execFile('ps', ['-A', '-o', 'pid=,ppid='], { windowsHide: true }, (_error, stdout) => done(String(stdout))));
}

/** The processes that process `pid` started, and those that they started, read from a process table. */
export function descendantsIn(table: string, pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of table.split('\n')) {
    const [child = 0, parent = 0] = line.trim().split(/\s+/).map(Number);
    if (child > 0 && parent > 0) children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const tree = [pid];
  // The tree grows while it is walked, so that the children of children are reached, too.
  for (const parent of tree) tree.push(...(children.get(parent) ?? []));
  return tree.slice(1);
}

/** Whether a process is there: signal 0 is only checked, not sent. */
function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Sends a signal to a process that may have ended already. */
function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // gone already
  }
}

/**
 * Ends a program and what it started, and waits until it has ended. On Windows the whole process
 * tree is ended at once: a server started through a wrapper such as npx would otherwise leave its
 * real process behind. Elsewhere the program and what it started (as `table` lists it, read
 * before anything ends: a process whose parent has ended belongs to nobody) are sent SIGTERM.
 * What has not ended after `waitMs` milliseconds gets SIGKILL, which no program can ignore; for
 * the program brain then waits up to `waitMs` milliseconds once more.
 */
export async function endProgram(program: ChildProcess, platform: NodeJS.Platform = process.platform, waitMs = EXIT_WAIT_MS, table = processTable): Promise<void> {
  const { pid } = program;
  if (pid === undefined || !isRunning(program)) return;
  const exited = new Promise<void>((resolve) => program.once('exit', () => resolve()));
  const ended = () => withTimeout(exited, waitMs, 'The program did not end.').then(() => true, () => false);
  if (platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', ignore);
    await ended();
    return;
  }
  const started = descendantsIn(await table(), pid);
  const deadline = Date.now() + waitMs;
  program.kill('SIGTERM');
  for (const child of started) signal(child, 'SIGTERM');
  const done = await ended();
  // What the program started has as long as the program had.
  while (started.some(isAlive) && Date.now() < deadline) await pause(25);
  for (const child of started) signal(child, 'SIGKILL');
  if (done) return;
  program.kill('SIGKILL');
  await ended();
}
