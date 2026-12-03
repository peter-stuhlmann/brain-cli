import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet } from 'ai';
import { ContextTrimmer } from './compact.js';
import { DEFAULT_CONTEXT_WINDOW, type Effort, type ResolvedProfile } from './config.js';
import { snapshotEnvironment, withContext } from './context.js';
import type { HookConfig, HookEvent, HookOutcome } from './hooks.js';
import type { AuditLog } from './audit.js';
import { capabilitiesOf } from './capabilities.js';
import type { ImageSink } from './images.js';
import { matchesPaths } from './instructions.js';
import type { PastedImage } from './mentions.js';
import { createImageModel, createTranscriptionModel, imageMakerByChat, imageMakerOf, transcriberByChat, transcriberOf, type ImageMaker, type Transcriber } from './media.js';
import { modelKeyOf, ModelTiers, profileFromConfig, type ModelChoice, type Role, type Tier } from './model-tiers.js';
import { costOf } from './prices.js';
import { cacheMarker, createModel } from './providers.js';
import { loadCheckpoints, newSessionId, saveCheckpoints, saveSession, type Checkpoint, type Session } from './session.js';
import { skillsPrompt, type Skill } from './skills.js';
import type { OutputStyle } from './styles.js';
import { truncate } from './text.js';
import type { Task } from './tasks.js';
import type { Todo } from './tools/index.js';
import { BackgroundShells } from './tools/shell.js';
import { addUsage, emptyUsage, recordUsage, type Usage } from './usage.js';
import type { Worktree } from './worktree.js';
import { CallLock, ToolCallGate } from './agent/call-lock.js';
import { changedSince } from './agent/checkpoints.js';
import * as compaction from './agent/compaction.js';
import { estimatedSize, lastAnswerIn, titleOf } from './agent/conversation.js';
import { sessionSystemPrompt, standingParts } from './agent/prompt.js';
import * as rewinding from './agent/rewind.js';
import * as sideRequests from './agent/side-requests.js';
import { SessionHooks } from './agent/session-hooks.js';
import { checkoutApproval, createWorktreeWithHooks, removeWorktreeWithHooks, SessionWorktree } from './agent/session-worktree.js';
import { SessionSkills } from './agent/skills.js';
import { imageSink, TurnChannel } from './agent/steering.js';
import { SubAgents, type SubAgentHost } from './agent/subagents.js';
import { SessionToolset } from './agent/toolset.js';
import { SessionTurns, type SendOptions, type TurnHost } from './agent/turns.js';
import type { AgentOptions, NotificationType, TurnResult } from './agent/options.js';

export { CallLock } from './agent/call-lock.js';
export type { AgentEvent, AgentOptions, NotificationType, TurnResult } from './agent/options.js';
export { errorKind, formatError, isUnavailable } from './agent/errors.js';
export { agentMemoryDir, buildSystemPrompt, type SystemPromptInput } from './agent/prompt.js';
export { DEFAULT_TASK_DEPTH } from './agent/subagents.js';

/**
 * A session with the model: the conversation and its settings. The work is done by the parts in
 * src/agent/ (turns, tools, sub-agents, skills, hooks, compaction); this class holds them together.
 */
export class Agent {
  messages: ModelMessage[] = [];
  toolsEnabled: boolean;
  /** Tokens used since this session started. */
  usage: Usage = emptyUsage();
  /** What they cost, in US dollars, as far as the prices of the models are known. */
  cost = 0;
  /** The models used in this session whose price is not known: the cost is more than `cost` then. */
  unpriced = new Set<string>();
  /** Size of the conversation in tokens, as of the last request. */
  contextTokens = 0;
  /** The task list of todo_write, when the session has no task list of its own. */
  private ownTodos: Todo[] = [];
  /** What the model is told about this computer; see `snapshotEnvironment`. */
  environment: Array<[label: string, value: string]>;
  readonly background = new BackgroundShells();
  sessionId: string;
  /** The state before each message of the user, oldest first; see `rewind`. */
  checkpoints: Checkpoint[] = [];
  /** The name the user gave the conversation. */
  name?: string;
  /** The last turn stopped because it used all its steps, not because the model was done. */
  ranOutOfSteps = false;
  /** Extended thinking: on, off, or left to the provider (undefined). */
  thinking?: boolean;
  /** The level of reasoning effort, if one was set: for the session, or by a skill for a turn. */
  effort?: Effort;
  /** What the session works towards (/goal): after each turn a check decides whether it is reached, and if not, the model goes on. */
  goal?: string;
  /** Called when a report of a sub-agent is waiting and no turn is running that could take it. */
  onReportWaiting?: () => void;
  /** The models for work of each size (the setting "models"). */
  readonly tiers: ModelTiers;

