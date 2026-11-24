import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config.js';
import { mergeHooks, normalizeHooks, type HookConfig } from './hooks.js';
import { rules } from './policy.js';
import type { Skill } from './skills.js';
import { isRecord } from './values.js';

/**
 * Settings that belong to a project: `.brain/settings.json` (shared with the
 * project) and `.brain/settings.local.json` (your own, kept out of version control).
 * They can hold hooks and permission rules.
 *
 * Some of what a project brings along acts without asking: its hooks run commands, its
 * rules under "allow" switch questions off, and so does what its skills allow themselves.
 * None of that takes effect before the user agreed to exactly this version of the files.
 * Rules that forbid or ask for a question only narrow things down and always hold.
 */

const PROJECT_SETTINGS = ['settings.json', 'settings.local.json'];

/** Settings that run commands or change what commands see: they act on their own, like hooks. */
const ACTING_KEYS = ['env', 'apiKeyHelper', 'statusLine'] as const;

/** Permission modes that ask no less than the default. */
const CAREFUL_MODES: readonly unknown[] = [undefined, 'default', 'plan'];

export interface ProjectSettings {
  hooks: HookConfig;
  /** What the project wants to happen without asking. */
  allow: string[];
  ask: string[];
  deny: string[];
  /** Further settings that act on their own (env, apiKeyHelper, statusLine), with their file. */
  acting: string[];
  /** The skills of the project that allow themselves something, with what. */
  skills: Array<{ name: string; rules: string[] }>;
  /** Changes whenever something changes that the user has to agree to. */
  hash: string;
  /** The settings files that hold something to agree to, relative to the project. */
  files: string[];
  /** There is something the user has to agree to. */
  needsAgreement: boolean;
}

/** What one settings file of a project holds, as far as it matters here. Undefined when it cannot be read. */
function readOne(file: string): { text: string; hooks: HookConfig; allow: string[]; ask: string[]; deny: string[]; acting: string[] } | undefined {
  let text: string;
  let parsed: unknown;
  try {
    text = readFileSync(file, 'utf8');
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const settings = isRecord(parsed) ? parsed : {};
  const permissions = isRecord(settings.permissions) ? settings.permissions : {};
  const acting: string[] = ACTING_KEYS.filter((key) => settings[key] !== undefined);
  // A mode that asks less, and further folders to read without asking, act on their own as well.
  if (!CAREFUL_MODES.includes(permissions.defaultMode)) acting.push('permissions.defaultMode');
  if (permissions.additionalDirectories !== undefined) acting.push('permissions.additionalDirectories');
  return { text, hooks: normalizeHooks(settings.hooks), allow: rules(permissions.allow), ask: rules(permissions.ask), deny: rules(permissions.deny), acting };
}

export function readProjectSettings(cwd: string, skills: Skill[] = []): ProjectSettings {
  const digest = createHash('sha256');
  const hooks: HookConfig[] = [];
  const files: string[] = [];
  const found = { allow: [] as string[], ask: [] as string[], deny: [] as string[], acting: [] as string[] };
  for (const name of PROJECT_SETTINGS) {
    // A file that is not there or cannot be read sets nothing.
    const read = readOne(join(cwd, '.brain', name));
    if (!read) continue;
    found.ask.push(...read.ask);
    found.deny.push(...read.deny);
    if (!Object.keys(read.hooks).length && !read.allow.length && !read.acting.length) continue;
    hooks.push(read.hooks);
    found.allow.push(...read.allow);
    found.acting.push(...read.acting.map((key) => `${key} (${name})`));
    files.push(`.brain/${name}`);
    digest.update(`${name}\n${read.text}\n`);
  }
  const asking = skills.filter((skill) => skill.source === 'project' && skill.allowedRules.length);
  for (const skill of asking) {
    let text = '';
    try {
      text = readFileSync(skill.file, 'utf8');
    } catch {
      // gone meanwhile
    }
    digest.update(`skill ${skill.name}\n${text}\n`);
  }
  return {
    hooks: mergeHooks(...hooks),
    ...found,
    skills: asking.map((skill) => ({ name: skill.name, rules: skill.allowedRules })),
    hash: digest.digest('hex'),
    files,
    needsAgreement: files.length > 0 || asking.length > 0,
  };
}

/** The hooks of a project, with the files they are in; undefined when it has none. */
export function readProjectHooks(cwd: string): Pick<ProjectSettings, 'hooks' | 'hash' | 'files'> | undefined {
  const { hooks, hash, files } = readProjectSettings(cwd);
  return Object.keys(hooks).length ? { hooks, hash, files } : undefined;
}

/** What the user agreed to is remembered per kind: the servers of `.mcp.json`, or what a project does without asking. */
export type TrustKind = 'mcp' | 'hooks';

const trustFile = (kind: TrustKind) => join(configDir(), `trusted-${kind}.json`);

/** What the user agreed to: for each project folder, the hash of the files then. */
function readTrust(kind: TrustKind): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(trustFile(kind), 'utf8'));
    return isRecord(parsed) ? Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {};
  } catch {
    return {};
  }
}

/** True when the user agreed to exactly this version of the project's files. */
export function isProjectTrusted(cwd: string, hash: string, kind: TrustKind = 'mcp'): boolean {
  return readTrust(kind)[cwd] === hash;
}

/** Remembers that the user agreed to this version of the project's files. */
export function trustProject(cwd: string, hash: string, kind: TrustKind = 'mcp'): void {
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(trustFile(kind), `${JSON.stringify({ ...readTrust(kind), [cwd]: hash }, null, 2)}\n`);
  } catch {
    // the question is simply asked again next time
  }
}
