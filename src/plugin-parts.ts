import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { toolPattern } from './compat.js';
import type { McpServer } from './config.js';
import { HOOK_EVENTS, mergeHooks, normalizeHooks, type Hook, type HookConfig } from './hooks.js';
import type { LspServerConfig } from './lsp.js';
import { asList, asText, isFolder, isObject, isTextRecord, isTexts, readdirNames, readJson, unique, type Json } from './plugin-common.js';
import { declarations, declaredAt, namedPaths, type NamedPart, type Part, type Plugin } from './plugin-manifest.js';
import { usesAnswer, withAnswers, withFolderVariables, withFolders } from './plugin-placeholders.js';

/**
 * The parts of a plugin: skills, commands, sub-agents, hooks, MCP servers, language servers,
 * output styles, themes and programs. Each is in its usual place unless the manifest names
 * others; a marketplace entry can add to them.
 */

/**
 * Where a kind of component is: in its usual folder, unless the manifest names other places,
 * and besides that wherever the marketplace entry says.
 */
function places(root: string, key: string, usual: string): string[] {
  const { main, added } = declarations(root);
  const own = declaredAt(main, key);
  return unique([...namedPaths(root, own === undefined ? `./${usual}` : own), ...namedPaths(root, declaredAt(added, key))]);
}

/** The Markdown files below a folder, with their path from it. */
function markdownFiles(dir: string, prefix = ''): Array<{ file: string; path: string }> {
  const found: Array<{ file: string; path: string }> = [];
  for (const entry of readdirNames(dir)) {
    const file = join(dir, entry);
    if (isFolder(file)) found.push(...markdownFiles(file, `${prefix}${entry}/`));
    else if (entry.toLowerCase().endsWith('.md')) found.push({ file, path: `${prefix}${entry}` });
  }
  return found;
}

/** What a Markdown file is called by its place: "frontend/component.md" is "frontend:component". */
const nameOfPath = (path: string) => path.replace(/\.md$/i, '').split('/').join(':');
const isMarkdownFile = (path: string) => /\.md$/i.test(path) && !isFolder(path);

/** One skill of a plugin: the folder that holds its `SKILL.md`. */
export interface PluginSkill {
  plugin: string;
  /** What it is called by its folder; the head of `SKILL.md` may give it another name. */
  name: string;
  dir: string;
  file: string;
}

/**
 * The skills of plugins: those in `skills/`, and those in the folders the manifest names
 * with `skills`, each a folder of skills or one skill. A plugin that is nothing but a
 * `SKILL.md` is that one skill.
 */
export function pluginSkillDirs(plugins: NamedPart[]): PluginSkill[] {
  return plugins.flatMap((plugin) => {
    const { main, added, skillsOnly } = declarations(plugin.root);
    const folders = unique([...(skillsOnly ? [] : namedPaths(plugin.root, './skills')), ...namedPaths(plugin.root, main.skills), ...namedPaths(plugin.root, added.skills)]);
    if (!folders.length && main.skills === undefined && existsSync(join(plugin.root, 'SKILL.md'))) folders.push(plugin.root);
    const found = new Map<string, PluginSkill>();
    const add = (dir: string) => found.set(dir, { plugin: plugin.name, name: basename(resolve(dir)), dir, file: join(dir, 'SKILL.md') });
    for (const folder of folders.filter(isFolder)) {
      if (existsSync(join(folder, 'SKILL.md'))) add(folder);
      else for (const name of readdirNames(folder)) if (existsSync(join(folder, name, 'SKILL.md'))) add(join(folder, name));
    }
    return [...found.values()];
  });
}

/** One command of a plugin: a Markdown file, or text written into the manifest. */
export interface PluginCommand {
  plugin: string;
  /** What it is called after the name of the plugin: "status" is "/my-plugin:status". */
  name: string;
  /** The file it is in. */
  file?: string;
  /** For a command written into the manifest: its text. */
  content?: string;
  description?: string;
  argumentHint?: string;
  model?: string;
  /** What it may use without asking, written the way Claude Code writes it. */
  allowedTools?: string[];
}

