import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { archiveCache, isPluginId, sha256, table } from './plugin-common.js';
import { ARCHIVE_NAME, isPluginArchive, isWebAddress, moveFolder, nameFromAddress, pluginFolderIn, readArchive, readArchiveFile, unpackArchive } from './plugin-fetch.js';
import { dependenciesOf, manifestOr, readManifest, type Plugin, type PluginDependency, type PluginManifest } from './plugin-manifest.js';
import { projectMarketplaces } from './plugin-marketplaces.js';
import { unanswered } from './plugin-options.js';
import { projectSwitches, SETTINGS_FILES, type Install, type ProjectScope, type Scope, type Switch } from './plugin-project.js';
import { installedIdOf, readInstalled, rootOf, scopesOf, type InstalledRecords } from './plugin-registry.js';
import { versionSatisfies } from './plugin-versions.js';

/**
 * The plugins of a session: the installed ones that are switched on (by the user, or by the
 * settings of the project), and those given for this session alone, as folders or archives.
 */

export interface LoadOptions {
  /** The project folder. Its `.brain/settings.json` and `.brain/settings.local.json` switch plugins on and off for it. */
  cwd?: string;
  /** Which of those two files have a say (`--setting-sources`); both when not given. */
  scopes?: readonly ProjectScope[];
  /**
   * The user agreed to what the project does on its own. Only then does a plugin run that the
   * project switches on: its hooks, servers and programs act without asking. Off always holds.
   */
  agreed?: boolean;
}

/** A plugin the settings switch on that is not installed on this computer. */
export interface MissingPlugin {
  id: string;
  /** The settings file of the project that names it. */
  scope: ProjectScope;
  /** Where its marketplace is, if the project says so. */
  marketplace?: string;
}

export interface LoadedPlugins {
  plugins: Plugin[];
  /** What went wrong, for the user to read. */
  problems: string[];
  /** Plugins the settings of the project switch on that are not installed here. Each is in `problems` too, with how to install it. */
  missing: MissingPlugin[];
  /** What the user may want to know: a project that switches one of the user's plugins off. */
  notes: string[];
}

/** Whether a plugin in use is the one a need names. A plugin of one session will do for any marketplace. */
function provides(plugin: Plugin, need: PluginDependency): boolean {
  const [name, marketplace] = (plugin.id ?? '').split('@');
  return (plugin.name === need.name || name === need.name) && (!need.marketplace || !marketplace || marketplace === need.marketplace);
}

/** Says what a plugin needs that the session does not have. Undefined when it has everything. */
function unmetNeed(plugin: Plugin, loaded: Plugin[], installed: InstalledRecords): string | undefined {
  for (const need of dependenciesOf(plugin.root)) {
    const found = loaded.find((other) => other !== plugin && provides(other, need));
    if (found && need.version && found.version && !versionSatisfies(found.version, need.version)) {
      return `it needs the plugin "${need.name}" in version ${need.version}, and ${found.version} is installed. Update it with: brain plugin update ${found.id ?? need.name}`;
    }
    if (found) continue;
    const have = installedIdOf(installed, need.name);
    if (have) return `it needs the plugin "${need.name}", which is switched off. Switch it on with: brain plugin enable ${have}`;
    const market = need.marketplace ?? plugin.id?.split('@')[1];
    return `it needs the plugin "${need.name}", which is not installed. Install it with: brain plugin install ${need.name}${market ? `@${market}` : ''}`;
  }
  return undefined;
}

/** What `--plugin-dir` names: the folder of a plugin, or an archive of one in a file. */
function sessionPlugin(dir: string): Plugin {
  if (!isWebAddress(dir) && isPluginArchive(dir)) return pluginInArchive(readArchiveFile(dir), dir);
  const root = resolve(dir);
  return { ...readManifest(root), root, source: '--plugin-dir', enabled: true };
}

