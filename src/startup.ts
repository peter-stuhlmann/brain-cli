import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { ToolSet } from 'ai';
import { Agent } from './agent.js';
import { AuditLog, removeOldAudit } from './audit.js';
import { claudeFilesOf, claudeFolders, type ClaudeFolders } from './claude-files.js';
import { loadAgents, parseAgentsFlag, type AgentDefinition } from './agents.js';
import type { Approver } from './approval.js';
import { listOption, positiveInteger, textOrFile, type CommandLine, type Options } from './cli-options.js';
import { toolNames } from './compat.js';
import { asEffort, configDir, ConfigError, loadConfig, resolveApiKey, resolveProfile, type Config, type McpServer, type ResolvedProfile } from './config.js';
import { Scheduler } from './cron.js';
import { debug } from './debug.js';
import type { HeadlessOutput } from './headless.js';
import type { HookConfig } from './hooks.js';
import { IdeSession } from './ide-session.js';
import { LspHub, type LspServerConfig } from './lsp.js';
import type { AppIO } from './main-io.js';
import { McpHub } from './mcp.js';
import { memoryDirFor, StandingInstructions, trustImports, type MemoryOptions } from './memory.js';
import { ModelTiers, profileFromConfig, tierOf } from './model-tiers.js';
import { isLocalAddress, Prices, PRICE_LIST_URL, refreshPriceList } from './prices.js';
import { sharedListId, TaskList, taskListDir } from './tasks.js';
import { loadSessionPlugins, pluginBinDirs, pluginLspServers, pluginOutputStyleDirs, pluginThemeDirs, type LoadOptions, type Plugin } from './plugins.js';
import { policyPath, type Policy } from './policy.js';
import { agentGrants, readProjectSettings, type ProjectSettings } from './project.js';
import { chooseSession } from './session-reports.js';
import { planSandbox, sandboxWrapper } from './sandbox.js';
import { findSession, listSessions, loadSession, removeOldSessions, type Session } from './session.js';
import { parseSettingsFlag, parseSources, type Settings } from './settings.js';
import { folderSkills, withPluginSkills, type Skill } from './skills.js';
import { readMcpConfigs, serversToStart, usePermissionPromptTool, type Servers } from './startup-mcp.js';
import { askToAgree, bannedTools, gatherSettings, makeApprover, projectAgreement, sessionHooks, type SettingSource } from './startup-settings.js';
import { findStyle, loadOutputStyles, type OutputStyle } from './styles.js';
import { addThemes, setTheme } from './theme.js';
import { pc, theme, type AttentionChannel, type Terminal } from './ui.js';
import { isRecord } from './values.js';
import { randomName, type Worktree } from './worktree.js';
import { messageOf } from './error-text.js';

/**
 * Everything a session is made of, put together from the options, the settings of the user, the
 * project and the administrator, the plugins, the MCP and language servers and the editor.
 *
 * It happens in two steps. The configuration (settings, plugins, what the user agreed to, the
 * rules and the hooks) is read in the folder brain was started in. With --worktree the worktree
 * is then made, through the hooks for "WorktreeCreate" where there are any, and the workspace
 * (the conversation to continue, instruction files, MCP and language servers, the sandbox, the
 * Agent) is set up in the folder the session works in.
 */

/** What the session started with: the options, the folder and what was piped in. */
export interface StartupInput {
  line: CommandLine;
  app: AppIO;
  term: Terminal;
  policy: Policy | undefined;
  /** It answers once and exits (`-p`, piped input, `--init-only`). */
  oneShot: boolean;
  headless?: HeadlessOutput;
}

/** What the sandbox of the session does. */
export interface SandboxState {
  /** Commands run in a sandbox; whether they may use the network. */
  on?: { network: boolean };
  /** There is none on this system: why. */
  missing?: string;
}