  private model: LanguageModel;
  private created = new Date().toISOString();
  /** What the conversation is called when choosing one to continue. */
  private title?: string;
  private gate = new ToolCallGate();
  /** Files the model has read, with their modification time then. */
  private seen = new Map<string, number>();
  private trimmer = new ContextTrimmer(() => this.window);
  /** What the model must be told with the next message. */
  private notes: string[] = [];
  /** The conversation this one was branched off from. */
  private parent?: string;
  /** The channel for messages into the running turn. */
  private channel = new TurnChannel();
  private sessionStarted = false;
  private lock = new CallLock();
  /** What runs in the foreground and can be moved to the background: each entry moves one thing and says what it was. */
  private detachables = new Set<() => string | undefined>();
  /** Reports of sub-agents that finished in the background and have not been given to the model yet. */
  private reports: string[] = [];
  /** How this conversation came about, as the hooks for its start are told. */
  private startSource: 'startup' | 'resume' | 'clear' | 'compact' = 'startup';
  /** Files the model worked with in this conversation, for skills that are only offered for certain paths. */
  private touchedFiles = new Set<string>();
  /** MCP tools the model found with tool_search; only these of them are offered while there are very many. */
  private found = new Set<string>();
  /** The worktree the session moved into with enter_worktree. */
  private worktree: SessionWorktree;
  private skillRunner: SessionSkills;
  private hookRunner: SessionHooks;
  private tasks: SubAgents;
  private mainImages: ImageSink;
  /** What the turns, compaction and requests on the side need of the session. */
  private core: TurnHost & compaction.CompactionHost & sideRequests.SideRequestHost;
  private turns: SessionTurns;
  private toolbox: SessionToolset;

  constructor(
    public profile: ResolvedProfile,
    private opts: AgentOptions,
  ) {
    this.model = createModel(profile);
    this.tiers = opts.tiers ?? new ModelTiers(() => undefined, profileFromConfig);
    this.toolsEnabled = opts.tools;
    this.environment = snapshotEnvironment(opts.cwd);
    this.sessionId = newSessionId();
    this.effort = opts.effort ?? opts.mainAgent?.effort ?? profile.effort;
    this.thinking = opts.thinking;
    this.tasks = new SubAgents(this.subAgentHost());
    this.hookRunner = new SessionHooks({
      opts,
      session: this,
      modelFor: (tier) => this.modelFor(tier),
      modelNamed: (name) => this.modelNamed(name),
      tasks: this.tasks,
      count: (usage, profile) => this.count(usage, profile),
    });
    this.skillRunner = new SessionSkills({
      opts,
      session: this,
      tasks: this.tasks,
      useForTurn: (skill) => {
        this.turns.grant(skill.allowedRules);
        this.turns.useSkill(skill);
      },
      remember: (command, report) => {
        this.messages.push({ role: 'user', content: withContext(command) }, { role: 'assistant', content: report });
        this.save();
      },
    });
    this.worktree = new SessionWorktree({
      cwd: () => this.opts.cwd,
      changeDirectory: (dir) => this.changeDirectory(dir),
      makeWorktree: (name) => this.makeWorktree(name, true),
      dropWorktree: (tree) => this.dropWorktree(tree),
      approver: opts.approver,
    });
    this.mainImages = imageSink(() => this.channel.current, (outcome) => this.channel.taken(outcome));
    this.core = this.coreHost();
    this.turns = new SessionTurns(this.core);
    this.toolbox = new SessionToolset({
      opts,
      session: this,
      tasks: this.tasks,
      skillRunner: this.skillRunner,
      worktree: this.worktree,
      seen: this.seen,
      lock: this.lock,
      gate: this.gate,
      found: this.found,
      touchedFiles: this.touchedFiles,
      detachables: this.detachables,
      images: this.mainImages,
      turnFiles: () => this.turns.files,
      saveCheckpoints: () => this.saveCheckpoints(),
      halt: (why) => this.turns.halt(why),
      deliverReport: (text) => this.deliverReport(text),
      tools: () => this.tools(),
    });
    if (opts.resume) this.resume(opts.resume);
    // Hooks may answer a request for approval before the user is asked, and are told when the user is.
    opts.approver.onPermissionRequest = (request, scope) => this.hookRunner.answerPermission(request, scope);
    opts.approver.onPrompt = (message) => this.notify('permission_prompt', message);
  }

