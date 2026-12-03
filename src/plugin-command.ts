import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError } from './config.js';
import { inside, PluginError, pluginsDir, pluginSecretsFile } from './plugin-common.js';
import { installPlugin, prunePlugins, switchPlugin, uninstallPlugin, updatePlugin } from './plugin-install.js';
import { readPluginInfo } from './plugin-manifest.js';
import { addMarketplace, marketplaceRefusal, readMarketplaceFile, readMarketplaces, removeMarketplace, updateMarketplace, type Marketplace, type MarketplaceEntry, type MarketplaceRules } from './plugin-marketplaces.js';
import { pluginOptions, setPluginConfig, type PluginOption } from './plugin-options.js';
import { describeContents, pluginParts } from './plugin-parts.js';
import { describeScope, SCOPES, type ProjectScope, type Scope } from './plugin-project.js';
import { listInstalled, type InstalledPlugin } from './plugin-session.js';
import { validatePath, type Finding } from './plugin-validate.js';
import { truncate } from './text.js';
import { GLYPH, pc, theme, type Terminal } from './ui.js';

export const PLUGIN_USAGE = `Usage:
  brain plugin list                              show the installed plugins
  brain plugin install <name>@<marketplace>      install a plugin from a marketplace
  brain plugin install <name> --marketplace <folder | address>
                                                 add the marketplace and install from it, in one step
  brain plugin install <folder | archive | address>
                                                 install one directly: a folder, a .zip or .tar.gz (a file or an
                                                 https address), a Git address, or owner/repo on GitHub
  brain plugin uninstall <name>                  (also: remove, rm) --keep-data keeps what the plugin stored
  brain plugin enable <name> | disable <name>    switch a plugin on or off without removing it
  brain plugin update <name>                     fetch a plugin again from where it came from
  brain plugin details <name>                    show what a plugin brings along (also: info)
  brain plugin configure <name> [key=value …]    answer the questions a plugin has for you
  brain plugin validate <folder> [--strict]      check a plugin or a marketplace; --strict: warnings count as errors
  brain plugin prune                             remove what only came along with other plugins and is needed no more

  --scope user|project|local    for install, uninstall, enable and disable: for you in every project (the
                                default), for everybody who works on this project (.brain/settings.json),
                                or for you in this project alone (.brain/settings.local.json)
  --config key=value            for install: an answer to a question of the plugin (repeatable)

  brain plugin marketplace add <folder | address>   add a list of plugins: a folder, a Git address or owner/repo
                                                    (each with #branch-or-tag if wanted), or the https
                                                    address of a marketplace.json
  brain plugin marketplace list
  brain plugin marketplace update [name]
  brain plugin marketplace remove <name>            --plugins also removes what was installed from it

A plugin bundles skills, sub-agents, hooks, MCP and language servers, output styles, themes and
programs. Its hooks and servers run programs without asking, so install only what you trust.
Changes take effect in the next session.
To try a plugin folder for one session only: brain --plugin-dir <folder>`;

interface Flags {
  scope?: Scope;
  marketplace?: string;
  /** Answers to the questions of a plugin, by key. */
  config: Record<string, string>;
  strict: boolean;
  keepData: boolean;
  plugins: boolean;
  help: boolean;
}

/** Reads "key=value" pairs. */
function readPairs(pairs: string[]): Record<string, string> {
  const read: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at < 1) throw new ConfigError(`"${pair}" is not an answer: write key=value.`);
    read[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return read;
}

