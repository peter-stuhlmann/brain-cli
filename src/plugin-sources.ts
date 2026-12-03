import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { asText, inside, isObject, parseObject, PluginError, samePath, sha256, type Json } from './plugin-common.js';
import { copyFolder, download, fetchRepository, isOwnerRepo, moveFolder, pluginFolderIn, repositoryAddress, unpackArchive } from './plugin-fetch.js';
import { declaredAt, ENTRY_COMPONENTS, ENTRY_FILE, manifestFile } from './plugin-manifest.js';
import { isHostedFile, type Marketplace, type MarketplaceEntry, type PluginSource } from './plugin-marketplaces.js';
import { compareVersions, parseVersion, versionSatisfies } from './plugin-versions.js';

/**
 * Getting the files of a plugin a marketplace lists, from wherever the marketplace says it
 * is: a folder of the marketplace, a Git repository, an archive on the web, an npm package.
 */

/** The plugin of a marketplace that is one of its own folders. */
function fetchFolder(entry: MarketplaceEntry, source: string, marketplace: Marketplace, target: string): void {
  if (isHostedFile(marketplace.source)) throw new PluginError(`The marketplace "${marketplace.name}" is a single file from the web, so the plugin "${entry.name}", a folder beside it, cannot be fetched.`);
  const from = resolve(marketplace.root, source);
  if (!inside(marketplace.root, from)) throw new PluginError(`The plugin "${entry.name}" points outside its marketplace.`);
  if (!existsSync(from)) throw new PluginError(`The marketplace lists "${entry.name}" at ${source}, which does not exist.`);
  copyFolder(from, target, marketplace.root);
}

/** The plugin of a marketplace that is a Git repository, or a folder of one. */
async function fetchFromGit(entry: MarketplaceEntry, source: PluginSource, target: string): Promise<void> {
  const named = source.source === 'github' ? source.repo : source.url;
  // Git is only ever given an address: never something it would run, or read as an option.
  const address = typeof named === 'string' && (source.source !== 'github' || isOwnerRepo(named)) ? repositoryAddress(named) : undefined;
  if (!address) throw new PluginError(`The plugin "${entry.name}" names no Git repository brain can fetch. A full address works, and "owner/repo" for GitHub.`);
  const fetched = await fetchRepository(address, asText(source.ref), source.sha === undefined ? undefined : String(source.sha));
  try {
    const from = source.source === 'git-subdir' && typeof source.path === 'string' ? resolve(fetched, source.path) : fetched;
    if (!inside(fetched, from) || !existsSync(from)) throw new PluginError(`The plugin "${entry.name}" names a folder that is not in its repository.`);
    copyFolder(from, target, fetched);
  } finally {
    rmSync(fetched, { recursive: true, force: true });
  }
}

