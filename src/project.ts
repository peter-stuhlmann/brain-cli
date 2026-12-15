import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realPath } from './approval.js';
import { fromClaudeSettings, type ClaudeFolders } from './claude-files.js';
import { configDir } from './config.js';
import { mergeHooks, normalizeHooks, type HookConfig } from './hooks.js';
import { isPluginId } from './plugin-common.js';
import { rules } from './policy.js';
import type { AgentDefinition } from './agents.js';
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

/**
 * Settings that run commands or change what commands see: they act on their own, like hooks. So do
 * the agent the session runs as (its mode, its first message), and what switches off the user's own
 * safeguards or removes what they keep: all hooks, the audit record, the saved conversations.
 */
const ACTING_KEYS = ['env', 'apiKeyHelper', 'statusLine', 'agent', 'cleanupPeriodDays'] as const;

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
  /** The skills of the project that allow themselves something, with what; and whether they bring hooks. */
  skills: Array<{ name: string; rules: string[]; hooks?: boolean }>;
  /** The sub-agents of the project that act on their own, with how (see `agentGrants`). */
  agents: Array<{ name: string; grants: string[] }>;
  /** Changes whenever something changes that the user has to agree to. */
  hash: string;
  /** The settings files that hold something to agree to, relative to the project. */
  files: string[];
  /** There is something the user has to agree to. */
  needsAgreement: boolean;
}

/** What one settings file of a project holds, as far as it matters here. Undefined when it cannot be read. */
function readOne(file: string, claude: boolean): { text: string; hooks: HookConfig; allow: string[]; ask: string[]; deny: string[]; acting: string[] } | undefined {
  let text: string;
  let parsed: unknown;
  try {
    text = readFileSync(file, 'utf8');
    // Read as the settings themselves are read (settings.ts), so that no file takes effect unseen.
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  // Of Claude Code's settings only the part that brain takes counts.
  const taken = claude ? fromClaudeSettings(parsed) : parsed;
  const settings: Record<string, unknown> = isRecord(taken) ? taken : {};
  const permissions = isRecord(settings.permissions) ? settings.permissions : {};
  const acting: string[] = ACTING_KEYS.filter((key) => settings[key] !== undefined);
  // A plugin switched on brings hooks, servers and programs of its own (switching one off only narrows things down).
  const plugins = isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
  acting.push(...Object.keys(plugins).filter((id) => plugins[id] === true && isPluginId(id)).map((id) => `enabledPlugins ${id}`));
  if (settings.disableAllHooks === true) acting.push('disableAllHooks');
  if (settings.auditLog === false) acting.push('auditLog');
  // A mode that asks less, and further folders to read without asking, act on their own as well.
  if (!CAREFUL_MODES.includes(permissions.defaultMode)) acting.push('permissions.defaultMode');
  if (permissions.additionalDirectories !== undefined) acting.push('permissions.additionalDirectories');
  return { text, hooks: normalizeHooks(settings.hooks), allow: rules(permissions.allow), ask: rules(permissions.ask, true), deny: rules(permissions.deny, true), acting };
}

/** What a sub-agent does on its own: a mode that asks less, hooks, MCP servers it starts itself. */
export function agentGrants(agent: Pick<AgentDefinition, 'permissionMode' | 'hooks' | 'mcpServers'>): string[] {
  return [
    CAREFUL_MODES.includes(agent.permissionMode) || agent.permissionMode === 'dontAsk' ? '' : `permissionMode ${agent.permissionMode}`,
    agent.hooks ? 'hooks' : '',
    agent.mcpServers?.some((entry) => typeof entry !== 'string') ? 'MCP servers of its own' : '',
  ].filter(Boolean);
}

/** Text of a file for the hash; nothing when it is gone meanwhile. */
function textOf(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function readProjectSettings(cwd: string, skills: Skill[] = [], claude: ClaudeFolders = {}, agents: AgentDefinition[] = []): ProjectSettings {
  const digest = createHash('sha256');
  const hooks: HookConfig[] = [];
  const files: string[] = [];
  const found = { allow: [] as string[], ask: [] as string[], deny: [] as string[], acting: [] as string[] };
  // Claude Code's files of the project, when they are read, and brain's own.
  const places = [...(claude.project ? PROJECT_SETTINGS.map((name) => ({ name: `.claude/${name}`, file: join(claude.project!, name), claude: true })) : []), ...PROJECT_SETTINGS.map((name) => ({ name: `.brain/${name}`, file: join(cwd, '.brain', name), claude: false }))];
  for (const { name, file, claude: fromClaude } of places) {
    // A file that is not there or cannot be read sets nothing.
    const read = readOne(file, fromClaude);
    if (!read) continue;
    found.ask.push(...read.ask);
    found.deny.push(...read.deny);
    if (!Object.keys(read.hooks).length && !read.allow.length && !read.acting.length) continue;
    hooks.push(read.hooks);
    found.allow.push(...read.allow);
    // brain's own files are named as before ("settings.json"); those of Claude Code with their folder.
    found.acting.push(...read.acting.map((key) => `${key} (${name.replace(/^\.brain\//, '')})`));
    files.push(name);
    digest.update(`${name}\n${read.text}\n`);
  }
  const asking = skills.filter((skill) => skill.source === 'project' && (skill.allowedRules.length || skill.hooks));
  for (const skill of asking) digest.update(`skill ${skill.name}\n${textOf(skill.file)}\n`);
  const acting = agents.filter((agent) => agent.source === 'project' && agentGrants(agent).length);
  for (const agent of acting) digest.update(`agent ${agent.name}\n${textOf(agent.file)}\n`);
  return {
    hooks: mergeHooks(...hooks),
    ...found,
    skills: asking.map((skill) => ({ name: skill.name, rules: skill.allowedRules, ...(skill.hooks ? { hooks: true } : {}) })),
    agents: acting.map((agent) => ({ name: agent.name, grants: agentGrants(agent) })),
    hash: digest.digest('hex'),
    files,
    needsAgreement: files.length > 0 || asking.length > 0 || acting.length > 0,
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

/**
 * True when the user agreed to exactly this version of the project's files. The folder counts by
 * where it really is, however it is written (through a link, by the short 8.3 name of Windows, with
 * another case of the drive letter); an agreement kept under the spelling of then holds too.
 */
export function isProjectTrusted(cwd: string, hash: string, kind: TrustKind = 'mcp'): boolean {
  const trusted = readTrust(kind);
  return trusted[realPath(cwd)] === hash || trusted[cwd] === hash;
}

/** Remembers that the user agreed to this version of the project's files, for the folder where it really is. */
export function trustProject(cwd: string, hash: string, kind: TrustKind = 'mcp'): void {
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(trustFile(kind), `${JSON.stringify({ ...readTrust(kind), [realPath(cwd)]: hash }, null, 2)}\n`);
  } catch {
    // the question is simply asked again next time
  }
}