/** A session that is ready to start. */
export interface SessionSetup {
  agent: Agent;
  approver: Approver;
  term: Terminal;
  app: AppIO;
  values: Options;
  /** The folder the session works in: the worktree, or the folder brain was started in. */
  cwd: string;
  profile: ResolvedProfile;
  policy: Policy | undefined;
  hub: McpHub;
  lsp?: LspHub;
  /** The language servers configured, for /doctor. */
  languageServers: Array<{ name: string; command: string }>;
  ide: IdeSession;
  plugins: Plugin[];
  skills: Skill[];
  /** Claude Code's folders that are read as well. */
  claude: ClaudeFolders;
  /** How the plugins were read, for reading them again: the project, which of its files count, whether the user agreed to it. */
  pluginLoading: LoadOptions;
  styles: OutputStyle[];
  style?: OutputStyle;
  standing?: StandingInstructions;
  scheduler: Scheduler;
  settings: Settings;
  /** Where the settings came from, for /status. */
  settingSources: string[];
  sandbox: SandboxState;
  hooks: HookConfig;
  mainAgent?: AgentDefinition;
  subAgents: AgentDefinition[];
  /** Problems found while loading, for /doctor. */
  problems: string[];
  resume?: Session;
  /** The worktree of the session, and whether the user named it. */
  tree?: Worktree;
  treeNamed: boolean;
  /** Ends the session: the hooks for its end, and every connection. */
  finish: (reason: 'prompt_input_exit' | 'other') => Promise<void>;
}

/** The configuration of a session: what was read in the folder brain was started in. */
interface Configuration {
  config: Config;
  profile: ResolvedProfile;
  settings: Settings;
  settingSources: string[];
  plugins: Plugin[];
  problems: string[];
  skills: Skill[];
  approver: Approver;
  hooks: HookConfig;
  toolsOn: boolean;
  onlyTools?: string[];
  withoutTools: string[];
  /** Claude Code's folders that are read as well (see claude-files.ts). */
  claude: ClaudeFolders;
  /** The user agreed to what the project does on its own. */
  agreed: boolean;
  pluginLoading: LoadOptions;
  /** Hooks other than the administrator's may run: of skills and sub-agents, too. */
  ownHooks: boolean;
}

/** The id given with --session-id, after checking that it can be one and is not taken. */
function chosenSessionId(values: Options): string | undefined {
  const id = values['session-id'];
  if (!id) return undefined;
  if (loadSession(id)) throw new ConfigError(`There is a conversation with the id ${id} already. Continue it with --resume ${id}, or choose another id.`);
  if (!/^[\w-]{4,80}$/.test(id)) throw new ConfigError('--session-id may hold letters, digits, "-" and "_".');
  return id;
}

