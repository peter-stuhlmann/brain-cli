import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { projectAgentsDir, userAgentsDir } from './agents.js';
import { auditDir, describeEntry } from './audit.js';
import { MODE_LABEL } from './approval.js';
import { help, type CommandName } from './command-list.js';
import { screenWidth, type CommandCall, type CommandHandler, type ReplContext } from './command-types.js';
import { configDir } from './config.js';
import { describeNow } from './context.js';
import { renderChecks, runChecks } from './doctor.js';
import { QUIET_GIT } from './git-config.js';
import { describeHook, HOOK_EVENTS } from './hooks.js';
import { promptUsage, type McpHub, type McpStatus } from './mcp.js';
import { capabilitiesOf } from './capabilities.js';
import { ROLE_LABEL, ROLES, type Role } from './model-tiers.js';
import { describeContents } from './plugins.js';
import { describeProfile, usageReport } from './session-reports.js';
import { describeSource, skillUsage } from './skills.js';
import { truncate } from './text.js';
import { renderDiff } from './tools/index.js';
import { GLYPH, pc, theme, type Choice } from './ui.js';
import { formatTokens, isPeriod, PERIODS } from './usage.js';
import { messageOf } from './error-text.js';

/** The commands that show what the session has: its state, its parts, its files, and the changes made. */

/** "1 tool", "2 tools". */
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** A path relative to the session's folder, unless it lies outside of it. */
const shownPath = (cwd: string, file: string) => (relative(cwd, file).startsWith('..') ? file : relative(cwd, file));

/** Rows of a label and a value, the labels padded to one width. */
function rows({ say }: CommandCall, list: Array<[string, string]>): void {
  const pad = Math.max(...list.map(([label]) => label.length));
  for (const [label, value] of list) say(`${pc.dim(label.padEnd(pad))}  ${value}`);
}

/** /status: version, model, session and the settings in force. */
function status(call: CommandCall): void {
  const { context } = call;
  const { agent, approver, hub } = context;
  const cwd = agent.cwd;
  call.context.term.log(pc.bold('Status'));
  rows(call, [
    ['Version', context.version ?? 'unknown'],
    ['Session', `${agent.sessionId}${agent.name ? ` ("${agent.name}")` : ''}`],
    ['Folder', cwd],
    ['Model', describeProfile(agent.profile)],
    ...sizeRows(agent),
    ['Mode', approver.autoApprove ? 'everything is allowed without asking' : approver.dontAsk ? "don't ask" : MODE_LABEL[approver.mode]],
    ['Effort', agent.effort ?? (agent.thinking ? 'thinking on' : 'auto')],
    ['Output style', agent.style?.name ?? 'default'],
    ['Settings from', (context.settingSources ?? []).join(', ') || 'the config'],
    ['Instruction files', context.standing?.files.map((item) => shownPath(cwd, item.file)).join(', ') || 'none'],
    ['MCP', (hub?.statuses ?? []).map((server) => `${server.name} (${server.state === 'connected' ? 'connected' : 'not connected'})`).join(', ') || 'none'],
    ['Extra folders', agent.directories.join(', ') || 'none'],
  ]);
}

/** The models for small, medium and large work, for making images and for speech, for /status. */
function sizeRows(agent: ReplContext['agent']): Array<[string, string]> {
  const own = new Map(agent.tiers.own(agent.profile));
  const can = capabilitiesOf(agent.profile);
  // Images and speech are only done by the model of the conversation when it can.
  const itself = (role: Role) => (role === 'image' ? can.imageOutput : role === 'voice' ? can.audio : true);
  return ROLES.map((role) => {
    const label = ROLE_LABEL[role];
    return [`${label[0]!.toUpperCase()}${label.slice(1)}`, own.get(role) ?? (itself(role) ? 'the model of the conversation' : 'none')];
  });
}