/** A command the manifest declares by name: `{ source }` or `{ content }`, never both. */
function namedCommand(root: string, plugin: string, name: string, raw: unknown): PluginCommand | undefined {
  if (!isObject(raw)) return undefined;
  const [file] = typeof raw.source === 'string' ? namedPaths(root, raw.source) : [];
  const content = typeof raw.content === 'string' ? raw.content : undefined;
  if ((file === undefined) === (content === undefined)) return undefined;
  return {
    plugin,
    name,
    ...(file ? { file } : { content }),
    description: asText(raw.description),
    argumentHint: asText(raw.argumentHint),
    model: asText(raw.model),
    allowedTools: isTexts(raw.allowedTools) ? raw.allowedTools : undefined,
  };
}

/** The commands a value of the manifest names: files, folders of them, or commands written out by name. */
function commandsFrom(root: string, plugin: string, value: unknown): PluginCommand[] {
  if (isObject(value)) return Object.entries(value).flatMap(([name, raw]) => namedCommand(root, plugin, name, raw) ?? []);
  return namedPaths(root, value).flatMap((path): PluginCommand[] => {
    if (isFolder(path)) return markdownFiles(path).map((found) => ({ plugin, name: nameOfPath(found.path), file: found.file }));
    return /\.md$/i.test(path) ? [{ plugin, name: nameOfPath(basename(path)), file: path }] : [];
  });
}

/**
 * The commands of plugins: the files of `commands/`, or what the manifest names with
 * `commands` in their place: files, folders, or commands written out by name.
 */
export function pluginCommands(plugins: NamedPart[]): PluginCommand[] {
  return plugins.flatMap((plugin) => {
    const { main, added } = declarations(plugin.root);
    const found = new Map<string, PluginCommand>();
    for (const value of [main.commands ?? './commands', added.commands]) {
      for (const command of commandsFrom(plugin.root, plugin.name, value)) found.set(command.name, command);
    }
    return [...found.values()];
  });
}

/** The file of a sub-agent of a plugin. */
export interface PluginAgentFile {
  plugin: string;
  name: string;
  file: string;
}

/** The files of the sub-agents of plugins: those of `agents/`, or the files the manifest names with `agents` in their place. */
export function pluginAgentFiles(plugins: NamedPart[]): PluginAgentFile[] {
  return plugins.flatMap((plugin) => {
    const { main, added } = declarations(plugin.root);
    const usual = () => markdownFiles(join(plugin.root, 'agents')).map(({ file, path }) => ({ name: nameOfPath(path), file }));
    const named = (value: unknown) => namedPaths(plugin.root, value).filter(isMarkdownFile).map((file) => ({ name: nameOfPath(basename(file)), file }));
    const found = new Map<string, PluginAgentFile>();
    for (const agent of [...(main.agents === undefined ? usual() : named(main.agents)), ...named(added.agents)]) found.set(agent.file, { plugin: plugin.name, ...agent });
    return [...found.values()];
  });
}

/**
 * What declares hooks or servers: files, or the settings themselves. Each comes back as the
 * settings it holds. A file wraps its settings in a key of their name (`wrapper`); written
 * into a manifest they stand alone.
 */
export function settingsFrom(root: string, value: unknown, wrapper: string): Json[] {
  return asList(value).flatMap((item): Json[] => {
    const raw = settingsIn(root, item);
    if (!isObject(raw)) return [];
    const wrapped = raw[wrapper];
    return [isObject(wrapped) ? wrapped : raw];
  });
}

/** The settings one item of a manifest stands for: what a .json file of the plugin holds, or the item itself. */
function settingsIn(root: string, item: unknown): unknown {
  if (typeof item !== 'string') return item;
  const [file] = /\.json$/i.test(item) ? namedPaths(root, item) : [];
  return file === undefined ? undefined : readJson(file);
}

/**
 * A hook of a plugin with the plugin's folders in it. A command line that a shell runs names
 * them by the environment variables that hold them (see `withFolderVariables`); everything else,
 * a program started without a shell among it, gets the folders themselves.
 */