/** Runs the apiKeyHelper of the settings: a command that prints the API key, for keys that change. */
function keyFromHelper(helper: string, term: Terminal): string | undefined {
  const result = spawnSync(helper, { shell: true, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const key = result.stdout?.trim();
  if (result.status === 0 && key) return key;
  term.log(pc.yellow(`The apiKeyHelper "${helper}" gave no key${result.stderr ? `: ${result.stderr.trim().split('\n')[0]}` : ''}.`));
  return undefined;
}

/** The plugins of the session, which bring skills, sub-agents, hooks, MCP and language servers, output styles, themes and programs along. */
async function sessionPlugins(values: Options, policy: Policy | undefined, options: LoadOptions, term: Terminal): Promise<{ plugins: Plugin[]; problems: string[] }> {
  // Code from the web for one session is a plugin from outside every marketplace: not where an administrator names the allowed ones.
  if (values['plugin-url']?.length && policy?.strictKnownMarketplaces) throw new ConfigError('--plugin-url is switched off: an administrator allows plugins only from certain marketplaces.');
  const loaded = await loadSessionPlugins({ dirs: values['plugin-dir'], urls: values['plugin-url'], ...options });
  for (const note of loaded.notes) term.log(pc.dim(note));
  return { plugins: loaded.plugins, problems: loaded.problems };
}

/** Reads the configuration in `cwd`, the folder brain was started in. Questions are asked here: whether the project may act on its own. */
async function readConfiguration({ line: { values }, app, term, policy }: StartupInput, cwd: string): Promise<Configuration> {
  const bare = Boolean(values.bare);
  const safe = Boolean(values['safe-mode']) || bare;
  const config = loadConfig();
  const depth = config.subAgentDepth;
  if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1)) throw new ConfigError('"subAgentDepth" in the config must be a whole number, at least 1.');
  const sources: Set<SettingSource> = parseSources(values['setting-sources']);
  const flagSettings = values.settings ? parseSettingsFlag(values.settings, cwd) : undefined;
  if (safe) {
    sources.delete('project');
    sources.delete('local');
  }
  // The model may come from the settings: those of the project count here before the user agreed, as they only choose.
  const early = gatherSettings(config, cwd, sources, flagSettings, policy, false).settings;
  // Claude Code's folders: those of a project only where the project's files are read at all.
  const claude = claudeFolders(cwd, claudeFilesOf(early.claudeFiles), app.env, app.home);
  if (safe) delete claude.project;
  const profile = resolveProfile(
    config,
    {
      profile: values.profile,
      provider: values.provider,
      model: values.model ?? (app.env.BRAIN_MODEL ? undefined : early.model),
      baseURL: values['base-url'],
      apiKey: values['api-key'],
      contextWindow: values['context-window'] === undefined ? undefined : positiveInteger(values['context-window'], '--context-window', 0),
    },
    app.env,
  );

  const skillsOff = values['disable-slash-commands'] || bare;
  const ownSkills = skillsOff ? { skills: [], problems: [] } : folderSkills(cwd, claude);

  // What the project brings along. Rules that forbid or ask always hold; what acts without asking needs the user's agreement.
  // The skills and sub-agents of the project count too: what they allow themselves, their mode, hooks and servers act on their own.
  const projectAgents = safe ? [] : loadAgents(cwd, undefined, [], claude).agents;
  const project: ProjectSettings | undefined = safe ? undefined : readProjectSettings(cwd, ownSkills.skills, claude, projectAgents);
  const agreed = project?.needsAgreement ? await projectAgreement(project, cwd, term) : false;

  // The plugins come after that: a plugin the project switches on acts on its own as well.
  const pluginLoading: LoadOptions = { cwd, scopes: (['project', 'local'] as const).filter((scope) => sources.has(scope)), agreed };
  const { plugins, problems } = safe ? { plugins: [], problems: [] } : await sessionPlugins(values, policy, pluginLoading, term);
  for (const problem of problems) term.log(pc.yellow(problem));
  // Their programs can be called by name in shell commands.
  const bins = pluginBinDirs(plugins);
  if (bins.length) app.env.PATH = [...bins, app.env.PATH ?? ''].join(delimiter);

  const skills = skillsOff ? ownSkills : withPluginSkills(ownSkills, plugins);
  for (const problem of skills.problems) term.log(pc.yellow(problem));
  const gathered = gatherSettings(config, cwd, sources, flagSettings, policy, agreed, claude);
  const settings = gathered.settings;
  debug('settings', `from ${gathered.from.join(', ')}`);

  // Environment variables of the settings hold for the session and everything it starts.
  for (const [key, value] of Object.entries(settings.env ?? {})) if (typeof value === 'string') app.env[key] = value;
  if (settings.apiKeyHelper && !values['api-key']) profile.apiKey = keyFromHelper(settings.apiKeyHelper, term) ?? profile.apiKey;

  const approver = makeApprover({ values, config, flagSettings, settings, policy, project, agreed, skills: skills.skills, term });
  // Which tools there are.
  const onlyTools = values.tools === undefined || values.tools === 'default' ? undefined : toolNames(listOption([values.tools]));
  const toolsOn = !values['no-tools'] && profile.tools !== false && !(onlyTools && onlyTools.length === 0);
  const withoutTools = toolNames(bannedTools(values).filter((entry) => !entry.includes('(')));
  const hooks = sessionHooks({ bare, config, flagSettings, settings, policy, plugins, project, agreed, cwd });
  // Where only the administrator's hooks run, or none, skills bring none either.
  const ownHooks = !bare && !policy?.disableAllHooks && !policy?.allowManagedHooksOnly && !settings.disableAllHooks;
  if (!ownHooks) for (const skill of skills.skills) delete skill.hooks;
  return { config, profile, settings, settingSources: gathered.from, plugins, problems: [...problems, ...skills.problems], skills: skills.skills, approver, hooks, toolsOn, onlyTools, withoutTools, claude, agreed, pluginLoading, ownHooks };
}

/**
 * Makes the worktree of the session (--worktree), through the hooks for "WorktreeCreate" where
 * the session has any, with Git otherwise; and moves the process there. The Agent of the session
 * does not exist yet, as most of the session is set up in the worktree: one for this alone makes it,
 * with the hooks of the session. Its id becomes the id of the session (unless one is continued).
 */
