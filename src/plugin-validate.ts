import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { HOOK_EVENTS } from './hooks.js';
import { asList, asText, inside, isFolder, isObject, isTexts, MANIFEST_DIRS, NAME, parseJson, parseObject, PluginError, readText, unique, type Json } from './plugin-common.js';
import { isWebAddress, THIS_COMPUTER } from './plugin-fetch.js';
import { declaredAt, manifestFile, namedPaths } from './plugin-manifest.js';
import { declaredOptions, isConfigValue, OPTION_FIELDS, OPTION_KEY, OPTION_TYPES } from './plugin-options.js';
import { declaredLspServers, readLspServer, settingsFrom } from './plugin-parts.js';
import { ANSWER_PLACEHOLDER, FOLDER_PLACEHOLDER, usesAnswer } from './plugin-placeholders.js';
import { isRange } from './plugin-versions.js';

/**
 * `brain plugin validate`: checks a plugin or a marketplace before it is passed on, the way
 * Claude Code checks them, and says what brain does differently.
 */

/** One thing `brain plugin validate` found. A note is something to know, not something wrong. */
export interface Finding {
  level: 'error' | 'warning' | 'note';
  /** Where: a field of the manifest, or a file. */
  where: string;
  message: string;
}

/** What `brain plugin validate` found about a plugin or a marketplace. */
export type Validation = PluginValidation | MarketplaceValidation;

interface Checked {
  name: string;
  /** The folder that was checked. */
  root: string;
  findings: Finding[];
}

export interface PluginValidation extends Checked {
  kind: 'plugin';
  version?: string;
}

export interface MarketplaceValidation extends Checked {
  kind: 'marketplace';
  /** How many plugins it lists. */
  plugins: number;
}

type Say = (level: Finding['level'], where: string, message: string) => void;

const MANIFEST_FIELDS = [
  '$schema', 'name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'metadata', 'icon',
  'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'defaultEnabled', 'engines', 'dependencies', 'network', 'userConfig',
  'types', 'channels', 'skills', 'commands', 'agents', 'hooks', 'mcpServers', 'lspServers', 'outputStyles', 'workflows', 'experimental', 'themes', 'monitors',
];
/** What only the directory of plugins reads; a marketplace entry may not hold these. */
const LISTING_FIELDS = ['icon', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl'];
const ENTRY_FIELDS = [...MANIFEST_FIELDS.filter((field) => !LISTING_FIELDS.includes(field)), 'source', 'strict', 'category', 'tags'];
const MARKETPLACE_FIELDS = ['$schema', 'name', 'owner', 'plugins', 'description', 'version', 'metadata'];
/** The parts of a plugin that brain has no use for. They do no harm. */
const UNUSED: Record<string, string> = {
  workflows: 'workflows',
  channels: 'channels (their questions are asked all the same)',
  types: 'the types of a mod',
  monitors: 'monitors',
};

/** A collector of findings, and the function that adds to it. */
function findingsList(): { findings: Finding[]; say: Say } {
  const findings: Finding[] = [];
  return { findings, say: (level, where, message) => void findings.push({ level, where, message }) };
}

/** Whether a text holds characters that do not show, or that turn the direction of reading around: with them one name can look like another. */
function hasHidden(text: string): boolean {
  return [...text].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  });
}

/** Checks what a name may contain. */
function checkName(name: unknown, say: Say): name is string {
  if (typeof name !== 'string' || !name.trim()) say('error', 'name', 'A name is needed.');
  else if (/[\s@:/\\]/.test(name) || hasHidden(name)) say('error', 'name', `"${name}" may not contain spaces, "@", ":" or path separators.`);
  else if (!NAME.test(name)) say('error', 'name', `"${name}" may only contain letters, digits, "-", "_" and ".".`);
  else {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) say('warning', 'name', `"${name}" is not kebab-case: small letters and digits, joined by "-".`);
    return true;
  }
  return false;
}

