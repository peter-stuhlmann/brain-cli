import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { MODE_LABEL } from './approval.js';
import { configDir } from './config.js';
import { describeCron } from './cron.js';
import { loadPlugins } from './plugins.js';
import { LOGO, LOGO_WIDTH } from './logo.js';
import { runRepl } from './repl.js';
import { describeEndpoint, recap } from './session-reports.js';
import { loadSkills } from './skills.js';
import type { SessionSetup } from './startup.js';
import { StatusLine, type StatusInput } from './statusline.js';
import { terminalSetup } from './terminal-setup.js';
import { truncate } from './text.js';
import { GLYPH, pc, theme } from './ui.js';
import { worktreeHasWork, type Worktree } from './worktree.js';
import { messageOf } from './error-text.js';

/**
 * The interactive session: the banner, the status line of the user, reading skills and plugins
 * again, the conversation itself, and at the end what becomes of the worktree.
 */

/** A folder as the banner shows it: "~" for the home folder. */
function shownFolder(cwd: string, home: string): string {
  if (cwd === home) return '~';
  return cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
}

/** A row of the banner, when there is something to show. */
const row = (label: string, value: string | false | undefined): Array<[string, string]> => (value ? [[label, value]] : []);

/** What the tools may do, for the banner. */
function toolsRow({ agent, approver }: SessionSetup): string {
  if (!agent.usesTools) return 'off · plain chat';
  if (approver.autoApprove) return 'on · everything is allowed without asking';
  if (approver.dontAsk) return "on · don't ask: what is not allowed is refused";
  return `on · ${MODE_LABEL[approver.mode]}`;
}

/** The rows of the banner: the model, the folder and what the session has. */
function bannerRows(session: SessionSetup): Array<[string, string]> {
  const { agent, profile, cwd, app, tree, mainAgent, sandbox, hub, lsp, subAgents, skills, plugins, standing, style, scheduler, ide, policy } = session;
  const connected = hub.statuses.filter((status) => status.state === 'connected');
  const mcpTools = connected.reduce((sum, status) => sum + status.tools.length, 0);
  const commands = skills.filter((skill) => skill.userInvocable).length;
  const jobs = scheduler.list();
  const tools = agent.usesTools;
  return [
    ['Model', `${profile.model}${profile.name ? ` (profile ${profile.name})` : ''}${agent.effort ? ` · effort ${agent.effort}` : ''}`],
    ['Provider', describeEndpoint(profile)],
    ...row('Models', agent.tiers.own(profile).map(([role, model]) => `${role}: ${model}`).join(' · ')),
    ['Folder', shownFolder(cwd, app.home)],
    ...row('Worktree', tree && `${tree.name} · branch ${tree.branch}${tree.reused ? ' · taken up again' : ''}`),
    ...row('Agent', mainAgent && `${mainAgent.name}: ${truncate(mainAgent.description, 60)}`),
    ['Tools', toolsRow(session)],
    ...row('Sandbox', sandbox.on && tools && `on · commands write only inside this folder${sandbox.on.network ? '' : ' and have no network'}`),
    ...row('Sandbox', sandbox.missing && tools && 'not available on this system · commands run without it'),
    ...row('MCP', connected.length > 0 && `${connected.map((status) => status.name).join(', ')} · ${mcpTools} ${mcpTools === 1 ? 'tool' : 'tools'}`),
    ...row('LSP', lsp?.names.join(', ')),
    ...row('Sub-agents', subAgents.length > 0 && tools && `explore, plan, general, ${subAgents.map((item) => item.name).join(', ')}`),
    ...row('Skills', commands > 0 && `${commands} · /skills lists them`),
    ...row('Plugins', plugins.length > 0 && plugins.map((plugin) => plugin.name).join(', ')),
    ...row('Instructions', standing && standing.files.length > 0 && `${standing.files.length} ${standing.files.length === 1 ? 'file' : 'files'} · /memory`),
    ...row('Style', style && style.name !== 'default' && style.name),
    ...row('Scheduled', jobs.length > 0 && jobs.map((job) => `${job.id} ${describeCron(job.cron)}`).join(', ')),
    ...row('Editor', ide.name && `connected to ${ide.name}`),
    ...row('Policy', policy && 'this computer has settings made by its administrator'),
  ];
}

