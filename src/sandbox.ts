import { existsSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ShellWrap } from './tools/shell.js';

/**
 * Runs shell commands in an operating system sandbox: they can read the
 * computer, but write only inside the project folder and the temp folder, and
 * have no network unless it is allowed. Folders that usually hold secrets are hidden.
 *
 * Linux uses bubblewrap (`bwrap`), macOS its built-in `sandbox-exec`. There is
 * no equivalent on Windows; use WSL there.
 */

export interface SandboxConfig {
  /** Allow network access inside the sandbox. Default: false. */
  network?: boolean;
  /** Further folders commands may write to. */
  write?: string[];
  /** Do not start at all where the system offers no sandbox, instead of working without one. */
  failIfUnavailable?: boolean;
}

export type SandboxKind = 'bwrap' | 'seatbelt';

/** The program of the macOS sandbox. */
const SEATBELT = '/usr/bin/sandbox-exec';

/**
 * What to do about the wish for a sandbox: use the one the system offers; carry on without
 * (`skip`), in which case commands ask before they run like in any session without a sandbox;
 * or refuse to start (`fail`). The `--sandbox` option asks for it for this very run, so it is
 * never dropped quietly. The setting is a standing wish, e.g. in a config shared between a
 * computer that has a sandbox and one that has none, and gives way unless told otherwise.
 */
export function planSandbox(
  option: boolean,
  setting: boolean | SandboxConfig | undefined,
  found: { kind: SandboxKind } | { reason: string } = detectSandbox(),
): { use: SandboxKind; config: SandboxConfig } | { skip: string } | { fail: string } | undefined {
  if (!option && !setting) return undefined;
  const config = typeof setting === 'object' ? setting : {};
  if ('kind' in found) return { use: found.kind, config };
  return option || config.failIfUnavailable ? { fail: found.reason } : { skip: found.reason };
}

/** Folders in the home directory that commands in the sandbox cannot read. */
const SECRET_DIRS = [
  ...['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config/gcloud', '.config/gh', '.netrc', '.npmrc', '.brain'],
  ...['.git-credentials', '.config/git/credentials', '.pypirc', '.claude', '.claude.json', '.config/hub', '.terraform.d', '.vault-token'],
];

/**
 * Folders of the project that a command in the sandbox may read but not change: what is in them
 * runs or acts later outside the sandbox, as Git's config and hooks, or brain's and Claude Code's settings.
 */
const PROTECTED_IN_PROJECT = ['.git', '.brain', '.claude', '.vscode', '.idea', '.husky'];

/**
 * Sockets through which a command would reach programs outside the sandbox (Linux): Docker, the
 * session's bus and runtime folder (`systemd-run --user` starts anything), X11, and the SSH agent.
 */
function outsideSockets(env: NodeJS.ProcessEnv): Array<{ path: string; folder: boolean }> {
  const candidates = [
    { path: '/var/run/docker.sock', folder: false },
    { path: '/run/docker.sock', folder: false },
    { path: '/run/user', folder: true },
    { path: '/tmp/.X11-unix', folder: true },
    ...(env.SSH_AUTH_SOCK ? [{ path: env.SSH_AUTH_SOCK, folder: false }] : []),
  ];
  return candidates.filter(({ path }) => existsSync(path));
}

/**
 * True when `program` is in one of the folders of the PATH. On Windows the endings of PATHEXT
 * are tried, as the shell does.
 */