/** /context: what the model is told about this computer, and how full its context is. */
function contextCommand(call: CommandCall): void {
  const { agent, term } = call.context;
  term.log(pc.bold('The model is told'));
  rows(call, [['Model', `${agent.profile.model} (${agent.profile.provider})`], ['Current local time', describeNow()], ...agent.environment]);
  term.log();
  term.log(pc.bold('Conversation'));
  call.say(`${agent.messages.length} messages, about ${formatTokens(agent.contextTokens)} of ${formatTokens(agent.window)} tokens (${Math.round(agent.contextShare() * 100)}%)`);
  call.say(pc.dim(`Old tool output is cleared at 60%${agent.autoCompact ? ', and the conversation is summarized at 85%' : '; summarizing on its own is switched off'}.`));
}

/** /diff: the uncommitted changes of the repository; where there are none, the files changed in this session. */
async function diff({ context: { agent, term }, say }: CommandCall): Promise<void> {
  const cwd = agent.cwd;
  // Brain's own look at the changes starts nothing the repository's config names (see git-config.ts).
  const git = spawnSync('git', [...QUIET_GIT, 'diff', 'HEAD', '--no-color', '--no-ext-diff', '--no-textconv'], { cwd, encoding: 'utf8', maxBuffer: 20_000_000, windowsHide: true });
  if (git.status === 0 && git.stdout.trim()) {
    const stat = spawnSync('git', [...QUIET_GIT, 'diff', 'HEAD', '--stat', '--no-color', '--no-ext-diff', '--no-textconv'], { cwd, encoding: 'utf8', windowsHide: true }).stdout.trim();
    await term.page('Uncommitted changes', [...stat.split('\n'), '', ...git.stdout.split('\n')]);
    return;
  }
  const changed = agent.changedSince(0);
  if (!changed.length) return say(pc.dim(git.status === 0 ? 'There are no uncommitted changes, and nothing was changed in this session.' : 'Nothing was changed in this session.'));
  const lines: string[] = [];
  for (const path of changed) {
    const file = resolve(cwd, path);
    // The first checkpoint that holds the file has it as it was before the session changed it; null for a file the session made.
    const first = agent.checkpoints.find((checkpoint) => file in checkpoint.files)?.files[file] ?? '';
    let now = '';
    try {
      now = readFileSync(file, 'utf8');
    } catch {
      // removed
    }
    lines.push(pc.bold(path), ...renderDiff(first, now).split('\n'), '');
  }
  await term.page('Changed in this session', lines);
}

/** /hooks: the hooks that run in this session, by event. */
function hooks({ context: { agent, term }, say }: CommandCall): void {
  const inForce = agent.hooks;
  const events = HOOK_EVENTS.flatMap((event) => {
    const list = inForce[event] ?? [];
    return list.length ? [{ event, list }] : [];
  });
  if (!events.length) return say(pc.dim('No hooks run in this session. They are set under "hooks" in the config, in .brain/settings.json of a project, or by plugins.'));
  term.log(pc.bold('Hooks'));
  for (const { event, list } of events) {
    say(theme.accent(event));
    for (const hook of list) {
      const when = [hook.matcher && hook.matcher !== '*' ? `for ${hook.matcher}` : '', hook.if ? `if ${hook.if}` : '', hook.async ? 'in the background' : '', hook.once ? 'once' : ''].filter(Boolean).join(', ');
      say(`  ${truncate(describeHook(hook), 80)}${when ? pc.dim(`  (${when})`) : ''}`);
    }
  }
}