async function openWorktree(input: StartupInput, configuration: Configuration, cwd: string, sessionId: string | undefined): Promise<{ tree: Worktree; sessionId: string }> {
  const { line: { values }, app, term } = input;
  const maker = new Agent(configuration.profile, { term, approver: configuration.approver, cwd, maxSteps: 1, tools: false, hooks: configuration.hooks, worktreeBase: configuration.config.worktree?.baseRef, persist: false });
  if (sessionId) maker.sessionId = sessionId;
  let tree: Worktree;
  try {
    tree = await maker.makeWorktree(values.worktree || randomName());
  } catch (err) {
    throw new ConfigError(messageOf(err));
  }
  app.chdir(tree.path);
  return { tree, sessionId: maker.sessionId };
}

/** The conversation to continue: --continue, --resume <id or name>, or --resume alone to choose one. Null when the user chose none. */
async function conversationToResume(values: Options, cwd: string, term: Terminal): Promise<Session | undefined | null> {
  const fresh = () => term.log(pc.dim('There is no earlier conversation from this folder; starting a new one.'));
  if (values.continue) {
    const latest = listSessions(cwd, 1)[0];
    if (!latest) fresh();
    return latest;
  }
  if (values.resume === undefined) return undefined;
  if (values.resume !== '') {
    const found = findSession(values.resume, cwd) ?? findSession(values.resume);
    if (!found) throw new ConfigError(`There is no saved conversation "${values.resume}".`);
    return found;
  }
  if (!term.interactive) throw new ConfigError('--resume without an id needs a terminal to choose from. Use --continue for the latest conversation, or --resume <id>.');
  const chosen = await chooseSession(cwd, term);
  if (chosen === 'none') {
    fresh();
    return undefined;
  }
  return chosen;
}

/** The sandbox for commands: asked for with --sandbox, it is all or nothing; as a setting it gives way where the system has none. */
function sessionSandbox(values: Options, config: Config, policy: Policy | undefined, app: AppIO, term: Terminal, toolsOn: boolean, cwd: string) {
  const plan = planSandbox(Boolean(values.sandbox), policy?.sandbox ?? config.sandbox, app.findSandbox());
  if (plan && 'fail' in plan) throw new ConfigError(plan.fail);
  const state: SandboxState = {};
  if (plan && 'use' in plan) {
    const sandboxFor = (dir: string) => ({ wrap: sandboxWrapper(plan.use, dir, plan.config), network: Boolean(plan.config.network) });
    state.on = { network: Boolean(plan.config.network) };
    return { state, sandbox: sandboxFor(cwd), sandboxFor };
  }
  if (plan && toolsOn) {
    // Commands then ask before they run, like in any session without a sandbox.
    state.missing = plan.skip;
    term.log(pc.yellow(`No sandbox: ${plan.skip}`));
    term.log(pc.yellow('Commands run without it, under the usual rules for asking.'));
  }
  return { state, sandbox: undefined, sandboxFor: undefined };
}

/**
 * A sub-agent as it may work: one of the project the user did not agree to keeps no mode that asks
 * less, no hooks and no MCP servers of its own (see `agentGrants`); no sub-agent keeps hooks where
 * the hooks of the user do not run.
 */
function withoutUnagreed(agent: AgentDefinition, agreed: boolean, ownHooks: boolean): AgentDefinition {
  const unagreed = agent.source === 'project' && !agreed;
  const { permissionMode, hooks, mcpServers, ...rest } = agent;
  const kept = unagreed ? mcpServers?.filter((entry) => typeof entry === 'string') : mcpServers;
  return {
    ...rest,
    ...(permissionMode && (!unagreed || !agentGrants({ permissionMode }).length) ? { permissionMode } : {}),
    ...(hooks && ownHooks && !unagreed ? { hooks } : {}),
    ...(kept?.length ? { mcpServers: kept } : {}),
  };
}

/** Sub-agents the user defined, and those of --agents. One that names a profile runs on that profile, whatever BRAIN_* says. */
function sessionSubAgents(values: Options, configuration: Configuration, cwd: string): { agents: AgentDefinition[]; problems: string[] } {
  const { config, plugins, toolsOn, claude, agreed, ownHooks } = configuration;
  const found = toolsOn && !values.bare ? loadAgents(cwd, (name) => resolveProfile(config, { profile: name }, {}), plugins, claude) : { agents: [], problems: [] };
  found.agents = found.agents.map((agent) => withoutUnagreed(agent, agreed, ownHooks));
  if (!values.agents) return found;
  const given = parseAgentsFlag(values.agents);
  const flagged = given.agents.map((agent) => withoutUnagreed(agent, agreed, ownHooks));
  return { agents: [...found.agents.filter((item) => !given.agents.some((other) => other.name === item.name)), ...flagged], problems: [...found.problems, ...given.problems] };
}

