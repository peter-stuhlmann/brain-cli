import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { configDir } from './config.js';

/**
 * What the plugin modules share: where brain keeps plugins, reading the JSON that others
 * wrote, and a few checks of names and paths. See plugins.ts for what a plugin is.
 */

export class PluginError extends Error {}

export type Json = Record<string, unknown>;

/** The folders a plugin or a marketplace keeps its manifest in: Claude Code's, and brain's own. */
export const MANIFEST_DIRS = ['.claude-plugin', '.brain-plugin'];
/** What the name of a plugin or a marketplace may be. Folders are named by it. */
export const NAME = /^[a-z0-9][a-z0-9._-]*$/i;
/** Whether an id a settings file names can be the id of a plugin at all: "name" or "name@marketplace". */
export function isPluginId(id: string): boolean {
  const parts = id.split('@');
  return parts.length <= 2 && parts.every((part) => NAME.test(part));
}
export const MB = 1024 * 1024;

export const pluginsDir = () => join(configDir(), 'plugins');
/**
 * The folder a plugin keeps its data in, by what it is installed as ("name@marketplace"): plugins
 * of the same name from two marketplaces must not read and remove each other's data.
 */
export const pluginDataDir = (id: string) => join(pluginsDir(), 'data', id);
/** What is installed, for whom, and the answers to the questions of the plugins that are no secret. */
export const installedFile = () => join(pluginsDir(), 'installed.json');
export const marketplacesFile = () => join(pluginsDir(), 'marketplaces.json');
/** The secret answers to questions of plugins: kept apart from the rest, for the user's eyes alone. */
export const pluginSecretsFile = () => join(pluginsDir(), 'secrets.json');
/** Where archives given with `--plugin-dir` and `--plugin-url` are unpacked, each under the checksum of its content. */
export const archiveCache = () => join(pluginsDir(), 'cache', '_archive');

export const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** A text with something in it, trimmed. */
export const asText = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
/** A text somebody else wrote, made fit to be shown: without the characters that steer a terminal. */
export const printable = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, ' ');
export const asShown = (value: unknown): string | undefined => {
  const text = asText(value);
  return text === undefined ? undefined : printable(text);
};
/** One value or a list of them, as a list. Nothing is an empty list. */
export const asList = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
export const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
/** An object of texts by name, such as the environment of a program. */
export const isTextRecord = (value: unknown): value is Record<string, string> => isObject(value) && Object.values(value).every((item) => typeof item === 'string');
export const unique = <T>(items: T[]): T[] => [...new Set(items)];
export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Reads JSON text. The mark some editors put at the very start of a file is not part of it. */
export function parseJson(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** Reads JSON text that has to be an object. */
export function parseObject(text: string): Json {
  const parsed = parseJson(text);
  if (!isObject(parsed)) throw new Error('it is not a JSON object');
  return parsed;
}

/** The text of a file; undefined when it cannot be read. */
export function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** What a JSON file holds; undefined when it is missing or is no JSON. */
export function readJson(file: string): unknown {
  const text = readText(file);
  if (text === undefined) return undefined;
  try {
    return parseJson(text);
  } catch {
    return undefined;
  }
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * A record to look things up in by a name that comes from outside: a marketplace file, a
 * manifest, a settings file, the command line. It has nothing but its own entries, so a
 * name such as "constructor" finds nothing. The entries are taken to be of the kind `T`:
 * the files this is used for are the ones brain writes itself, or are checked where they are used.
 */
export function table<T>(record: unknown): Record<string, T> {
  const empty: Record<string, T> = Object.create(null);
  return Object.assign(empty, isObject(record) ? record : {});
}

/** Whether `path` is `root` or lies inside it. */
export function inside(root: string, path: string): boolean {
  const way = relative(root, path);
  return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}

export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The names in a folder, sorted. A folder that cannot be read holds nothing. */
export function readdirNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** Whether two paths are the same place. On Windows the case of the letters does not count. */
export const samePath = (a: string, b: string, platform: NodeJS.Platform = process.platform) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * Refuses a name that cannot be the name of a folder. Names come from marketplaces,
 * manifests and the command line, and folders are made, replaced and removed by them: a
 * name such as "../.." must never get that far.
 */
export function checkedName(name: string, what: 'plugin' | 'marketplace' = 'plugin'): string {
  if (!NAME.test(name)) throw new PluginError(`The ${what} name "${name}" may only contain letters, digits, "-", "_" and ".".`);
  return name;
}