/** What one MCP server offers, in detail (/mcp <server>). */
function serverDetails({ say }: CommandCall, server: McpStatus): void {
  const toolPad = Math.max(0, ...server.tools.map((item) => item.tool.length));
  for (const item of server.tools) say(`    ${theme.tool(item.tool.padEnd(toolPad))}  ${pc.dim(truncate(item.description.split('\n', 1).join(''), 70))}`);
  if (server.resources.length || server.resourceTemplates.length) say(pc.dim('    Resources, to mention in a message:'));
  for (const resource of server.resources.slice(0, 20)) say(`    ${theme.tool(`@${server.name}:${resource.uri}`)}  ${pc.dim(truncate(resource.description ?? resource.name, 60))}`);
  if (server.resources.length > 20) say(pc.dim(`    … ${server.resources.length - 20} more`));
  for (const template of server.resourceTemplates.slice(0, 10)) say(`    ${theme.tool(`@${server.name}:${template}`)}  ${pc.dim('a pattern')}`);
  if (server.prompts.length) say(pc.dim('    Prompts, to run as a command:'));
  for (const prompt of server.prompts) say(`    ${theme.tool(promptUsage(prompt))}  ${pc.dim(truncate(prompt.description ?? '', 60))}`);
}

/** /mcp reconnect|enable|disable <server>. */
async function manageServer({ context: { agent, term }, say }: CommandCall, hub: McpHub, action: 'reconnect' | 'enable' | 'disable', name: string | undefined): Promise<void> {
  if (!name) return say(pc.yellow(`Say which server: /mcp ${action} <server>`));
  try {
    if (action === 'disable') {
      await hub.disable(name);
      say(`${name} is switched off for this session.`);
    } else {
      term.startSpinner(`Connecting to ${name}`);
      const server = await (action === 'enable' ? hub.enable(name) : hub.reconnect(name));
      term.stopSpinner();
      say(server.state === 'connected' ? `${name} is connected: ${count(server.tools.length, 'tool')}.` : pc.yellow(`${name} failed: ${server.error}`));
    }
    agent.refreshTools();
  } catch (err) {
    term.stopSpinner();
    say(pc.yellow(messageOf(err)));
  }
}

const isServerAction = (word: string | undefined): word is 'reconnect' | 'enable' | 'disable' => word === 'reconnect' || word === 'enable' || word === 'disable';

/** /mcp: the servers with what they offer, one server in detail, or a change to one. */
async function mcp(call: CommandCall): Promise<void> {
  const { context, words, say } = call;
  const servers = context.hub?.statuses ?? [];
  const [action, name] = words;
  if (isServerAction(action) && context.hub) return manageServer(call, context.hub, action, name);
  if (!servers.length) return say(pc.dim('No MCP servers are connected. Add one with: brain mcp add <name> <command or --url …>'));
  const chosen = action ? servers.filter((server) => server.name === action) : servers;
  if (!chosen.length) say(pc.yellow(`There is no MCP server "${action}".`));
  const pad = Math.max(...servers.map((server) => server.name.length));
  for (const server of chosen) {
    const ok = server.state === 'connected';
    const offers = [count(server.tools.length, 'tool'), server.resources.length ? count(server.resources.length, 'resource') : '', server.prompts.length ? count(server.prompts.length, 'prompt') : ''];
    const state = ok ? offers.filter(Boolean).join(' · ') : pc.red(`failed: ${server.error}`);
    say(`${ok ? pc.green(GLYPH.bullet) : pc.red(GLYPH.bullet)} ${pc.bold(server.name.padEnd(pad))}  ${state}  ${pc.dim(truncate(server.target, 50))}`);
    if (action) serverDetails(call, server);
  }
  if (!action) say(pc.dim('/mcp <server> lists what a server offers · /mcp reconnect|enable|disable <server>'));
}

/** /skills: the skills, with where they come from and what they may do. */
function skills({ context, say }: CommandCall): void {
  const list = context.agent.skills;
  if (!list.length) {
    say(pc.dim('There are no skills yet. A skill is a Markdown file with instructions:'));
    say(pc.dim(`${join(configDir(), 'skills', '<name>', 'SKILL.md')} for every project, or .brain/skills/<name>/SKILL.md for one.`));
    return;
  }
  const pad = Math.min(36, Math.max(...list.map((skill) => skillUsage(skill).length)));
  const room = Math.max(20, screenWidth(context) - pad - 8);
  context.term.log(pc.bold('Skills'));
  for (const skill of list) {
    say(`${theme.tool(skillUsage(skill).padEnd(pad))}  ${truncate(skill.description, room)}`);
    const notes = [
      describeSource(skill),
      skill.userInvocable ? '' : 'only the model loads it',
      skill.modelInvocable ? '' : 'only you run it',
      skill.fork ? `worked on by a sub-agent${skill.background ? ' in the background' : ''}` : '',
      skill.allowedRules.length ? `allows itself: ${skill.allowedRules.join(', ')}` : '',
    ];
    say(`${' '.repeat(pad)}  ${pc.dim(notes.filter(Boolean).join(' · '))}`);
  }
}