/** Shows the banner, the administrator's announcements, and where a resumed conversation stopped. */
function welcome(session: SessionSetup, version: string): void {
  const { term, policy, resume, agent, app } = session;
  for (const line of term.keybindingProblems) term.log(pc.yellow(`keybindings.json: ${line}`));
  // The name in large letters, where it fits on a line; in a narrower terminal it would break apart.
  if (app.columns() >= LOGO_WIDTH + 2) for (const line of LOGO) term.log(theme.accent(` ${line}`));
  term.banner(
    `${theme.accent(`${GLYPH.bullet} ${pc.bold('brain')}`)} ${pc.dim(`v${version}`)}`,
    bannerRows(session),
    '/help for commands · Shift+Tab switches the mode · Esc stops an answer · Ctrl+C twice exits',
  );
  for (const announcement of policy?.companyAnnouncements ?? []) term.log(`  ${theme.accent('!')} ${announcement}`);
  if (!resume) return;
  const room = Math.max(20, app.columns() - 36);
  term.log(pc.dim(`  Continuing "${truncate(resume.title, room)}" (${resume.messages.length} messages)`));
  recap(agent, term, Boolean(app.stdout.isTTY));
}

/** What the status line command of the user is told about the session. */
function statusInput({ agent, term, cwd, mainAgent, tree }: SessionSetup, version: string): StatusInput {
  const used = Math.round(agent.contextShare() * 100);
  return {
    session_id: agent.sessionId,
    session_name: agent.name,
    transcript_path: join(configDir(), 'sessions', `${agent.sessionId}.json`),
    cwd: agent.cwd,
    model: { id: agent.profile.model, display_name: agent.profile.model },
    workspace: { current_dir: agent.cwd, project_dir: cwd, added_dirs: agent.directories },
    version,
    output_style: { name: agent.style?.name ?? 'default' },
    cost: { total_cost_usd: agent.cost, total_duration_ms: 0, total_api_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0 },
    context_window: {
      total_input_tokens: agent.usage.input,
      total_output_tokens: agent.usage.output,
      context_window_size: agent.window,
      used_percentage: used,
      remaining_percentage: 100 - used,
      current_usage: agent.contextTokens ? { input_tokens: agent.contextTokens, output_tokens: 0, cache_read_input_tokens: 0 } : null,
    },
    ...(agent.effort ? { effort: { level: agent.effort } } : {}),
    ...(term.vim && term.vimMode ? { vim: { mode: term.vimMode.toUpperCase().replace('-', ' ') } } : {}),
    ...(mainAgent ? { agent: { name: mainAgent.name } } : {}),
    ...(tree ? { worktree: { name: tree.name, path: tree.path, branch: tree.branch, original_cwd: tree.repo } } : {}),
    exceeds_200k_tokens: agent.contextTokens > 200_000,
  };
}

/** The status line of the user's own, which can be set anew during the session (/statusline). */
class UserStatusLine {
  private line?: StatusLine;

  constructor(
    private session: SessionSetup,
    private version: string,
  ) {}

  /** Starts the command given, or the one of the settings; stops the one before. */
  use(command: string | undefined): void {
    this.stop();
    const { settings, cwd, term } = this.session;
    const wanted = command ? { ...settings.statusLine, type: 'command', command } : settings.statusLine;
    if (!StatusLine.usable(wanted)) return;
    this.line = new StatusLine(wanted, cwd, () => statusInput(this.session, this.version), () => term.refresh());
    this.line.update(true);
  }

  /**
   * The lines to show under the input. Asked for whenever the input area is drawn, which is when
   * something may have changed: the command runs again then, at most every 300 ms, and only when
   * what it is told is different.
   */
  lines(): string[] {
    this.line?.update();
    return this.line?.output ?? [];
  }

  stop(): void {
    this.line?.stop();
    this.line = undefined;
  }
}

/** What `/reload-skills` does: read them again and tell the model. */
function reloadSkills({ agent, cwd, plugins, claude }: SessionSetup): string {
  const found = loadSkills(cwd, plugins, claude);
  const before = new Set(agent.skills.map((skill) => skill.name));
  agent.skills.splice(0, agent.skills.length, ...found.skills);
  agent.refreshTools();
  const added = found.skills.filter((skill) => !before.has(skill.name)).map((skill) => skill.name);
  return `${found.skills.length} skills${added.length ? `, new: ${added.join(', ')}` : ''}.${found.problems.length ? ` Problems: ${found.problems.join(' ')}` : ''}`;
}