function hookWithFolders(hook: Hook, plugin: Part, cwd: string, platform: NodeJS.Platform): Hook {
  const filled = withFolders(hook, plugin, cwd);
  if (hook.command === undefined || hook.args) return filled;
  return { ...filled, command: withFolderVariables(hook.command, hook.shell === 'bash' || platform !== 'win32' ? 'sh' : 'powershell') };
}

/**
 * The hooks of a plugin: `hooks/hooks.json`, and what the manifest names with `hooks` (files,
 * or the hooks themselves). Tool names written for Claude Code are translated. `platform`
 * decides the shell that runs command lines.
 */
export function pluginHooks(plugin: Part, cwd = process.cwd(), platform: NodeJS.Platform = process.platform): HookConfig {
  const { main, added } = declarations(plugin.root);
  const withFoldersIn = (config: HookConfig): HookConfig => Object.fromEntries(Object.entries(config).map(([event, list]) => [event, list?.map((hook) => hookWithFolders(hook, plugin, cwd, platform))]));
  const read = (value: unknown) => mergeHooks(...settingsFrom(plugin.root, value, 'hooks').map((raw) => withFoldersIn(normalizeHooks(raw))));
  // What a marketplace entry says about an event takes the place of what the plugin says about it.
  const hooks: HookConfig = { ...mergeHooks(read('./hooks/hooks.json'), read(main.hooks)), ...read(added.hooks) };
  for (const event of HOOK_EVENTS) {
    const list = hooks[event];
    if (!list) continue;
    // A command line goes through a shell, which would read an answer of the user as part of the command: such a hook is left out.
    const usable = list.filter((hook) => hook.args || !usesAnswer(hook.command ?? ''));
    for (const hook of usable) {
      hook.matcher = toolPattern(hook.matcher);
      if (hook.args) hook.args = withAnswers(hook.args, plugin);
    }
    if (usable.length) hooks[event] = usable;
    else delete hooks[event];
  }
  return hooks;
}

/** The MCP servers a plugin declares, by the name it gives them: `.mcp.json` first, then what the manifest names with `mcpServers`. */
function declaredServers(root: string): Array<[name: string, server: Json]> {
  const { main } = declarations(root);
  return [...settingsFrom(root, './.mcp.json', 'mcpServers'), ...settingsFrom(root, main.mcpServers, 'mcpServers')].flatMap((servers) =>
    Object.entries(servers).flatMap(([name, server]): Array<[string, Json]> => (isObject(server) ? [[name, server]] : [])),
  );
}

/** A name with every character an MCP server name cannot have put as "_". */
const safeName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_');
/** The name an MCP server of a plugin goes by in a session. */
const serverName = (plugin: string, server: string) => safeName(`plugin_${plugin}_${server}`);

/**
 * The MCP servers of a plugin, named "plugin_<plugin>_<server>": those of `.mcp.json`, then
 * what the manifest names with `mcpServers` (files, or the servers themselves). A server
 * declared later takes the place of one declared earlier.
 */
export function pluginServers(plugin: NamedPart, cwd = process.cwd()): Record<string, McpServer> {
  const named: Record<string, McpServer> = {};
  // A server is passed on as the plugin wrote it, with its placeholders filled in; the MCP client reads what it needs of it.
  for (const [name, server] of declaredServers(plugin.root)) named[serverName(plugin.name, name)] = withAnswers(withFolders(server, plugin, cwd), plugin) as McpServer;
  return named;
}

/**
 * A language server as a plugin declares it: what lsp.ts starts it with, and what else a
 * plugin can say about it. What lsp.ts does not know of yet travels along untouched, for the
 * day it does.
 */
export interface PluginLspServerConfig extends LspServerConfig {
  transport?: 'stdio' | 'socket';
  settings?: unknown;
  workspaceFolder?: string;
  startupTimeout?: number;
  shutdownTimeout?: number;
  requestTimeout?: number;
  restartOnCrash?: boolean;
  maxRestarts?: number;
  diagnostics?: boolean;
}

/** Everything a language server can be told in a plugin. Anything else is a mistake, and the server is not used. */
const LSP_FIELDS = ['command', 'args', 'transport', 'env', 'extensionToLanguage', 'initializationOptions', 'settings', 'workspaceFolder', 'startupTimeout', 'shutdownTimeout', 'requestTimeout', 'restartOnCrash', 'maxRestarts', 'diagnostics'];
const LSP_TIMEOUTS = ['startupTimeout', 'shutdownTimeout', 'requestTimeout'] as const;
const LSP_SWITCHES = ['restartOnCrash', 'diagnostics'] as const;