/** Checks that the name a plugin gives itself does not pass as one of Anthropic's plugins, the way Claude Code checks it. */
function checkNameIsOwn(name: string, say: Say): void {
  const words = name.toLowerCase().split(/[-_.]+/).filter(Boolean);
  const plain = words.join('-');
  const theirs = (word: string | undefined) => word === 'claude' || word === 'anthropic' || word === 'anthropics';
  const official = words.some((word, i) => word === 'official' && (theirs(words[i - 1]) || theirs(words[i + 1])));
  if (/^(claude|anthropics?|cc-plugin)-/.test(plain) || ['claude', 'anthropic', 'anthropics', 'claude-code', 'claude-mods'].includes(plain) || official) {
    say('error', 'name', `Plugin name "${name}" is reserved: it passes as one of Anthropic's own`);
  } else if (words.some(theirs)) {
    say('warning', 'name', `Plugin name "${name}" reads as one of Anthropic's own`);
  }
}

/** Checks what a manifest says about the plugin besides its parts. */
function checkFacts(manifest: Json, say: Say): void {
  for (const key of ['version', 'description', 'displayName', 'repository', 'license']) if (manifest[key] !== undefined && typeof manifest[key] !== 'string') say('error', key, 'This has to be a text.');
  for (const key of ['version', 'description', 'author']) if (manifest[key] === undefined) say('warning', key, `The manifest has no "${key}".`);
  if (manifest.author !== undefined && !(isObject(manifest.author) && asText(manifest.author.name))) say('error', 'author', 'This has to be an object with a "name"; "email" and "url" may follow.');
  if (manifest.homepage !== undefined && !(typeof manifest.homepage === 'string' && URL.canParse(manifest.homepage))) say('error', 'homepage', 'This has to be a web address.');
  if (manifest.keywords !== undefined && !isTexts(manifest.keywords)) say('error', 'keywords', 'This has to be a list of texts.');
  if (manifest.defaultEnabled !== undefined && typeof manifest.defaultEnabled !== 'boolean') say('error', 'defaultEnabled', 'This is true or false.');
  for (const key of Object.keys(manifest).filter((field) => !MANIFEST_FIELDS.includes(field))) say('warning', key, 'Unknown field; it is ignored.');
  for (const key of ['themes', 'monitors']) if (manifest[key] !== undefined) say('warning', key, `This belongs under "experimental": { "${key}": … }.`);
  const unused: Json = { ...manifest, monitors: manifest.monitors ?? (isObject(manifest.experimental) ? manifest.experimental.monitors : undefined) };
  for (const [key, what] of Object.entries(UNUSED)) if (unused[key] !== undefined) say('note', key, `brain has no use for ${what}.`);
  asList(manifest.dependencies).forEach((need, i) => {
    const fine = typeof need === 'string' ? /^[^@\s]+(@[^@\s]+)?$/.test(need) : isObject(need) && asText(need.name) !== undefined;
    if (!fine) return say('error', `dependencies[${i}]`, 'A needed plugin is written "name", "name@marketplace" or { "name": …, "marketplace": …, "version": … }.');
    const range = isObject(need) ? need.version : undefined;
    if (range !== undefined && !(typeof range === 'string' && isRange(range))) say('error', `dependencies[${i}].version`, `"${String(range)}" is not a range of versions such as "^1.2.0".`);
  });
}

/** Checks one path of a manifest: it starts with "./", stays inside the plugin and exists. Returns the full path if it does. */
function checkPath(root: string, where: string, path: unknown, say: Say): string | undefined {
  if (typeof path !== 'string') return void say('error', where, 'A path has to be a text.');
  if (path !== '.' && !path.startsWith('./')) return void say('error', where, `${path}: a path starts with "./" and leads from the folder of the plugin.`);
  if (path.split(/[\\/]/).includes('..')) return void say('error', where, `Path contains ".." which could be a path traversal attempt: ${path}`);
  // Starting with "./" and without "..", the path stays inside the plugin.
  const full = resolve(root, path);
  if (!existsSync(full)) return void say('error', where, `Path not found: ${path}`);
  return full;
}

