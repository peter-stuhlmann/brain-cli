import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { extractTarGz, extractZip } from './archive.js';
import { inside, isFolder, MANIFEST_DIRS, MB, PluginError, pluginsDir, readdirNames } from './plugin-common.js';

/**
 * Getting the files of plugins and marketplaces: from Git repositories, from the web, out of
 * archives; and putting folders in place.
 */

/**
 * The limits for everything that is downloaded: how large it may be (also once unpacked),
 * how long it may take, and how often an address may send brain on to another one.
 */
export const PLUGIN_LIMITS = { bytes: 200 * MB, timeoutMs: 60_000, redirects: 5 };

/** Runs Git and returns what it printed. */
export function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((done, fail) => {
    // Nobody is there to type a password: Git fails instead of asking.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    execFile('git', args, { cwd, env, windowsHide: true, timeout: 180_000, maxBuffer: 10_000_000 }, (error, stdout, stderr) => {
      if (!error) return done(String(stdout));
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(new PluginError('Git is needed for this, and it is not installed.'));
      // What Git said last says best what went wrong; where it said nothing, the error does.
      const why = [error.message, ...String(stderr).split('\n')].map((line) => line.trim()).filter(Boolean).pop();
      fail(new PluginError(`git ${args[0]} failed: ${why}`));
    });
  });
}

/** Whether a text is the full address of a Git repository: with a protocol, or the way ssh writes it. */
const isFullAddress = (text: string) => /^(https?|ssh|git|file):\/\//i.test(text) || /^git@/.test(text);
const OWNER_REPO = /^[\w.-]+\/[\w.-]+$/;

/** The address of a Git repository as a marketplace may write it: a full address, or "owner/repo" on GitHub. Anything else is none. */
export function repositoryAddress(named: string): string | undefined {
  if (isFullAddress(named)) return named;
  return OWNER_REPO.test(named) ? `https://github.com/${named}.git` : undefined;
}

/** The same for what the user typed: "owner/repo" means a repository on GitHub, unless it is a folder that exists. */
export function gitAddress(source: string): string | undefined {
  return !isFullAddress(source) && existsSync(source) ? undefined : repositoryAddress(source);
}

/** Whether `named` is "owner/repo". */
export const isOwnerRepo = (named: string) => OWNER_REPO.test(named);

/**
 * Fetches a Git repository into a fresh folder below the plugins folder and returns that
 * folder: the tip of a branch or tag (`ref`), or one commit (`sha`).
 */
export async function fetchRepository(address: string, ref?: string, sha?: string): Promise<string> {
  if (sha !== undefined && !/^[0-9a-f]{7,64}$/i.test(sha)) throw new PluginError(`"${sha}" is not a commit of a Git repository.`);
  // A plugin runs programs: what comes over the network unencrypted could be changed on its way. This computer is fine.
  if (/^(git|http):\/\//i.test(address) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(address)) {
    throw new PluginError(`${address} would be fetched without encryption, and a plugin runs programs. Use its https:// or ssh address.`);
  }
  const target = freshFolder();
  try {
    // A commit can be anywhere in the history, so all of it is fetched; for a branch or a tag its tip is enough.
    await git(['clone', ...(sha ? [] : ['--depth', '1']), ...(ref ? ['--branch', ref] : []), '--', address, target]);
    if (sha) await git(['checkout', '--detach', sha], target);
  } catch (err) {
    rmSync(target, { recursive: true, force: true });
    throw err;
  }
  return target;
}

/** A fresh, empty folder below the plugins folder, for files on their way in. */
export function freshFolder(): string {
  mkdirSync(pluginsDir(), { recursive: true });
  return mkdtempSync(join(pluginsDir(), '.fetch-'));
}

/** What a copy of a plugin leaves behind: what belongs to version control, and what a package manager fetches. */
const LEFT_BEHIND = new Set(['.git', 'node_modules']);

