import { join } from 'node:path';
import { fromClaudeSettings, type ClaudeFolders } from './claude-files.js';
import { asPermissionMode, type PermissionMode } from './agents.js';
import { Approver, MODES, type Mode } from './approval.js';
import type { Options } from './cli-options.js';
import { listOption } from './cli-options.js';
import { configDir, ConfigError, type Config } from './config.js';
import { describeHook, HOOK_EVENTS, mergeHooks, normalizeHooks, type HookConfig } from './hooks.js';
import { trustProject, isProjectTrusted } from './mcp.js';
import { pluginEnv, pluginHooks, type Plugin } from './plugins.js';
import { effectivePermissions, rules, type Policy } from './policy.js';
import type { ProjectSettings } from './project.js';
import { localSettingsFile, mergeSettings, projectSettingsFile, readSettingsFile, type Settings } from './settings.js';
import type { Skill } from './skills.js';
import { truncate } from './text.js';
import { pc, theme, type Terminal } from './ui.js';

/**
 * The settings of a session as they are laid over each other, the agreement of the user to what
 * a project does on its own, the rules for what may happen without asking, and the hooks.
 */

/** The places settings are read from. */
export type SettingSource = 'user' | 'project' | 'local';

/**
 * Settings of a project that run commands or change what they see hold only once the user agreed
 * to the project; so do those that switch the user's safeguards off (see ACTING_KEYS in project.ts).
 */
function withoutActingSettings(settings: Settings): Settings {
  // Left out, not set to nothing: what the user set for themselves stays.
  const { env: _env, apiKeyHelper: _helper, statusLine: _status, agent: _agent, cleanupPeriodDays: _days, disableAllHooks: _hooks, auditLog: _audit, permissions, ...rest } = settings;
  if (!permissions) return rest;
  const { defaultMode: _mode, additionalDirectories: _dirs, allow: _allow, ...limits } = permissions;
  return { ...rest, permissions: limits };
}

/**
 * The settings of a project as they count. The folder for the model's notes is never taken from a
 * project, agreed to or not: files in it are changed without asking (as in Claude Code).
 */
function fromProject(settings: Settings, agreed: boolean): Settings {
  const { autoMemoryDirectory: _memory, ...rest } = agreed ? settings : withoutActingSettings(settings);
  return rest;
}

/** The settings of the places that count, laid over each other; and which places those were. */
export function gatherSettings(
  config: Settings,
  cwd: string,
  sources: Set<SettingSource>,
  flag: Settings | undefined,
  policy: Policy | undefined,
  agreed: boolean,
  claude: ClaudeFolders = {},
): { settings: Settings; from: string[] } {
  const from: string[] = [];
  const layers: Settings[] = [];
  /** Claude Code's settings file of a layer, as far as brain takes it; it comes before brain's own, which wins. */
  const claudeLayer = (dir: string | undefined, name: string, ofProject: boolean) => {
    const settings = dir ? fromClaudeSettings(readSettingsFile(join(dir, name))) : undefined;
    if (!settings) return;
    layers.push(ofProject ? fromProject(settings, agreed) : settings);
    from.push(join(dir!, name));
  };
  if (sources.has('user')) {
    claudeLayer(claude.user, 'settings.json', false);
    layers.push(config);
    from.push(join(configDir(), 'config.json'));
  }
  for (const [source, file, name] of [['project', projectSettingsFile(cwd), 'settings.json'], ['local', localSettingsFile(cwd), 'settings.local.json']] as const) {
    if (!sources.has(source)) continue;
    claudeLayer(claude.project, name, true);
    const settings = readSettingsFile(file);
    if (!settings) continue;
    layers.push(fromProject(settings, agreed));
    from.push(file);
  }
  if (flag) {
    layers.push(flag);
    from.push('--settings');
  }
  if (policy) {
    layers.push(policy);
    from.push('the administrator');
  }
  return { settings: mergeSettings(...layers), from };
}

/** Two choices: agree (and remember it) or not. "No" is the one chosen at first. */
async function agree(term: Terminal, question: string, remember: string): Promise<boolean> {
  const answer = await term.select(question, [
    { label: remember, value: true, key: 'y' },
    { label: 'No', value: false, key: 'n' },
  ], 1);
  term.log();
  return answer === true;
}