/**
 * The plugins of a session: the installed ones that are switched on, and the folders
 * given with `--plugin-dir`, which win over an installed plugin of the same name. In
 * place of a folder an archive may be given (a .zip or .tar.gz file), or a plugin that
 * was made ready already (`loadPluginArchive`).
 *
 * With the project folder the project has a say: a plugin its settings switch off is off
 * there, whatever the user set for all projects; one they switch on is on there once the user
 * agreed to what the project does on its own (`agreed`). Only the folder alone is not agreed to.
 */
export function loadPlugins(sessionDirs: Array<string | Plugin> = [], project?: string | LoadOptions): LoadedPlugins {
  const options: LoadOptions = typeof project === 'string' ? { cwd: project } : (project ?? {});
  const problems: string[] = [];
  const notes: string[] = [];
  const missing: MissingPlugin[] = [];
  const said = options.cwd ? projectSwitches(options.cwd, options.scopes) : table<Switch>({});
  const switches = options.agreed ? said : withoutOn(said);
  const installed = readInstalled();
  const byName = new Map<string, Plugin>();
  for (const [id, entry] of Object.entries(installed)) {
    const decided = switches[id];
    if (decided?.scope === 'project' && !decided.on && entry.enabled) notes.push(`This project switches the plugin "${id}" off (.brain/${SETTINGS_FILES.project}).`);
    if (!(decided?.on ?? entry.enabled)) continue;
    const root = rootOf(entry);
    try {
      const manifest = readManifest(root);
      byName.set(manifest.name, { ...manifest, root, source: entry.source, enabled: true, id });
    } catch (err) {
      problems.push(`Plugin ${id} is not loaded: ${(err as Error).message}`);
    }
  }
  const sources = options.cwd ? projectMarketplaces(options.cwd) : {};
  // Installing is the user's own step, so what the project would like installed is said before they agreed to it, too.
  for (const [id, decided] of Object.entries(said)) {
    // What a settings file names is only passed on where it can be the name of a plugin at all.
    if (!decided.on || installed[id] || !isPluginId(id)) continue;
    const [, market = ''] = id.split('@');
    missing.push({ id, scope: decided.scope, marketplace: sources[market] });
    problems.push(`This project uses the plugin "${id}", which is not installed here. Install it with: brain plugin install ${id} --scope ${decided.scope}`);
  }
  for (const given of sessionDirs) {
    try {
      const plugin = typeof given === 'string' ? sessionPlugin(given) : given;
      byName.set(plugin.name, plugin);
    } catch (err) {
      problems.push(`Plugin ${ARCHIVE_NAME.test(String(given)) ? 'archive' : 'folder'} ${String(given)} is not loaded: ${(err as Error).message}`);
    }
  }
  // A plugin works only together with what it needs: without that it is left out, and so is what needs it in turn.
  for (let dropped = true; dropped; ) {
    dropped = false;
    for (const plugin of [...byName.values()]) {
      const lacking = unmetNeed(plugin, [...byName.values()], installed);
      if (!lacking) continue;
      byName.delete(plugin.name);
      problems.push(`Plugin ${plugin.id ?? plugin.name} is not loaded: ${lacking}`);
      dropped = true;
    }
  }
  for (const plugin of byName.values()) {
    const open = unanswered(plugin);
    if (open.length) problems.push(`The plugin "${plugin.id ?? plugin.name}" needs an answer for: ${open.join(', ')}.${plugin.id ? ` Give it with: brain plugin configure ${plugin.id} ${open[0]}=…` : ''}`);
  }
  return { plugins: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), problems, missing, notes };
}

/** What a project switches off, without what it switches on: all it has a say in before the user agreed to it. */
function withoutOn(switches: Record<string, Switch>): Record<string, Switch> {
  return table<Switch>(Object.fromEntries(Object.entries(switches).filter(([, decided]) => !decided.on)));
}

