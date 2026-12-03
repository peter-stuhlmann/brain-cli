import { existsSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { asText, checkedName, PluginError, pluginsDir } from './plugin-common.js';
import { copyFolder, fetchRepository, freshFolder, gitAddress, isPluginArchive, isWebAddress, moveFolder, nameFromAddress, pluginFolderIn, readArchive, replaceFolder, unpackArchive } from './plugin-fetch.js';
import { declarations, dependenciesOf, readManifest, type Plugin, type PluginDependency } from './plugin-manifest.js';
import { addMarketplace, knownMarketplaceAt, projectMarketplaces, readMarketplaceFile, readMarketplaces, recordInProject, refuseMarketplace, removeMarketplace, sameSource, updateMarketplace, WELL_KNOWN, type Marketplace, type MarketplaceRules } from './plugin-marketplaces.js';
import { keepAnswers, readAnswers, unanswered } from './plugin-options.js';
import { changeScope, describeScope, projectSwitches, switchInScope, type Scope } from './plugin-project.js';
import {
  addScope,
  findInstalled,
  forEachProject,
  forget,
  installedIdOf,
  installFor,
  pluginFolder,
  readInstalled,
  removeEverywhere,
  rootOf,
  sameInstall,
  scopesOf,
  setScopes,
  writeInstalled,
  type Installed,
  type InstalledRecords,
} from './plugin-registry.js';
import { fetchEntry, saveEntry } from './plugin-sources.js';
import { versionSatisfies } from './plugin-versions.js';

/**
 * Installing plugins, with what they need, for the user or for a project; switching them on
 * and off; updating and removing them.
 */

export interface ScopeOptions {
  /** For whom: the user everywhere (the default), everybody who works on the project, or the user in this project alone. */
  scope?: Scope;
  /** The project folder, for the scopes "project" and "local". Without it: where brain was started. */
  cwd?: string;
}

export interface InstallOptions extends ScopeOptions {
  /** From where marketplaces may be added along the way. */
  rules?: MarketplaceRules;
  /** Where the marketplace of the plugin is: a folder or an address. `what` is then the name of the plugin alone. */
  marketplace?: string;
  /** Answers to the questions of the plugin, by key, as they were typed. */
  config?: Record<string, string>;
}

export interface InstallResult extends Plugin {
  id: string;
  scope: Scope;
  /** What was installed or switched on along with it, because the plugin needs it. */
  dependencies: string[];
  /** Marketplaces that were added to find it. */
  marketplaces: Marketplace[];
  /** Questions of the plugin that need an answer and have none yet. */
  unanswered: string[];
}

/** One plugin on its way to being installed. */
interface Step {
  id: string;
  /** What it is listed as: the name in its marketplace, or its own. */
  name: string;
  marketplace?: string;
  /** Where its files end up: below the plugins folder, or the user's own folder. */
  root: string;
  source: string;
  /** Freshly fetched files that wait to be put in place. None when the plugin is used where it is, or is installed already. */
  staged?: string;
}

/** What one call to install has to keep track of. */
interface Job {
  scope: Scope;
  /** The project folder. */
  project: string;
  rules: MarketplaceRules;
  /** Fetch the files again and leave everything else as it is: who uses the plugin, and whether it is on. */
  refresh: boolean;
  installed: InstalledRecords;
  /** What is to be installed, by id: what a plugin needs comes before the plugin. */
  steps: Map<string, Step>;
  /** Folders to remove when the work is done, whatever came of it. */
  temps: string[];
  marketplaces: Marketplace[];
}

/** Where the files of a step are now: fetched and waiting, or in their place. */
const folderOf = (step: Step) => step.staged ?? pluginFolder(step.root);

/** A fresh folder for the files of the plugin `name`, called like it, so that a plugin without a manifest gets its name. */
function stagingFolder(job: Job, name: string): string {
  checkedName(name);
  const temp = freshFolder();
  job.temps.push(temp);
  return join(temp, name);
}

/**
 * The marketplace of that name. One that is not added yet is added if it is well known or the
 * project says where it is. One that is added must still be allowed: the rules can be newer.
 */
async function marketplaceNamed(name: string, job: Job): Promise<Marketplace> {
  const before = readMarketplaces();
  const known = before[name];
  if (known) {
    refuseMarketplace(known, job.rules);
    return known;
  }
  const source = WELL_KNOWN.get(name) ?? projectMarketplaces(job.project)[name];
  if (!source) throw new PluginError(`There is no marketplace "${name}". Add it with: brain plugin marketplace add <folder or address>`);
  const added = await addMarketplace(source, job.rules);
  if (added.name !== name) {
    // Not what was asked for: it does not stay, unless the user had added it before.
    if (!before[added.name]) removeMarketplace(added.name);
    throw new PluginError(`The marketplace at ${source} calls itself "${added.name}", not "${name}". If that is the one you want, add it and install from it: brain plugin install <plugin> --marketplace ${source}`);
  }
  job.marketplaces.push(added);
  return added;
}

/** The marketplace at `source`: one that was added from there already (if it is still allowed), else it is added now. */
async function marketplaceAt(source: string, job: Job): Promise<Marketplace> {
  const known = knownMarketplaceAt(source);
  if (known) {
    refuseMarketplace(known, job.rules);
    return known;
  }
  const added = await addMarketplace(source, job.rules);
  job.marketplaces.push(added);
  return added;
}

async function stageListed(name: string, marketName: string, job: Job): Promise<Step> {
  checkedName(name);
  const marketplace = await marketplaceNamed(checkedName(marketName, 'marketplace'), job);
  const entry = readMarketplaceFile(marketplace.root).plugins.find((candidate) => candidate.name === name);
  if (!entry) throw new PluginError(`The marketplace "${marketName}" has no plugin "${name}".`);
  const staged = stagingFolder(job, name);
  await fetchEntry(entry, marketplace, staged);
  saveEntry(staged, entry, marketplace);
  // A plugin that cannot be read is refused now, while nothing of it is in place yet.
  readManifest(staged);
  const id = `${name}@${marketName}`;
  return { id, name, marketplace: marketName, root: join('cache', marketName, name), source: id, staged };
}

/** A plugin that is not from a marketplace, fetched into a folder called like it. */
function stageDirect(job: Job, fetched: string, source: string, fallbackName: string, move: boolean): Step {
  const staged = stagingFolder(job, asText(declarations(fetched).main.name) ?? fallbackName);
  if (move) moveFolder(fetched, staged);
  else copyFolder(fetched, staged);
  const { name } = readManifest(staged);
  return { id: name, name, root: join('cache', 'direct', name), source, staged };
}

async function stageArchive(what: string, job: Job): Promise<Step> {
  const data = await readArchive(what);
  const unpacked = stagingFolder(job, 'unpacked');
  unpackArchive(data, unpacked, what);
  const folder = pluginFolderIn(unpacked);
  return stageDirect(job, folder, isWebAddress(what) ? what : resolve(what), folder === unpacked ? nameFromAddress(what) : basename(folder), true);
}

/** Gets the plugin that was asked for ready: fetched, but not yet in its place. */
async function stage(what: string, job: Job, marketplaceSource?: string): Promise<Step> {
  if (marketplaceSource) return stageListed(what, (await marketplaceAt(marketplaceSource, job)).name, job);
  const [, listedName, listedMarket] = /^([^@/\\]+)@([^@/\\]+)$/.exec(what) ?? [];
  if (listedName && listedMarket && !existsSync(what)) return stageListed(listedName, listedMarket, job);
  if (isPluginArchive(what)) return stageArchive(what, job);
  const address = gitAddress(what);
  if (address) {
    const fetched = await fetchRepository(address);
    job.temps.push(fetched);
    return stageDirect(job, fetched, address, nameFromAddress(address), false);
  }
  // A folder is used where it is, so that changes to it take effect.
  const root = resolve(what);
  if (!existsSync(root)) throw new PluginError(`${what} is neither "name@marketplace", a folder, an archive, nor the address of a Git repository.`);
  const { name } = readManifest(root);
  return { id: name, name, root, source: root };
}

/** Under which id the plugin `owner` needs is installed, or would be. */
function neededId(need: PluginDependency, ownerMarketplace: string | undefined, installed: InstalledRecords): string | undefined {
  const market = need.marketplace ?? ownerMarketplace;
  return market ? `${need.name}@${market}` : installedIdOf(installed, need.name);
}

/** Refuses a needed plugin whose version is not one the plugin that needs it can work with. */
function refuseVersion(step: Step, need: PluginDependency, owner: Step): void {
  if (!need.version) return;
  const { version } = readManifest(folderOf(step));
  if (version && versionSatisfies(version, need.version)) return;
  throw new PluginError(`The plugin "${owner.id}" needs "${step.id}" in version ${need.version}, but ${version ? `what there is to get is ${version}` : 'it states no version'}. Nothing was installed.`);
}

/** Whether what is installed of a needed plugin will do: its files are there, in a version that fits. */
function willDo(step: Step, need: PluginDependency): boolean {
  if (!existsSync(folderOf(step))) return false;
  if (!need.version) return true;
  const { version } = readManifest(folderOf(step));
  return version !== undefined && versionSatisfies(version, need.version);
}

/** Gets one needed plugin ready: what is installed and will do stays as it is; anything else is fetched from its marketplace. */
async function stageNeeded(id: string, need: PluginDependency, owner: Step, job: Job): Promise<Step> {
  const have = job.installed[id];
  if (have) {
    const kept: Step = { id, name: have.name, marketplace: have.marketplace, root: have.root, source: have.source };
    if (willDo(kept, need)) return kept;
  }
  const at = id.indexOf('@');
  if (at < 0) throw new PluginError(`The plugin "${owner.id}" needs "${id}"${need.version ? ` in version ${need.version}` : ''}, and what is installed of it will not do. Update it first: brain plugin update ${id}`);
  const step = await stageListed(id.slice(0, at), id.slice(at + 1), job);
  refuseVersion(step, need, owner);
  return step;
}

/** Gets ready what a plugin needs, and what that needs in turn. `chain` is the way from the plugin asked for to this one. */
async function stageNeeds(step: Step, chain: string[], job: Job): Promise<void> {
  for (const need of dependenciesOf(folderOf(step))) {
    const id = neededId(need, step.marketplace, job.installed);
    if (!id) throw new PluginError(`The plugin "${step.id}" needs the plugin "${need.name}" and does not say from which marketplace. Install "${need.name}" first.`);
    if (chain.includes(id)) throw new PluginError(`These plugins need each other in a circle: ${[...chain.slice(chain.indexOf(id)), id].join(' → ')}. Nothing was installed.`);
    const planned = job.steps.get(id);
    if (planned) {
      refuseVersion(planned, need, step);
      continue;
    }
    const needed = await stageNeeded(id, need, step, job);
    await stageNeeds(needed, [...chain, id], job);
    job.steps.set(id, needed);
  }
}

/**
 * Puts the fetched files in their place and writes down what is installed for whom. Returns
 * the record of `top`, and what was installed or switched on besides it.
 */
function settle(job: Job, top: Step): { entry: Installed; along: string[] } {
  const { scope, project, installed } = job;
  // A settings file that cannot be changed stops everything before anything is put in place.
  if (scope !== 'user' && !job.refresh) changeScope(project, scope);
  const along: string[] = [];
  /** For an update: the plugin as it was installed. */
  const updated = job.refresh ? installed[top.id] : undefined;
  /** Whether a plugin starts switched on: what is needed always does, the plugin asked for unless its author says otherwise. Read before its files move. */
  const topStartsOn = declarations(folderOf(top)).main.defaultEnabled !== false;
  const startsOn = (step: Step) => step !== top || topStartsOn;

  const place = (step: Step): Installed => {
    if (step.staged) replaceFolder(step.staged, join(pluginsDir(), step.root));
    const before = installed[step.id];
    const entry: Installed = { ...before, name: step.name, marketplace: step.marketplace, root: step.root, source: step.source, enabled: before?.enabled ?? false };
    installed[step.id] = entry;
    if (updated && before) return entry;
    const wasOn = before !== undefined && (scope === 'user' ? before.enabled : projectSwitches(project)[step.id]?.on === true);
    if (step !== top && !wasOn) along.push(step.id);
    // What was asked for by name stays when nothing needs it any more; what came along with it does not have to.
    if (step === top) delete entry.auto;
    else if (!before) entry.auto = true;
    if (updated) {
      // What a new version needs in addition is installed for whoever the plugin is installed for.
      setScopes(entry, scopesOf(updated));
      entry.enabled = updated.enabled;
      return entry;
    }
    setScopes(entry, before ? scopesOf(before) : []);
    addScope(entry, installFor(scope, project));
    if (scope === 'user') entry.enabled = startsOn(step);
    return entry;
  };
  // What a plugin needs is put in place before the plugin.
  const needs = [...job.steps.values()].filter((step) => step !== top);
  needs.forEach(place);
  const entry = place(top);
  writeInstalled(installed);
  if (updated) for (const id of along) forEachProject(updated, (folder, where) => recordInProject(folder, where, id, true, installed[id]?.marketplace));
  else if (scope !== 'user') for (const step of [...needs, top]) recordInProject(project, scope, step.id, startsOn(step), step.marketplace);
  return { entry, along };
}

/** Installs `what`. With `updating`, the id of an installed plugin, its files are fetched again and everything else stays as it is. */
async function installWith(what: string, options: InstallOptions, updating?: string): Promise<InstallResult> {
  const scope = options.scope ?? 'user';
  const project = resolve(options.cwd ?? process.cwd());
  const job: Job = { scope, project, rules: options.rules ?? {}, refresh: updating !== undefined, installed: readInstalled(), steps: new Map(), temps: [], marketplaces: [] };
  try {
    const top = await stage(what, job, options.marketplace);
    if (updating !== undefined && top.id !== updating) {
      throw new PluginError(`What "${updating}" was installed from is now a plugin called "${top.id}". Nothing was changed; install it under its new name with: brain plugin install ${what}`);
    }
    await stageNeeds(top, [top.id], job);
    job.steps.set(top.id, top);
    const answers = readAnswers(folderOf(top), options.config ?? {}, project);
    const { entry, along } = settle(job, top);
    keepAnswers(job.installed, top.id, entry, answers);
    const root = pluginFolder(top.root);
    const switches = scope === 'user' ? {} : projectSwitches(project);
    return {
      ...readManifest(root),
      id: top.id,
      root,
      source: top.source,
      enabled: switches[top.id]?.on ?? entry.enabled,
      scope,
      dependencies: along,
      marketplaces: job.marketplaces,
      unanswered: unanswered({ root, id: top.id }),
    };
  } finally {
    for (const temp of job.temps) rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Installs a plugin: "name@marketplace" from a marketplace, or directly from a folder, an
 * archive (a file or an address), a Git address or "owner/repo". A folder is used where it
 * is, so that changes to it take effect; everything else is copied into the plugins folder.
 *
 * What the plugin needs (`dependencies`) is installed along with it. It is installed for
 * the user unless a scope says otherwise: for a project, the project's settings file names
 * it, and the user's own switch stays as it was.
 */
export async function installPlugin(what: string, options: InstallOptions = {}): Promise<InstallResult> {
  refuseDirect(what, options.rules);
  return installWith(what, options);
}

/** Refuses a plugin that is to come from elsewhere than a marketplace, where an administrator does not allow that. */
function refuseDirect(what: string, rules: MarketplaceRules = {}): void {
  // Where an administrator names the marketplaces plugins may come from, a plugin cannot come from anywhere else.
  const direct = !/^[\w.-]+@[\w.-]+$/.test(what.trim());
  if (direct && rules.allowed) throw new PluginError(`An administrator allows plugins only from the marketplaces ${rules.allowed.join(', ') || '(none)'}: install them as name@marketplace.`);
  if (direct && rules.blocked?.some((blocked) => sameSource(what, blocked))) throw new PluginError(`An administrator has blocked ${what}.`);
}

/**
 * Fetches an installed plugin again from where it came from. For whom it is installed and whether
 * it is on stay as they are. It is fetched only from where an administrator allows it now.
 */
export async function updatePlugin(what: string, options: Pick<InstallOptions, 'rules' | 'cwd'> = {}): Promise<InstallResult> {
  const { id, entry } = findInstalled(readInstalled(), what);
  refuseDirect(entry.source, options.rules);
  if (entry.marketplace) await updateMarketplace(entry.marketplace, options.rules);
  return installWith(entry.source, options, id);
}

export interface UninstallOptions extends ScopeOptions {
  /** Keep the folder the plugin wrote its own data to. */
  keepData?: boolean;
}

/**
 * Removes a plugin from where it was installed for: the user (the default), or a project,
 * whose settings file then no longer names it. Its files go when nobody is left it is
 * installed for.
 */
export function uninstallPlugin(what: string, options: UninstallOptions = {}): string {
  const installed = readInstalled();
  const { id, entry } = findInstalled(installed, what);
  const scope = options.scope ?? 'user';
  const project = resolve(options.cwd ?? process.cwd());
  const here = installFor(scope, project);
  // A project that is gone holds nothing any more: a plugin that was only installed for it can be removed from anywhere.
  const scopes = scopesOf(entry).filter((other) => other.scope === 'user' || existsSync(other.project));
  const listed = scope !== 'user' && switchInScope(project, scope, id, undefined);
  if (scopes.length && !listed && !scopes.some((other) => sameInstall(other, here))) {
    const where = scopes.map((other) => (other.scope === 'user' ? 'you' : `${other.project} (--scope ${other.scope})`)).join(', ');
    throw new PluginError(`The plugin "${id}" is not installed${scope === 'user' ? ' for you' : describeScope(scope)}. It is installed for: ${where}.`);
  }
  const left = scopes.filter((other) => !sameInstall(other, here));
  if (left.length) {
    setScopes(entry, left);
    if (scope === 'user') entry.enabled = false;
  } else {
    forget(installed, id, entry, options.keepData);
  }
  writeInstalled(installed);
  return id;
}

/** The plugins that the installed plugin `entry` needs directly, by the id they are or would be installed under, with their record if they are installed. */
function needsOf(entry: Installed, installed: InstalledRecords): Array<{ id: string; entry?: Installed }> {
  return dependenciesOf(rootOf(entry)).map((need) => {
    const id = neededId(need, entry.marketplace, installed) ?? need.name;
    return { id, entry: installed[id] };
  });
}

export interface SwitchResult {
  id: string;
  /** Where the switch was set. */
  scope: Scope;
  /** What was switched on along with it, because the plugin needs it. */
  also: string[];
}

/**
 * Switches a plugin on or off. Without a scope that is done where the plugin is named
 * already: in the project's own settings file, else in the shared one, else for the user.
 * Switching on also switches on what the plugin needs; switching off is refused while
 * another plugin that is on needs this one.
 */
export function switchPlugin(what: string, on: boolean, options: ScopeOptions = {}): SwitchResult {
  const installed = readInstalled();
  const { id, entry } = findInstalled(installed, what);
  const named = options.cwd === undefined ? undefined : resolve(options.cwd);
  const scope = options.scope ?? (named ? projectSwitches(named)[id]?.scope : undefined) ?? 'user';
  const project = named ?? resolve(process.cwd());
  const isOn = (other: string, record: Installed) => (scope === 'user' ? undefined : projectSwitches(project)[other]?.on) ?? record.enabled;
  const set = (other: string, record: Installed) => {
    if (scope === 'user') record.enabled = on;
    else recordInProject(project, scope, other, on, record.marketplace);
    if (on) addScope(record, installFor(scope, project));
  };

  const also: string[] = [];
  if (on) {
    const seen = new Set([id]);
    const enableNeeds = (owner: string, record: Installed) => {
      for (const need of needsOf(record, installed)) {
        if (!need.entry) throw new PluginError(`The plugin "${owner}" needs the plugin "${need.id}", which is not installed. Install it first: brain plugin install ${need.id}`);
        if (seen.has(need.id)) continue;
        seen.add(need.id);
        enableNeeds(need.id, need.entry);
        if (!isOn(need.id, need.entry)) {
          set(need.id, need.entry);
          also.push(need.id);
        }
      }
    };
    enableNeeds(id, entry);
  } else {
    const dependent = Object.entries(installed).find(([other, record]) => other !== id && isOn(other, record) && needsOf(record, installed).some((need) => need.id === id));
    if (dependent) throw new PluginError(`The plugin "${dependent[0]}" needs "${id}". Switch them off in this order: brain plugin disable ${dependent[0]}, then brain plugin disable ${id}`);
  }
  set(id, entry);
  writeInstalled(installed);
  return { id, scope, also };
}

/**
 * Removes the plugins that were only installed because another one needed them, and that
 * nothing installed needs any more. Returns what was removed.
 */
export function prunePlugins(options: { keepData?: boolean } = {}): string[] {
  const installed = readInstalled();
  const needed = new Set<string>();
  const keep = (id: string, entry: Installed) => {
    if (needed.has(id)) return;
    needed.add(id);
    for (const need of needsOf(entry, installed)) if (need.entry) keep(need.id, need.entry);
  };
  for (const [id, entry] of Object.entries(installed)) if (!entry.auto) keep(id, entry);
  const removed = Object.entries(installed).filter(([id]) => !needed.has(id));
  for (const [id, entry] of removed) removeEverywhere(installed, id, entry, options.keepData);
  return removed.map(([id]) => id);
}