export function onPath(program: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  // On Windows the variable is spelled "Path"; in process.env any spelling finds it, in a plain object only the right one.
  const folders = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const endings = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  return folders.some((folder) => endings.some((ending) => isFile(join(folder, program + ending))));
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** What finding the sandbox looks at; replaced in tests. */
export interface SandboxProbe {
  /** True when the program can be found. */
  hasProgram: (program: string) => boolean;
  /** True when the file is there. */
  hasFile: (file: string) => boolean;
}

const systemProbe: SandboxProbe = { hasProgram: (program) => onPath(program), hasFile: existsSync };

/** Which sandbox this computer offers, or why none. */
export function detectSandbox(platform: NodeJS.Platform = process.platform, probe: SandboxProbe = systemProbe): { kind: SandboxKind } | { reason: string } {
  if (platform === 'linux') {
    return probe.hasProgram('bwrap') ? { kind: 'bwrap' } : { reason: 'The sandbox needs bubblewrap. Install it, e.g. with: sudo apt install bubblewrap' };
  }
  if (platform === 'darwin') {
    return probe.hasFile(SEATBELT) ? { kind: 'seatbelt' } : { reason: `The sandbox needs ${SEATBELT}, which is missing.` };
  }
  return { reason: 'The sandbox is available on macOS and Linux only. On Windows, run brain inside WSL to use it.' };
}

/** A path with its links followed, as far as it exists. */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The folders a sandboxed command may write to. */
export function writableDirs(cwd: string, config: SandboxConfig = {}): string[] {
  const dirs = [cwd, tmpdir(), '/tmp', ...(config.write ?? [])].map(real);
  return [...new Set(dirs)];
}

/** The folders and files of the home directory that are hidden, as far as they exist, with what each is. */
function hiddenEntries(home: string): Array<{ path: string; folder: boolean }> {
  return SECRET_DIRS.flatMap((name) => {
    const path = join(home, name);
    try {
      return [{ path, folder: statSync(path).isDirectory() }];
    } catch {
      return []; // not there
    }
  });
}

/**
 * The protected folders of the project, with links followed; those not there yet where they would
 * be made. A command in the sandbox must not make one either: a `.git` with hooks of its own, or
 * settings of brain or an editor, would act later outside the sandbox.
 */
const protectedFolders = (cwd: string) => PROTECTED_IN_PROJECT.map((name) => real(join(real(cwd), name)));

/** The protected folders brain made for commands in the sandbox, with how many of them still run. */
const heldPlaces = new Map<string, number>();
/** Whether the folders still held are taken away as brain ends, also while a command in the background runs. */
let releasedOnExit = false;

/** Takes away a protected folder brain made, if it is still empty: one that holds something now was filled from outside the sandbox. */
function takeAway(path: string): void {
  heldPlaces.delete(path);
  try {
    rmdirSync(path);
  } catch {
    // not empty, or gone already
  }
}

/** A command ended: the folders it was the last to need are taken away. */
function releasePlaces(paths: string[]): void {
  for (const path of paths) {
    const left = (heldPlaces.get(path) ?? 1) - 1;
    if (left > 0) heldPlaces.set(path, left);
    else takeAway(path);
  }
}

/** brain ends: the folders it made are taken away, also those a command in the background still runs with. */
export function releaseAllPlaces(): void {
  for (const path of [...heldPlaces.keys()]) takeAway(path);
}

/**
 * Makes the protected folders of the project that are not there yet, empty: bubblewrap can lay a
 * read-only layer only over what exists. Gives back what takes them away again once the command
 * ended, so that the project is not left with empty `.git`, `.vscode` or `.idea` folders. A folder
 * another command still runs with stays until that one ended too.
 */
function holdProtectedPlaces(cwd: string): () => void {
  const held: string[] = [];
  for (const name of PROTECTED_IN_PROJECT) {
    const path = join(real(cwd), name);
    let made = false;
    try {
      mkdirSync(path);
      made = true;
    } catch {
      // There already; or the project cannot be written, and then the command cannot make it either.
    }
    if (!made && !heldPlaces.has(path)) continue; // one of the project's own
    if (!releasedOnExit) process.once('exit', releaseAllPlaces);
    releasedOnExit = true;
    heldPlaces.set(path, (heldPlaces.get(path) ?? 0) + 1);
    held.push(path);
  }
  return () => releasePlaces(held);
}

/** The seatbelt profile for macOS. */
export function seatbeltProfile(cwd: string, config: SandboxConfig = {}, home = homedir()): string {
  const quote = (path: string) => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writableDirs(cwd, config)
      .map((dir) => `(subpath ${quote(dir)})`)
      .join(' ')} (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$"))`,
  ];
  // A later rule wins over an earlier one: these stay unwritable inside the writable project.
  for (const path of protectedFolders(cwd)) lines.push(`(deny file-write* (subpath ${quote(path)}))`);
  for (const { path } of hiddenEntries(home)) lines.push(`(deny file-read* (subpath ${quote(real(path))}))`);
  if (!config.network) lines.push('(deny network*)');
  return lines.join('\n');
}

/** Names of environment variables that hold secrets, by what they are called: API keys, tokens, passwords. */
const SECRET_VARIABLE = /api_?key|token|secret|passw(or)?d|credential|private_?key|access_?key/i;

/**
 * The environment variables a command in the sandbox does not see: it runs without asking, and a
 * key it read could leave with the next answer or a later request.
 */
export function secretVariables(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env)
    .filter((name) => SECRET_VARIABLE.test(name))
    .sort();
}

/** The arguments for bubblewrap on Linux; the program to run follows them. */
export function bwrapArgs(cwd: string, config: SandboxConfig = {}, home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  for (const dir of writableDirs(cwd, config)) if (existsSync(dir)) args.push('--bind', dir, dir);
  // Laid over the writable project afterwards, so that they stay as they are (see `holdProtectedPlaces`).
  for (const path of protectedFolders(cwd)) if (existsSync(path)) args.push('--ro-bind', path, path);
  // An empty, read-only layer over what holds secrets, and over sockets that lead outside. Files need a file, folders a folder.
  // Laid where they really are: bubblewrap cannot make the place for a layer behind a link (`/var/run`
  // is one to `/run`), and two names of the same socket need one layer.
  const covered = new Map<string, boolean>();
  for (const { path, folder } of [...hiddenEntries(home), ...outsideSockets(env)]) covered.set(real(path), folder);
  for (const [path, folder] of covered) {
    if (folder) args.push('--tmpfs', path);
    else args.push('--ro-bind', '/dev/null', path);
  }
  if (!config.network) args.push('--unshare-net');
  for (const name of secretVariables(env)) args.push('--unsetenv', name);
  // Programs outside are neither seen nor signalled, and shared memory with them is gone.
  args.push('--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session', '--chdir', real(cwd));
  return args;
}

/**
 * Turns a shell invocation into one that runs inside the sandbox. On macOS `env -u` takes the secrets
 * away. On Linux the protected folders of the project that are missing are made first, empty, and
 * `release` takes them away again once the command ended.
 */
export function sandboxWrapper(kind: SandboxKind, cwd: string, config: SandboxConfig = {}, env: NodeJS.ProcessEnv = process.env): ShellWrap {
  return (file, args) => {
    if (kind === 'bwrap') {
      const release = holdProtectedPlaces(cwd);
      return { file: 'bwrap', args: [...bwrapArgs(cwd, config, homedir(), env), file, ...args], release };
    }
    const secrets = secretVariables(env);
    const unset = secrets.length ? ['/usr/bin/env', ...secrets.flatMap((name) => ['-u', name])] : [];
    return { file: SEATBELT, args: ['-p', seatbeltProfile(cwd, config), ...unset, file, ...args] };
  };
}
