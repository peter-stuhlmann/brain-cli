import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { permissionRule } from './compat.js';
import type { Config, McpServer } from './config.js';
import { overlay, type Settings } from './settings.js';

/** Lays one set of settings over another: lists add up, objects are merged key by key, anything else is replaced. */
export { overlay };

/**
 * Settings an administrator makes for everybody on a computer. They win over everything
 * the user or a project sets, and the user cannot switch them off. They come from the
 * first of these places that holds any:
 *
 *  1. what the device management of the operating system hands out: on Windows the value
 *     "Settings" (JSON text) of the registry key HKLM\SOFTWARE\Policies\brain, on macOS the
 *     managed preferences of the domain "com.brain-cli.brain";
 *  2. a file that only an administrator can write, plus the files of the folder
 *     "managed-settings.d" next to it, which are laid over it in the order of their names:
 *
 *         Windows   C:\Program Files\brain\managed-settings.json
 *         macOS     /Library/Application Support/brain/managed-settings.json
 *         Linux     /etc/brain/managed-settings.json
 *
 *  3. on Windows, the same registry value below HKCU, for computers without device management.
 *
 * A file "AGENTS.md" next to the settings file holds instructions for the model that apply
 * to every session on the computer.
 */

export interface Policy extends Settings {
  permissions?: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
    /** "disable" switches off `--yes` and `/yes on`. */
    disableBypassPermissionsMode?: string;
  };
  /** Only the hooks of this file run; those of the user, of projects and of plugins do not. */
  allowManagedHooksOnly?: boolean;
  /** Only the permission rules of this file count; those of the user, of projects and of skills do not. */
  allowManagedPermissionRulesOnly?: boolean;
  /** Only the MCP servers of this file are started. */
  allowManagedMcpServersOnly?: boolean;
  /** MCP servers that may be used, by name. Without the list all may. */
  allowedMcpServers?: string[];
  /** MCP servers that may not be used, by name. */
  deniedMcpServers?: string[];
  /** The only sources from which marketplaces of plugins may be added. */
  strictKnownMarketplaces?: string[];
  /** Sources from which no marketplace may be added. */
  blockedMarketplaces?: string[];
  /** Skills may not run commands while they are prepared. */
  disableSkillShellExecution?: boolean;
  /** Messages shown at the start of every session. */
  companyAnnouncements?: string[];
  hooks?: unknown;
  mcpServers?: Record<string, McpServer>;
  sandbox?: Config['sandbox'];
}

export function policyPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') return join(env.ProgramFiles || 'C:\\Program Files', 'brain', 'managed-settings.json');
  if (platform === 'darwin') return '/Library/Application Support/brain/managed-settings.json';
  return '/etc/brain/managed-settings.json';
}

/** The instructions an administrator wrote for every session on this computer, if any: the file and its text. */
export function managedInstructions(file: string = policyPath()): { file: string; text: string } | undefined {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const path = join(dirname(file), name);
    try {
      const text = readFileSync(path, 'utf8').trim();
      if (text) return { file: path, text };
    } catch {
      // not there
    }
  }
  return undefined;
}

/** The administrator's settings cannot be read; brain does not start without them. */
export class PolicyError extends Error {}

/** Reads settings from JSON text. What cannot be understood stops brain: guessing would be unsafe. */
function parsePolicy(text: string, where: string): Policy {
  try {
    const policy: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('it is not a JSON object');
    // The keys are checked where they are used.
    return policy as Policy;
  } catch (err) {
    throw new PolicyError(`The settings of the administrator in ${where} cannot be read: ${(err as Error).message}. Ask the administrator to fix them.`);
  }
}

/** The settings file and the drop-in files next to it, laid over each other. Undefined when there is none. */
function filePolicy(file: string): Policy | undefined {
  let policy: Policy | undefined;
  try {
    policy = parsePolicy(readFileSync(file, 'utf8'), file);
  } catch (err) {
    if (err instanceof PolicyError) throw err;
  }
  const folder = join(dirname(file), 'managed-settings.d');
  let names: string[] = [];
  try {
    names = readdirSync(folder).filter((name) => name.toLowerCase().endsWith('.json') && !name.startsWith('.')).sort();
  } catch {
    // no such folder
  }
  for (const name of names) {
    const path = join(folder, name);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    policy = overlay(policy ?? {}, parsePolicy(text, path));
  }
  return policy;
}

/** How the settings of the device management are read; replaced in tests. Each returns JSON text, or undefined when nothing is set. */
export interface PolicySources {
  /** Windows: the value "Settings" of SOFTWARE\Policies\brain below the given root. */
  registry: (root: 'HKLM' | 'HKCU') => string | undefined;
  /** macOS: the managed preferences of the domain, as JSON. */
  preferences: () => string | undefined;
}