  // ---------------------------------------------------------------------------------------------
  // The session and its settings.

  /** The names of the tools the model is offered. */
  get toolNames(): string[] {
    return Object.keys(this.tools() ?? {});
  }

  /** The kinds of sub-agents the model can hand tasks to. */
  get subAgents(): SubAgents['kinds'] {
    return this.tasks.kinds;
  }

  /** The skills of this session. */
  get skills(): Skill[] {
    return this.opts.skills ?? [];
  }

  /** The sub-agents at work in the background. */
  get backgroundTasks(): SubAgents['background'] {
    return this.tasks.background;
  }

  /** True when a report of a sub-agent waits to be given to the model. */
  get hasReports(): boolean {
    return this.reports.length > 0;
  }

  /** Tools switched off for now, such as the web by the chat window of the editor. */
  readonly switchedOff = new Set<string>();

  /** Switches tools off, or on again; one that is not offered for another reason (such as --disallowedTools) stays off. */
  switchTools(names: string[], on: boolean): void {
    for (const name of names) {
      if (on) this.switchedOff.delete(name);
      else this.switchedOff.add(name);
    }
    this.toolbox.refresh();
  }

  /** False when the model of the conversation cannot read images, as `brain config` found out; then none is sent to it. */
  get seesImages(): boolean {
    return capabilitiesOf(this.profile).images !== false;
  }

  /**
   * What makes images in this session: the model the setting "models.image" names, or the model of
   * the conversation when it makes images itself. The model is made at the first image, so that a
   * profile that cannot be used is said then, by the tool.
   */
  get imageMaker(): ImageMaker | undefined {
    const own = this.roleProfile('image');
    if (own) return (prompt, size, signal) => imageMakerOf(createImageModel(own))(prompt, size, signal);
    return capabilitiesOf(this.profile).imageOutput ? imageMakerByChat(this.model) : undefined;
  }

  /**
   * What writes down speech in this session: the model the setting "models.voice" names, or the model
   * of the conversation when it takes in audio. Like the one for images it is made at the first use.
   */
  get transcriber(): Transcriber | undefined {
    const own = this.roleProfile('voice');
    if (own) return (audio, signal) => transcriberOf(createTranscriptionModel(own))(audio, signal);
    return capabilitiesOf(this.profile).audio ? transcriberByChat(this.model) : undefined;
  }

  /** The profile the settings name for a role; undefined when none is set, or the one set cannot be used. */
  private roleProfile(role: Role): ResolvedProfile | undefined {
    try {
      return this.tiers.profileFor(role, this.profile);
    } catch {
      return undefined;
    }
  }

  /** The model's task list, as the input line shows it (Ctrl+T): the tasks of the list, or those of todo_write. */
  get todos(): Todo[] {
    const list = this.opts.taskList;
    if (!list) return this.ownTodos;
    return list.list().map((task) => ({ content: task.status === 'in_progress' && task.activeForm ? task.activeForm : task.subject, status: task.status }));
  }

  set todos(items: Todo[]) {
    this.ownTodos = items;
  }

