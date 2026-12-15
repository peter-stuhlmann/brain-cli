import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, configPath, loadConfig, resolveApiKey, resolveProfile, type ResolvedProfile } from './config.js';
import type { McpHub } from './mcp.js';
import { loadPolicy, policyPath, type Policy } from './policy.js';
import { localSettingsFile, projectSettingsFile, readSettingsFile } from './settings.js';
import { sessionsDir } from './session.js';
import { GLYPH, pc } from './ui.js';

/**
 * `brain doctor` and `/doctor`: checks what brain depends on and says plainly what is wrong and
 * how to fix it. Nothing is changed. `brain purge` removes what brain keeps about past sessions.
 */

export interface Check {
  name: string;
  state: 'ok' | 'warn' | 'fail' | 'info';
  detail: string;
}

/** Whether a program can be started, and its first line of output for `--version`; undefined when it cannot be started or fails. */
export function probeProgram(file: string, args: string[] = ['--version']): string | undefined {
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnSync(file, args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
  } catch {
    return undefined; // a name the system cannot even pass on, e.g. with a null character in it
  }
  if (result.error || result.status !== 0) return undefined;
  return (result.stdout || result.stderr).trim().replace(/\s*\n[\s\S]*$/, '') || 'found';
}

/** What the checks look at on the computer; replaced in tests. */
export interface DoctorSystem {
  platform: NodeJS.Platform;
  /** The version of Node.js, e.g. "22.19.0". */
  nodeVersion: string;
  env: NodeJS.ProcessEnv;
  /** Starts a program and gives its first line of output; see `probeProgram`. */
  probe: (file: string, args: string[]) => string | undefined;
  /** The administrator's settings; throws when they cannot be read. */
  policy: () => Policy | undefined;
  fileExists: (file: string) => boolean;
}

const realSystem = (): DoctorSystem => ({
  platform: process.platform,
  nodeVersion: process.versions.node,
  env: process.env,
  probe: probeProgram,
  policy: loadPolicy,
  fileExists: existsSync,
});

/** Asks the endpoint of a profile for its models, which costs nothing and shows whether it answers and takes the key. */
async function reachable(profile: ResolvedProfile, env: NodeJS.ProcessEnv): Promise<Check> {
  const name = 'Model provider';
  if (profile.provider !== 'openai-compatible' && profile.provider !== 'openai') return { name, state: 'info', detail: `${profile.provider}: not checked without sending a request that costs tokens` };
  const base = (profile.baseURL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  let key: string | undefined;
  try {
    key = resolveApiKey(profile.apiKey, env);
  } catch (err) {
    return { name, state: 'fail', detail: (err as Error).message };
  }
  try {
    const response = await fetch(`${base}/models`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...profile.headers }, signal: AbortSignal.timeout(8000) });
    if (response.status === 401 || response.status === 403) return { name, state: 'fail', detail: `${base} refuses the API key (status ${response.status})` };
    if (!response.ok) return { name, state: 'warn', detail: `${base}/models answered with status ${response.status}; the endpoint may still work for chats` };
    const ids = modelIds(await response.json().catch(() => undefined));
    if (ids.length && !ids.includes(profile.model)) return { name, state: 'warn', detail: `${base} answers, but does not list the model "${profile.model}" (it lists ${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ', …' : ''})` };
    return { name, state: 'ok', detail: `${base} answers${ids.length ? ` and offers ${profile.model}` : ''}` };
  } catch (err) {
    return { name, state: 'fail', detail: `${base} cannot be reached: ${(err as Error).message}` };
  }
}

/** The ids of the models in the answer of `/models`: `{ "data": [{ "id": "…" }] }`. */
export function modelIds(body: unknown): string[] {
  const data: unknown[] = body && typeof body === 'object' && 'data' in body && Array.isArray(body.data) ? body.data : [];
  return data.flatMap((entry) => (entry && typeof entry === 'object' && 'id' in entry && typeof entry.id === 'string' && entry.id ? [entry.id] : []));
}

/** The size of the files in a folder, and how many there are. */
function folderSize(dir: string): { bytes: number; files: number } {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { bytes: 0, files: 0 }; // no folder
  }
  let bytes = 0;
  let files = 0;
  for (const name of names) {
    try {
      const info = statSync(join(dir, name));
      if (info.isFile()) {
        bytes += info.size;
        files++;
      }
    } catch {
      // gone meanwhile, or a link to nothing
    }
  }
  return { bytes, files };
}

