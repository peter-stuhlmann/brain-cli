import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { EFFORTS, loadConfig, saveConfig } from './config.js';
import type { TierSettings } from './model-tiers.js';
import { isRecord } from './values.js';

/**
 * Settings: how brain behaves, apart from which model it talks to. The same keys can be
 * set in several places, and the later one in this list wins:
 *
 *   1. the user's own: `~/.brain/config.json`
 *   2. the project's, shared with everybody who works on it: `.brain/settings.json`
 *   3. the project's, for this user alone: `.brain/settings.local.json`
 *   4. what is given on the command line with `--settings`
 *   5. what an administrator set for the computer (policy.ts)
 *
 * Lists of permission rules add up over all places; everything else is replaced.
 * The names of the keys are the ones Claude Code uses, so its settings files can be reused.
 */
export interface Settings {
  /** The model to use, in place of the one of the profile. */
  model?: string;
  /** The models for small, medium and large work (see model-tiers.ts); each one left out is the model of the conversation. */
  models?: TierSettings;
  /** How answers are written: the name of an output style. */
  outputStyle?: string;
  /** How hard the model is asked to think: none, minimal, low, medium, high, xhigh, max, or auto. */
  effortLevel?: string;
  /** Start with extended thinking switched on (Alt+T switches it). */
  alwaysThinkingEnabled?: boolean;
  /** A command whose output is shown under the input line; see statusline.ts. */
  statusLine?: { type?: string; command?: string; padding?: number; refreshInterval?: number };
  /** The colour theme. */
  theme?: string;
  /** "vim" switches vim keys on in the input line. */
  editorMode?: string;
  /** Environment variables for the session and everything it starts. */
  env?: Record<string, string>;
  permissions?: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
    /** The mode a session starts in: default, acceptEdits, plan, dontAsk or bypassPermissions. */
    defaultMode?: string;
    /** Further folders that count as part of the project. */
    additionalDirectories?: string[];
    /** "disable" switches off `--yes` and `/yes on` (administrator). */
    disableBypassPermissionsMode?: string;
  };
  /** Run the whole session as this sub-agent. */
  agent?: string;
  /** Plugins switched on or off, by "name@marketplace". */
  enabledPlugins?: Record<string, boolean>;
  /** Marketplaces a project wants known, by name. */
  extraKnownMarketplaces?: Record<string, unknown>;
  /** Saved conversations older than this many days are removed at the start. */
  cleanupPeriodDays?: number;
  /** The model keeps notes for itself across sessions. */
  autoMemoryEnabled?: boolean;
  /** Where those notes are kept, in place of the usual folder. */
  autoMemoryDirectory?: string;
  /** The language the model answers in, e.g. "German". */
  language?: string;
  /** No hooks run at all. */
  disableAllHooks?: boolean;
  /** What the model puts at the end of the commit messages and pull request texts it writes. */
  attribution?: { commit?: string; pr?: string };
  /** The older switch for the same: false means no line at the end of commit messages. */
  includeCoAuthoredBy?: boolean;
  /** Summarize the conversation on its own when the context fills up. */
  autoCompactEnabled?: boolean;
  /** Keep the state of files before each message, so that it can be gone back to. */
  fileCheckpointingEnabled?: boolean;
  /** Show the full output of tools. */
  verbose?: boolean;
  /** How brain draws attention when it waits for the user: auto, terminal_bell, notification, notifications_disabled. */
  preferredNotifChannel?: string;
  /** A command that prints the API key, for keys that change. */
  apiKeyHelper?: string;
  /** Leave out of the file completion what Git ignores. */
  respectGitignore?: boolean;
  /** Offer a guess at the next message after each answer. */
  promptSuggestionEnabled?: boolean;
  /** Keep a record of every tool call, approval and file change in ~/.brain/audit/ (default true). */
  auditLog?: boolean;
  /** Which of Claude Code's folders are read as well: "project" (its `.claude/`, the default), "all" (also `~/.claude/`), or "off". */
  claudeFiles?: string;
  /** Speech input (/voice): on or off, by holding Space or by tapping it, and whether what was said is sent at once. */
  voice?: { enabled?: boolean; mode?: string; autoSubmit?: boolean };
  hooks?: unknown;
}

/** Settings that cannot be read or a value that does not fit; the message says what is wrong. */
export class SettingsError extends Error {}

/** Lays one value over another: lists add up, objects are merged key by key, anything else is replaced. A key without a value sets nothing. */
function layOver(base: unknown, over: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(over)) return [...new Set([...base, ...over])];
  if (isRecord(base) && isRecord(over)) {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(over)) {
      if (value === undefined) continue;
      merged[key] = key in merged ? layOver(merged[key], value) : value;
    }
    return merged;
  }
  return over === undefined ? base : over;
}

/** Lays one set of settings over another, as `mergeSettings` does with each layer. */
export function overlay<T>(base: T, over: T): T {
  // Laying two values of one shape over each other gives a value of that shape again.
  return layOver(base, over) as T;
}

