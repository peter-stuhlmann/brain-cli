import { join } from 'node:path';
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

/** Settings of a project that run commands or change what they see hold only once the user agreed to the project. */
function withoutActingSettings(settings: Settings): Settings {
  // Left out, not set to nothing: what the user set for themselves stays.
  const { env: _env, apiKeyHelper: _helper, statusLine: _status, permissions, ...rest } = settings;
  if (!permissions) return rest;
  const { defaultMode: _mode, additionalDirectories: _dirs, allow: _allow, ...limits } = permissions;
  return { ...rest, permissions: limits };
}

/** The settings of the places that count, laid over each other; and which places those were. */
export function gatherSettings(
  config: Settings,
  cwd: string,
  sources: Set<SettingSource>,
  flag: Settings | undefined,
  policy: Policy | undefined,
  agreed: boolean,
): { settings: Settings; from: string[] } {
  const from: string[] = [];
  const layers: Settings[] = [];
  if (sources.has('user')) {
    layers.push(config);
    from.push(join(configDir(), 'config.json'));
  }
  for (const [source, file] of [['project', projectSettingsFile(cwd)], ['local', localSettingsFile(cwd)]] as const) {
    const settings = sources.has(source) ? readSettingsFile(file) : undefined;
    if (!settings) continue;
    layers.push(agreed ? settings : withoutActingSettings(settings));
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
  for (const skill of project.skills) explain.push(`The skill ${theme.tool(`/${skill.name}`)} of this folder allows itself: ${theme.tool(skill.rules.join(', '))}`);
  const onlyHooks = !project.allow.length && !project.skills.length && !project.acting.length;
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
  const bannedRules = rules(bannedTools(values).filter((entry) => entry.includes('(')));
  const permissions = effectivePermissions(policy, {
    allow: [...rules(config.permissions?.allow), ...flagRules, ...claudeRules, ...rules(flagSettings?.permissions?.allow)],
    ask: [...rules(config.permissions?.ask), ...rules(flagSettings?.permissions?.ask)],
    deny: [...rules(config.permissions?.deny), ...rules(flagSettings?.permissions?.deny), ...bannedRules],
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
