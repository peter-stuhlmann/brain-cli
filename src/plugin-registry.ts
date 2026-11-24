import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { installedFile, pluginsDir, pluginSecretsFile, PluginError, readJson, samePath, table, writeJson } from './plugin-common.js';
import { readManifest } from './plugin-manifest.js';
import { switchInScope, type Install, type ProjectScope, type Scope } from './plugin-project.js';

/**
 * What brain writes down about the plugins it installed: `installed.json` (what is
 * installed, from where, for whom, and the answers to its questions that are no secret) and
 * `secrets.json` (the secret answers).
 */

/** What a user answered to a question of a plugin. */
export type ConfigValue = string | number | boolean | string[];

/** The record of one installed plugin. */
export interface Installed {
  name: string;
  /** The marketplace it came from, if any. */
  marketplace?: string;
  /** The folder, below the plugins folder unless the plugin was added from a folder of the user in place. */
  root: string;
  source: string;
  /** Switched on for the user, in every project. */
  enabled: boolean;
  /** For whom it is installed. Left out when that is the user alone. */
  scopes?: Install[];
  /** It was installed because another plugin needs it. */
  auto?: boolean;
  /** The user's answers to the plugin's questions, except the secret ones. */
  config?: Record<string, ConfigValue>;
}

export type InstalledRecords = Record<string, Installed>;

export const readInstalled = () => table<Installed>(readJson(installedFile()));
export const writeInstalled = (installed: InstalledRecords) => writeJson(installedFile(), installed);

/** The folder of a plugin that is recorded as `root`: a folder of the user as it is, anything else below the plugins folder. */
export const pluginFolder = (root: string) => (isAbsolute(root) ? root : join(pluginsDir(), root));
/** The folder an installed plugin is in. */
export const rootOf = (entry: Installed) => pluginFolder(entry.root);

/** Finds an installed plugin by its id ("name@marketplace") or, if that is unambiguous, by its name. */
export function findInstalled(installed: InstalledRecords, what: string): { id: string; entry: Installed } {
  const exact = installed[what];
  if (exact) return { id: what, entry: exact };
  const matches = Object.entries(installed).filter(([, entry]) => entry.name === what);
  const [match] = matches;
  if (match && matches.length === 1) return { id: match[0], entry: match[1] };
  if (matches.length > 1) throw new PluginError(`"${what}" is installed more than once: ${matches.map(([id]) => id).join(', ')}. Name the one you mean.`);
  const known = Object.keys(installed);
  throw new PluginError(`No plugin "${what}" is installed.${known.length ? ` Installed: ${known.join(', ')}` : ''}`);
}

/** The id under which a plugin of that name is installed, if one is. */
export const installedIdOf = (installed: InstalledRecords, name: string) => Object.entries(installed).find(([, entry]) => entry.name === name)?.[0];

export const scopesOf = (entry: Installed): Install[] => entry.scopes ?? [{ scope: 'user' }];
export const sameInstall = (a: Install, b: Install) => (a.scope === 'user' || b.scope === 'user' ? a.scope === b.scope : a.scope === b.scope && samePath(a.project, b.project));
export const installFor = (scope: Scope, project: string): Install => (scope === 'user' ? { scope } : { scope, project });

/** Writes down for whom a plugin is installed. That it is for the user alone goes without saying. */
export function setScopes(entry: Installed, scopes: Install[]): void {
  const [only] = scopes;
  entry.scopes = scopes.length === 1 && only?.scope === 'user' ? undefined : scopes;
}

export function addScope(entry: Installed, install: Install): void {
  const scopes = scopesOf(entry);
  if (!scopes.some((other) => sameInstall(other, install))) setScopes(entry, [...scopes, install]);
}

/**
 * Does something for each project a plugin is installed for. A project that is gone, or
 * whose settings cannot be read, is passed over: the start of a session there says what is wrong.
 */
export function forEachProject(entry: Installed, action: (project: string, scope: ProjectScope) => void): void {
  for (const place of scopesOf(entry)) {
    if (place.scope === 'user') continue;
    try {
      action(place.project, place.scope);
    } catch {
      // see above
    }
  }
}

export const readSecrets = () => table<Record<string, ConfigValue>>(readJson(pluginSecretsFile()));

/**
 * Writes the secret answers where only the user can read them. The file is written anew and
 * moved into place, so that it never has other rights, not even for a moment. A file with
 * nothing left in it is removed.
 */
export function writeSecrets(secrets: Record<string, Record<string, ConfigValue>>): void {
  const file = pluginSecretsFile();
  if (!Object.keys(secrets).length) return rmSync(file, { force: true });
  const fresh = `${file}.new`;
  mkdirSync(dirname(file), { recursive: true });
  rmSync(fresh, { force: true });
  writeFileSync(fresh, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  renameSync(fresh, file);
}

/** Takes an installed plugin away altogether: its files (unless they are a folder of the user), its record and the user's answers. */
export function forget(installed: InstalledRecords, id: string, entry: Installed, keepData = false): void {
  let name = entry.name;
  try {
    name = readManifest(rootOf(entry)).name;
  } catch {
    // its data is then looked for under the name it was listed as
  }
  // A folder of the user that was added in place is left alone.
  if (!isAbsolute(entry.root)) rmSync(join(pluginsDir(), entry.root), { recursive: true, force: true });
  if (!keepData) rmSync(join(pluginsDir(), 'data', name), { recursive: true, force: true });
  delete installed[id];
  const secrets = readSecrets();
  if (secrets[id]) {
    delete secrets[id];
    writeSecrets(secrets);
  }
}

/** Removes a plugin for the user and from the settings of every project it was installed for. */
export function removeEverywhere(installed: InstalledRecords, id: string, entry: Installed, keepData = false): void {
  forEachProject(entry, (project, scope) => switchInScope(project, scope, id, undefined));
  forget(installed, id, entry, keepData);
  writeInstalled(installed);
}