/** /plugins: the plugins in use and what they bring along. */
function plugins({ context: { plugins: list = [], term, agent }, say }: CommandCall): void {
  if (!list.length) return say(pc.dim('No plugins are in use. Install one with: brain plugin install <name>@<marketplace>, a folder or a Git address'));
  term.log(pc.bold('Plugins'));
  for (const plugin of list) {
    say(`${theme.tool(plugin.name)}${plugin.version ? pc.dim(` ${plugin.version}`) : ''}  ${truncate(plugin.description ?? '', 70)}`);
    say(pc.dim(`  ${describeContents(plugin, agent.cwd).join(', ') || 'brings nothing brain can use'} · from ${plugin.source}`));
  }
  say(pc.dim('Manage them with: brain plugin list | install | uninstall | enable | disable · /reload-plugins reads them again'));
}

/** The file /agents new writes: a sub-agent to fill in. */
const agentTemplate = (name: string) =>
  `---\nname: ${name}\ndescription: When the model should hand a task to this sub-agent, in one or two sentences.\ntools: read_file, grep, glob\n# model: another model at the same provider\n# permissionMode: default | acceptEdits | plan | dontAsk | bypassPermissions\n# memory: project\n---\nYou are ${name}. Describe here how it works and what its report has to contain.\n`;

/** Where each kind of sub-agent comes from, in words. */
const AGENT_ORIGIN = { 'built-in': 'built in', user: 'yours, for every project', project: 'yours, for this project', flag: 'given with --agents' } as const;

/** /agents: the sub-agents, or a new one written and opened in the editor. */
async function agents({ context, words, say }: CommandCall): Promise<void> {
  const { agent, term } = context;
  if (words[0] === 'new' || words[0] === 'create') {
    const name = (words[1] ?? '').replace(/[^\w-]/g, '');
    if (!name) return say(pc.yellow('Give it a name: /agents new <name> [user]'));
    const dir = words[2] === 'user' ? userAgentsDir() : projectAgentsDir(agent.cwd);
    const file = join(dir, `${name}.md`);
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, agentTemplate(name));
    }
    const opened = await term.openInEditor(file);
    say(`${opened ? 'Edited' : 'Wrote'} ${file}.${opened ? '' : ' Fill it in with an editor;'} It is used from the next session on.`);
    return;
  }
  const kinds = agent.subAgents;
  const pad = Math.max(...kinds.map((item) => item.name.length));
  const room = Math.max(20, screenWidth(context) - pad - 8);
  term.log(pc.bold('Sub-agents'));
  for (const item of kinds) {
    say(`${theme.tool(item.name.padEnd(pad))}  ${truncate(item.description.replace(/\s+/g, ' '), room)}`);
    const origin = item.source === 'plugin' ? `from the plugin ${item.name.split(':')[0]}` : AGENT_ORIGIN[item.source];
    say(`${' '.repeat(pad)}  ${pc.dim([origin, item.detail].filter(Boolean).join(' · '))}`);
  }
  term.log();
  say(pc.dim(`/agents new <name> writes a new one. They are Markdown files in ${userAgentsDir()} or in .brain/agents/ of a project.`));
}

