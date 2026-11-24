import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { asList, asShown, asText, checkedName, inside, isFolder, isObject, isTexts, MANIFEST_DIRS, parseObject, PluginError, printable, readJson, type Json } from './plugin-common.js';

/**
 * What a plugin says about itself: its manifest (`.claude-plugin/plugin.json`) and the
 * marketplace entry it was installed by, which brain keeps with its files.
 */

export interface Plugin {
  name: string;
  /** The folder its files are in. */
  root: string;
  version?: string;
  description?: string;
  /** What it was installed from: "name@marketplace", a folder or an address. For this session only: "--plugin-dir" or "--plugin-url". */
  source: string;
  enabled: boolean;
  /** What it is installed as: "name@marketplace", or its name. A plugin of one session has none. */
  id?: string;
}

/** A plugin as far as its parts are concerned: where it is, and what it is called and installed as. */
export type Part = Pick<Plugin, 'root'> & { name?: string; id?: string };
export type NamedPart = Pick<Plugin, 'root' | 'name'> & { id?: string };

/** What a plugin says about itself in a few words. */
export interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
}

/** The first of the manifest folders that holds `file`. */
export function manifestFile(root: string, file: string): string | undefined {
  return MANIFEST_DIRS.map((dir) => join(root, dir, file)).find((candidate) => existsSync(candidate));
}

/**
 * The marketplace entry a plugin was installed from, kept with its files: an entry can name
 * components of the plugin, and it stands in for a manifest the plugin does not have.
 */
export const ENTRY_FILE = join('.brain-plugin', 'marketplace-entry.json');
/** The kinds of components a marketplace entry may add to a plugin that has a manifest. */
export const ENTRY_COMPONENTS = ['commands', 'agents', 'skills', 'hooks', 'outputStyles', 'themes'];

export interface Declared {
  /** The manifest: `plugin.json`, or the marketplace entry where the plugin has none. */
  main: Json;
  /** What the marketplace entry adds to a plugin that has a manifest of its own. */
  added: Json;
  /** The skills the entry names are all there is: the usual `skills/` folder is not looked at. */
  skillsOnly: boolean;
}

/** Reads `plugin.json`. Undefined when the plugin has none. */
function readManifestFile(root: string): Json | undefined {
  const file = manifestFile(root, 'plugin.json');
  if (!file) return undefined;
  try {
    return parseObject(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new PluginError(`Cannot read ${file}: ${(err as Error).message}`);
  }
}

/**
 * Everything a plugin declares, from its manifest and from the marketplace entry it was
 * installed by. Where both say something, the manifest decides the version and the entry
 * decides how the plugin is shown and whether it starts switched on.
 */
function declared(root: string): Declared {
  const own = readManifestFile(root);
  const listed = readJson(join(root, ENTRY_FILE));
  const entry = isObject(listed) ? listed : {};
  if (!own) return { main: entry, added: {}, skillsOnly: entry.skillsOnly === true };
  const main: Json = { ...own, version: own.version ?? entry.version, description: own.description ?? entry.description };
  for (const key of ['defaultEnabled', 'displayName']) if (entry[key] !== undefined) main[key] = entry[key];
  return { main, added: entry, skillsOnly: false };
}

/** The same for reading the parts of a plugin: a manifest that cannot be read declares nothing. */
export function declarations(root: string): Declared {
  try {
    return declared(root);
  } catch {
    return { main: {}, added: {}, skillsOnly: false };
  }
}

/** What a plugin says about itself; one that does not say what it is called is called `fallback`. */
export function manifestOr(root: string, fallback: string): PluginManifest {
  if (!isFolder(root)) throw new PluginError(`${root} is not a folder.`);
  const { main } = declared(root);
  return {
    name: checkedName(asText(main.name) ?? fallback),
    version: typeof main.version === 'string' ? printable(main.version) : undefined,
    description: typeof main.description === 'string' ? printable(main.description) : undefined,
  };
}

/** What a plugin says about itself. Without a manifest it is called like its folder. */
export function readManifest(root: string): PluginManifest {
  return manifestOr(root, basename(resolve(root)));
}

/** Another plugin that a plugin needs in order to work. */
export interface PluginDependency {
  name: string;
  /** Without it: the marketplace of the plugin that has the need. */
  marketplace?: string;
  /** The versions that will do, written as a range: "^1.2.0", ">=2 <3". */
  version?: string;
}

/** What a manifest says a plugin needs: "name", "name@marketplace", or { name, marketplace, version }. */
export function readDependencies(manifest: Json): PluginDependency[] {
  return asList(manifest.dependencies).flatMap((item): PluginDependency[] => {
    if (typeof item === 'string') {
      const [name, marketplace] = item.trim().split('@');
      return name ? [{ name, marketplace: marketplace || undefined }] : [];
    }
    if (!isObject(item)) return [];
    const name = asText(item.name);
    return name ? [{ name, marketplace: asText(item.marketplace), version: asText(item.version) }] : [];
  });
}

/** The needs of the plugin in `root`. */
export const dependenciesOf = (root: string) => readDependencies(declarations(root).main);

/** What a manifest tells about a plugin besides its parts; for showing it. */
export interface PluginInfo extends PluginManifest {
  displayName?: string;
  author?: { name?: string; email?: string; url?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  keywords: string[];
  /** False: the plugin starts switched off when it is installed. */
  defaultEnabled: boolean;
  dependencies: PluginDependency[];
}

export function readPluginInfo(root: string): PluginInfo {
  const { main } = declared(root);
  const author = typeof main.author === 'string' ? { name: main.author } : isObject(main.author) ? main.author : undefined;
  return {
    ...readManifest(root),
    displayName: asShown(main.displayName),
    author: author && { name: asShown(author.name), email: asShown(author.email), url: asShown(author.url) },
    homepage: asShown(main.homepage),
    repository: asShown(main.repository),
    license: asShown(main.license),
    keywords: isTexts(main.keywords) ? main.keywords.map(printable) : [],
    defaultEnabled: main.defaultEnabled !== false,
    dependencies: readDependencies(main),
  };
}

/** What a manifest says under a key. Themes are named under "experimental"; the older place still counts. */
export function declaredAt(manifest: Json, key: string): unknown {
  if (key === 'themes' && isObject(manifest.experimental) && manifest.experimental.themes !== undefined) return manifest.experimental.themes;
  return manifest[key];
}

/** The paths a manifest names, as full paths. What leaves the plugin or does not exist is left out. */
export function namedPaths(root: string, value: unknown): string[] {
  return asList(value)
    .filter((item): item is string => typeof item === 'string' && !/^https?:/i.test(item))
    .map((item) => resolve(root, item))
    .filter((path) => inside(root, path) && existsSync(path));
}