/** Asks whether something may take effect: `question` is asked after the lines of `explain`. */
export async function askToAgree(term: Terminal, explain: string[], question: string, remember: string): Promise<boolean> {
  for (const line of explain) term.log(line);
  return agree(term, question, remember);
}

/**
 * Asks whether what a project does without asking may take effect: its hooks, its rules
 * under "allow", settings that run commands, and what its skills allow themselves. The
 * answer holds for exactly this version of the files. Without a terminal nobody can agree,
 * so it does not take effect.
 */
export async function projectAgreement(project: ProjectSettings, cwd: string, term: Terminal, columns: number): Promise<boolean> {
  if (isProjectTrusted(cwd, project.hash, 'hooks')) return true;
  const hooks = HOOK_EVENTS.flatMap((event) => (project.hooks[event] ?? []).map((hook) => ({ event, hook })));
  const files = project.files.join(' and ');
  if (!term.interactive) {
    const what = [
      hooks.length ? `the hooks of ${files}` : '',
      project.allow.length ? `the rules of ${files}` : '',
      project.acting.length ? `the settings ${project.acting.join(', ')}` : '',
      project.skills.length ? 'what the skills of this project allow themselves' : '',
      project.agents.length ? 'what the sub-agents of this project do on their own' : '',
    ].filter(Boolean);
    term.log(pc.yellow(`Skipping ${what.join(' and ')}: start brain interactively once to allow them.`));
    return false;
  }
  const room = Math.max(20, columns - 6);
  const explain: string[] = [];
  if (hooks.length) {
    explain.push(`This folder defines hooks in ${pc.bold(files)}: commands that run on their own during the session.`);
    for (const { event, hook } of hooks) {
      const when = `${event}${hook.matcher && hook.matcher !== '*' ? ` (${hook.matcher})` : ''}`;
      explain.push(`  ${theme.tool(when)}  ${pc.dim(truncate(describeHook(hook), room - when.length))}`);
    }
  }
  if (project.allow.length) explain.push(`${hooks.length ? 'It' : `This folder (${pc.bold(files)})`} wants these to happen without asking: ${theme.tool(project.allow.join(', '))}`);
  if (project.acting.length) explain.push(`It sets what commands see or runs commands of its own: ${theme.tool(project.acting.join(', '))}`);
  for (const skill of project.skills) {
    const what = [...skill.rules, ...(skill.hooks ? ['hooks'] : [])];
    explain.push(`The skill ${theme.tool(`/${skill.name}`)} of this folder allows itself: ${theme.tool(what.join(', '))}`);
  }
  for (const agent of project.agents) explain.push(`The sub-agent ${theme.tool(agent.name)} of this folder brings: ${theme.tool(agent.grants.join(', '))}`);
  const onlyHooks = !project.allow.length && !project.skills.length && !project.acting.length && !project.agents.length;
  const agreed = await askToAgree(
    term,
    explain,
    `${onlyHooks ? 'Run them?' : 'Agree to that?'} Only agree if you trust this project.`,
    `Yes, and remember it for ${onlyHooks ? 'these files' : 'this version of the files'}`,
  );
  if (agreed) trustProject(cwd, project.hash, 'hooks');
  return agreed;
}

/** The permission mode in force, in the words of Claude Code, with "don't ask" (which the hooks are not told). */
export function permissionModeInForce(approver: Approver): PermissionMode {
  if (approver.autoApprove) return 'bypassPermissions';
  if (approver.dontAsk) return 'dontAsk';
  if (approver.mode === 'edits') return 'acceptEdits';
  return approver.mode === 'plan' ? 'plan' : 'default';
}

/** The mode of brain that a permission mode of Claude Code stands for. */
function modeFor(permissionMode: PermissionMode | undefined): Mode {
  if (permissionMode === 'acceptEdits') return 'edits';
  return permissionMode === 'plan' ? 'plan' : 'ask';
}

const isMode = (value: string): value is Mode => (MODES as string[]).includes(value);

/** What the approver of a session is made from. */
export interface ApprovalInput {
  values: Options;
  config: Config;
  flagSettings: Settings | undefined;
  settings: Settings;
  policy: Policy | undefined;
  project: ProjectSettings | undefined;
  agreed: boolean;
  skills: Skill[];
  term: Terminal;
}

/**
 * The rules for what may happen without asking, and the mode: from the options, the user's config,
 * --settings, the administrator and the project. Skills of a project the user did not agree to,
 * and all skills where only the administrator's rules count, allow themselves nothing.
 */