export interface DoctorInput {
  cwd: string;
  /** The profile in use, when a session runs; otherwise the default one is resolved. */
  profile?: ResolvedProfile;
  hub?: Pick<McpHub, 'statuses'>;
  /** Problems found while loading plugins, skills, sub-agents and the like. */
  problems?: string[];
  /** Language servers that are configured: name and command. */
  languageServers?: Array<{ name: string; command: string }>;
  /** What the checks look at; the real computer unless a test says otherwise. */
  system?: Partial<DoctorSystem>;
}

export async function runChecks(input: DoctorInput): Promise<Check[]> {
  const system: DoctorSystem = { ...realSystem(), ...input.system };
  const windows = system.platform === 'win32';
  const checks: Check[] = [];
  // 20.3 brought AbortSignal.any, which every request with a time limit uses.
  const recent = system.nodeVersion.localeCompare('20.3', 'en', { numeric: true }) >= 0;
  checks.push({ name: 'Node.js', state: recent ? 'ok' : 'fail', detail: `${system.nodeVersion}${recent ? '' : ' — brain needs 20.3 or newer'}` });

  let profile = input.profile;
  try {
    const config = loadConfig();
    const there = system.fileExists(configPath());
    checks.push({ name: 'Config', state: there ? 'ok' : 'warn', detail: there ? configPath() : `${configPath()} does not exist yet: run "brain config"` });
    profile ??= resolveProfile(config, {}, system.env);
    checks.push({ name: 'Profile', state: 'ok', detail: `${profile.name ? `${profile.name}: ` : ''}${profile.model} at ${profile.provider}` });
  } catch (err) {
    checks.push({ name: 'Config', state: 'fail', detail: firstLine(err) });
  }
  if (profile) checks.push(await reachable(profile, system.env));

  for (const file of [projectSettingsFile(input.cwd), localSettingsFile(input.cwd)]) {
    try {
      if (readSettingsFile(file)) checks.push({ name: 'Project settings', state: 'ok', detail: file });
    } catch (err) {
      checks.push({ name: 'Project settings', state: 'fail', detail: (err as Error).message });
    }
  }
  try {
    const policy = system.policy();
    checks.push({ name: 'Administrator settings', state: 'info', detail: policy ? `in force (${policyPath(system.platform, system.env)} or the device management)` : 'none' });
  } catch (err) {
    checks.push({ name: 'Administrator settings', state: 'fail', detail: (err as Error).message });
  }
  const keys = join(configDir(), 'keybindings.json');
  if (system.fileExists(keys)) {
    try {
      JSON.parse(readFileSync(keys, 'utf8'));
      checks.push({ name: 'Key bindings', state: 'ok', detail: keys });
    } catch (err) {
      checks.push({ name: 'Key bindings', state: 'fail', detail: `${keys}: ${(err as Error).message}` });
    }
  }

  checks.push(shellCheck(system, windows));
  const git = system.probe('git', ['--version']);
  checks.push({ name: 'Git', state: git ? 'ok' : 'warn', detail: git ?? 'not found: worktrees and the file completion that leaves out ignored files need it' });
  checks.push(sandboxCheck(system));
  const pdf = system.probe('pdftoppm', ['-v']);
  checks.push({ name: 'PDF pages as images', state: pdf ? 'ok' : 'info', detail: pdf ? 'pdftoppm found' : 'pdftoppm (poppler) is not installed: scanned PDF pages cannot be shown to the model, text is still read' });
  const editor = system.env.VISUAL || system.env.EDITOR;
  checks.push({ name: 'Editor', state: editor ? 'ok' : 'info', detail: editor || 'neither VISUAL nor EDITOR is set: Ctrl+G and /memory cannot open an editor' });
  for (const server of input.languageServers ?? []) {
    // A server that has no --version is looked for on the PATH.
    const found = system.probe(server.command, ['--version']) ?? system.probe(windows ? 'where' : 'which', [server.command]);
    checks.push({ name: `Language server ${server.name}`, state: found ? 'ok' : 'warn', detail: found ? server.command : `"${server.command}" is not found on the PATH` });
  }
  for (const status of input.hub?.statuses ?? []) {
    checks.push({ name: `MCP server ${status.name}`, state: status.state === 'connected' ? 'ok' : 'warn', detail: status.state === 'connected' ? `${status.tools.length} tools` : (status.error ?? 'not connected') });
  }
  for (const problem of input.problems ?? []) checks.push({ name: 'Problem', state: 'warn', detail: problem });
  const sessions = folderSize(sessionsDir());
  checks.push({ name: 'Saved conversations', state: 'info', detail: `${sessions.files} files, ${(sessions.bytes / 1_048_576).toFixed(1)} MB in ${sessionsDir()} ("brain purge" removes them)` });
  return checks;
}