/** The files /memory offers: the instruction files in use, the user's and the project's AGENTS.md, and the notes of the model. */
function memoryFiles({ standing, agent: { cwd } }: ReplContext): Array<Choice<string>> {
  const files: Array<Choice<string>> = (standing?.files ?? []).map((item) => ({ label: shownPath(cwd, item.file), hint: String(item.scope), value: item.file }));
  const own = join(configDir(), 'AGENTS.md');
  const project = join(cwd, 'AGENTS.md');
  if (!files.some((file) => file.value === own)) files.push({ label: own, hint: 'yours, for every project (new)', value: own });
  if (!files.some((file) => file.value === project) && !standing?.files.some((item) => item.scope === 'project')) files.push({ label: 'AGENTS.md', hint: 'for this project (new)', value: project });
  if (standing?.memoryDir) files.push({ label: join(standing.memoryDir, 'MEMORY.md'), hint: 'the notes of the model', value: join(standing.memoryDir, 'MEMORY.md') });
  return files;
}

/** /memory: one of the instruction files or the notes, opened in the editor. */
async function memory({ context, say }: CommandCall): Promise<void> {
  const file = await context.term.select('Which file?', memoryFiles(context), 0, '  ');
  if (!file) return;
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  if (!(await context.term.openInEditor(file))) return say(`Edit ${file} with an editor of your choice (set VISUAL or EDITOR to open it from here).`);
  context.standing?.reload();
  say(`Read ${file} again: it applies from the next message on.`);
}

/** /reload-skills and /reload-plugins: what the session does to read them again. */
const reload = (which: 'skills' | 'plugins'): CommandHandler => ({ context, say }) => {
  const again = context.reload?.[which];
  say(again ? again() : pc.dim('Nothing to read again in this session.'));
};

/** /audit: the latest lines of the audit record of this session. */
function auditCommand({ context: { agent, term }, say }: CommandCall): void {
  const log = agent.auditLog;
  if (!log) return say(pc.dim('No audit record is kept: the setting "auditLog" is false.'));
  const lines = log.latest(30);
  if (!lines.length) say(pc.dim('Nothing of this session is recorded yet.'));
  else {
    term.log(pc.bold('Audit record of this session'));
    for (const line of lines) say(`  ${describeEntry(line)}`);
  }
  say(pc.dim(`The whole record, one JSON line each: ${auditDir()}`));
}

export const INFO_COMMANDS = {
  help: ({ context }) => context.term.log(help()),
  audit: auditCommand,
  usage: ({ context, arg, say }) => {
    const period = arg.trim().toLowerCase();
    if (!period) return context.term.log(usageReport(context.agent));
    if (!isPeriod(period)) return say(pc.yellow(`/usage takes ${PERIODS.join(', ')}.`));
    context.term.log(usageReport(context.agent, period));
  },
  status,
  context: contextCommand,
  diff,
  doctor: async ({ context }) => {
    const { agent, term, hub } = context;
    term.startSpinner('Checking');
    const checks = await runChecks({ cwd: agent.cwd, profile: agent.profile, hub, problems: context.problems, languageServers: context.languageServers });
    term.stopSpinner();
    term.log(pc.bold('brain doctor'));
    term.log(renderChecks(checks));
  },
  hooks,
  mcp,
  skills,
  plugins,
  agents,
  memory,
  sandbox: ({ context, say }) => say(context.sandbox ?? 'Commands run without a sandbox, under the usual rules for asking.'),
  ide: async ({ context, say }) => say(context.ide ? await context.ide() : pc.dim('There is no editor to connect to. Install the brain extension for VS Code (see vscode-extension/README.md) or the plugin for JetBrains IDEs (see jetbrains-plugin/README.md).')),
  keybindings: async ({ context, say }) => {
    if (context.keybindings) say(`Your key bindings are in ${await context.keybindings()}. They take effect when the file is saved.`);
    else say(pc.dim(`Key bindings are kept in ${join(configDir(), 'keybindings.json')}.`));
  },
  'terminal-setup': ({ context, say }) => {
    for (const line of context.terminalSetup?.() ?? ['This session cannot set up the terminal.']) say(line);
  },
  'reload-plugins': reload('plugins'),
  'reload-skills': reload('skills'),
} satisfies Partial<Record<CommandName, CommandHandler>>;