/** How the terminal draws attention, by the names of the setting "preferredNotifChannel" ("auto" is what it does anyway). */
const NOTIFICATION_CHANNELS = new Map<string, AttentionChannel>([
  ['terminal_bell', 'bell'],
  ['notification', 'notification'],
  ['notifications_disabled', 'off'],
]);

/** The output styles, the themes, vim keys and the channel for notifications. */
function lookAndFeel(settings: Settings, plugins: Plugin[], cwd: string, term: Terminal, claude: ClaudeFolders): { styles: OutputStyle[]; style?: OutputStyle; problems: string[] } {
  const styles = loadOutputStyles(cwd, pluginOutputStyleDirs(plugins), claude);
  for (const problem of styles.problems) term.log(pc.yellow(problem));
  const style = findStyle(styles.styles, settings.outputStyle);
  if (settings.outputStyle && !style) term.log(pc.yellow(`There is no output style "${settings.outputStyle}"; the default one is used.`));
  for (const dir of [join(configDir(), 'themes'), ...pluginThemeDirs(plugins).map((folder) => folder.dir)]) for (const problem of addThemes(dir)) term.log(pc.yellow(problem));
  if (settings.theme && !setTheme(settings.theme)) term.log(pc.yellow(`There is no theme "${settings.theme}".`));
  term.vim = settings.editorMode === 'vim';
  const channel = settings.preferredNotifChannel ? NOTIFICATION_CHANNELS.get(settings.preferredNotifChannel) : undefined;
  if (channel) term.attentionChannel = channel;
  return { styles: styles.styles, style, problems: styles.problems };
}

/** Asks whether files outside the project that instruction files import may be given to the model. */
async function askAboutOutsideImports(standing: StandingInstructions, term: Terminal): Promise<void> {
  const outside = [...new Set(standing.outsideImports.filter((item) => item.reason.includes('not allowed')).map((item) => item.file))];
  if (!outside.length || !term.interactive) return;
  const explain = ['The instruction files import files outside this project:', ...outside.map((file) => `  ${theme.tool(file)}`)];
  if (!(await askToAgree(term, explain, 'Give them to the model? Only agree if you know these files.', 'Yes, and remember it'))) return;
  trustImports(outside);
  standing.reload();
}

/** A language server as the config writes it ("lspServers"). */
const isLspServer = (value: unknown): value is LspServerConfig => isRecord(value) && typeof value.command === 'string' && isRecord(value.extensionToLanguage);

/** Language servers: of plugins, and of the config ("lspServers"). */
function languageServers(config: Config, plugins: Plugin[], cwd: string): Record<string, LspServerConfig> {
  const servers: Record<string, LspServerConfig> = {};
  for (const server of pluginLspServers(plugins, cwd)) servers[`${server.plugin}:${server.name}`] = server.config;
  const own = 'lspServers' in config && isRecord(config.lspServers) ? config.lspServers : {};
  for (const [name, server] of Object.entries(own)) if (isLspServer(server)) servers[name] = server;
  return servers;
}

/** Further folders that count as part of the project: --add-dir and the settings, relative to `cwd`. */
function extraDirectories(values: Options, settings: Settings, cwd: string): string[] {
  const directories = [...(values['add-dir'] ?? []), ...(settings.permissions?.additionalDirectories ?? [])].map((dir) => resolve(cwd, dir));
  for (const dir of directories) if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new ConfigError(`--add-dir: ${dir} is not a folder.`);
  return directories;
}