/** The first line of what went wrong. */
const firstLine = (err: unknown) => (err as Error).message.replace(/\n[\s\S]*$/, '');

/** Whether the shell that runs the commands of the model can be started: PowerShell on Windows, sh elsewhere. */
function shellCheck(system: DoctorSystem, windows: boolean): Check {
  const shell = windows ? system.probe('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()']) : system.probe('sh', ['-c', 'echo ok']);
  const name = windows ? 'PowerShell' : 'sh';
  if (!shell) return { name: 'Shell', state: 'fail', detail: `${name} cannot be started: commands of the model will fail` };
  return { name: 'Shell', state: 'ok', detail: windows ? `PowerShell ${shell}` : 'sh' };
}

/** Whether `--sandbox` can be used here. */
function sandboxCheck(system: DoctorSystem): Check {
  if (system.platform === 'linux') {
    const bwrap = system.probe('bwrap', ['--version']);
    return { name: 'Sandbox', state: bwrap ? 'ok' : 'info', detail: bwrap ? `bubblewrap ${bwrap}` : 'bubblewrap is not installed: --sandbox is not available' };
  }
  if (system.platform === 'darwin') {
    const there = system.fileExists('/usr/bin/sandbox-exec');
    return { name: 'Sandbox', state: there ? 'ok' : 'info', detail: there ? 'sandbox-exec' : 'sandbox-exec is missing: --sandbox is not available' };
  }
  return { name: 'Sandbox', state: 'info', detail: 'Windows has none that brain can use: commands ask before they run' };
}

/** The checks as lines for the terminal. */
export function renderChecks(checks: Check[]): string {
  const mark = { ok: pc.green(GLYPH.done), warn: pc.yellow('!'), fail: pc.red('✖'), info: pc.dim(GLYPH.dot) };
  const pad = Math.max(...checks.map((check) => check.name.length));
  const failed = checks.filter((check) => check.state === 'fail').length;
  const warned = checks.filter((check) => check.state === 'warn').length;
  const summary = failed
    ? pc.red(`  ${failed} ${failed === 1 ? 'problem needs' : 'problems need'} fixing.`)
    : warned
      ? pc.yellow(`  Everything works; ${warned} ${warned === 1 ? 'thing is' : 'things are'} worth a look.`)
      : pc.green('  Everything looks fine.');
  return [...checks.map((check) => `  ${mark[check.state]} ${check.name.padEnd(pad)}  ${check.state === 'info' ? pc.dim(check.detail) : check.detail}`), '', summary].join('\n');
}

/** What `brain purge` removes: what brain keeps about past sessions. With `everything`, also the token counts and what the user agreed to. */
export function purgeTargets(everything: boolean): string[] {
  const dir = configDir();
  // Installed plugins and the config stay: they are settings, not traces of sessions.
  const targets = [sessionsDir(), join(dir, 'checkpoints'), join(dir, 'history.json')];
  if (everything) targets.push(join(dir, 'usage.json'), join(dir, 'trusted-mcp.json'), join(dir, 'trusted-hooks.json'), join(dir, 'trusted-imports.json'), join(dir, 'projects'));
  return targets.filter((target) => existsSync(target));
}

/** Removes the targets. Returns those that could not be removed, with the reason. */
export function purge(targets: string[]): string[] {
  const failed: string[] = [];
  for (const target of targets) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch (err) {
      failed.push(`${target}: ${(err as Error).message}`);
    }
  }
  return failed;
}
