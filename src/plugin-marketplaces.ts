import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { asText, checkedName, inside, isFolder, isObject, MANIFEST_DIRS, marketplacesFile, NAME, parseObject, PluginError, pluginsDir, printable, readJson, table, unique, writeJson, type Json } from './plugin-common.js';
import { download, fetchRepository, freshFolder, git, gitAddress, isWebAddress, moveFolder, repositoryAddress } from './plugin-fetch.js';
import { manifestFile } from './plugin-manifest.js';
import { changeScope, readScope, switchInScope, type ProjectScope } from './plugin-project.js';
import { readInstalled, removeEverywhere } from './plugin-registry.js';

/**
 * Marketplaces: lists of plugins in `.claude-plugin/marketplace.json`, in a folder, a Git
 * repository, or a file on the web. What was added is written down in `marketplaces.json`;
 * what brain fetched itself is kept below the plugins folder.
 */

export interface Marketplace {
  name: string;
  /** What it was added from: a folder, the address of a Git repository, or of a marketplace file on the web. */
  source: string;
  /** The folder it is in. */
  root: string;
  /** The branch or tag of the repository it is kept at. */
  ref?: string;
}

/** Where a marketplace gets a plugin from, when that is not a folder of its own. */
export interface PluginSource {
  /** "github", "url", "git-subdir", "archive" or "npm". */
  source: string;
  repo?: string;
  url?: string;
  path?: string;
  ref?: string;
  /** A commit of the repository. */
  sha?: string;
  /** For an archive: the checksum it must have. */
  sha256?: string;
  /** For npm: the package, a version (or tag, or range) of it, and the registry it is in. */
  package?: string;
  version?: string;
  registry?: string;
}

/** One plugin as a marketplace lists it. Besides these fields an entry can hold what a manifest holds. */
export interface MarketplaceEntry {
  name: string;
  description?: string;
  /** A path inside the marketplace, or where else to get it. */
  source: string | PluginSource;
  version?: string;
  /** False: the entry is the whole manifest, and a plugin with one of its own is refused. */
  strict?: boolean;
  [field: string]: unknown;
}

export interface MarketplaceRules {
  /** Only marketplaces from these sources may be added. */
  allowed?: string[];
  /** Marketplaces from these sources may not be added. */
  blocked?: string[];
}

/** Marketplaces everybody knows, with where they are. A project need not say where to find them. */
export const WELL_KNOWN = new Map([['claude-plugins-official', 'anthropics/claude-plugins-official']]);

export const readMarketplaces = () => table<Marketplace>(readJson(marketplacesFile()));