const isWholeNumber = (value: unknown, least: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= least;

/** Reads a language server as a plugin declares it. A text says why it cannot be used. */
export function readLspServer(raw: unknown): PluginLspServerConfig | string {
  if (!isObject(raw)) return 'it is not an object';
  const unknownField = Object.keys(raw).find((key) => !LSP_FIELDS.includes(key));
  if (unknownField) return `it has the unknown setting "${unknownField}"`;
  const { command, args, env, transport, workspaceFolder, extensionToLanguage } = raw;
  if (typeof command !== 'string' || !command.trim()) return 'it needs a "command"';
  const languages = isTextRecord(extensionToLanguage) ? Object.entries(extensionToLanguage) : [];
  if (!languages.length || !languages.every(([extension, language]) => extension.startsWith('.') && language.trim())) {
    return 'it needs "extensionToLanguage", which maps file endings to languages: { ".go": "go" }';
  }
  const server: PluginLspServerConfig = { command, extensionToLanguage: Object.fromEntries(languages) };
  if (args !== undefined) {
    if (!isTexts(args)) return '"args" must be a list of texts';
    server.args = args;
  }
  if (env !== undefined) {
    if (!isTextRecord(env)) return '"env" must map names to texts';
    server.env = env;
  }
  if (transport !== undefined) {
    if (transport !== 'stdio' && transport !== 'socket') return '"transport" must be "stdio" or "socket"';
    server.transport = transport;
  }
  if (workspaceFolder !== undefined) {
    if (typeof workspaceFolder !== 'string') return '"workspaceFolder" must be a path';
    server.workspaceFolder = workspaceFolder;
  }
  for (const key of LSP_TIMEOUTS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!isWholeNumber(value, 1)) return `"${key}" must be a whole number of milliseconds above 0`;
    server[key] = value;
  }
  if (raw.maxRestarts !== undefined) {
    if (!isWholeNumber(raw.maxRestarts, 0)) return '"maxRestarts" must be a whole number, 0 or more';
    server.maxRestarts = raw.maxRestarts;
  }
  for (const key of LSP_SWITCHES) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return `"${key}" must be true or false`;
    server[key] = value;
  }
  if (raw.initializationOptions !== undefined) server.initializationOptions = raw.initializationOptions;
  if (raw.settings !== undefined) server.settings = raw.settings;
  return server;
}

/** The language servers a plugin declares, by name, as it wrote them: `.lsp.json` first, then what the manifest names with `lspServers`. */
export function declaredLspServers(root: string): Array<[name: string, raw: unknown]> {
  const { main } = declarations(root);
  return [...settingsFrom(root, './.lsp.json', 'lspServers'), ...settingsFrom(root, main.lspServers, 'lspServers')].flatMap((servers) => Object.entries(servers));
}

/** One language server of a plugin. */
export interface PluginLspServer {
  plugin: string;
  name: string;
  config: PluginLspServerConfig;
}

/**
 * The language servers of plugins, from `.lsp.json` and from `lspServers` in the manifest.
 * A server declared later takes the place of one of the same name; one that is declared
 * wrongly is left out (`brain plugin validate` says why). The folders of the plugin and the
 * user's answers are filled in where a program is started: command, args, env, workspaceFolder.
 */
export function pluginLspServers(plugins: NamedPart[], cwd = process.cwd()): PluginLspServer[] {
  return plugins.flatMap((plugin) => {
    const servers = new Map<string, PluginLspServerConfig>();
    for (const [name, raw] of declaredLspServers(plugin.root)) {
      const server = readLspServer(raw);
      if (typeof server === 'string') continue;
      const { command, args, env, workspaceFolder } = server;
      const filled = withAnswers(withFolders({ command, args, env, workspaceFolder }, plugin, cwd), plugin);
      const config: PluginLspServerConfig = { ...server, command: filled.command };
      if (filled.args) config.args = filled.args;
      if (filled.env) config.env = filled.env;
      if (filled.workspaceFolder !== undefined) config.workspaceFolder = filled.workspaceFolder;
      servers.set(name, config);
    }
    return [...servers].map(([name, config]) => ({ plugin: plugin.name, name, config }));
  });
}