/** Connects to the MCP servers of the session; returns their tools and every server there is, for sub-agents to start their own. */
async function connectServers(input: StartupInput, configuration: Configuration, hub: McpHub, cwd: string, start: string): Promise<{ tools: ToolSet; servers: Servers }> {
  const { line: { values }, term, policy } = input;
  if (!configuration.toolsOn || values['no-mcp']) return { tools: {}, servers: {} };
  const safe = Boolean(values['safe-mode']) || Boolean(values.bare);
  const given = readMcpConfigs(values['mcp-config'] ?? [], start);
  const servers: Servers =
    values['strict-mcp-config'] || values.bare
      ? {}
      : await serversToStart({ user: configuration.config.mcpServers, plugins: configuration.plugins, policy, cwd, term, project: !safe });
  for (const [name, server] of Object.entries(given)) servers[name] = { ...server, source: 'user' };
  if (!Object.keys(servers).length) return { tools: {}, servers };
  term.startSpinner('Connecting to MCP servers');
  const tools = await hub.connect(servers);
  term.stopSpinner();
  for (const status of hub.statuses) {
    debug('mcp', `${status.name}: ${status.state}${status.error ? ` (${status.error})` : ''}`);
    // A server that failed always says why.
    if (status.state === 'failed') term.log(pc.yellow(`MCP server "${status.name}" is not available: ${status.error}`));
  }
  return { tools, servers };
}

/**
 * Sets up the session. Undefined when the user was to choose a conversation to continue and
 * chose none: then there is no session.
 */