/** The plugin of a marketplace that is an archive on the web. A checksum the marketplace gives has to match. */
async function fetchFromArchive(entry: MarketplaceEntry, source: PluginSource, target: string): Promise<void> {
  if (typeof source.url !== 'string') throw new PluginError(`The plugin "${entry.name}" is an archive, and its marketplace does not say where ("url").`);
  const data = await download(source.url);
  const sum = sha256(data);
  if (source.sha256 !== undefined && String(source.sha256).trim().toLowerCase() !== sum) {
    throw new PluginError(`The archive of the plugin "${entry.name}" is not the one its marketplace lists: its checksum is ${sum}, the marketplace says ${String(source.sha256).trim()}. It was not installed.`);
  }
  const unpacked = `${target}.unpacked`;
  try {
    unpackArchive(data, unpacked, `The archive of the plugin "${entry.name}"`);
    moveFolder(pluginFolderIn(unpacked), target);
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
}

const NPM_NAME = /^(@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;
/** The checksums a registry gives, the strongest first. */
const CHECKSUMS = ['sha512', 'sha384', 'sha256', 'sha1'];

/** The registry npm packages come from, unless a marketplace names another: the one npm itself is set to use. */
export const npmRegistry = (env: NodeJS.ProcessEnv = process.env) => env.npm_config_registry || env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org';

/** The version of a package to take: the one asked for (a version, a tag or a range), else the latest. */
function chooseVersion(versions: Json, tags: Json, wanted: string | undefined): string | undefined {
  const latest = asText(tags.latest);
  if (!wanted) return latest && versions[latest] ? latest : undefined;
  if (versions[wanted]) return wanted;
  const tagged = asText(tags[wanted]);
  if (tagged && versions[tagged]) return tagged;
  const fitting = Object.keys(versions).flatMap((version) => {
    const parsed = parseVersion(version);
    return parsed && versionSatisfies(version, wanted) ? [{ version, parsed }] : [];
  });
  return fitting.sort((a, b) => compareVersions(a.parsed, b.parsed)).pop()?.version;
}

/** Compares a downloaded package with the checksum its registry gives for it, the strongest one there is. */
function checkPackage(data: Buffer, dist: Json, what: string): void {
  const wrong = () => new PluginError(`The package ${what} is not the one its registry lists: the checksum does not match. It was not installed.`);
  const sums = (asText(dist.integrity) ?? '').split(/\s+/).flatMap((text) => {
    const [, algorithm, digest] = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(text) ?? [];
    return algorithm && digest ? [{ algorithm, digest }] : [];
  });
  const [best] = sums.sort((a, b) => CHECKSUMS.indexOf(a.algorithm) - CHECKSUMS.indexOf(b.algorithm));
  if (best) {
    if (createHash(best.algorithm).update(data).digest('base64') !== best.digest) throw wrong();
    return;
  }
  const shasum = asText(dist.shasum);
  if (!shasum) throw new PluginError(`The registry gives no checksum for the package ${what}, so it is not installed.`);
  if (createHash('sha1').update(data).digest('hex') !== shasum.toLowerCase()) throw wrong();
}

/** Reads what a registry says, which has to be a JSON object. */
function readListing(data: Buffer, what: string): Json {
  try {
    return parseObject(data.toString('utf8'));
  } catch (err) {
    throw new PluginError(`${what} cannot be read: ${(err as Error).message}`);
  }
}

/**
 * The plugin of a marketplace that is an npm package. Its files are taken from the package
 * as they are: nothing of it is run, and nothing it depends on is installed.
 */
async function fetchFromNpm(entry: MarketplaceEntry, source: PluginSource, target: string): Promise<void> {
  const name = source.package;
  if (typeof name !== 'string' || !NPM_NAME.test(name)) throw new PluginError(`The plugin "${entry.name}" is an npm package, and its marketplace names none that npm would accept ("package").`);
  const registry = (asText(source.registry) ?? npmRegistry()).replace(/\/+$/, '');
  // Plain http only where the registry was named that way: one reached over https sends its packages over https, too.
  const plainHttp = /^http:/i.test(registry);
  const listing = await download(`${registry}/${name.replace('/', '%2F')}`, { plainHttp, accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*' });
  const packument = readListing(listing, `What ${registry} says about the package ${name}`);
  const versions = isObject(packument.versions) ? packument.versions : {};
  const version = chooseVersion(versions, isObject(packument['dist-tags']) ? packument['dist-tags'] : {}, asText(source.version));
  if (!version) throw new PluginError(`${registry} has no version of the package ${name}${source.version ? ` that fits "${source.version}"` : ''}.`);
  const release = versions[version];
  const dist = isObject(release) && isObject(release.dist) ? release.dist : {};
  if (typeof dist.tarball !== 'string') throw new PluginError(`${registry} does not say where to get ${name}@${version}.`);
  const data = await download(dist.tarball, { plainHttp });
  checkPackage(data, dist, `${name}@${version}`);
  // An npm tarball keeps everything in a folder "package".
  unpackArchive(data, target, `The package ${name}@${version}`, 1);
}

/** Puts the files of a marketplace entry into `target`. */
export async function fetchEntry(entry: MarketplaceEntry, marketplace: Marketplace, target: string): Promise<void> {
  const source = entry.source;
  if (typeof source === 'string') return fetchFolder(entry, source, marketplace, target);
  switch (source.source) {
    case 'github':
    case 'url':
    case 'git-subdir':
      return fetchFromGit(entry, source, target);
    case 'archive':
      return fetchFromArchive(entry, source, target);
    case 'npm':
      return fetchFromNpm(entry, source, target);
    case 'command':
      // The command would run with everything the user may do, before anybody saw what the plugin is.
      throw new PluginError(`The plugin "${entry.name}" is made by a command its marketplace names. brain does not run such commands; ask for the plugin as a folder, a repository, an archive or an npm package.`);
    default:
      throw new PluginError(`The plugin "${entry.name}" comes from a kind of source brain cannot fetch (${source.source}). Folders, Git repositories, archives and npm packages work.`);
  }
}

/**
 * Keeps the marketplace entry with the files of a plugin (see `ENTRY_FILE`). An entry that
 * says it is the whole manifest ("strict": false) and names components cannot go together
 * with a plugin that has a manifest of its own.
 */
export function saveEntry(folder: string, entry: MarketplaceEntry, marketplace: Marketplace): void {
  const { source, strict, ...rest } = entry;
  if (strict === false && manifestFile(folder, 'plugin.json') && ENTRY_COMPONENTS.some((key) => declaredAt(rest, key) !== undefined)) {
    throw new PluginError(`Plugin ${entry.name} has conflicting manifests: its marketplace entry is marked "strict": false and names components, and the plugin has a plugin.json of its own.`);
  }
  // An entry for the marketplace's own folder that names skills means those skills and no others.
  const skillsOnly = typeof source === 'string' && samePath(resolve(marketplace.root, source), resolve(marketplace.root)) && rest.skills !== undefined;
  writeOwnFile(folder, ENTRY_FILE, { ...rest, ...(skillsOnly ? { skillsOnly } : {}) });
}

/**
 * Writes a file of brain's own into the folder of a fetched plugin. A repository can hold
 * links, and one in the way of the file could lead anywhere on the computer: it is removed.
 */
function writeOwnFile(folder: string, path: string, value: unknown): void {
  const parts = path.split(sep);
  let at = folder;
  parts.forEach((part, i) => {
    at = join(at, part);
    const last = i === parts.length - 1;
    const stats = lstatSync(at, { throwIfNoEntry: false });
    if (stats && (stats.isSymbolicLink() || stats.isDirectory() === last)) rmSync(at, { recursive: true, force: true });
    if (!last) mkdirSync(at, { recursive: true });
  });
  writeFileSync(at, `${JSON.stringify(value, null, 2)}\n`);
}
