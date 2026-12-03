import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isObject, parseObject, PluginError, readJson, table, writeJson, type Json } from './plugin-common.js';

/**
 * For whom a plugin is installed, and the settings files of a project as far as plugins are
 * concerned: `.brain/settings.json` switches plugins on and off for everybody who works on
 * the project, `.brain/settings.local.json` for the user alone.
 */

/** For whom a plugin is installed: the user everywhere, everybody who works on a project, or the user in one project. */
export type Scope = 'user' | 'project' | 'local';
export const SCOPES: readonly Scope[] = ['user', 'project', 'local'];
export type ProjectScope = Exclude<Scope, 'user'>;

/** One place a plugin is installed for: the user, or a project (for the scopes "project" and "local"). */
export type Install = { scope: 'user' } | { scope: ProjectScope; project: string };

export const SETTINGS_FILES: Record<ProjectScope, string> = { project: 'settings.json', local: 'settings.local.json' };

/** The settings file of a project for a scope: `.brain/settings.json` (shared) or `.brain/settings.local.json` (the user's own). */
const scopeFile = (cwd: string, scope: ProjectScope) => join(cwd, '.brain', SETTINGS_FILES[scope]);

/** What a settings file says about plugins. A file that is missing or cannot be read says nothing. */
export function readScope(cwd: string, scope: ProjectScope): { enabledPlugins: Record<string, boolean>; extraKnownMarketplaces: Json } {
  const settings = readJson(scopeFile(cwd, scope));
  const enabled = isObject(settings) && isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
  return {
    enabledPlugins: Object.fromEntries(Object.entries(enabled).filter((pair): pair is [string, boolean] => typeof pair[1] === 'boolean')),
    extraKnownMarketplaces: isObject(settings) && isObject(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {},
  };
}

/**
 * Changes a settings file and keeps everything else that is in it. A file that cannot be
 * read is left alone. Without `change` it is only checked that the file can be changed.
 */
export function changeScope(cwd: string, scope: ProjectScope, change?: (settings: Json) => void): void {
  const file = scopeFile(cwd, scope);
  let settings: Json = {};
  if (existsSync(file)) {
    try {
      settings = parseObject(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new PluginError(`${file} cannot be read, so it is left as it is: ${(err as Error).message}. Repair it and try again.`);
    }
  }
  if (!change) return;
  change(settings);
  writeJson(file, settings);
}

/** Says in a settings file whether a plugin is on. `on` undefined takes the plugin out of the file. Returns whether the file named it before. */
export function switchInScope(cwd: string, scope: ProjectScope, id: string, on: boolean | undefined): boolean {
  if (on === undefined && !existsSync(scopeFile(cwd, scope))) return false;
  let listed = false;
  changeScope(cwd, scope, (settings) => {
    const enabled: Json = isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
    listed = id in enabled;
    if (on === undefined) delete enabled[id];
    else enabled[id] = on;
    if (Object.keys(enabled).length) settings.enabledPlugins = enabled;
    else delete settings.enabledPlugins;
  });
  return listed;
}

/** What a settings file of a project says about a plugin. */
export interface Switch {
  on: boolean;
  /** The settings file that says so. */
  scope: ProjectScope;
}

const PROJECT_SCOPES: readonly ProjectScope[] = ['project', 'local'];

/**
 * What the settings files of a project say about each plugin, of those files that have a say
 * (all by default). The user's own file wins over the shared one.
 */
export function projectSwitches(cwd: string, scopes: readonly ProjectScope[] = PROJECT_SCOPES): Record<string, Switch> {
  const switches = table<Switch>({});
  for (const scope of PROJECT_SCOPES.filter((one) => scopes.includes(one))) for (const [id, on] of Object.entries(readScope(cwd, scope).enabledPlugins)) switches[id] = { on, scope };
  return switches;
}

/** How a scope reads in a sentence: "", " for this project (.brain/settings.json)". */
export function describeScope(scope: Scope): string {
  if (scope === 'user') return '';
  return scope === 'project' ? ` for this project (.brain/${SETTINGS_FILES.project})` : ` for you in this project (.brain/${SETTINGS_FILES.local})`;
}
