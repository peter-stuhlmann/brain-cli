import { ChildProcess, spawn } from 'node:child_process';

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

/**
 * Ends a program and waits until it has, at most `waitMs` milliseconds. On Windows the whole process
 * tree is ended: a server started through a wrapper such as npx would otherwise leave its real
 * process behind. Elsewhere the program is sent SIGTERM.
 */
export async function endProgram(program: ChildProcess, platform: NodeJS.Platform = process.platform, waitMs = EXIT_WAIT_MS): Promise<void> {
  if (!isRunning(program)) return;
  const exited = new Promise<void>((resolve) => program.once('exit', () => resolve()));
  if (platform === 'win32') spawn('taskkill', ['/pid', String(program.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', ignore);
  else program.kill();
  await withTimeout(exited, waitMs, 'The program did not end.').catch(ignore);
}