  /** Asks the hooks of the user about a new task or the end of one; returns their reason when they refuse. */
  async taskHook(event: 'TaskCreated' | 'TaskCompleted', task: Task): Promise<string | undefined> {
    const outcome = await this.hook(event, { task_id: task.id, task_subject: task.subject, ...(task.description ? { task_description: task.description } : {}) });
    // A hook that blocks always gives a reason: its own words, or that it gave none.
    return outcome.blocked ? outcome.reason : undefined;
  }

  /** The audit record of the session, if it keeps one. */
  get auditLog(): AuditLog | undefined {
    return this.opts.audit;
  }

  /** True when the next request will offer tools to the model. */
  get usesTools(): boolean {
    return this.toolsEnabled && this.profile.tools !== false;
  }

  /** How many tokens the model can take in. */
  get window(): number {
    return this.profile.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  /** The label under which this model's usage is counted. */
  get modelKey(): string {
    return modelKeyOf(this.profile);
  }

  /** The model of the conversation, with its profile. */
  private get choice(): ModelChoice {
    return { model: this.model, profile: this.profile };
  }

  /** The model for work of a size: the one the setting "models" names, or else the one of the conversation. */
  modelFor(tier: Tier): ModelChoice {
    return this.tiers.pick(tier, this.choice);
  }

  /** The model a sub-agent, skill or hook names: a size, "inherit", or the name of a model. */
  modelNamed(name: string): ModelChoice {
    return this.tiers.named(name, this.choice);
  }

  /** True while a turn runs that a further message can be sent into. */
  get canSteer(): boolean {
    return this.channel.current !== undefined;
  }

  /** The working directory of the session. */
  get cwd(): string {
    return this.opts.cwd;
  }

  /** Further folders that count as part of the project: reading in them needs no approval. */
  get directories(): string[] {
    return this.opts.directories ?? [];
  }

  /** The output style in use; undefined for the default one. */
  get style(): OutputStyle | undefined {
    return this.opts.style;
  }

  set style(style: OutputStyle | undefined) {
    this.opts.style = style;
  }

  /** The level of reasoning the model is asked for, as the provider is told it; undefined leaves it to the provider. */
  get reasoning(): Effort | undefined {
    if (this.effort) return this.effort;
    if (this.thinking === true) return 'high';
    if (this.thinking === false) return 'none';
    return undefined;
  }

  /** The hooks of the session, for showing them (/hooks). */
  get hooks(): HookConfig {
    return this.opts.hooks ?? {};
  }

  /** Summarize on its own when the context fills up. */
  get autoCompact(): boolean {
    return this.opts.autoCompact !== false;
  }

  set autoCompact(value: boolean) {
    this.opts.autoCompact = value;
  }

  /** Show the whole output of each tool, not a summary. */
  get verbose(): boolean {
    return this.opts.verbose === true;
  }

  set verbose(value: boolean) {
    this.opts.verbose = value;
  }

  /** How many messages still have file changes that can be undone. */
  get undoable(): number {
    return this.checkpoints.filter((checkpoint) => Object.keys(checkpoint.files).length).length;
  }

  /** Tells the user's Notification hooks that something wants their attention. Nobody waits for them. */
  notify(type: NotificationType, message: string, title = 'brain'): void {
    // The terminal draws attention when brain waits for the user after a while, or work in the background is done.
    if (type === 'idle_prompt' || type === 'agent_completed') this.opts.term.attention(message);
    void this.hook('Notification', { notification_type: type, message, title }).catch(() => undefined);
  }

  /** Runs the hooks for the end of a session, if it ever started. */
  async endSession(reason: 'clear' | 'resume' | 'prompt_input_exit' | 'other'): Promise<void> {
    if (!this.sessionStarted) return;
    this.sessionStarted = false;
    this.opts.audit?.record({ event: 'session_end', reason });
    await this.hook('SessionEnd', { reason }).catch(() => undefined);
  }

  /** The text of the latest answer of the model. */
  lastAnswer(): string {
    return lastAnswerIn(this.messages);
  }

  /** Continues a saved conversation, including its token count and its checkpoints. */
  resume(session: Session): void {
    this.messages = session.messages;
    this.sessionId = session.id;
    this.created = session.created;
    this.title = session.title;
    this.name = session.name;
    this.parent = session.parent;
    this.usage = session.usage;
    // A conversation of an older version kept no cost: its price is not known.
    this.cost = session.cost?.usd ?? 0;
    this.unpriced = new Set(session.cost?.unpriced ?? (session.usage.requests ? [session.model] : []));
    this.todos = [];
    this.checkpoints = loadCheckpoints(session.id).filter((checkpoint) => checkpoint.at <= this.messages.length);
    this.seen.clear();
    this.trimmer.reset();
    this.contextTokens = estimatedSize(this.messages);
    this.notes = ['This conversation was resumed after a break. Files may have changed since: read them again before you rely on or change them.'];
    this.startSource = 'resume';
    this.sessionStarted = false;
  }

  setProfile(profile: ResolvedProfile): void {
    this.model = createModel(profile);
    this.profile = profile;
    this.tasks.resetModels();
    // What the tools offer depends on what the model can do, e.g. looking at images.
    this.toolbox.refresh();
  }

  /** Starts a new conversation. The old one stays saved and can be resumed. */
  clear(): void {
    this.messages = [];
    this.todos = [];
    this.notes = [];
    this.checkpoints = [];
    this.seen.clear();
    this.trimmer.reset();
    this.contextTokens = 0;
    this.sessionId = newSessionId();
    this.created = new Date().toISOString();
    this.title = undefined;
    this.name = undefined;
    this.parent = undefined;
    this.usage = emptyUsage();
    this.cost = 0;
    this.unpriced = new Set();
    this.environment = snapshotEnvironment(this.opts.cwd); // a new conversation gets a fresh look
    this.startSource = 'clear';
    this.sessionStarted = false;
  }

  /**
   * Goes on in a copy of this conversation: the same messages under a new id, so that the
   * original stays as it was and can be resumed. Returns the id of the original.
   */
  branch(): string {
    const original = this.sessionId;
    this.save();
    this.sessionId = newSessionId();
    this.parent = original;
    this.created = new Date().toISOString();
    this.title = this.title ? truncate(`${this.title} (branch)`, 80) : undefined;
    this.name = undefined;
    this.save();
    if (this.checkpoints.length) this.saveCheckpoints();
    return original;
  }

  /** Gives the conversation a name, by which it can be resumed (`--resume <name>`). */
  rename(name: string): void {
    this.name = name.trim() || undefined;
    this.save();
  }

  /**
   * Moves the session to another folder: tools, commands and the instruction files work
   * there from now on, and the model is told.
   */
  async changeDirectory(dir: string): Promise<void> {
    const before = this.opts.cwd;
    this.opts.cwd = dir;
    this.toolbox.refresh();
    this.environment = snapshotEnvironment(dir);
    this.note(`The user moved the session from ${before} to the folder ${dir}. Relative paths and commands start there now.`);
    await this.hook('CwdChanged', { old_cwd: before, new_cwd: dir });
  }

  /** Adds a folder that counts as part of the project. */
  async addDirectory(dir: string, source: 'command' | 'flag' | 'settings' = 'command'): Promise<void> {
    const list = (this.opts.directories ??= []);
    if (list.includes(dir)) return;
    list.push(dir);
    this.toolbox.refresh();
    this.note(`The folder ${dir} now counts as part of the project as well: you can read and change files there like in the project folder.`);
    await this.hook('DirectoryAdded', { directory: dir, source });
  }

  /** The instructions sent with every request. They only change when the profile, the style or the tools setting does. */
  systemPrompt(): string {
    const skills = this.usesTools ? skillsPrompt(this.offeredSkills()) : undefined;
    return sessionSystemPrompt({ opts: this.opts, profile: this.profile, environment: this.environment, tools: this.usesTools, skills });
  }

  /** The skills the model is told about: all, except those for paths it has not worked with yet. */
  private offeredSkills(): Skill[] {
    return this.skills.filter(({ paths }) => !paths || [...this.touchedFiles].some((file) => matchesPaths(paths, file, this.opts.cwd)));
  }

  /** The tools are built again with the next request, e.g. after an MCP server came or went. */
  refreshTools(): void {
    this.toolbox.refresh();
  }

  /** Tells the model something with the next message, e.g. that the user changed files. */
  note(text: string): void {
    this.notes.push(text);
  }

  /** Sets the goal of the session, or takes it away. */
  setGoal(goal: string | undefined): void {
    this.goal = goal?.trim() || undefined;
  }

  /**
   * A question on the side (/btw): the model answers from what the conversation holds, without
   * tools, and neither the question nor the answer become part of the conversation.
   */
  async aside(question: string, signal: AbortSignal): Promise<string> {
    return sideRequests.aside(this.core, question, signal);
  }

  /**
   * A guess at the message the user will type next (the setting "promptSuggestionEnabled"): one
   * short line, or empty when the conversation gives no good guess. Like /btw it does not become part of the conversation.
   */
  async guessNext(signal: AbortSignal): Promise<string> {
    return sideRequests.guessNext(this.core, signal);
  }

  /**
   * The result of the work as data in a given shape (`--json-schema`): the model is asked once
   * more, with the conversation, for an object that fits the JSON schema.
   */
  async structured(schema: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return sideRequests.structured(this.core, schema, signal);
  }

  // ---------------------------------------------------------------------------------------------
  // Checkpoints: the state before each message of the user, to go back to (/rewind).

  /** Writes the checkpoints next to the saved conversation. */
  private saveCheckpoints(): void {
    if (this.opts.persist !== false) saveCheckpoints(this.sessionId, this.checkpoints);
  }

  /** The files that were changed since a checkpoint, as paths relative to the project. */
  changedSince(index: number): string[] {
    return changedSince(this.checkpoints, index, this.opts.cwd);
  }

  /**
   * Goes back to the state before the message of a checkpoint: the files the model changed since
   * (`code`), the conversation (`conversation`), or both. Returns the files put back and the text
   * of the message, so that it can be put into the input line again.
   */
  rewind(index: number, what: 'both' | 'code' | 'conversation'): { files: string[]; text: string } {
    return rewinding.rewind(this.core, index, what);
  }

  /**
   * Replaces part of the conversation by a summary: the messages from a checkpoint on
   * (`from`), or those before it (`upTo`). The files stay as they are.
   */
  async summarizePart(index: number, part: 'from' | 'upTo', signal: AbortSignal): Promise<boolean> {
    return compaction.summarizePart(this.core, index, part, signal);
  }

  /** Puts back the files changed by the latest message that changed any. Returns their paths. */
  undo(): string[] {
    return rewinding.undo(this.core);
  }

  private save(): void {
    if (!this.messages.length || this.opts.persist === false) return;
    // The first thing the user asked names the conversation; it stays even after a summary replaces the messages.
    if (!this.title) this.title = titleOf(this.messages);
    saveSession({
      id: this.sessionId,
      cwd: this.opts.cwd,
      created: this.created,
      updated: new Date().toISOString(),
      title: this.title,
      model: this.profile.model,
      messages: this.messages,
      usage: this.usage,
      cost: { usd: this.cost, unpriced: [...this.unpriced] },
      ...(this.name ? { name: this.name } : {}),
      ...(this.parent ? { parent: this.parent } : {}),
    });
  }

  /** Counts what requests used: for the session, and for the model of `profile` in the record of all time. */
  private count(usage: Usage, profile: ResolvedProfile = this.profile): void {
    this.usage = addUsage(this.usage, usage);
    const key = modelKeyOf(profile);
    const price = this.opts.prices?.of(profile);
    const cost = price && costOf(usage, price);
    if (cost !== undefined) this.cost += cost;
    else if (usage.requests) this.unpriced.add(key);
    recordUsage(key, usage, cost);
  }

  // ---------------------------------------------------------------------------------------------
  // Hooks.

  /** Runs the hooks for the start of a session, once per conversation. */
  private async startSession(signal?: AbortSignal): Promise<void> {
    if (this.sessionStarted) return;
    this.sessionStarted = true;
    this.opts.audit?.record({ event: 'session_start', model: this.modelKey, source: this.startSource });
    const started = await this.hook('SessionStart', { source: this.startSource, model: this.profile.model }, signal);
    if (started.output) this.note(`Output of the user's hook for the start of a session:\n${started.output}`);
  }

  /** Runs the hooks for an event, reports those that failed, and shows what they have to say to the user. */
  hook(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal, extra?: HookConfig): Promise<HookOutcome> {
    return this.hookRunner.run(event, details, signal, extra);
  }

  // ---------------------------------------------------------------------------------------------
  // Tools.

  private tools(): ToolSet | undefined {
    return this.usesTools ? this.toolbox.get() : undefined;
  }

  /** What the parts in src/agent/ that work on the conversation need of the session. */
  private coreHost(): TurnHost & compaction.CompactionHost & sideRequests.SideRequestHost {
    const agent = this;
    return {
      opts: this.opts,
      session: this,
      get model() {
        return agent.model;
      },
      trimmer: this.trimmer,
      seen: this.seen,
      gate: this.gate,
      channel: this.channel,
      found: this.found,
      hooks: this.hookRunner,
      startSession: (signal) => this.startSession(signal),
      takeNotes: () => this.notes.splice(0),
      instructions: () => this.instructions(),
      tools: () => this.tools(),
      modelFor: (tier) => this.modelFor(tier),
      modelNamed: (name) => this.modelNamed(name),
      count: (usage, profile) => this.count(usage, profile),
      save: () => this.save(),
      saveCheckpoints: () => this.saveCheckpoints(),
    };
  }

  /** What the sub-agents need of the session. */
  private subAgentHost(): SubAgentHost {
    // Getters, since the profile, the model and the environment change during a session.
    const agent = this;
    return {
      opts: this.opts,
      get profile() {
        return agent.profile;
      },
      get model() {
        return agent.model;
      },
      get environment() {
        return agent.environment;
      },
      get reasoning() {
        return agent.reasoning;
      },
      get skills() {
        return agent.skills;
      },
      detachables: this.detachables,
      // A getter, since the tools of the session are set up after the sub-agents.
      get toolWrapHost() {
        return agent.toolbox.wrapHost;
      },
      standingParts: () => standingParts(this.opts),
      prepareSkill: (skill, args, signal) => this.skillRunner.prepare(skill, args, signal),
      hook: (event, details, signal, extra) => this.hook(event, details, signal, extra),
      toolContext: (overrides) => this.toolbox.context(overrides),
      modelFor: (tier) => this.modelFor(tier),
      modelNamed: (name) => this.modelNamed(name),
      count: (usage, profile) => this.count(usage, profile),
      makeWorktree: (name) => this.makeWorktree(name, true),
      dropWorktree: (tree) => this.dropWorktree(tree),
      deliverReport: (text) => this.deliverReport(text),
      notify: (type, message) => this.notify(type, message),
    };
  }

  /**
   * Makes a worktree. Hooks for "WorktreeCreate" take that over when there are any (for other
   * version control than Git, say): the last line a hook prints is the folder it made. One the
   * model asked for is asked about first where checking it out starts programs of the repository.
   */
  async makeWorktree(name: string, byModel = false): Promise<Worktree> {
    return createWorktreeWithHooks({ opts: this.opts, hooks: this.hookRunner }, name, byModel ? checkoutApproval(this.opts.approver) : undefined);
  }

  /** Removes a worktree; hooks for "WorktreeRemove" do it in place of Git when there are any. */
  async dropWorktree(tree: Worktree): Promise<void> {
    return removeWorktreeWithHooks({ opts: this.opts, hooks: this.hookRunner }, tree);
  }

  /**
   * Moves what the main assistant is waiting for (sub-agents and commands) to the background,
   * where it goes on. The assistant is told and carries on. Returns what was moved.
   */
  moveToBackground(): string[] {
    const moved = [...this.detachables].map((move) => move()).filter((what): what is string => Boolean(what));
    if (moved.length) this.opts.term.stopSpinner();
    return moved;
  }

  // ---------------------------------------------------------------------------------------------
  // Sub-agents.

  /** Hands a task to a sub-agent in the background (/subtask); its report reaches the model when it is done. */
  delegate(prompt: string, description = 'subtask'): string {
    return this.tasks.startInBackground({ description, prompt, type: 'general' });
  }

  /** Gives the report of a sub-agent to the model: into the turn that is running, or else it waits for a turn of its own. */
  private deliverReport(text: string): void {
    // A delivered report is part of the turn; one that no turn took waits for a turn of its own.
    this.channel.deliverOrElse({ role: 'user', content: withContext(text) }, () => {
      this.reports.push(text);
      this.onReportWaiting?.();
    });
  }

  /** Gives the reports that wait to the model, in a turn of their own. Returns undefined when none waits. */
  async sendReports(signal: AbortSignal): Promise<TurnResult | undefined> {
    if (!this.reports.length) return undefined;
    return this.send(this.reports.splice(0).join('\n\n'), signal, { automatic: true });
  }

  /** Resolves when one of the sub-agents in the background has ended; at once when there is none. */
  backgroundSettled(): Promise<void> {
    return this.tasks.settled();
  }

  /** Stops a sub-agent in the background. Returns false when there is none of that id. */
  stopBackground(id: string): boolean {
    return this.tasks.stop(id);
  }

  /** Stops everything in the background: sub-agents and commands. */
  stopAllBackground(): void {
    this.tasks.stopAll();
    this.background.stopAll();
  }

  // ---------------------------------------------------------------------------------------------
  // Skills.

  /** The skill of that name that the user may run as a command. */
  findSkill(name: string): Skill | undefined {
    return this.skillRunner.find(name);
  }

  /**
   * For the user: what running a skill as a command comes to. Mostly a message for the model
   * (`send`), with what the skill allows during that turn (`grant`). A skill that a sub-agent
   * works on runs right here; nothing is left to send then (`done`).
   */
  useSkill(skill: Skill, args: string, signal: AbortSignal): Promise<{ send: string; grant: string[]; skill: Skill } | { done: true }> {
    return this.skillRunner.use(skill, args, signal);
  }

  // ---------------------------------------------------------------------------------------------
  // Compaction.

  /** Share of the context window the conversation takes, 0 to 1. */
  contextShare(): number {
    return Math.min(1, this.contextTokens / this.window);
  }

  /**
   * Replaces the conversation by a summary the model writes. Returns false if there
   * was nothing to do or it did not work; the conversation is then unchanged.
   */
  async compact(signal: AbortSignal, instructions?: string, trigger: 'manual' | 'auto' = 'manual'): Promise<boolean> {
    return compaction.compact(this.core, signal, instructions, trigger);
  }

  // ---------------------------------------------------------------------------------------------
  // Turns.

  private instructions(): string | SystemModelMessage {
    const content = this.systemPrompt();
    const marker = cacheMarker(this.profile);
    return marker ? { role: 'system', content, providerOptions: marker } : content;
  }

  /**
   * Sends a message into the turn that is running. The model receives it after its
   * current step. Returns false when the turn ended first; the caller then sends it normally.
   */
  async steer(text: string, images: PastedImage[] = []): Promise<boolean> {
    return this.turns.steer(text, images);
  }

  /**
   * Sends one message and runs the model (and its tool calls) until it is done. `grant` is
   * what may happen without asking during this turn only (what a skill allows). An `automatic`
   * message is not from the user, e.g. the report of a sub-agent that worked in the background.
   * `skill` is the skill the message comes from: its model, effort, hooks and banned tools hold for the turn.
   */
  async send(text: string, signal: AbortSignal, options: SendOptions = {}): Promise<TurnResult> {
    return this.turns.send(text, signal, options);
  }
}