const REGISTRY_KEY = 'SOFTWARE\\Policies\\brain';
const PREFERENCES_DOMAIN = 'com.brain-cli.brain';

/** Runs a program and gives its exit code (null when it could not run) and what it printed. */
export type RunProgram = (file: string, args: string[]) => { status: number | null; stdout: string | null };

/** Runs a program for at most five seconds, without a window of its own on Windows. */
export const runProgram: RunProgram = (file, args) => spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 });

/** The sources of the operating system, read with `run`; `fileExists` tells whether the managed preferences of macOS are there. */
export function systemPolicySources(run: RunProgram = runProgram, fileExists: (file: string) => boolean = existsSync): PolicySources {
  return {
    registry: (root) => {
      try {
        const result = run('reg', ['query', `${root}\\${REGISTRY_KEY}`, '/v', 'Settings']);
        if (result.status !== 0) return undefined;
        // The line reads: "    Settings    REG_SZ    {…}".
        const found = /^\s*Settings\s+REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(result.stdout ?? '');
        return found?.[1]?.trim() || undefined;
      } catch {
        return undefined;
      }
    },
    preferences: () => {
      const file = `/Library/Managed Preferences/${PREFERENCES_DOMAIN}.plist`;
      if (!fileExists(file)) return undefined;
      try {
        const result = run('plutil', ['-convert', 'json', '-o', '-', file]);
        return result.status === 0 ? result.stdout?.trim() || undefined : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Reads the administrator's settings from the first place that has any; see the top of this
 * file. Undefined when there are none.
 */
export function loadPolicy(file: string = policyPath(), platform: NodeJS.Platform = process.platform, sources: PolicySources = systemPolicySources()): Policy | undefined {
  // Asked for a file of its own (tests, or a path given by hand), only that file counts.
  const standard = file === policyPath(platform);
  if (standard && platform === 'win32') {
    const managed = sources.registry('HKLM');
    if (managed) return parsePolicy(managed, `the registry (HKLM\\${REGISTRY_KEY})`);
  }
  if (standard && platform === 'darwin') {
    const managed = sources.preferences();
    if (managed) return parsePolicy(managed, `the managed preferences (${PREFERENCES_DOMAIN})`);
  }
  const fromFile = filePolicy(file);
  if (fromFile) return fromFile;
  if (standard && platform === 'win32') {
    const own = sources.registry('HKCU');
    if (own) return parsePolicy(own, `the registry (HKCU\\${REGISTRY_KEY})`);
  }
  return undefined;
}

/** Rules as brain writes them; what is written the way Claude Code writes rules is translated. */
/** `limit`: the rules forbid or ask (see `permissionRule`). */
export function rules(list: unknown, limit = false): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((entry) => (typeof entry === 'string' ? permissionRule(entry, limit) : undefined)).filter((rule): rule is string => Boolean(rule));
}

export interface Permissions {
  allow: string[];
  ask: string[];
  deny: string[];
  /** `--yes` and `/yes on` are switched off. */
  noYes: boolean;
}

/**
 * The permission rules in force. Rules that forbid or ask add up from every place; rules that
 * allow come from the administrator alone when the administrator says so.
 */
export function effectivePermissions(policy: Policy | undefined, own: { allow?: string[]; ask?: string[]; deny?: string[] }): Permissions {
  const managed = policy?.permissions ?? {};
  const onlyManaged = Boolean(policy?.allowManagedPermissionRulesOnly);
  return {
    allow: [...rules(managed.allow), ...(onlyManaged ? [] : (own.allow ?? []))],
    // What the user forbids or wants to be asked about only narrows things down, so it always counts.
    ask: [...rules(managed.ask, true), ...(own.ask ?? [])],
    deny: [...rules(managed.deny, true), ...(own.deny ?? [])],
    noYes: managed.disableBypassPermissionsMode === 'disable',
  };
}

/** Whether an MCP server may be used, and if not, why. */
export function serverRefusal(policy: Policy | undefined, name: string, managed: boolean): string | undefined {
  if (!policy || managed) return undefined;
  if (policy.allowManagedMcpServersOnly) return 'the administrator allows only the servers the administrator set up';
  if (policy.deniedMcpServers?.includes(name)) return 'the administrator has blocked it';
  if (policy.allowedMcpServers && !policy.allowedMcpServers.includes(name)) return 'it is not among the servers the administrator allows';
  return undefined;
}