/** A folder of a plugin that holds files of one kind. */
export interface PluginFolder {
  plugin: string;
  dir: string;
  /** Where the manifest names single files: only these files of the folder belong to the plugin. */
  files?: string[];
}

function partFolders(plugins: NamedPart[], key: string, usual: string): PluginFolder[] {
  return plugins.flatMap((plugin) => {
    const all = places(plugin.root, key, usual);
    const whole = all.filter(isFolder);
    const single = new Map<string, string[]>();
    for (const file of all.filter((path) => !isFolder(path) && !whole.includes(dirname(path)))) single.set(dirname(file), [...(single.get(dirname(file)) ?? []), file]);
    return [...whole.map((dir): PluginFolder => ({ plugin: plugin.name, dir })), ...[...single].map(([dir, files]): PluginFolder => ({ plugin: plugin.name, dir, files }))];
  });
}

/** Where plugins keep output styles: `output-styles/`, or what the manifest names with `outputStyles` in its place. */
export function pluginOutputStyleDirs(plugins: NamedPart[]): PluginFolder[] {
  return partFolders(plugins, 'outputStyles', 'output-styles');
}

/** Where plugins keep themes: `themes/`, or what the manifest names with `experimental.themes` in its place. */
export function pluginThemeDirs(plugins: NamedPart[]): PluginFolder[] {
  return partFolders(plugins, 'themes', 'themes');
}

/** The `bin/` folders of plugins. Their programs belong on the PATH of shell commands. */
export function pluginBinDirs(plugins: Array<Pick<Plugin, 'root'>>): string[] {
  return plugins.map((plugin) => join(plugin.root, 'bin')).filter(isFolder);
}

/** The files of a folder of a plugin that end in `ending`, by name without it. */
function namesIn(folders: PluginFolder[], ending: string): string[] {
  return folders.flatMap((folder) => (folder.files ?? readdirNames(folder.dir).map((name) => join(folder.dir, name))).filter((file) => file.toLowerCase().endsWith(ending)).map((file) => basename(file).slice(0, -ending.length)));
}

/** One kind of thing a plugin brings along. */
export interface PluginPart {
  /** What one of them is called: "skill", "MCP server". */
  kind: string;
  count: number;
  /** What they are called, where they have names; for hooks, the events they are for. */
  names: string[];
}

/** What a plugin brings along, kind by kind. Kinds it has nothing of are left out. */
export function pluginParts(plugin: Part, cwd = process.cwd()): PluginPart[] {
  const named: NamedPart = { ...plugin, name: plugin.name ?? basename(plugin.root) };
  const hooks = pluginHooks(named, cwd);
  const lists: Array<[kind: string, names: string[], count?: number]> = [
    ['skill', unique([...pluginSkillDirs([named]), ...pluginCommands([named])].map((skill) => skill.name)).sort()],
    ['sub-agent', pluginAgentFiles([named]).map((agent) => agent.name)],
    ['hook', Object.keys(hooks), Object.values(hooks).flat().length],
    ['MCP server', unique(declaredServers(named.root).map(([name]) => safeName(name)))],
    ['LSP server', pluginLspServers([named], cwd).map((server) => server.name)],
    ['output style', namesIn(pluginOutputStyleDirs([named]), '.md')],
    ['theme', namesIn(pluginThemeDirs([named]), '.json')],
    ['program', pluginBinDirs([named]).flatMap((dir) => readdirNames(dir).filter((name) => !isFolder(join(dir, name))))],
  ];
  return lists.map(([kind, names, count]) => ({ kind, names, count: count ?? names.length })).filter((part) => part.count > 0);
}

/** What a plugin brings along, counted; for showing it. */
export function describeContents(plugin: Part, cwd = process.cwd()): string[] {
  return pluginParts(plugin, cwd).map((part) => `${part.count} ${part.count === 1 ? part.kind : `${part.kind}s`}`);
}