/** What `/reload-plugins` does: read the plugins again, and their skills. */
function reloadPlugins(session: SessionSetup): string {
  const { plugins, values, pluginLoading } = session;
  // As at the start: in the folder the user agreed to (or not), with the settings files that count.
  const loaded = loadPlugins(values['plugin-dir'] ?? [], pluginLoading);
  plugins.splice(0, plugins.length, ...loaded.plugins);
  const skillsText = reloadSkills(session);
  return `${plugins.length} plugins: ${plugins.map((plugin) => plugin.name).join(', ') || 'none'}. ${skillsText} Their MCP servers and hooks take effect in the next session.${loaded.problems.length ? ` Problems: ${loaded.problems.join(' ')}` : ''}`;
}

/** Opens the file of the key bindings in the editor, after writing one with the usual bindings if there is none. */
async function editKeybindings({ term }: SessionSetup): Promise<string> {
  const file = join(configDir(), 'keybindings.json');
  if (!existsSync(file)) {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(file, term.keybindingsTemplate());
  }
  await term.openInEditor(file);
  for (const line of term.reloadKeybindings()) term.log(pc.yellow(`  ${line}`));
  return file;
}

/**
 * At the end: a worktree nothing was done in is removed, unless the user gave it a name; otherwise
 * the user decides. Returns true when it is kept.
 */
async function keepWorktree({ term, agent, app, treeNamed }: SessionSetup, tree: Worktree): Promise<boolean> {
  const hasWork = await worktreeHasWork(tree);
  if (hasWork || treeNamed) {
    term.open(); // the session may have ended with Ctrl+D, which closed the keyboard
    const answer = await term.select(
      hasWork ? `The worktree ${tree.name} holds changes. Keep it?` : `Keep the worktree ${tree.name}?`,
      [
        // Not "k": the menu takes j and k for moving up and down.
        { label: 'Keep it', hint: `the folder and the branch ${tree.branch} stay`, value: true, key: 'y' },
        { label: 'Remove it', hint: hasWork ? 'its changes are lost' : 'nothing is lost', value: false, key: 'r' },
      ],
      0,
    );
    if (answer !== false) return true;
  }
  app.chdir(tree.repo); // a folder cannot be removed while brain stands in it
  await agent.dropWorktree(tree).catch((err: unknown) => term.log(pc.yellow(`The worktree could not be removed: ${messageOf(err)}`)));
  return false;
}

/** Runs the interactive session until the user leaves it; returns the exit code. */
export async function runInteractive(session: SessionSetup, firstPrompt: string, version: string): Promise<number> {
  const { agent, approver, term, app, values, hub, plugins, styles, scheduler, standing, settings, settingSources, sandbox, ide, tree, mainAgent } = session;
  term.chat = true;
  welcome(session, version);
  const status = new UserStatusLine(session, version);
  status.use(undefined);

  await runRepl(
    {
      agent,
      approver,
      term,
      hub,
      plugins,
      styles,
      scheduler,
      standing,
      settings,
      settingSources,
      sandbox: sandbox.on ? `Commands run in a sandbox: they write only inside this folder${sandbox.on.network ? '' : ' and have no network'}, and need no approval.` : sandbox.missing && `No sandbox: ${sandbox.missing}`,
      reload: { skills: () => reloadSkills(session), plugins: () => reloadPlugins(session) },
      setStatusLine: (command) => status.use(command),
      ide: () => ide.connect(),
      terminalSetup: () => {
        const { done, problems } = terminalSetup(app.env, app.home, app.platform);
        return [...done, ...problems.map((line) => pc.yellow(line))];
      },
      keybindings: () => editKeybindings(session),
      problems: session.problems,
      languageServers: session.languageServers,
      version,
      statusExtra: () => [...status.lines(), ...ide.statusLines()],
      columns: app.columns,
      home: app.home,
      answersOnScreen: Boolean(app.stdout.isTTY),
    },
    firstPrompt || mainAgent?.initialPrompt || undefined,
    !firstPrompt && Boolean(mainAgent?.initialPrompt),
  );
  status.stop();
  const hadConversation = agent.messages.length > 0;
  const kept = tree ? await keepWorktree(session, tree) : false;

  await session.finish('prompt_input_exit');
  if (tree && kept) app.stderr.write(pc.dim(`The worktree stays in ${tree.path}. Go on there with: brain --worktree ${tree.name} --continue\n`));
  else if (hadConversation && !tree && !values['no-session-persistence']) app.stderr.write(pc.dim(`Continue this conversation later with: brain --continue${agent.name ? ` (or brain --resume ${agent.name})` : ''}\n`));
  return 0;
}
