import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { arch, homedir, release, version } from 'node:os';
import { dirname, join } from 'node:path';
import { QUIET_GIT } from './git-config.js';
import { shellName } from './tools/shell.js';

/**
 * What the model is told about the computer it runs on.
 *
 * The snapshot is taken once per session and goes into the system prompt, which
 * therefore stays identical from message to message (servers and local models
 * can then reuse what they already processed). Only the clock changes all the
 * time; it travels with each user message instead, see `withContext`.
 */

/** How many names of the working directory are listed; the rest are counted. */
const MAX_LISTED_FILES = 40;

/** The local date and time in a form a model reads reliably, e.g. "Sunday, 2026-11-22 15:12 (Europe/Berlin, UTC+01:00)". */
export function describeNow(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const offset = -now.getTimezoneOffset();
  const utc = `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${weekday}, ${date} ${time} (${Intl.DateTimeFormat().resolvedOptions().timeZone}, ${utc})`;
}

export interface MessageContext {
  now?: Date;
  /** Plan mode: the model may only investigate and propose. */
  plan?: boolean;
  /** Things that happened outside the conversation, e.g. "the user undid your last changes". */
  notes?: string[];
}

/** Puts the facts that change between messages in front of what the user wrote. */
export function withContext(text: string, { now = new Date(), plan = false, notes = [] }: MessageContext = {}): string {
  const lines = [
    `Current local time: ${describeNow(now)}`,
    ...(plan ? ['Plan mode is on: do not change files or run commands. Investigate with the read-only tools and present a plan.'] : []),
    ...notes.map((note) => `Note: ${note}`),
  ];
  return `<context>\n${lines.join('\n')}\n</context>\n\n${text}`;
}

/** The inverse of `withContext`: what the user actually wrote. */
export function withoutContext(text: string): string {
  return text.replace(/^<context>\n[\s\S]*?\n<\/context>\n\n/, '');
}

/** Which computer the snapshot describes. The real one by default; tests describe others. */
export interface SystemFacts {
  platform?: NodeJS.Platform;
  /** Where a Linux distribution names itself. */
  osRelease?: string;
}

/** The operating system in a few words, e.g. "Ubuntu 24.04 LTS (kernel 6.8.0), x64". */
export function describeSystem({ platform = process.platform, osRelease = '/etc/os-release' }: SystemFacts = {}): string {
  if (platform === 'win32') return `${version()} (${release()}), ${arch()}`;
  if (platform === 'darwin') return `macOS (Darwin ${release()}), ${arch()}`;
  let name = 'Linux';
  try {
    const pretty = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(readFileSync(osRelease, 'utf8'));
    if (pretty) name = pretty[1]!;
  } catch {
    // not a distribution with os-release
  }
  return `${name} (kernel ${release()}), ${arch()}`;
}

function describeGit(cwd: string): string | undefined {
  try {
    const out = execFileSync('git', [...QUIET_GIT, 'status', '--porcelain=v1', '--branch'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const [head = '', ...changes] = out.trimEnd().split('\n');
    const branch = head
      .replace(/^## /, '')
      .replace(/^No commits yet on /, '')
      .replace(/\.\.\..*$/, '');
    const state = changes.length ? `${changes.length} uncommitted ${changes.length === 1 ? 'change' : 'changes'}` : 'no uncommitted changes';
    return `repository on branch ${branch}, ${state}`;
  } catch {
    return undefined; // not a repository, or git is not installed
  }
}

/** The names in the working directory. Skipped for the home directory and drive roots: those are not a project. */
function describeFiles(cwd: string): string | undefined {
  if (cwd === homedir() || dirname(cwd) === cwd) return undefined;
  try {
    const names = readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.name !== '.git')
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort();
    if (!names.length) return 'none, the directory is empty';
    const shown = names.slice(0, MAX_LISTED_FILES).join(', ');
    return names.length > MAX_LISTED_FILES ? `${shown}, … (${names.length - MAX_LISTED_FILES} more)` : shown;
  } catch {
    return undefined;
  }
}

function describePackage(cwd: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { name?: string; scripts?: Record<string, string> };
    const scripts = Object.keys(pkg.scripts ?? {});
    return `Node.js package${pkg.name ? ` "${pkg.name}"` : ''}${scripts.length ? `, npm scripts: ${scripts.join(', ')}` : ''}`;
  } catch {
    return undefined;
  }
}

/** Facts about the machine and the project, as label/value pairs. */
export function snapshotEnvironment(cwd: string, system: SystemFacts = {}): Array<[label: string, value: string]> {
  const facts: Array<[string, string | undefined]> = [
    ['Operating system', describeSystem(system)],
    ['Shell for commands', shellName(system.platform)],
    ['Working directory', cwd],
    ['Git', describeGit(cwd)],
    ['Project', describePackage(cwd)],
    ['Files in the working directory', describeFiles(cwd)],
  ];
  return facts.filter((fact): fact is [string, string] => Boolean(fact[1]));
}