/** Lays settings over each other: the later one wins; lists add up; objects are merged key by key. */
export function mergeSettings(...layers: Array<Settings | undefined>): Settings {
  // Hooks are put together elsewhere, with the question whether a project's may run.
  return layers.reduce<Settings>((all, layer) => (layer ? overlay<Settings>(all, { ...layer, hooks: undefined }) : all), {});
}

/** Reads a settings file. Undefined when it is not there; a file that is not a JSON object is an error. */
export function readSettingsFile(file: string): Settings | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!isRecord(parsed)) throw new Error('it is not a JSON object');
    // The keys are checked where they are used.
    return parsed as Settings;
  } catch (err) {
    throw new SettingsError(`The settings in ${file} cannot be read: ${(err as Error).message}`);
  }
}

/** What `--settings` was given: the path of a file, or the settings themselves as JSON text. */
export function parseSettingsFlag(value: string, cwd: string): Settings {
  const text = value.trim();
  if (text.startsWith('{')) {
    try {
      // JSON text that starts with "{" is an object; its keys are checked where they are used.
      return JSON.parse(text) as Settings;
    } catch (err) {
      throw new SettingsError(`--settings is not valid JSON: ${(err as Error).message}`);
    }
  }
  const file = isAbsolute(text) ? text : resolve(cwd, text);
  const settings = readSettingsFile(file);
  if (!settings) throw new SettingsError(`--settings names a file that does not exist: ${file}`);
  return settings;
}

export const SETTING_SOURCES = ['user', 'project', 'local'] as const;
export type SettingSource = (typeof SETTING_SOURCES)[number];

/** What `--setting-sources` asks for: a list such as "user,project". Without it all places count. */
export function parseSources(value: string | undefined): Set<SettingSource> {
  if (value === undefined) return new Set(SETTING_SOURCES);
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  const unknown = names.find((name) => !isSettingSource(name));
  if (unknown) throw new SettingsError(`--setting-sources: "${unknown}" is not one of ${SETTING_SOURCES.join(', ')}.`);
  return new Set(names.filter(isSettingSource));
}

const isSettingSource = (name: string): name is SettingSource => (SETTING_SOURCES as readonly string[]).includes(name);

/** The settings file of a project that is shared with everybody who works on it. */
export const projectSettingsFile = (cwd: string) => join(cwd, '.brain', 'settings.json');
/** The settings file of a project for this user alone. */
export const localSettingsFile =(cwd: string) => join(cwd, '.brain', 'settings.local.json');

/** A setting that `/config` shows and changes. */
export interface SettingInfo {
  key: string;
  type: 'boolean' | 'text' | 'number' | 'choice';
  /** For a choice: what it can be. */
  values?: readonly string[];
  description: string;
  /** What holds when nothing is set. */
  fallback: string;
}

