/**
 * Plugins: folders that bundle skills, sub-agents, hooks, MCP servers, language servers,
 * output styles, themes and programs, so that they can be passed on and installed in one
 * step. The layout is the one Claude Code uses:
 *
 *     my-plugin/
 *       .claude-plugin/plugin.json     name, version, description; where things are, if not here (optional)
 *       skills/<name>/SKILL.md         called "/my-plugin:name"
 *       commands/<name>.md
 *       agents/<name>.md               the sub-agent "my-plugin:name"
 *       hooks/hooks.json
 *       .mcp.json
 *       .lsp.json                      language servers
 *       output-styles/<name>.md
 *       themes/<name>.json
 *       bin/                           programs for the shell
 *
 * A marketplace is a folder, a Git repository or a file on the web with a list of plugins in
 * `.claude-plugin/marketplace.json`. Everything installed lives in `~/.brain/plugins`.
 *
 * A plugin is installed for the user, or for one project: then a settings file of the project
 * says so, `.brain/settings.json` for everybody who works on it or `.brain/settings.local.json`
 * for the user alone.
 *
 * The work is done in the modules plugin-*.ts; this one gathers what the rest of brain uses:
 *
 *     plugin-common        the plugins folder, JSON written by others, names and paths
 *     plugin-manifest      what a plugin says about itself
 *     plugin-parts         its skills, commands, sub-agents, hooks, servers, styles, themes, programs
 *     plugin-placeholders  ${CLAUDE_PLUGIN_ROOT} and the other folders, ${user_config.KEY}
 *     plugin-options       the questions a plugin asks, and the answers
 *     plugin-registry      what is installed, and the secret answers
 *     plugin-project       for whom: the scopes, and the settings files of a project
 *     plugin-session       the plugins of a session
 *     plugin-marketplaces  marketplaces
 *     plugin-fetch         Git, downloads, archives, putting folders in place
 *     plugin-sources       the files of a plugin a marketplace lists
 *     plugin-install       installing, switching, updating and removing
 *     plugin-versions      versions and ranges of them
 *     plugin-validate      `brain plugin validate`
 */

export { PluginError, pluginsDir, pluginSecretsFile } from './plugin-common.js';
export { gitAddress, isPluginArchive, PLUGIN_LIMITS } from './plugin-fetch.js';
export { installPlugin, prunePlugins, switchPlugin, uninstallPlugin, updatePlugin, type InstallOptions, type InstallResult, type ScopeOptions, type SwitchResult, type UninstallOptions } from './plugin-install.js';
export { readManifest, readPluginInfo, type NamedPart, type Part, type Plugin, type PluginDependency, type PluginInfo, type PluginManifest } from './plugin-manifest.js';
export {
  addMarketplace,
  readMarketplaceFile,
  readMarketplaces,
  removeMarketplace,
  updateMarketplace,
  type Marketplace,
  type MarketplaceEntry,
  type MarketplaceRules,
  type PluginSource,
} from './plugin-marketplaces.js';
export { pluginOptions, setPluginConfig, type PluginOption } from './plugin-options.js';
export {
  describeContents,
  pluginAgentFiles,
  pluginBinDirs,
  pluginCommands,
  pluginHooks,
  pluginLspServers,
  pluginOutputStyleDirs,
  pluginParts,
  pluginServers,
  pluginSkillDirs,
  pluginThemeDirs,
  type PluginAgentFile,
  type PluginCommand,
  type PluginFolder,
  type PluginLspServer,
  type PluginLspServerConfig,
  type PluginPart,
  type PluginSkill,
} from './plugin-parts.js';
export { fillUserConfig, pluginEnv } from './plugin-placeholders.js';
export { describeScope, SCOPES, type Install, type Scope } from './plugin-project.js';
export type { ConfigValue } from './plugin-registry.js';
export { listInstalled, loadPluginArchive, loadPlugins, loadSessionPlugins, type InstalledPlugin, type LoadedPlugins, type LoadOptions, type MissingPlugin, type SessionPlugins } from './plugin-session.js';
export { validatePath, type Finding, type MarketplaceValidation, type PluginValidation, type Validation } from './plugin-validate.js';
export { versionSatisfies } from './plugin-versions.js';
