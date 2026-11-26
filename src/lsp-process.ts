import { spawn, type SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { LspServerConfig } from './lsp-types.js';

/**
 * Starting and ending the process of a language server. On Windows a server installed with
 * npm is a batch file, which only cmd.exe can run, and which leaves the real server behind
 * when only cmd.exe is ended.
 */

/** What brain needs of a started process: a ChildProcess, or a stand-in for one. */
export interface ServerProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'error', listener: (error: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'close', listener: () => void): this;
}

/** Starts a program, as `child_process.spawn` does. */
export type Spawn = (command: string, args: string[], options: SpawnOptions) => ServerProcess;

/** Where processes are started: the system brain runs on, and the way to start a program there. */
export interface ProcessOptions {
  platform: NodeJS.Platform;
  spawn: Spawn;
}

export const systemProcesses: ProcessOptions = { platform: process.platform, spawn: (command, args, options) => spawn(command, args, options) };

/** The characters cmd.exe gives a meaning to. */
const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/g;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Looks a command up where Windows would and returns the batch file it stands for, if it is
 * one. A .com or .exe file is found by the system itself. A plain name is looked up on the PATH
 * only, not in the project first as cmd.exe would: a project could otherwise put a file of that
 * name there, and it would run as the language server.
 */
export function batchFile(command: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const searchPath = (env.PATH ?? env.Path ?? '').split(';').map((folder) => folder.replace(/"/g, '').trim()).filter(Boolean);
  const folders = /[\\/]/.test(command) ? [cwd] : searchPath;
  for (const folder of folders) {
    const path = resolve(cwd, folder, command);
    if (extname(command) && isFile(path)) return /\.(cmd|bat)$/i.test(path) ? path : undefined;
    if (isFile(`${path}.com`) || isFile(`${path}.exe`)) return undefined;
    for (const extension of ['.cmd', '.bat']) if (isFile(path + extension)) return path + extension;
  }
  return undefined;
}

/** The command line that runs a batch file through cmd.exe, quoted so that the arguments arrive unchanged. */
export function batchLine(file: string, args: string[]): string {
  // A launcher made by npm hands its arguments to cmd.exe a second time.
  const twice = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const quoted = args.map((arg) => {
    const escaped = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(CMD_SPECIAL, '^$1');
    return twice ? escaped.replace(CMD_SPECIAL, '^$1') : escaped;
  });
  return [file.replace(CMD_SPECIAL, '^$1'), ...quoted].join(' ');
}

/** Starts the program of a server in `cwd`, with its environment on top of brain's, its input and output as pipes. */
export function launchServer(config: LspServerConfig, cwd: string, system: ProcessOptions): ServerProcess {
  const { command, args = [] } = config;
  const env: NodeJS.ProcessEnv = { ...process.env, ...config.env };
  const batch = system.platform === 'win32' ? batchFile(command, cwd, env) : undefined;
  if (!batch) return system.spawn(command, args, { cwd, env, stdio: 'pipe', windowsHide: true });
  const shell = env.ComSpec || 'cmd.exe';
  return system.spawn(shell, ['/d', '/s', '/c', `"${batchLine(batch, args)}"`], { cwd, env, stdio: 'pipe', windowsHide: true, windowsVerbatimArguments: true });
}

/**
 * Ends a process at once. On Windows the whole tree goes, as a server started through a
 * wrapper such as a .cmd file would leave its real process behind. Resolves when the kill
 * has been carried out, which on Windows is when taskkill is done.
 */
export function killProcess(child: ServerProcess, system: ProcessOptions): Promise<void> {
  if (system.platform !== 'win32') {
    child.kill('SIGKILL');
    return Promise.resolve();
  }
  return new Promise((done) => {
    const instead = (): void => {
      child.kill();
      done();
    };
    try {
      system.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', instead).once('exit', () => done());
    } catch {
      instead();
    }
  });
}