/** A marketplace that is nothing but its file, kept on the web. */
export const isHostedFile = (source: string) => isWebAddress(source) && /\.json$/i.test(source.replace(/[?#].*$/, ''));

/** Whether a marketplace entry is fit to be taken: a name that can be a folder name, and a place to get it from. */
function isEntry(entry: unknown): entry is MarketplaceEntry {
  return isObject(entry) && typeof entry.name === 'string' && NAME.test(entry.name) && (typeof entry.source === 'string' || (isObject(entry.source) && typeof entry.source.source === 'string'));
}

export function readMarketplaceFile(root: string): { name: string; plugins: MarketplaceEntry[] } {
  const file = manifestFile(root, 'marketplace.json');
  if (!file) throw new PluginError(`${root} is not a marketplace: it has no .claude-plugin/marketplace.json.`);
  let raw: Json;
  try {
    raw = parseObject(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new PluginError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  const name = checkedName(asText(raw.name) ?? basename(resolve(root)), 'marketplace');
  // A marketplace is written by somebody else. What it lists is only taken where its name can be a folder name and it says where it is.
  const plugins = (Array.isArray(raw.plugins) ? raw.plugins : []).filter(isEntry).map((entry) => ({ ...entry, description: typeof entry.description === 'string' ? printable(entry.description) : undefined }));
  return { name, plugins };
}

/** A source in one spelling: "owner/repo", the https address of that repository and its ssh address are the same place. */
function oneSpelling(source: string): string {
  const ssh = /^git@([^:/]+):(.+)$/.exec(source);
  const address = ssh ? `https://${ssh[1]}/${ssh[2]}` : (repositoryAddress(source) ?? source);
  return address.replace(/\.git$/, '').replace(/[\\/]+$/, '').toLowerCase();
}

export const sameSource = (a: string, b: string) => oneSpelling(a) === oneSpelling(b);

/** Where a marketplace is to be added from, read from what the user typed. */
type MarketplacePlace =
  /** A Git repository, at a branch or tag written behind a "#", or a marketplace file on the web. */
  | { address: string; hosted: boolean; ref?: string }
  /** A folder of the user. */
  | { root: string };

function marketplacePlace(source: string): MarketplacePlace {
  if (isHostedFile(source)) return { address: source, hosted: true };
  const [, base = source, ref] = /^(.*?)#([^#]+)$/.exec(source) ?? [];
  const address = gitAddress(base);
  if (address) return { address, hosted: false, ref };
  // The file of a marketplace may be named in place of the folder it belongs to.
  const path = resolve(source);
  const named = existsSync(path) && !isFolder(path) && MANIFEST_DIRS.includes(basename(dirname(path)));
  return { root: named ? dirname(dirname(path)) : path };
}

/** What a marketplace at that place is recorded as coming from. */
const sourceOf = (place: MarketplacePlace) => ('address' in place ? place.address : place.root);

/** Fetches a marketplace file from the web into a folder of its own. */
async function fetchMarketplaceFile(address: string, folder: string): Promise<void> {
  const text = (await download(address, { accept: 'application/json' })).toString('utf8');
  try {
    parseObject(text);
  } catch (err) {
    throw new PluginError(`${address} is not a marketplace file: ${(err as Error).message}`);
  }
  rmSync(folder, { recursive: true, force: true });
  const manifestDir = join(folder, '.claude-plugin');
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(join(manifestDir, 'marketplace.json'), text);
}

/** Fetches a marketplace file from the web into a fresh folder below the plugins folder and returns that folder. */
async function fetchHostedMarketplace(address: string): Promise<string> {
  const folder = freshFolder();
  try {
    await fetchMarketplaceFile(address, folder);
    return folder;
  } catch (err) {
    rmSync(folder, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Refuses a marketplace whose name is taken: by a well-known marketplace it is not, by a
 * marketplace that was added from elsewhere (plugins installed from that one would be
 * updated from this one), or by brain itself.
 */
function refuseTakenName(name: string, source: string, known: Record<string, Marketplace>): void {
  const owner = WELL_KNOWN.get(name);
  if (owner && !sameSource(source, owner)) throw new PluginError(`The name "${name}" belongs to the marketplace ${owner}. A marketplace from elsewhere needs another name.`);
  // Plugins that were installed without a marketplace are kept in a folder of this name.
  if (name === 'direct') throw new PluginError('A marketplace cannot be called "direct": brain keeps that name for plugins that are installed without a marketplace.');
  const taken = known[name];
  if (taken && !sameSource(taken.source, source)) {
    throw new PluginError(`There is a marketplace "${name}" already, from ${taken.source}. If this one is to take its place, remove that one first: brain plugin marketplace remove ${name}`);
  }
}

/** Why an administrator does not allow the marketplace at `source`, if they do not: it is matched in each spelling of it. */
function refusalOf(source: string, place: MarketplacePlace, rules: MarketplaceRules): string | undefined {
  const named = unique([source, source.replace(/#[^#]+$/, ''), ...('address' in place ? [place.address] : [])]);
  const matches = (listed: string) => named.some((name) => sameSource(name, listed));
  if (rules.blocked?.some(matches)) return `An administrator has blocked the marketplace ${source}.`;
  if (rules.allowed && !rules.allowed.some(matches)) return `An administrator allows marketplaces only from: ${rules.allowed.join(', ') || '(none)'}.`;
  return undefined;
}

/**
 * Why an administrator does not allow a marketplace that was added already, if they do not. The
 * rules can be newer than the marketplace: what it offers is then neither fetched nor installed.
 */
export function marketplaceRefusal(marketplace: Marketplace, rules: MarketplaceRules): string | undefined {
  const source = marketplace.ref ? `${marketplace.source}#${marketplace.ref}` : marketplace.source;
  return refusalOf(source, marketplacePlace(source), rules);
}

/** Refuses a marketplace that was added already, but that an administrator does not allow. */
export function refuseMarketplace(marketplace: Marketplace, rules: MarketplaceRules): void {
  const why = marketplaceRefusal(marketplace, rules);
  if (why) throw new PluginError(why);
}

/** Fetches the marketplace at a Git address or on the web, puts it below the plugins folder and returns that folder. */
async function fetchMarketplace(address: string, hosted: boolean, ref: string | undefined, known: Record<string, Marketplace>): Promise<string> {
  const fetched = hosted ? await fetchHostedMarketplace(address) : await fetchRepository(address, ref);
  try {
    const { name } = readMarketplaceFile(fetched);
    refuseTakenName(name, address, known);
    const root = join(pluginsDir(), 'marketplaces', name);
    moveFolder(fetched, root);
    return root;
  } catch (err) {
    rmSync(fetched, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Adds a marketplace: a folder (or its marketplace.json), a Git address or "owner/repo" on
 * GitHub, each of the two with "#branch-or-tag" if wanted, or the https address of a
 * marketplace.json on the web.
 */
export async function addMarketplace(source: string, rules: MarketplaceRules = {}): Promise<Marketplace> {
  const place = marketplacePlace(source);
  const from = sourceOf(place);
  const why = refusalOf(source, place, rules);
  if (why) throw new PluginError(why);
  const known = readMarketplaces();
  if (!('address' in place) && !existsSync(place.root)) throw new PluginError(`${source} is neither a folder nor the address of a Git repository.`);
  const root = 'address' in place ? await fetchMarketplace(place.address, place.hosted, place.ref, known) : place.root;
  const { name } = readMarketplaceFile(root);
  refuseTakenName(name, from, known);
  const ref = 'address' in place ? place.ref : undefined;
  const marketplace: Marketplace = { name, source: from, root, ...(ref ? { ref } : {}) };
  writeJson(marketplacesFile(), { ...known, [name]: marketplace });
  return marketplace;
}

/** The marketplace at `source`: one that was added from there already, else undefined. */
export function knownMarketplaceAt(source: string): Marketplace | undefined {
  const place = marketplacePlace(source);
  const ref = 'address' in place ? place.ref : undefined;
  return Object.values(readMarketplaces()).find((marketplace) => sameSource(marketplace.source, sourceOf(place)) && marketplace.ref === ref);
}

/**
 * Fetches a marketplace that came from a Git repository or from the web again. One from a folder
 * is always current. One an administrator does not allow (any more) is not fetched.
 */
export async function updateMarketplace(name: string, rules: MarketplaceRules = {}): Promise<Marketplace> {
  const marketplace = readMarketplaces()[name];
  if (!marketplace) throw new PluginError(`There is no marketplace "${name}".`);
  refuseMarketplace(marketplace, rules);
  if (isHostedFile(marketplace.source)) await fetchMarketplaceFile(marketplace.source, marketplace.root);
  else if (gitAddress(marketplace.source) && existsSync(join(marketplace.root, '.git'))) await git(['pull', '--ff-only', '--depth', '1'], marketplace.root);
  return marketplace;
}

/**
 * Removes a marketplace. What was installed from it stays, unless `plugins` is set: then it
 * is removed too, for the user and from every project it was installed for.
 */
export function removeMarketplace(name: string, options: { plugins?: boolean } = {}): string[] {
  const known = readMarketplaces();
  const marketplace = known[name];
  if (!marketplace) throw new PluginError(`There is no marketplace "${name}".`);
  const installed = readInstalled();
  const removed = options.plugins ? Object.entries(installed).filter(([, entry]) => entry.marketplace === name) : [];
  for (const [id, entry] of removed) removeEverywhere(installed, id, entry);
  // Only what brain fetched itself is deleted; a folder of the user stays.
  if (inside(pluginsDir(), marketplace.root)) rmSync(marketplace.root, { recursive: true, force: true });
  delete known[name];
  writeJson(marketplacesFile(), known);
  return removed.map(([id]) => id);
}

// ---------------------------------------------------------------------------------------------
// Marketplaces in the settings of a project.

/** How a settings file names where a marketplace is, so that others who work on the project can add it. */
function marketplaceSetting(marketplace: Marketplace, cwd: string): Json {
  const github = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(marketplace.source);
  const ref = marketplace.ref ? { ref: marketplace.ref } : {};
  if (github) return { source: { source: 'github', repo: github[1], ...ref } };
  if (isHostedFile(marketplace.source)) return { source: { source: 'url', url: marketplace.source } };
  if (repositoryAddress(marketplace.source)) return { source: { source: 'git', url: marketplace.source, ...ref } };
  // A folder inside the project is named from the project, so that it is found wherever the project is.
  const path = inside(cwd, marketplace.root) ? `./${relative(cwd, marketplace.root).split(sep).join('/')}` : marketplace.root;
  return { source: { source: 'directory', path } };
}

/** Where a marketplace is, as a settings file names it; in the form `addMarketplace` takes. */
function marketplaceAddress(setting: unknown, cwd: string): string | undefined {
  if (typeof setting === 'string') return setting;
  const source: Json = isObject(setting) ? (isObject(setting.source) ? setting.source : setting) : {};
  const ref = asText(source.ref);
  const at = ref ? `#${ref}` : '';
  const repo = asText(source.repo);
  const url = asText(source.url);
  const path = asText(source.path);
  if (source.source === 'github' && repo) return `${repo}${at}`;
  if (source.source === 'git' && url) return `${url}${at}`;
  if (source.source === 'url' && url) return url;
  if ((source.source === 'directory' || source.source === 'file') && path) return resolve(cwd, path);
  return undefined;
}

/** The marketplaces the settings of a project name (`extraKnownMarketplaces`), with where they are. */
export function projectMarketplaces(cwd: string): Record<string, string> {
  const named = { ...readScope(cwd, 'project').extraKnownMarketplaces, ...readScope(cwd, 'local').extraKnownMarketplaces };
  const found = table<string>({});
  for (const [name, setting] of Object.entries(named)) {
    const address = marketplaceAddress(setting, cwd);
    if (address) found[name] = address;
  }
  return found;
}

/**
 * Says in a settings file of a project that a plugin is on or off there. Where the shared
 * file switches a plugin on, it also says where the marketplace of the plugin is, unless
 * everybody knows that: others who work on the project have to be able to install it.
 */
export function recordInProject(cwd: string, scope: ProjectScope, id: string, on: boolean, marketName: string | undefined): void {
  switchInScope(cwd, scope, id, on);
  const marketplace = marketName && !WELL_KNOWN.has(marketName) ? readMarketplaces()[marketName] : undefined;
  if (scope !== 'project' || !on || !marketplace) return;
  changeScope(cwd, scope, (settings) => {
    const known: Json = isObject(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {};
    settings.extraKnownMarketplaces = { ...known, [marketplace.name]: known[marketplace.name] ?? marketplaceSetting(marketplace, cwd) };
  });
}