/** The real place of a path, links followed; undefined for a link that leads nowhere. */
function realPlace(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The first link in `folder` (the folders it is in being `above`) that leads nowhere, out of
 * `bounds`, or back up into one of those folders, where a copy that follows links would never end.
 */
function strayLink(folder: string, bounds: string, above: string[] = []): string | undefined {
  const along = [...above, folder];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (LEFT_BEHIND.has(entry.name)) continue;
    const path = join(folder, entry.name);
    const place = entry.isSymbolicLink() ? realPlace(path) : path;
    if (place === undefined || !inside(bounds, place) || along.some((outer) => inside(place, outer))) return path;
    const found = isFolder(place) ? strayLink(place, bounds, along) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * Copies a plugin folder; what belongs to version control stays behind. Links are replaced by
 * what they lead to, so that the copy stands on its own, but only links that stay within
 * `within`, the repository or marketplace the plugin came with: a link out of it would have
 * brain take files of the user (keys, say) for files of the plugin and show them to the model.
 */
export function copyFolder(from: string, to: string, within = from): void {
  const refusal = (link: string) => new PluginError(`The plugin at ${from} has a link that leads out of where it came from, or nowhere: ${link}. Nothing was installed.`);
  const bounds = realpathSync(within);
  const start = realPlace(from);
  if (start === undefined || !inside(bounds, start)) throw refusal(from);
  const stray = strayLink(start, bounds);
  if (stray !== undefined) throw refusal(join(from, relative(start, stray)));
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  cpSync(start, to, { recursive: true, dereference: true, filter: (source) => !LEFT_BEHIND.has(basename(source)) });
}

/** Moves a folder; across drives it is copied. Links stay as they are, as they do when it is moved. */
export function moveFolder(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    // Without verbatimSymlinks, a link within the folder would be made to point into the old one, which goes.
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Puts a folder in the place of another one. What was there is set aside first and only
 * removed once the new folder is in place, so that a move that fails leaves it as it was.
 */
export function replaceFolder(from: string, to: string): void {
  const aside = join(dirname(to), `.${basename(to)}.replaced`);
  rmSync(aside, { recursive: true, force: true });
  let setAside = false;
  if (existsSync(to)) {
    try {
      renameSync(to, aside);
      setAside = true;
    } catch {
      // in use and not to be moved: it is replaced where it is
    }
  }
  try {
    moveFolder(from, to);
  } catch (err) {
    if (setAside) {
      rmSync(to, { recursive: true, force: true });
      renameSync(aside, to);
    }
    throw err;
  }
  rmSync(aside, { recursive: true, force: true });
}

export const isWebAddress = (text: string) => /^https?:\/\//i.test(text);
const sizeText = (bytes: number) => (bytes >= MB ? `${Math.floor(bytes / MB)} MB` : `${bytes} bytes`);
/** The names by which an address means this computer itself. */
export const THIS_COMPUTER = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Checks an address before anything is fetched from it. Only https will do, because what
 * arrives is run later; plain http is taken from this computer itself, and from a registry
 * that was named that way (`plainHttp`).
 */
function checkAddress(address: string, plainHttp: boolean): URL {
  if (!URL.canParse(address)) throw new PluginError(`${address} is not an address brain can download from.`);
  const url = new URL(address);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && (plainHttp || THIS_COMPUTER.test(url.hostname)))) return url;
  throw new PluginError(url.protocol === 'http:' ? `${address} is not fetched: plugins are downloaded over https only.` : `${address} is not fetched: only https addresses are downloaded.`);
}

/** Reads what a server sends, up to the size limit. */
async function readBody(response: Response, address: string): Promise<Buffer> {
  const tooLarge = () => new PluginError(`${address} is larger than ${sizeText(PLUGIN_LIMITS.bytes)}; that is more than brain downloads.`);
  if (Number(response.headers.get('content-length')) > PLUGIN_LIMITS.bytes) throw tooLarge();
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.length;
    if (size > PLUGIN_LIMITS.bytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(Buffer.from(part.value));
  }
  return Buffer.concat(chunks);
}

/** Downloads a file into memory, within `PLUGIN_LIMITS`. An address that sends brain elsewhere is followed a few times. */
export async function download(address: string, options: { plainHttp?: boolean; accept?: string } = {}): Promise<Buffer> {
  const plainHttp = options.plainHttp === true;
  const signal = AbortSignal.timeout(PLUGIN_LIMITS.timeoutMs);
  let url = checkAddress(address, plainHttp);
  try {
    for (let hop = 0; ; hop++) {
      const response = await fetch(url, { redirect: 'manual', signal, headers: { accept: options.accept ?? '*/*' } });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (!location) {
        if (!response.ok) throw new PluginError(`${url.href} cannot be downloaded: the server answered with status ${response.status}.`);
        return await readBody(response, address);
      }
      await response.body?.cancel();
      if (hop >= PLUGIN_LIMITS.redirects) throw new PluginError(`${address} sends brain on to other addresses more than ${PLUGIN_LIMITS.redirects} times.`);
      const next = checkAddress(new URL(location, url).href, plainHttp);
      if (url.protocol === 'https:' && next.protocol !== 'https:') throw new PluginError(`${address} leads from https to an address without it (${next.href}); that is not followed.`);
      url = next;
    }
  } catch (err) {
    if (err instanceof PluginError) throw err;
    const error = err as Error & { cause?: Error };
    if (error.name === 'TimeoutError') throw new PluginError(`${address} took longer than ${Math.round(PLUGIN_LIMITS.timeoutMs / 1000)} seconds to download.`);
    throw new PluginError(`${address} cannot be downloaded: ${error.cause?.message || error.message}`);
  }
}

/** Unpacks a ZIP file or a gzipped tarball, told apart by how they begin. `strip` removes leading folders of a tarball. */
export function unpackArchive(data: Buffer, target: string, what: string, strip = 0): void {
  const zip = data[0] === 0x50 && data[1] === 0x4b;
  const tarball = data[0] === 0x1f && data[1] === 0x8b;
  if (!zip && !tarball) throw new PluginError(`${what} is neither a .zip nor a .tar.gz archive.`);
  try {
    if (zip) extractZip(data, target, { maxBytes: PLUGIN_LIMITS.bytes });
    else extractTarGz(data, target, { strip, maxBytes: PLUGIN_LIMITS.bytes });
  } catch (err) {
    // What archive.ts throws says what is wrong with the archive.
    rmSync(target, { recursive: true, force: true });
    throw new PluginError(`${what} cannot be unpacked: ${(err as Error).message}.`);
  }
}

/** What marks a folder as a plugin. */
const PLUGIN_SIGNS = [...MANIFEST_DIRS, 'skills', 'commands', 'agents', 'hooks', '.mcp.json', '.lsp.json', 'output-styles', 'themes', 'bin', 'SKILL.md'];

/** The folder of the plugin in an unpacked archive: many archives hold nothing but one folder with everything in it. */
export function pluginFolderIn(dir: string): string {
  for (let depth = 0; depth < 3; depth++) {
    const [only, ...more] = readdirNames(dir);
    if (only === undefined || more.length || PLUGIN_SIGNS.includes(only) || !isFolder(join(dir, only))) break;
    dir = join(dir, only);
  }
  return dir;
}

export const ARCHIVE_NAME = /\.(zip|tgz|tar\.gz)$/i;

/** What an address or a file would be called as a plugin: its last part, without what marks it as an archive or a repository. */
export function nameFromAddress(address: string): string {
  const last = address.replace(/[?#].*$/, '').replace(/[\\/]+$/, '').replace(/^.*[\\/:]/, '');
  const name = last.replace(ARCHIVE_NAME, '').replace(/\.git$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return name || 'plugin';
}

/** Whether `what` names the archive of a plugin: a file, or an address on the web, that ends in .zip, .tgz or .tar.gz. */
export function isPluginArchive(what: string): boolean {
  if (!isWebAddress(what)) return ARCHIVE_NAME.test(what) && existsSync(what) && !isFolder(what);
  return URL.canParse(what) && ARCHIVE_NAME.test(new URL(what).pathname);
}

/** The bytes of an archive in a file. */
export function readArchiveFile(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (err) {
    throw new PluginError(`Cannot read ${file}: ${(err as Error).message}`);
  }
}

/** The bytes of an archive: downloaded, or read from a file. */
export async function readArchive(fileOrUrl: string): Promise<Buffer> {
  return isWebAddress(fileOrUrl) ? download(fileOrUrl) : readArchiveFile(fileOrUrl);
}