/** An installed plugin, with for whom it is installed and whether a session uses it. */
export interface InstalledPlugin extends Plugin {
  id: string;
  marketplace?: string;
  /** Whether a session uses it: in the project if its folder was given, else anywhere. `enabled` is what the user set for all projects. */
  active: boolean;
  /** What decides that: the user's own switch, or a settings file of the project. */
  decidedBy: Scope;
  /** For whom it is installed. */
  installs: Install[];
  /** It was installed because another plugin needs it. */
  auto: boolean;
}

/** Everything installed, switched on or not. With the project folder: with what the project's settings say about each. */
export function listInstalled(cwd?: string): InstalledPlugin[] {
  const switches = cwd ? projectSwitches(cwd) : table<Switch>({});
  return Object.entries(readInstalled())
    .map(([id, entry]): InstalledPlugin => {
      const root = rootOf(entry);
      let manifest: Partial<PluginManifest> = {};
      try {
        manifest = readManifest(root);
      } catch {
        // listed all the same, so that it can be removed
      }
      const decided = switches[id];
      return {
        ...manifest,
        id,
        name: entry.name,
        root,
        source: entry.source,
        enabled: entry.enabled,
        marketplace: entry.marketplace,
        active: decided?.on ?? entry.enabled,
        decidedBy: decided?.scope ?? 'user',
        installs: scopesOf(entry),
        auto: entry.auto === true,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Makes the plugin in an archive ready for a session: a `.zip` or `.tar.gz` file, or the
 * address of one on the web (`--plugin-dir <file>`, `--plugin-url <address>`). It is
 * unpacked below the plugins folder under the checksum of its content, so the same
 * archive is unpacked only once, however often it is used.
 */
export async function loadPluginArchive(fileOrUrl: string): Promise<Plugin> {
  return pluginInArchive(await readArchive(fileOrUrl), fileOrUrl);
}

/** The plugin in an archive that was read already, unpacked unless it is there from an earlier time. */
function pluginInArchive(data: Buffer, fileOrUrl: string): Plugin {
  const unpacked = join(archiveCache(), sha256(data));
  if (!existsSync(unpacked)) {
    mkdirSync(archiveCache(), { recursive: true });
    // Unpacked beside its place and moved there in one step: a folder under a checksum is always complete.
    const fresh = mkdtempSync(join(archiveCache(), '.unpack-'));
    try {
      unpackArchive(data, fresh, fileOrUrl);
      moveFolder(fresh, unpacked);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  }
  const root = pluginFolderIn(unpacked);
  // Without a name of its own the plugin is called like the folder in the archive, or like the archive.
  const manifest = manifestOr(root, nameFromAddress(root === unpacked ? fileOrUrl : basename(root)));
  return { ...manifest, root, source: isWebAddress(fileOrUrl) ? '--plugin-url' : '--plugin-dir', enabled: true };
}

/** What a session was started with. */
export interface SessionPlugins extends LoadOptions {
  /** `--plugin-dir`: folders of plugins, or archives of them. */
  dirs?: string[];
  /** `--plugin-url`: addresses of archives on the web. */
  urls?: string[];
}

/**
 * The plugins of a session, as `loadPlugins` gives them, where a plugin may also be given
 * as an archive: a file with `--plugin-dir`, an address with `--plugin-url`.
 */
export async function loadSessionPlugins(session: SessionPlugins = {}): Promise<LoadedPlugins> {
  const fetched: Plugin[] = [];
  const problems: string[] = [];
  for (const url of session.urls ?? []) {
    try {
      fetched.push(await loadPluginArchive(url));
    } catch (err) {
      problems.push(`Plugin archive ${url} is not loaded: ${(err as Error).message}`);
    }
  }
  const loaded = loadPlugins([...(session.dirs ?? []), ...fetched], { cwd: session.cwd, scopes: session.scopes, agreed: session.agreed });
  return { ...loaded, problems: [...loaded.problems, ...problems] };
}