export async function startSession(input: StartupInput): Promise<SessionSetup | undefined> {
  const { line: { values }, app, term, policy, oneShot, headless } = input;
  const start = app.cwd;
  const maxSteps = positiveInteger(values['max-turns'] ?? values['max-steps'], values['max-turns'] ? '--max-turns' : '--max-steps', 50);
  const sessionId = chosenSessionId(values);
  term.open(oneShot ? undefined : join(configDir(), 'history.json'));
  const configuration = await readConfiguration(input, start);
  const { config, profile, settings, plugins, skills, approver, hooks, toolsOn } = configuration;

  // With --worktree the whole session takes place in a copy of the repository of its own.
  const opened = values.worktree === undefined ? undefined : await openWorktree(input, configuration, start, sessionId);
  const tree = opened?.tree;
  const cwd = tree?.path ?? start;

  const resume = await conversationToResume(values, cwd, term);
  if (resume === null) {
    term.close();
    return undefined;
  }

  const hub = new McpHub({ cwd, approver, busy: (label) => term.startSpinner(label, true), env: app.env });
  // What is started for the session ends with it, also when starting it fails half-way: the
  // programs of MCP and language servers would otherwise outlive brain.
  let lsp: LspHub | undefined;
  try {
    const mcp = await connectServers(input, configuration, hub, cwd, start);
    const search = config.search ? { ...config.search, apiKey: resolveApiKey(config.search.apiKey, app.env) } : undefined;
    const sandbox = sessionSandbox(values, config, policy, app, term, toolsOn, cwd);

    const subAgents = sessionSubAgents(values, configuration, cwd);
    for (const problem of subAgents.problems) term.log(pc.yellow(problem));
    const mainName = values.agent ?? settings.agent;
    const mainAgent = mainName ? subAgents.agents.find((item) => item.name === mainName) : undefined;
    if (mainName && !mainAgent) throw new ConfigError(`There is no sub-agent "${mainName}" to run the session as. Known: ${subAgents.agents.map((item) => item.name).join(', ') || 'none'}.`);
    if (mainAgent?.permissionMode === 'plan') approver.mode = 'plan';
    if (mainAgent?.permissionMode === 'acceptEdits') approver.mode = 'edits';
    if (mainAgent?.permissionMode === 'dontAsk') approver.dontAsk = true;

    const looks = lookAndFeel(settings, plugins, cwd, term, configuration.claude);

    // The instruction files, the rules and the notes of the model about this project.
    const bare = Boolean(values.bare);
    const memoryOn = !bare && settings.autoMemoryEnabled !== false;
    const memoryDir = memoryOn ? (settings.autoMemoryDirectory ? resolve(cwd, settings.autoMemoryDirectory) : memoryDirFor(cwd)) : undefined;
    const loadedFiles: Array<{ file: string; scope: string; reason: string }> = [];
    const memoryOptions: MemoryOptions = { managedDir: dirname(policyPath()), memoryDir, claude: configuration.claude, onLoaded: (item, reason) => void loadedFiles.push({ file: item.file, scope: item.scope, reason }) };
    const standing = bare ? undefined : new StandingInstructions(cwd, memoryOptions);
    if (standing) await askAboutOutsideImports(standing, term);
    // The folder of the notes is made when the model first writes there.
    if (memoryDir) approver.allowFolder(memoryDir);

    const lspServers = !bare && toolsOn ? languageServers(config, plugins, cwd) : {};
    lsp = Object.keys(lspServers).length ? new LspHub(cwd, lspServers) : undefined;
    // Prompts on a schedule. Those that are to last are kept per project.
    const scheduler = new Scheduler({ file: join(dirname(memoryDirFor(cwd)), 'scheduled.json') });

    // Further instructions given on the command line.
    const systemPrompt = textOrFile(values['system-prompt'], values['system-prompt-file'], '--system-prompt-file', start);
    const appended = [values.system, textOrFile(values['append-system-prompt'], values['append-system-prompt-file'], '--append-system-prompt-file', start)].filter(Boolean).join('\n\n');
    const directories = extraDirectories(values, settings, start);
    if (memoryDir) directories.push(memoryDir);
    // "Accept edits" changes files of the project without asking, never brain's own settings.
    approver.limitEdits(() => [cwd, ...directories], [configDir()]);
    const effort = asEffort(values.effort ?? settings.effortLevel);
    if (values.effort && !effort && values.effort !== 'auto') throw new ConfigError(`Unknown effort "${values.effort}". Use none, minimal, low, medium, high, xhigh or max.`);

    // The record of what happens: tool calls, approvals, file changes. Old days go as old conversations do.
    const audit = settings.auditLog === false || app.env.BRAIN_AUDIT_LOG === '0' ? undefined : new AuditLog(() => ({ id: agent.sessionId, cwd: agent.cwd }));
    removeOldAudit(settings.cleanupPeriodDays ?? 30);
    if (audit) approver.onDecided = (request, denial, how, scope) => audit.record({ event: 'approval', kind: request.kind, subject: request.subject, allowed: denial === null, how, tool: scope?.tool });

    // The models for small, medium and large work; read at each request, so /config changes them at once.
    const tiers = new ModelTiers(() => settings.models, profileFromConfig);
    for (const problem of tiers.problems(profile)) term.log(pc.yellow(problem));
    // What the session costs. The price list is needed only for models that are not local; it is fetched in the background, at most once a day.
    const prices = new Prices(config.prices);
    const listUrl = app.env.BRAIN_PRICE_LIST_URL || PRICE_LIST_URL;
    const inUse = [profile, ...tiers.profiles(profile).map(([, one]) => one)];
    if (listUrl !== 'off' && config.priceList !== false && inUse.some((one) => !isLocalAddress(one.baseURL))) {
      void refreshPriceList(fetch, listUrl).then((fresh) => fresh && prices.forget());
    }

    const ide = new IdeSession({
      cwd,
      approver,
      refresh: () => term.refresh(),
      addTools: (tools) => {
        // The tools of the editor are there while it is connected: they join the tools from outside.
        Object.assign(mcp.tools, tools);
        agent.refreshTools();
      },
    });
    const agent: Agent = new Agent(profile, {
      term,
      approver,
      cwd,
      maxSteps,
      tools: toolsOn,
      extraSystem: [appended, hub.instructions()].filter(Boolean).join('\n\n') || undefined,
      systemPrompt,
      search,
      extraTools: mcp.tools,
      hooks,
      sandbox: sandbox.sandbox,
      sandboxFor: sandbox.sandboxFor,
      resume,
      agents: subAgents.agents,
      maxTaskDepth: config.subAgentDepth,
      resources: hub,
      skills,
      noSkillCommands: Boolean(policy?.disableSkillShellExecution),
      worktreeBase: config.worktree?.baseRef,
      callMcp: (server, name, args) => hub.callTool(server, name, args),
      effort,
      thinking: settings.alwaysThinkingEnabled === true ? true : undefined,
      style: looks.style?.name === 'default' ? undefined : looks.style,
      language: settings.language,
      attribution: settings.attribution ?? (settings.includeCoAuthoredBy === false ? { commit: '', pr: '' } : undefined),
      standing,
      // With --bare not even the instruction file of the folder is read.
      instructions: bare ? () => [] : undefined,
      directories,
      checkpointing: settings.fileCheckpointingEnabled !== false,
      persist: !values['no-session-persistence'],
      mainAgent,
      autoCompact: settings.autoCompactEnabled !== false,
      verbose: settings.verbose === true || values.verbose === true,
      fallbackModel: values['fallback-model'] ?? profile.fallbackModel,
      tiers,
      prices,
      audit,
      // Claude Code's switch for todo_write in place of the task tools is heard as well.
      taskList: app.env.BRAIN_ENABLE_TASKS === '0' || app.env.CLAUDE_CODE_ENABLE_TASKS === '0' ? undefined : new TaskList(() => taskListDir(sharedListId(app.env) ?? agent.sessionId)),
      lsp,
      scheduler,
      onlyTools: configuration.onlyTools,
      withoutTools: configuration.withoutTools,
      extraContext: () => ide.context(),
      connectMcp: async (wanted) => {
        const own = new McpHub({ cwd, approver, busy: (label) => term.startSpinner(label, true), env: app.env });
        const chosen: Record<string, McpServer> = {};
        for (const entry of wanted) {
          if (typeof entry !== 'string') Object.assign(chosen, entry);
          else if (mcp.servers[entry]) chosen[entry] = mcp.servers[entry];
        }
        return { tools: await own.connect(chosen), close: () => own.close() };
      },
      onEvent: headless ? (event) => headless.event(event, agent.sessionId) : undefined,
    });
    if (values['fork-session'] && resume) agent.branch();
    // A session run as a sub-agent runs on its model or profile, unless --model names another.
    if (mainAgent && !values.model) {
      const named = mainAgent.model && !tierOf(mainAgent.model) ? mainAgent.model : undefined;
      if (mainAgent.target) agent.setProfile({ ...mainAgent.target, ...(named ? { model: named } : {}) });
      else if (mainAgent.model) agent.setProfile(agent.modelNamed(mainAgent.model).profile);
    }
    // The id the hooks for the worktree were told, or the one of --session-id.
    const newId = opened?.sessionId ?? sessionId;
    if (!resume && newId) agent.sessionId = newId;
    if (values.name) agent.name = values.name;
    if (headless) approver.onDenied = (request, why, scope) => headless.denied(request, why, scope);
    // The hooks are told; nobody waits for them, and what goes wrong there changes nothing here.
    const instructionsLoaded = (file: string, scope: string, reason: string) => void Promise.allSettled([agent.hook('InstructionsLoaded', { file_path: file, memory_type: scope, load_reason: reason })]);
    for (const item of loadedFiles) instructionsLoaded(item.file, item.scope, item.reason);
    // Files that apply later, in sub-folders or by their paths, are told to the hooks as they come.
    memoryOptions.onLoaded = (item, reason) => instructionsLoaded(item.file, item.scope, reason);
    // As in Claude Code, conversations older than 30 days are removed, unless the settings say otherwise (0 keeps them).
    removeOldSessions(settings.cleanupPeriodDays ?? 30);

    // An MCP tool that answers the questions for approval instead of the user.
    if (values['permission-prompt-tool']) usePermissionPromptTool(approver, hub, values['permission-prompt-tool']);
    if (values.ide || app.env.BRAIN_IDE_PORT) {
      const said = await ide.connect();
      if (!oneShot) term.log(pc.dim(`  ${said}`));
    }

    return {
      agent,
      approver,
      term,
      app,
      values,
      cwd,
      profile,
      policy,
      hub,
      lsp,
      languageServers: Object.entries(lspServers).map(([name, server]) => ({ name, command: server.command })),
      ide,
      plugins,
      skills,
      claude: configuration.claude,
      pluginLoading: configuration.pluginLoading,
      styles: looks.styles,
      style: looks.style,
      standing,
      scheduler,
      settings,
      settingSources: configuration.settingSources,
      sandbox: sandbox.state,
      hooks,
      mainAgent,
      subAgents: subAgents.agents,
      problems: [...configuration.problems, ...subAgents.problems, ...looks.problems],
      resume,
      tree,
      treeNamed: Boolean(values.worktree),
      finish: async (reason) => {
        await agent.endSession(reason);
        agent.stopAllBackground();
        ide.close();
        // A language server that does not end cleanly is no reason to stop ending the session.
        await Promise.allSettled([lsp?.close()]);
        await hub.close();
        term.close();
      },
    };
  } catch (err) {
    await Promise.allSettled([lsp?.close()]);
    await hub.close();
    throw err;
  }
}