const OPTIONS = {
  scope: { type: 'string' },
  marketplace: { type: 'string' },
  config: { type: 'string', multiple: true },
  strict: { type: 'boolean' },
  'keep-data': { type: 'boolean' },
  plugins: { type: 'boolean' },
  // Claude Code takes this to run a command that makes a plugin. brain never runs one; the option is taken so that the same command line works.
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** Reads the command line; what it cannot read is said with the first sentence of why, and how it is used. */
function parse(args: string[]) {
  try {
    return parseArgs({ args, allowPositionals: true, options: OPTIONS });
  } catch (err) {
    const why = (err as Error).message.replace(/\. [\s\S]*$/, '').replace(/\.$/, '');
    throw new ConfigError(`${why}.\n\n${PLUGIN_USAGE}`);
  }
}

const isScope = (value: string): value is Scope => SCOPES.some((scope) => scope === value);

/** Takes the options out of what was typed after "brain plugin"; what is left are the words. */
function readFlags(args: string[]): { words: string[]; flags: Flags } {
  const { values, positionals } = parse(args);
  const scope = values.scope;
  if (scope !== undefined && !isScope(scope)) throw new ConfigError(`--scope is one of: ${SCOPES.join(', ')}.`);
  return {
    words: positionals,
    flags: {
      scope,
      marketplace: values.marketplace,
      config: readPairs(values.config ?? []),
      strict: values.strict === true,
      keepData: values['keep-data'] === true,
      plugins: values.plugins === true,
      help: values.help === true,
    },
  };
}

const brings = (root: string) => {
  const parts = describeContents({ root });
  return parts.length ? parts.join(', ') : 'nothing brain can use';
};

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const inProject = (scope: ProjectScope) => (scope === 'project' ? ' in this project' : ' for you in this project');

/** Whether a plugin is on, in a few words behind its name. Nothing when it simply is. */
function stateNote(plugin: InstalledPlugin): string {
  const decidedBy = plugin.decidedBy;
  if (decidedBy === 'user') return plugin.active ? '' : ' (switched off)';
  if (!plugin.active) return ` (switched off${inProject(decidedBy)})`;
  return plugin.enabled ? '' : ` (on${inProject(decidedBy)})`;
}

/** For whom a plugin is installed, where that is more than "for you". */
function forWhom(plugin: InstalledPlugin): string {
  const places = plugin.installs.map((install) => (install.scope === 'user' ? 'you' : `${install.project} (${install.scope === 'project' ? 'everybody there' : 'you alone'})`));
  const whom = plugin.installs.some((install) => install.scope !== 'user') ? `installed for: ${places.join(', ')}` : '';
  return [whom, plugin.auto ? 'came along with another plugin' : ''].filter(Boolean).join(' · ');
}

/** How an answer is shown. A secret one is not. */
function shownAnswer(option: PluginOption): string | undefined {
  if (option.sensitive) return option.value === undefined ? undefined : 'kept secret';
  return option.value === undefined ? undefined : Array.isArray(option.value) ? option.value.join(', ') : String(option.value);
}

/** Asks one question until the answer will do. False when the user gave up. */
async function askOption(id: string, option: PluginOption, term: Terminal, cwd: string): Promise<boolean> {
  const shown = shownAnswer(option);
  term.log(`${pc.bold(option.title)}${option.options ? pc.dim(` (${option.options.join(' | ')})`) : ''}${option.description ? `  ${pc.dim(option.description)}` : ''}`);
  for (;;) {
    const answer = await term.question(`${option.key}${shown ? pc.dim(` [${shown}]`) : ''}: `);
    if (answer === null) return false;
    if (!answer.trim() && option.required && option.value === undefined) {
      term.log(pc.yellow('This one is needed.'));
      continue;
    }
    if (!answer.trim()) return true;
    try {
      setPluginConfig(id, { [option.key]: answer }, cwd);
      return true;
    } catch (err) {
      if (!(err instanceof PluginError)) throw err;
      term.log(pc.yellow(err.message));
    }
  }
}

/**
 * Asks the questions of a plugin that have no answer yet (`all`: every one of them) and
 * keeps the answers. Where nobody can be asked, it says which answers are still needed.
 */
async function askOptions(plugin: { id: string; root: string }, term: Terminal, cwd: string, all = false): Promise<void> {
  const open = pluginOptions(plugin).filter((option) => all || !option.answered);
  if (!open.length) return;
  if (!term.interactive) {
    const needed = open.filter((option) => option.required && option.value === undefined).map((option) => option.key);
    if (needed.length) term.log(pc.yellow(`It needs answers before it works: ${needed.join(', ')}. Give them with: brain plugin configure ${plugin.id} ${needed[0]}=…`));
    return;
  }
  term.open();
  term.onInterrupt = () => term.cancelQuestion();
  term.log(pc.bold(`\nThe plugin has ${open.length === 1 ? 'a question' : 'questions'} for you. Enter keeps what is in brackets.`));
  for (const option of open) if (!(await askOption(plugin.id, option, term, cwd))) break;
  if (open.some((option) => option.sensitive)) term.log(pc.dim(`Secret answers are kept in ${pluginSecretsFile()}, apart from the others.`));
}

function showOptions(plugin: { id: string; root: string }, term: Terminal): void {
  const options = pluginOptions(plugin);
  if (!options.length) term.log(`The plugin "${plugin.id}" has no questions.`);
  for (const option of options) {
    term.log(`${theme.tool(option.key)}  ${shownAnswer(option) ?? pc.yellow(option.required ? 'not set, and needed' : 'not set')}  ${pc.dim(`${option.title}${option.description ? `: ${option.description}` : ''}`)}`);
  }
  if (options.length) term.log(pc.dim(`Set one with: brain plugin configure ${plugin.id} <key>=<value>`));
}

/** The marketplace of a plugin, if it is a folder of this computer outside of the project: nobody else can reach it. */
function onlyHere(id: string, cwd: string): Marketplace | undefined {
  const [, market = ''] = id.split('@');
  const marketplace = readMarketplaces()[market];
  if (!marketplace || marketplace.source !== marketplace.root) return undefined;
  return inside(resolve(cwd), marketplace.root) ? undefined : marketplace;
}

/** An installed plugin by its id or, if only one is called that, by its name. */
function findPlugin(what: string | undefined, cwd: string): InstalledPlugin {
  const installed = listInstalled(cwd);
  const byId = installed.filter((candidate) => candidate.id === what);
  const found = byId.length ? byId : installed.filter((candidate) => candidate.name === what);
  const [plugin, ...others] = found;
  if (others.length) throw new PluginError(`"${what}" is installed more than once: ${found.map((candidate) => candidate.id).join(', ')}. Name the one you mean.`);
  if (!plugin) throw new PluginError(`No plugin "${what ?? ''}" is installed.`);
  return plugin;
}

function showDetails(plugin: InstalledPlugin, term: Terminal, cwd: string): void {
  term.log(`${pc.bold(plugin.id)}${plugin.version ? ` ${plugin.version}` : ''}${stateNote(plugin)}`);
  if (plugin.description) term.log(plugin.description);
  term.log(`From:    ${plugin.source}`);
  term.log(`Folder:  ${plugin.root}`);
  term.log(`Brings:  ${brings(plugin.root)}`);
  const whom = forWhom(plugin);
  if (whom) term.log(`Scope:   ${whom}`);
  try {
    const info = readPluginInfo(plugin.root);
    const author = [info.author?.name, info.author?.email && `<${info.author.email}>`, info.author?.url].filter(Boolean).join(' ');
    const facts: Array<[string, string | undefined]> = [
      ['Author:  ', author],
      ['License: ', info.license],
      ['Homepage:', info.homepage],
      ['Source:  ', info.repository],
      ['Keywords:', info.keywords.join(', ')],
      ['Needs:   ', info.dependencies.map((need) => `${need.name}${need.marketplace ? `@${need.marketplace}` : ''}${need.version ? ` (${need.version})` : ''}`).join(', ')],
    ];
    for (const [label, fact] of facts) if (fact) term.log(`${label} ${fact}`);
  } catch {
    // a plugin whose manifest cannot be read is shown with what is known of it
  }
  const options = pluginOptions(plugin);
  if (options.length) term.log(`Options:  ${options.map((option) => `${option.key} = ${shownAnswer(option) ?? 'not set'}`).join('; ')}`);
  for (const part of pluginParts(plugin, cwd)) term.log(`${part.kind.charAt(0).toUpperCase()}${part.kind.slice(1)}s (${part.count})  ${pc.dim(part.names.join(', '))}`);
}

const LEVEL: Record<Finding['level'], string> = { error: pc.red('error  '), warning: pc.yellow('warning'), note: pc.dim('note   ') };

/** `brain plugin validate`: prints everything that was found. 1 when the plugin or marketplace is not fit to be passed on. */
function validate(path: string, strict: boolean, term: Terminal): number {
  const checked = validatePath(path);
  for (const finding of checked.findings) term.log(`${LEVEL[finding.level]} ${finding.where}: ${finding.message}`);
  const errors = checked.findings.filter((finding) => finding.level === 'error').length;
  const warnings = checked.findings.filter((finding) => finding.level === 'warning').length;
  if (errors || (strict && warnings)) {
    term.log(`${pc.red('Not valid:')} ${count(errors, 'error')}, ${count(warnings, 'warning')}${strict && warnings ? ' (with --strict, warnings count)' : ''}.`);
    return 1;
  }
  const says = checked.kind === 'plugin' ? `The plugin "${checked.name}"${checked.version ? ` ${checked.version}` : ''} brings: ${brings(checked.root)}.` : `The marketplace "${checked.name}" lists ${count(checked.plugins, 'plugin')}.`;
  term.log(`${pc.green('Valid.')} ${says}`);
  if (warnings) term.log(pc.dim(`${count(warnings, 'warning')}. With --strict they count as errors.`));
  return 0;
}

/** One plugin a marketplace lists, as a line of `brain plugin marketplace`. */
const listed = (plugin: MarketplaceEntry, marketplace: Marketplace) => `  ${theme.tool(`${plugin.name}@${marketplace.name}`)}  ${pc.dim(truncate(plugin.description ?? '', 70))}`;

async function marketplaceCommand(args: string[], flags: Flags, term: Terminal, rules: MarketplaceRules): Promise<number> {
  const [action = 'list', what] = args;
  switch (action) {
    case 'add': {
      if (!what) throw new ConfigError(`Give a folder or an address.\n\n${PLUGIN_USAGE}`);
      term.startSpinner('Fetching');
      const marketplace = await addMarketplace(what, rules).finally(() => term.stopSpinner());
      const { plugins } = readMarketplaceFile(marketplace.root);
      term.log(`Added the marketplace "${marketplace.name}" with ${plugins.length} ${plugins.length === 1 ? 'plugin' : 'plugins'}:`);
      for (const plugin of plugins) term.log(listed(plugin, marketplace));
      term.log(pc.dim(`Install one with: brain plugin install <name>@${marketplace.name}`));
      return 0;
    }
    case 'list':
    case 'ls': {
      const known = Object.values(readMarketplaces());
      if (!known.length) term.log('No marketplaces were added. Add one with: brain plugin marketplace add <folder or address>');
      for (const marketplace of known) {
        term.log(`${pc.bold(marketplace.name)}  ${pc.dim(`${marketplace.source}${marketplace.ref ? `#${marketplace.ref}` : ''}`)}`);
        try {
          for (const plugin of readMarketplaceFile(marketplace.root).plugins) term.log(listed(plugin, marketplace));
        } catch (err) {
          term.log(pc.yellow(`  ${(err as Error).message}`));
        }
      }
      return 0;
    }
    case 'update': {
      // Without a name: all of them, except those an administrator no longer allows, which are left as they are.
      const known = Object.values(readMarketplaces());
      const refused = what ? [] : known.filter((marketplace) => marketplaceRefusal(marketplace, rules));
      for (const marketplace of refused) term.log(pc.yellow(`Not updated: ${marketplace.name}. ${marketplaceRefusal(marketplace, rules)}`));
      const names = what ? [what] : known.filter((marketplace) => !refused.includes(marketplace)).map((marketplace) => marketplace.name);
      term.startSpinner('Fetching');
      try {
        for (const name of names) await updateMarketplace(name, rules);
      } finally {
        term.stopSpinner();
      }
      term.log(names.length ? `Updated: ${names.join(', ')}` : 'There are no marketplaces to update.');
      return 0;
    }
    case 'remove':
    case 'rm': {
      if (!what) throw new ConfigError('Usage: brain plugin marketplace remove <name> [--plugins]');
      const removed = removeMarketplace(what, { plugins: flags.plugins });
      const plugins = flags.plugins ? (removed.length ? ` Removed with it: ${removed.join(', ')}.` : ' Nothing was installed from it.') : ' Plugins installed from it stay installed.';
      term.log(`Removed the marketplace "${what}".${plugins}`);
      return 0;
    }
    default:
      throw new ConfigError(`Unknown action "${action}".\n\n${PLUGIN_USAGE}`);
  }
}

/** `brain plugin …`. `cwd` is the project folder that the scopes "project" and "local" are about. */
export async function runPluginCommand(args: string[], term: Terminal, rules: MarketplaceRules = {}, cwd = process.cwd()): Promise<number> {
  try {
    const { words, flags } = readFlags(args);
    const [action = 'list', what, ...rest] = words;
    const scope = flags.scope;
    switch (flags.help ? 'help' : action) {
      case 'marketplace':
      case 'marketplaces':
      case 'market':
        return await marketplaceCommand(words.slice(1), flags, term, rules);
      case 'list':
      case 'ls': {
        const installed = listInstalled(cwd);
        if (!installed.length) {
          term.log('No plugins are installed.\n');
          term.log(PLUGIN_USAGE);
          return 0;
        }
        for (const plugin of installed) {
          const state = plugin.active ? pc.green(GLYPH.bullet) : pc.dim(GLYPH.bullet);
          term.log(`${state} ${pc.bold(plugin.id)}${plugin.version ? pc.dim(` ${plugin.version}`) : ''}${pc.dim(stateNote(plugin))}`);
          if (plugin.description) term.log(`    ${truncate(plugin.description, 90)}`);
          term.log(pc.dim(`    ${brings(plugin.root)}`));
          if (forWhom(plugin)) term.log(pc.dim(`    ${forWhom(plugin)}`));
        }
        term.log(pc.dim(`\nPlugins are kept in ${pluginsDir()}`));
        return 0;
      }
      case 'install':
      case 'add': {
        if (!what) throw new ConfigError(`Say what to install.\n\n${PLUGIN_USAGE}`);
        term.startSpinner('Installing');
        const plugin = await installPlugin(what, { scope, cwd, rules, marketplace: flags.marketplace, config: flags.config }).finally(() => term.stopSpinner());
        for (const marketplace of plugin.marketplaces) term.log(`Added the marketplace "${marketplace.name}" from ${marketplace.source}.`);
        term.log(`Installed the plugin "${plugin.id}"${plugin.version ? ` ${plugin.version}` : ''}${describeScope(plugin.scope)}: ${brings(plugin.root)}.`);
        if (plugin.dependencies.length) term.log(`It needs ${plugin.dependencies.join(', ')}: installed and switched on along with it.`);
        const unreachable = plugin.scope === 'project' ? onlyHere(plugin.id, cwd) : undefined;
        if (unreachable) term.log(pc.yellow(`Its marketplace "${unreachable.name}" is a folder on this computer (${unreachable.root}), so others who work on the project cannot install it from there. A folder inside the project or a repository can be shared.`));
        await askOptions(plugin, term, cwd);
        if (!plugin.enabled) term.log(pc.yellow(`It starts switched off. Switch it on with: brain plugin enable ${plugin.id}${scope && scope !== 'user' ? ` --scope ${scope}` : ''}`));
        term.log(pc.dim('It is used from the next session on. Its hooks and MCP servers run without asking.'));
        return 0;
      }
      case 'uninstall':
      case 'remove':
      case 'rm':
        if (!what) throw new ConfigError('Usage: brain plugin uninstall <name> [--scope user|project|local] [--keep-data]');
        term.log(`Removed the plugin "${uninstallPlugin(what, { scope, cwd, keepData: flags.keepData })}"${describeScope(scope ?? 'user')}.`);
        return 0;
      case 'enable':
      case 'disable': {
        if (!what) throw new ConfigError(`Usage: brain plugin ${action} <name> [--scope user|project|local]`);
        const switched = switchPlugin(what, action === 'enable', { scope, cwd });
        term.log(`The plugin "${switched.id}" is switched ${action === 'enable' ? 'on' : 'off'}${describeScope(switched.scope)}.`);
        if (switched.also.length) term.log(`It needs ${switched.also.join(', ')}: switched on along with it.`);
        return 0;
      }
      case 'update': {
        if (!what) throw new ConfigError('Usage: brain plugin update <name>');
        term.startSpinner('Fetching');
        const plugin = await updatePlugin(what, { rules, cwd }).finally(() => term.stopSpinner());
        term.log(`Updated the plugin "${plugin.id}"${plugin.version ? ` to ${plugin.version}` : ''}.`);
        if (plugin.dependencies.length) term.log(`It now needs ${plugin.dependencies.join(', ')}: installed along with it.`);
        return 0;
      }
      case 'details':
      case 'info':
        showDetails(findPlugin(what, cwd), term, cwd);
        return 0;
      case 'configure':
      case 'config': {
        if (!what) throw new ConfigError('Usage: brain plugin configure <name> [key=value …]');
        const plugin = findPlugin(what, cwd);
        const typed = readPairs(rest);
        if (Object.keys(typed).length) {
          const { unanswered } = setPluginConfig(plugin.id, typed, cwd);
          term.log(`Kept for the plugin "${plugin.id}": ${Object.keys(typed).join(', ')}.${unanswered.length ? ` Still needed: ${unanswered.join(', ')}.` : ''}`);
          if (pluginOptions(plugin).some((option) => option.sensitive && option.key in typed)) term.log(pc.dim(`Secret answers are kept in ${pluginSecretsFile()}, apart from the others.`));
        } else if (term.interactive && pluginOptions(plugin).length) {
          await askOptions(plugin, term, cwd, true);
        } else {
          showOptions(plugin, term);
        }
        return 0;
      }
      case 'validate':
        if (!what) throw new ConfigError('Usage: brain plugin validate <folder> [--strict]');
        return validate(what, flags.strict, term);
      case 'prune': {
        const removed = prunePlugins({ keepData: flags.keepData });
        term.log(removed.length ? `Removed what nothing needs any more: ${removed.join(', ')}.` : 'Nothing to remove: what came along with other plugins is still needed.');
        return 0;
      }
      case 'help':
        term.log(PLUGIN_USAGE);
        return 0;
      default:
        throw new ConfigError(`Unknown action "${action}".\n\n${PLUGIN_USAGE}`);
    }
  } catch (err) {
    if (err instanceof PluginError) throw new ConfigError(err.message);
    throw err;
  }
}