/** Checks the places a manifest names for the parts of the plugin. */
function checkPlaces(root: string, manifest: Json, say: Say): void {
  const check = (key: string, value: unknown, test?: (full: string, path: string) => string | undefined) => {
    asList(value).forEach((path, i) => {
      if (isObject(path) || (typeof path === 'string' && isWebAddress(path))) return; // settings written out, or a bundle on the web
      const where = Array.isArray(value) ? `${key}[${i}]` : key;
      const full = checkPath(root, where, path, say);
      const wrong = full && test?.(full, String(path));
      if (wrong) say('error', where, wrong);
    });
  };
  const json = (full: string, path: string) => (/\.json$/i.test(full) && !isFolder(full) ? undefined : `${path} has to be a .json file.`);
  check('skills', manifest.skills, (full, path) => (isFolder(full) ? undefined : `${path} has to be a folder.`));
  check('agents', manifest.agents, (full, path) => (/\.md$/i.test(full) && !isFolder(full) ? undefined : `${path} has to be a .md file; folders are not taken here.`));
  check('outputStyles', manifest.outputStyles);
  check('experimental.themes', declaredAt(manifest, 'themes'));
  check('hooks', manifest.hooks, json);
  check('lspServers', manifest.lspServers, json);
  check('mcpServers', manifest.mcpServers, (full, path) => (/\.(mcpb|dxt)$/i.test(full) ? undefined : json(full, path)));
  for (const bundle of asList(manifest.mcpServers).filter((item) => typeof item === 'string' && /\.(mcpb|dxt)$/i.test(item.replace(/[?#].*$/, '')))) say('note', 'mcpServers', `brain does not unpack MCP bundles; ${String(bundle)} is left out.`);
  if (isObject(manifest.commands)) {
    for (const [name, command] of Object.entries(manifest.commands)) {
      const where = `commands.${name}`;
      if (!isObject(command) || (command.source === undefined) === (command.content === undefined)) say('error', where, 'A command needs "source" or "content", and not both.');
      else if (command.source !== undefined) check(where, command.source, (full, path) => (/\.md$/i.test(full) ? undefined : `${path} has to be a .md file.`));
    }
  } else {
    check('commands', manifest.commands);
  }
  // A key that names places stands in for the usual folder, which is then not looked at.
  for (const [key, folder] of [['commands', 'commands'], ['agents', 'agents'], ['outputStyles', 'output-styles'], ['themes', 'themes']] as const) {
    const value = declaredAt(manifest, key);
    const named = isObject(value) ? Object.values(value).map((command) => (isObject(command) ? command.source : undefined)) : asList(value);
    const usual = join(root, folder);
    if (value !== undefined && isFolder(usual) && !named.some((path) => typeof path === 'string' && inside(usual, resolve(root, path)))) {
      say('warning', key, `Default ${folder}/ folder is ignored because the manifest sets "${key}"`);
    }
  }
}

/** Whether a placeholder for a folder stands outside of double quotes in a command line, where a space in the folder would split it. */
function unquotedFolder(command: string): boolean {
  for (const match of command.matchAll(FOLDER_PLACEHOLDER)) {
    const quotes = command.slice(0, match.index).replace(/\\"/g, '').split('"').length - 1;
    if (quotes % 2 === 0) return true;
  }
  return false;
}

/** Checks the hooks of a plugin: in `hooks/hooks.json`, and where the manifest names them. */
function checkHooks(root: string, manifest: Json, say: Say): void {
  const sources: Array<[where: string, raw: unknown, file: boolean]> = [];
  const add = (where: string, file: string) => {
    if (!existsSync(file)) return;
    try {
      sources.push([where, parseJson(readFileSync(file, 'utf8')), true]);
    } catch (err) {
      say('error', where, `Invalid JSON syntax: ${(err as Error).message}`);
    }
  };
  add('hooks/hooks.json', join(root, 'hooks', 'hooks.json'));
  for (const item of asList(manifest.hooks)) {
    if (typeof item === 'string') namedPaths(root, item).forEach((file) => add(item, file));
    else sources.push(['hooks', item, false]);
  }
  for (const [where, raw, file] of sources) {
    if (!isObject(raw)) {
      say('error', where, 'Hooks are an object with one entry per event.');
      continue;
    }
    if (file && !isObject(raw.hooks)) say('warning', where, 'A hooks file wraps its events in a "hooks" key: { "hooks": { … } }. brain reads it without; Claude Code does not.');
    const events = isObject(raw.hooks) ? raw.hooks : raw;
    for (const [event, entries] of Object.entries(events)) {
      const at = `${where} → ${event}`;
      if (!HOOK_EVENTS.some((known) => known === event)) say('warning', at, 'brain does not know this event; its hooks never run.');
      for (const entry of asList(entries).filter(isObject)) {
        for (const hook of (Array.isArray(entry.hooks) ? entry.hooks : [entry]).filter(isObject)) {
          const command = typeof hook.command === 'string' && !Array.isArray(hook.args) ? hook.command : '';
          if (usesAnswer(command)) say('error', at, 'A command line cannot hold ${user_config.…}: a shell would read the answer as part of the command. Give the program and its "args" apart, or read CLAUDE_PLUGIN_OPTION_<KEY>.');
          if (hook.shell !== 'powershell' && unquotedFolder(command)) say('warning', at, 'A folder placeholder stands outside of double quotes; a folder with a space in its name would split the command.');
        }
      }
    }
  }
}

/** Checks the MCP servers and the language servers of a plugin. */
function checkServers(root: string, manifest: Json, say: Say): void {
  const sources: Array<[where: string, value: unknown]> = [['.mcp.json', './.mcp.json'], ['mcpServers', manifest.mcpServers]];
  for (const [where, value] of sources) {
    for (const servers of settingsFrom(root, value, 'mcpServers')) {
      for (const [name, server] of Object.entries(servers)) checkServer(`${where} → ${name}`, server, say);
    }
  }
  for (const [name, raw] of declaredLspServers(root)) {
    const server = readLspServer(raw);
    if (typeof server === 'string') say('error', `lspServers → ${name}`, `The language server is not used: ${server}.`);
    else if (/\s/.test(server.command) && !server.command.startsWith('/')) say('error', `lspServers → ${name}`, 'The "command" is the program alone; what it is started with belongs in "args".');
  }
}

/** Checks one MCP server of a plugin. */
function checkServer(at: string, server: unknown, say: Say): void {
  if (!isObject(server) || (!asText(server.command) && !asText(server.url))) return say('error', at, 'A server needs a "command" to start or a "url" to connect to; this one is dropped.');
  if (server.url === undefined) return;
  if (typeof server.url !== 'string' || !URL.canParse(server.url)) return say('error', at, `"${String(server.url)}" is not a full web address.`);
  const url = new URL(server.url);
  if ((url.protocol === 'http:' || url.protocol === 'ws:') && !THIS_COMPUTER.test(url.hostname)) say('warning', at, `${server.url} is not encrypted.`);
  for (const [header, text] of Object.entries(isObject(server.headers) ? server.headers : {})) {
    if (/authorization|key|token|secret/i.test(header) && typeof text === 'string' && text.trim() && !text.includes('${')) say('warning', at, `The header "${header}" looks like a secret written into the plugin. Ask the user for it with "userConfig".`);
  }
}

/** Checks the questions of a plugin, and that every answer it uses is one it asks for. */
function checkOptions(root: string, manifest: Json, say: Say): void {
  const maps: Array<[where: string, map: unknown]> = [['userConfig', manifest.userConfig]];
  const servers = new Set([...settingsFrom(root, './.mcp.json', 'mcpServers'), ...settingsFrom(root, manifest.mcpServers, 'mcpServers')].flatMap((declared) => Object.keys(declared)));
  asList(manifest.channels).forEach((channel, i) => {
    const where = `channels[${i}]`;
    if (!isObject(channel)) return say('error', where, 'A channel is an object.');
    const unknownKey = Object.keys(channel).find((key) => !['server', 'displayName', 'userConfig'].includes(key));
    if (unknownKey) say('error', where, `Unknown key "${unknownKey}".`);
    const server = channel.server;
    if (typeof server !== 'string' || !server.trim() || !servers.has(server)) say('error', `${where}.server`, 'This has to name one of the MCP servers of the plugin.');
    maps.push([`${where}.userConfig`, channel.userConfig]);
  });
  for (const [where, map] of maps) {
    if (map === undefined) continue;
    if (!isObject(map)) {
      say('error', where, 'This is an object with one entry per question.');
      continue;
    }
    for (const [key, raw] of Object.entries(map)) checkOption(`${where}.${key}`, key, raw, say);
  }
  // A placeholder for an answer nobody is asked for stays as it is written, which is never what was meant.
  const asked = new Set(declaredOptions(manifest).map(([key]) => key));
  const files = [manifestFile(root, 'plugin.json'), join(root, '.mcp.json'), join(root, '.lsp.json'), join(root, 'hooks', 'hooks.json'), ...namedPaths(root, [manifest.hooks, manifest.mcpServers, manifest.lspServers].flatMap(asList))];
  for (const file of unique(files.filter((candidate): candidate is string => typeof candidate === 'string' && !isFolder(candidate)))) {
    const text = readText(file) ?? '';
    for (const key of unique([...text.matchAll(ANSWER_PLACEHOLDER)].map(([, key]) => key))) {
      if (key !== undefined && !asked.has(key)) say('error', relative(root, file).split(sep).join('/'), `\${user_config.${key}} names an option the manifest does not declare under "userConfig".`);
    }
  }
}

/** Checks one question of a plugin. */
function checkOption(where: string, key: string, raw: unknown, say: Say): void {
  if (!OPTION_KEY.test(key)) say('error', where, 'A key is made of letters, digits and "_", and does not start with a digit.');
  if (!isObject(raw)) return say('error', where, 'A question is an object with "type", "title" and "description".');
  const unknownField = Object.keys(raw).find((field) => !OPTION_FIELDS.includes(field));
  if (unknownField) say('error', where, `Unknown key "${unknownField}".`);
  if (!OPTION_TYPES.some((type) => type === raw.type)) say('error', `${where}.type`, `This is one of: ${OPTION_TYPES.join(', ')}.`);
  for (const field of ['title', 'description']) if (!asText(raw[field])) say('error', `${where}.${field}`, 'This is needed.');
  if (raw.default !== undefined && !isConfigValue(raw.default)) say('error', `${where}.default`, 'A default is a text, a number, true or false, or a list of texts.');
  if (raw.options === undefined) return;
  if (raw.type !== 'string' || raw.multiple === true || raw.sensitive === true) say('error', `${where}.options`, 'Only a single text that is no secret can have options.');
  if (!isTexts(raw.options) || !raw.options.length || raw.options.some((option) => option.length < 1 || option.length > 64)) return say('error', `${where}.options`, 'Options are a list of texts of 1 to 64 characters.');
  if (raw.required !== true && !(typeof raw.default === 'string' && raw.options.includes(raw.default))) say('error', `${where}.options`, 'Set "default" to one of the options, or "required" to true.');
}

function validatePlugin(root: string): Validation {
  const { findings, say } = findingsList();
  const file = manifestFile(root, 'plugin.json');
  let manifest: Json = {};
  if (file) {
    try {
      manifest = parseObject(readFileSync(file, 'utf8'));
    } catch (err) {
      say('error', 'json', `Invalid JSON syntax: ${(err as Error).message}`);
      return { kind: 'plugin', name: basename(root), root, findings };
    }
    if (checkName(manifest.name, say)) checkNameIsOwn(manifest.name, say);
    checkFacts(manifest, say);
  } else if (!NAME.test(basename(root))) {
    say('error', 'name', `Without a manifest the plugin is called like its folder, and "${basename(root)}" may only contain letters, digits, "-", "_" and ".".`);
  }
  checkPlaces(root, manifest, say);
  checkHooks(root, manifest, say);
  checkServers(root, manifest, say);
  checkOptions(root, manifest, say);
  if (existsSync(join(root, 'CLAUDE.md'))) say('warning', 'CLAUDE.md', 'A CLAUDE.md in a plugin is not read. Put what the model should know into a skill.');
  for (const [path, what] of [['workflows', 'workflows'], ['monitors/monitors.json', 'monitors']] as const) {
    if (existsSync(join(root, path))) say('note', path, `brain has no use for ${what}.`);
  }
  return { kind: 'plugin', name: asText(manifest.name) ?? basename(root), version: asText(manifest.version), root, findings };
}

/** What each kind of source has to say. */
const SOURCE_NEEDS: Record<string, string[]> = { github: ['repo'], url: ['url'], 'git-subdir': ['url', 'path'], archive: ['url'], npm: ['package'], command: [] };

/** Checks one entry of a marketplace, and the plugin in it where that is a folder of the marketplace. */
function checkEntry(root: string, entry: unknown, i: number, seen: Set<string>, say: Say, findings: Finding[]): void {
  const at = `plugins[${i}]`;
  if (!isObject(entry)) return say('error', at, 'An entry is an object with a "name" and a "source".');
  checkName(entry.name, (level, where, message) => say(level, `${at}.${where}`, message));
  if (typeof entry.name === 'string') {
    if (seen.has(entry.name)) say('error', `${at}.name`, `"${entry.name}" is listed twice.`);
    seen.add(entry.name);
  }
  for (const key of Object.keys(entry).filter((field) => !ENTRY_FIELDS.includes(field))) say('warning', `${at}.${key}`, 'Unknown field; it is ignored.');
  const source = entry.source;
  if (typeof source === 'string') {
    if (source.split(/[\\/]/).includes('..')) return say('error', `${at}.source`, `Path contains "..": ${source}`);
    const folder = resolve(root, source);
    // A folder that is not there shows when the plugin is installed; what can be checked now is the plugin in it.
    if (!isFolder(folder) || !manifestFile(folder, 'plugin.json')) return;
    for (const finding of validatePlugin(folder).findings) findings.push({ ...finding, where: `${at} plugin.json → ${finding.where}` });
    return;
  }
  if (!isObject(source) || typeof source.source !== 'string') return say('error', `${at}.source`, 'A source is a path inside the marketplace, or an object that says where else the plugin is.');
  const needs = SOURCE_NEEDS[source.source];
  if (!needs) return say('error', `${at}.source`, `brain cannot fetch from a source of the kind "${source.source}". It knows: ${Object.keys(SOURCE_NEEDS).join(', ')}.`);
  for (const key of needs) if (!asText(source[key])) say('error', `${at}.source.${key}`, `A source of the kind "${source.source}" needs this.`);
  if (source.source === 'command') say('note', `${at}.source`, 'brain does not run commands that make a plugin; this one cannot be installed with it.');
  if (source.source === 'archive' && typeof source.url === 'string' && !/^https:/i.test(source.url)) say('warning', `${at}.source.url`, 'Archives are downloaded over https only.');
}

function validateMarketplace(root: string, file: string): Validation {
  const { findings, say } = findingsList();
  let raw: Json;
  try {
    raw = parseObject(readFileSync(file, 'utf8'));
  } catch (err) {
    say('error', 'json', `Invalid JSON syntax: ${(err as Error).message}`);
    return { kind: 'marketplace', name: basename(root), root, plugins: 0, findings };
  }
  checkName(raw.name, say);
  if (!(isObject(raw.owner) && asText(raw.owner.name))) say('error', 'owner', 'Invalid input: a marketplace needs an "owner" with a "name".');
  if (!Array.isArray(raw.plugins)) say('error', 'plugins', 'Invalid input: a marketplace needs a list of "plugins".');
  for (const key of Object.keys(raw).filter((field) => !MARKETPLACE_FIELDS.includes(field))) say('warning', key, 'Unknown field; it is ignored.');
  const seen = new Set<string>();
  const plugins = asList(raw.plugins);
  plugins.forEach((entry, i) => checkEntry(root, entry, i, seen, say, findings));
  return { kind: 'marketplace', name: asText(raw.name) ?? basename(root), root, plugins: plugins.length, findings };
}

/**
 * Checks the folder of a plugin or of a marketplace and returns everything that is wrong
 * with it: errors (it will not work), warnings (it works, but something should be fixed)
 * and notes. The manifest itself may be named in place of its folder.
 */
export function validatePath(path: string): Validation {
  let root = resolve(path);
  if (!existsSync(root)) throw new PluginError(`${path} does not exist.`);
  if (!isFolder(root)) root = MANIFEST_DIRS.includes(basename(dirname(root))) ? dirname(dirname(root)) : dirname(root);
  const marketplace = manifestFile(root, 'marketplace.json');
  return marketplace ? validateMarketplace(root, marketplace) : validatePlugin(root);
}