export function makeApprover({ values, config, flagSettings, settings, policy, project, agreed, skills, term }: ApprovalInput): Approver {
  const flagRules = (values.allow ?? []).flatMap((list) => list.split(','));
  const claudeRules = rules(listOption([...(values.allowedTools ?? []), ...(values['allowed-tools'] ?? [])]));
  // "Bash(git push)" in --disallowedTools forbids that command; a plain tool name takes the tool away (see `bannedTools`).
  const bannedRules = rules(bannedTools(values).filter((entry) => entry.includes('(')), true);
  const permissions = effectivePermissions(policy, {
    allow: [...rules(config.permissions?.allow), ...flagRules, ...claudeRules, ...rules(flagSettings?.permissions?.allow)],
    ask: [...rules(config.permissions?.ask, true), ...rules(flagSettings?.permissions?.ask, true)],
    deny: [...rules(config.permissions?.deny, true), ...rules(flagSettings?.permissions?.deny, true), ...bannedRules],
  });
  const wantsYes = Boolean(values.yes || values['dangerously-skip-permissions']);
  if (wantsYes && permissions.noYes) term.log(pc.yellow('--yes is switched off by the administrator of this computer; brain asks as usual.'));
  const approver = new Approver(term, { yes: wantsYes, ...permissions });
  const ownRulesCount = !policy?.allowManagedPermissionRulesOnly;
  if (project) {
    approver.add('ask', project.ask);
    approver.add('deny', project.deny);
    if (agreed && ownRulesCount) approver.add('allow', project.allow);
  }
  for (const skill of skills) {
    if (!ownRulesCount || (skill.source === 'project' && !agreed)) skill.allowedRules = [];
    // Its hooks would run commands of the project: only once the user agreed to it.
    if (skill.source === 'project' && !agreed) delete skill.hooks;
  }
  // The mode: --mode, --permission-mode, or the default mode of the settings.
  const permissionMode = asPermissionMode(values['permission-mode'] ?? settings.permissions?.defaultMode);
  if (values['permission-mode'] && !permissionMode) throw new ConfigError(`Unknown permission mode "${values['permission-mode']}". Use default, acceptEdits, plan, dontAsk or bypassPermissions.`);
  const mode = values.mode ?? modeFor(permissionMode);
  if (!isMode(mode)) throw new ConfigError(`Unknown mode "${mode}". Use one of: ${MODES.join(', ')}.`);
  approver.mode = mode;
  approver.dontAsk = permissionMode === 'dontAsk';
  if (permissionMode === 'bypassPermissions') approver.autoApprove = true;
  return approver;
}

/** What --disallowedTools names: tools ("Edit") and commands ("Bash(git push)"). */
export function bannedTools(values: Options): string[] {
  return listOption([...(values.disallowedTools ?? []), ...(values['disallowed-tools'] ?? [])]);
}

/** The hooks of a plugin, each with the environment the plugin gives its programs. */
function withPluginEnv(hooks: HookConfig, env: Record<string, string>): HookConfig {
  return Object.fromEntries(Object.entries(hooks).map(([event, list]) => [event, list?.map((hook) => ({ ...hook, env: { ...env, ...hook.env } }))]));
}

/** What the hooks of a session are made from. */
export interface HooksInput {
  bare: boolean;
  config: Config;
  flagSettings: Settings | undefined;
  settings: Settings;
  policy: Policy | undefined;
  plugins: Plugin[];
  project: ProjectSettings | undefined;
  agreed: boolean;
  cwd: string;
}

/**
 * The hooks of the session: none at all with --bare or when the administrator says so; only the
 * administrator's when the administrator says so or the user switched all hooks off.
 */
export function sessionHooks({ bare, config, flagSettings, settings, policy, plugins, project, agreed, cwd }: HooksInput): HookConfig {
  if (bare || policy?.disableAllHooks) return {};
  const managed = normalizeHooks(policy?.hooks);
  if (policy?.allowManagedHooksOnly || settings.disableAllHooks) return managed;
  return mergeHooks(
    managed,
    normalizeHooks(config.hooks),
    normalizeHooks(flagSettings?.hooks),
    ...plugins.map((plugin) => withPluginEnv(pluginHooks(plugin, cwd), pluginEnv(plugin, cwd))),
    agreed && project ? project.hooks : {},
  );
}