export const SETTINGS: SettingInfo[] = [
  { key: 'model', type: 'text', description: 'the model, in place of the one of the profile', fallback: 'the profile decides' },
  { key: 'models.small', type: 'text', description: 'the model for quick work: suggestions, /btw, checks, the explore sub-agent ("@profile" for another profile)', fallback: 'the model of the conversation' },
  { key: 'models.medium', type: 'text', description: 'the model for summaries of the conversation and --json-schema', fallback: 'the model of the conversation' },
  { key: 'models.large', type: 'text', description: 'the model for planning: the plan sub-agent', fallback: 'the model of the conversation' },
  { key: 'models.image', type: 'text', description: 'the model that makes images (the create_image tool), e.g. "gpt-image-1"', fallback: 'the model of the conversation, if it makes images' },
  { key: 'models.voice', type: 'text', description: 'the model that writes down speech (/voice), e.g. "whisper-1"', fallback: 'the model of the conversation, if it takes in audio' },
  { key: 'outputStyle', type: 'text', description: 'how answers are written (/output-style lists the styles)', fallback: 'default' },
  { key: 'effortLevel', type: 'choice', values: [...EFFORTS, 'auto'], description: 'how hard the model is asked to think', fallback: 'auto' },
  { key: 'alwaysThinkingEnabled', type: 'boolean', description: 'start with extended thinking switched on', fallback: 'false' },
  { key: 'theme', type: 'text', description: 'the colour theme (/theme lists them)', fallback: 'dark' },
  { key: 'editorMode', type: 'choice', values: ['normal', 'vim'], description: 'the keys of the input line', fallback: 'normal' },
  { key: 'language', type: 'text', description: 'the language the model answers in', fallback: 'the language you write in' },
  { key: 'verbose', type: 'boolean', description: 'show the full output of tools', fallback: 'false' },
  { key: 'autoCompactEnabled', type: 'boolean', description: 'summarize the conversation on its own when the context fills up', fallback: 'true' },
  { key: 'autoMemoryEnabled', type: 'boolean', description: 'the model keeps notes for itself across sessions', fallback: 'true' },
  { key: 'fileCheckpointingEnabled', type: 'boolean', description: 'keep the state of files before each message (/rewind)', fallback: 'true' },
  { key: 'voice.enabled', type: 'boolean', description: 'speech input: Space on an empty line records (/voice)', fallback: 'false' },
  { key: 'voice.mode', type: 'choice', values: ['hold', 'tap'], description: 'hold Space while you talk, or tap it to start and to stop', fallback: 'hold' },
  { key: 'voice.autoSubmit', type: 'boolean', description: 'send what was said at once, instead of putting it into the input line', fallback: 'false' },
  { key: 'promptSuggestionEnabled', type: 'boolean', description: 'offer a guess at your next message after each answer', fallback: 'false' },
  { key: 'respectGitignore', type: 'boolean', description: 'leave out of the "@" completion what Git ignores', fallback: 'true' },
  { key: 'cleanupPeriodDays', type: 'number', description: 'remove saved conversations older than this many days', fallback: '30' },
  { key: 'preferredNotifChannel', type: 'choice', values: ['auto', 'terminal_bell', 'notification', 'notifications_disabled'], description: 'how brain draws attention when it waits for you', fallback: 'auto' },
  { key: 'permissions.defaultMode', type: 'choice', values: ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'], description: 'the mode a session starts in', fallback: 'default' },
  { key: 'disableAllHooks', type: 'boolean', description: 'no hooks run at all', fallback: 'false' },
  { key: 'includeCoAuthoredBy', type: 'boolean', description: 'end commit messages the model writes with the text of attribution.commit', fallback: 'true' },
  { key: 'attribution.commit', type: 'text', description: 'what the model puts at the end of commit messages it writes', fallback: 'nothing' },
  { key: 'attribution.pr', type: 'text', description: 'what the model puts at the end of pull request texts it writes', fallback: 'nothing' },
  { key: 'auditLog', type: 'boolean', description: 'keep a record of every tool call, approval and file change in ~/.brain/audit/', fallback: 'true' },
  { key: 'claudeFiles', type: 'choice', values: ['project', 'all', 'off'], description: "read Claude Code's .claude/ folders too: the project's, also ~/.claude/ (all), or none", fallback: 'project' },
  { key: 'agent', type: 'text', description: 'run every session as this sub-agent', fallback: 'none' },
  { key: 'apiKeyHelper', type: 'text', description: 'a command that prints the API key', fallback: 'none' },
];

/** The value of a setting by its key, e.g. "permissions.defaultMode". */
export function getSetting(settings: Settings, key: string): unknown {
  return key.split('.').reduce<unknown>((value, part) => (isRecord(value) ? value[part] : undefined), settings);
}

/** Checks what the user typed for a setting and turns it into the value to store. "default" or nothing takes the setting away. */
export function readSettingValue(info: SettingInfo, raw: string): unknown {
  const text = raw.trim();
  const choices = info.values ?? [];
  // "default" is itself one of the choices of the permission mode.
  if (!text || text === 'default' || text === 'unset') return info.type === 'choice' && choices.includes(text) ? text : undefined;
  if (info.type === 'boolean') {
    if (/^(true|on|yes|1)$/i.test(text)) return true;
    if (/^(false|off|no|0)$/i.test(text)) return false;
    throw new SettingsError(`${info.key} is on or off: write true or false.`);
  }
  if (info.type === 'number') {
    const number = Number(text);
    if (!Number.isFinite(number) || number < 0) throw new SettingsError(`${info.key} needs a number.`);
    return number;
  }
  if (info.type === 'choice' && !choices.includes(text)) throw new SettingsError(`${info.key} is one of: ${choices.join(', ')}.`);
  return text;
}

/** Stores a setting for the user in this project only (`.brain/settings.local.json`), as Claude Code does for some of them. */
export function setLocalSetting(cwd: string, key: string, value: unknown): void {
  const file = localSettingsFile(cwd);
  const settings: Record<string, unknown> = { ...readSettingsFile(file) };
  if (value === undefined) delete settings[key];
  else settings[key] = value;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
}

/** Stores one of the user's own settings in `~/.brain/config.json`. Returns the value stored; undefined when the setting was taken away. */
export function setUserSetting(key: string, raw: string): unknown {
  const info = SETTINGS.find((setting) => setting.key.toLowerCase() === key.toLowerCase());
  if (!info) throw new SettingsError(`There is no setting "${key}". /config lists them.`);
  const value = readSettingValue(info, raw);
  const config = loadConfig();
  // A key such as "permissions.defaultMode" is a path through the objects of the config.
  const dot = info.key.lastIndexOf('.');
  const parents = dot < 0 ? [] : info.key.slice(0, dot).split('.');
  const last = info.key.slice(dot + 1);
  let target: Record<string, unknown> = { ...config };
  const root = target;
  for (const part of parents) {
    const next = target[part];
    target = target[part] = isRecord(next) ? { ...next } : {};
  }
  if (value === undefined) delete target[last];
  else target[last] = value;
  // The config with the one value changed: everything else it held is kept as it was.
  saveConfig({ ...root, profiles: config.profiles });
  return value;
}
