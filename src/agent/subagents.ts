import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { experimental_createSteering as createSteering, isStepCount, streamText, tool, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import type { AgentOptions } from './options.js';
import { agentKind, BUILT_IN_AGENTS, READ_ONLY_AGENTS, type AgentDefinition } from '../agents.js';
import { linkedAway, type Approval } from '../approval.js';
import { ContextTrimmer, estimateTokens } from '../compact.js';
import { configDir, DEFAULT_CONTEXT_WINDOW, type Effort, type ResolvedProfile } from '../config.js';
import { snapshotEnvironment, withContext } from '../context.js';
import { describeNestedCall } from '../display.js';
import type { HookConfig, HookEvent, HookOutcome } from '../hooks.js';
import { capabilitiesOf } from '../capabilities.js';
import { tierOf, type ModelChoice, type Tier } from '../model-tiers.js';
import { createModel } from '../providers.js';
import type { Skill } from '../skills.js';
import { truncate } from '../text.js';
import { createTools, type ToolContext } from '../tools/index.js';
import { GLYPH, pc, preview, theme } from '../ui.js';
import { addUsage, conversationTokens, emptyUsage, formatTokens, usageOfStep, type Usage } from '../usage.js';
import { randomName, worktreeHasWork, type Worktree } from '../worktree.js';
import { CallLock } from './call-lock.js';
import { AgentError, errorText } from './errors.js';
import { agentMemoryDir, buildSystemPrompt, DELEGATE_NOTE, memoryNote, PLAN_AGENT_NOTE, SUBAGENT_NOTE, worktreeNote } from './prompt.js';
import { imageFiles, imageSink } from './steering.js';
import { wrapTools, type ToolWrapHost } from './tool-wrapper.js';

/**
 * Sub-agents: assistants that get one task, work on it with a fresh context and report back.
 * They run in the foreground (the caller waits) or in the background (the report comes later),
 * may start sub-agents of their own down to a limit, may work in a worktree of their own, and
 * can be continued with a further message once they finished.
 */

/** Tokens taken by the instructions and the tool descriptions, used until the provider reports real numbers. */
export const OVERHEAD_TOKENS = 3000;
/** How many levels of sub-agents there may be below the main conversation. */
export const DEFAULT_TASK_DEPTH = 3;
/** How often a Stop hook may send the model back to work in one turn. */
export const MAX_STOP_ROUNDS = 8;
/** The tools a sub-agent of the kind "explore" may use: nothing that changes anything. */
const EXPLORE_TOOLS = ['read_file', 'list_dir', 'glob', 'grep', 'web_fetch', 'web_search', 'view_image'];
/** A sub-agent of the kind "plan" may also look at commands running in the background. */
const PLAN_EXTRA_TOOLS = ['shell_output'];
const SUBAGENT_MAX_STEPS = 40;
/** How many sub-agents may be at work in all, on every level together. A task beyond that is refused. */
const MAX_TASKS_AT_ONCE = 20;
/** How many finished sub-agents are kept so that they can be continued (send_message). */
const MAX_FINISHED_AGENTS = 20;
/** How much of what a sub-agent in the background wrote is kept for task_output. */
const PROGRESS_CHARS = 6000;

/** A sub-agent that cannot be started or continued. The message says why, for the model. */
export class TaskError extends AgentError {}

/** What the task tool is called with. */
export interface TaskInput {
  description: string;
  prompt: string;
  type?: string;
  background?: boolean;
  isolation?: 'worktree';
  /** The id of a finished sub-agent to continue with this prompt (send_message). */
  resume?: string;
}

/** What a sub-agent has done so far, besides its report. */
interface TaskStats {
  calls: number;
  tokens: number;
}

/**
 * How a sub-agent shows itself, which can change while it works: a `quiet` one works in the
 * background and prints nothing, and when it needs an approval the question names it (`asker`).
 * The sub-agents it starts share this with it.
 */
export interface TaskLive {
  quiet: boolean;
  asker?: string;
}

/** A sub-agent that works in the background. */
interface BackgroundTask {
  id: string;
  description: string;
  type: string;
  started: number;
  /** Stops it. */
  abort: AbortController;
  /** Resolves when it has ended, however. */
  done: Promise<void>;
  stats: TaskStats;
  /** What it has written so far. */
  progress: { text: string };
}

/** A sub-agent that finished, kept so that it can be continued. */
interface FinishedAgent {
  id: string;
  kind: string;
  history: ModelMessage[];
  /** The worktree it worked in, if it kept one. */
  tree?: Worktree;
}

/** How `runTask` is to run a sub-agent besides its input. */
export interface TaskRun {
  /** The task of the sub-agent that hands this one out. */
  parent?: object;
  live?: TaskLive;
  stats?: TaskStats;
  /** The tool call that started it, for `onEvent`. */
  callId?: string;
  /** Where what it writes is kept while it works, for task_output. */
  progress?: { text: string };
}

/** What the sub-agents need of the session they work for. */
export interface SubAgentHost {
  readonly opts: AgentOptions;
  readonly profile: ResolvedProfile;
  readonly model: LanguageModel;
  /** What the main assistant is told about this computer. */
  readonly environment: Array<[label: string, value: string]>;
  /** The level of reasoning of the session. */
  readonly reasoning: Effort | undefined;
  readonly skills: Skill[];
  /** Calls of the main assistant that can be moved to the background (Ctrl+B). */
  readonly detachables: Set<() => string | undefined>;
  readonly toolWrapHost: ToolWrapHost;
  standingParts(): string[] | undefined;
  prepareSkill(skill: Skill, args: string, signal?: AbortSignal): Promise<string>;
  hook(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal, extra?: HookConfig): Promise<HookOutcome>;
  toolContext(overrides: Partial<ToolContext>): ToolContext;
  /** The model for work of a size, and the one a definition names (a size, or the name of a model). */
  modelFor(tier: Tier): ModelChoice;
  modelNamed(name: string): ModelChoice;
  /** Counts what a sub-agent used, for the model of `profile`. */
  count(usage: Usage, profile: ResolvedProfile): void;
  makeWorktree(name: string): Promise<Worktree>;
  dropWorktree(tree: Worktree): Promise<void>;
  /** Gives a report to the main assistant: into the running turn, or with the next one. */
  deliverReport(text: string): void;
  notify(type: 'agent_completed', message: string): void;
}

/** The colour a sub-agent is shown in, by the name its definition gives. */
export function colorOf(name: string | undefined): (text: string) => string {
  switch (name?.toLowerCase()) {
    case 'red':
      return pc.red;
    case 'blue':
      return pc.blue;
    case 'green':
      return pc.green;
    case 'yellow':
    case 'orange':
      return pc.yellow;
    case 'purple':
    case 'pink':
    case 'magenta':
      return pc.magenta;
    case 'cyan':
      return pc.cyan;
    default:
      return (text) => text;
  }
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export class SubAgents {
  /**
   * The tasks that sub-agents are working on right now (their inputs), each with the task of the
   * sub-agent that started it. A `quiet` one works in the background and prints nothing.
   */
  private running = new Map<object, { parent?: object; live: TaskLive }>();
  /** The sub-agents working in the background, by their id ("task1"). */
  private inBackground = new Map<string, BackgroundTask>();
  private backgroundCount = 0;
  /** Counts the sub-agents of this session, for their ids. */
  private taskCount = 0;
  /** Sub-agents that finished, by id, oldest first; see `MAX_FINISHED_AGENTS`. */
  private finished = new Map<string, FinishedAgent>();
  /** The inputs of the tasks that ran next to another one; their output is labelled. */
  private sideBySide = new WeakSet<object>();
  /** The models of sub-agents that do not use the model of the session. */
  private models = new Map<string, { model: LanguageModel; profile: ResolvedProfile }>();

  constructor(private host: SubAgentHost) {}

  /** The kinds of sub-agents the model can hand tasks to. */
  get kinds(): Array<{ name: string; description: string; source: 'built-in' | AgentDefinition['source']; detail: string }> {
    return [
      ...BUILT_IN_AGENTS.map((agent) => ({ ...agent, source: 'built-in' as const, detail: '' })),
      ...(this.host.opts.agents ?? []).map((agent) => ({
        name: agent.name,
        description: agent.description,
        source: agent.source,
        detail: [
          agent.tools ? `tools: ${agent.tools.join(', ')}` : 'all tools',
          agent.profile ? `profile ${agent.profile}` : '',
          agent.model ? `model ${agent.model}` : '',
          agent.background ? 'in the background' : '',
          agent.isolation ? 'in a worktree of its own' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    ];
  }

  /** The sub-agents at work in the background. */
  get background(): Array<{ id: string; description: string; type: string; seconds: number }> {
    return [...this.inBackground.values()].map((task) => ({ id: task.id, description: task.description, type: task.type, seconds: Math.round((Date.now() - task.started) / 1000) }));
  }

  /** The models of sub-agents are made anew, e.g. after the session switched its profile. */
  resetModels(): void {
    this.models.clear();
  }

  /** True when the task worked next to another one: its report then says whose it is. */
  isSideBySide(input: unknown): input is TaskInput {
    return typeof input === 'object' && input !== null && this.sideBySide.has(input);
  }

  /** Shows that work is going on: by sub-agents, with their number, or by the assistant itself. Sub-agents in the background show nothing. */
  showWorking(): void {
    const { term } = this.host.opts;
    const count = [...this.running.values()].filter((task) => !task.live.quiet).length;
    if (!count) return term.startSpinner('Working');
    term.startSpinner(count > 1 ? `${count} sub-agents working` : 'Sub-agent working', true);
  }

  /** The definition behind a kind of sub-agent; undefined for the built-in ones. Throws when there is no such kind. */
  definition(kind: string): AgentDefinition | undefined {
    const custom = this.host.opts.agents?.find((agent) => agent.name === kind);
    if (!custom && !BUILT_IN_AGENTS.some((agent) => agent.name === kind)) {
      throw new TaskError(`There is no sub-agent of the type "${kind}". Use one of: ${this.kinds.map((agent) => agent.name).join(', ')}.`);
    }
    return custom;
  }

  /**
   * The model a sub-agent runs on. "explore" does quick work (the small model), "plan" big work
   * (the large one); others run on the model of the session, unless their definition names
   * a size, a model, or a profile of their own.
   */
  private modelFor(custom: AgentDefinition | undefined, kind: string): ModelChoice {
    const { host } = this;
    if (!custom) return kind === 'explore' ? host.modelFor('small') : kind === 'plan' ? host.modelFor('large') : { model: host.model, profile: host.profile };
    if (!custom.target) return host.modelNamed(custom.model ?? 'inherit');
    let entry = this.models.get(custom.name);
    if (!entry) {
      // With a profile of its own a size means nothing: it runs on the model of that profile.
      const named = custom.model && !tierOf(custom.model) ? custom.model : undefined;
      const profile: ResolvedProfile = { ...custom.target, ...(named ? { model: named } : {}) };
      entry = { model: createModel(profile), profile };
      this.models.set(custom.name, entry);
    }
    return entry;
  }

  /**
   * The tool with which an assistant hands a task to a sub-agent. `depth` is the level the
   * sub-agent works on (1 for those of the main conversation), `parent` the task of the
   * sub-agent that hands it out.
   */
  taskTool(depth: number, parent?: object, inherit?: TaskLive): ToolSet[string] {
    const own = this.host.opts.agents ?? [];
    const types: [string, ...string[]] = [BUILT_IN_AGENTS[0].name, ...BUILT_IN_AGENTS.slice(1).map((agent) => agent.name), ...own.map((agent) => agent.name)];
    // Only the main assistant can leave a sub-agent to itself: it is there to take the report later.
    const main = depth === 1;
    const schema = z.object({
      description: z.string().describe('What the task is, in three to five words'),
      prompt: z.string().describe('The complete task for the sub-agent'),
      type: z.enum(types).optional(),
      background: z.boolean().optional().describe('Let it work in the background and get its report later'),
      isolation: z.enum(['worktree']).optional().describe('"worktree": let it work in a copy of the Git repository of its own, so that its changes stay apart'),
    });
    return tool({
      description:
        'Hand a self-contained task to a sub-agent that works with a fresh context and returns only its final report. ' +
        'Use it for broad searches and investigations, to keep your own context small. The sub-agent does not see this ' +
        'conversation: the prompt must contain everything it needs. Several task calls in one answer are worked on at the ' +
        'same time. Type "explore" (the default) can only read and search; "plan" reads and searches to work out a plan; "general" can also change files and run commands.' +
        (own.length ? ` Types the user defined: ${own.map((agent) => `"${agent.name}": ${truncate(agent.description, 300)}`).join(' ')}` : '') +
        (main
          ? ' With background set you do not wait: the call returns at once, you go on with other work or end your turn, and the report reaches you later as a message.'
          : ''),
      inputSchema: main ? schema : schema.omit({ background: true }),
      // The input object itself is the task: sub-agents working side by side are told apart by it.
      execute: (task: TaskInput, { abortSignal, toolCallId }) => {
        if (!main) return this.run(task, abortSignal, depth, { parent, live: inherit, callId: toolCallId });
        const definition = own.find((agent) => agent.name === agentKind(task.type));
        return this.launch(task, Boolean(task.background || definition?.background), abortSignal, toolCallId);
      },
    });
  }

  /**
   * Runs a sub-agent on one task and returns its report. `depth` is the level it works on:
   * 1 below the main conversation, 2 below a sub-agent, and so on.
   */
  async run(input: TaskInput, signal: AbortSignal | undefined, depth: number, { parent, live = { quiet: false }, stats, callId, progress }: TaskRun = {}): Promise<string> {
    const { host } = this;
    const { term, maxSteps } = host.opts;
    // A sub-agent that finished earlier can be given a further message: it goes on with what it knew.
    const earlier = input.resume ? this.finished.get(input.resume) : undefined;
    if (input.resume && !earlier) {
      const known = [...this.finished.keys()];
      throw new TaskError(`There is no finished sub-agent "${input.resume}" to continue.${known.length ? ` These can be continued: ${known.join(', ')}.` : ''}`);
    }
    const kind = earlier?.kind ?? agentKind(input.type);
    const custom = this.definition(kind);
    /** It only reads and searches. */
    const readOnly = READ_ONLY_AGENTS.includes(kind);
    if (this.running.size >= MAX_TASKS_AT_ONCE) {
      throw new TaskError(`${MAX_TASKS_AT_ONCE} sub-agents are at work already, which is the limit. Do this part yourself, or hand it out once others have finished.`);
    }
    /** How hooks are told which sub-agent something belongs to. */
    const who = { agent_id: earlier?.id ?? `agent${++this.taskCount}`, agent_type: kind };

    // A copy of the repository of its own, if asked for: its tools then work there, not in the project folder.
    let tree: Worktree | undefined = earlier?.tree && existsSync(earlier.tree.path) ? earlier.tree : undefined;
    if (!tree && !earlier && (input.isolation === 'worktree' || custom?.isolation === 'worktree')) {
      try {
        tree = await host.makeWorktree(`task-${randomName()}`);
      } catch (err) {
        throw new TaskError(`The sub-agent cannot get a worktree of its own: ${errorText(err)}`);
      }
    }
    // It stands in the same folder of the copy as the session does in the original.
    const inCopy = tree ? join(tree.path, relative(tree.repo, host.opts.cwd)) : undefined;
    const cwd = inCopy && existsSync(inCopy) ? inCopy : (tree?.path ?? host.opts.cwd);

    const { model, profile } = this.modelFor(custom, kind);
    // Images it looks at arrive in its own conversation, not in the main one.
    // A steering channel serves one generation; each round (after a SubagentStop hook) gets a new one.
    let steering = createSteering();
    const images = imageSink(() => steering);
    // A sub-agent that only reads starts no others, and the levels end somewhere.
    const mayDelegate = !readOnly && depth < (host.opts.maxTaskDepth ?? DEFAULT_TASK_DEPTH);
    // Notes it keeps across sessions, if its definition asks for that: it may write them without asking, unless
    // a rule forbids it, or a link on the way to the folder (brought by the repository) leads somewhere else.
    const memory = custom?.memory ? agentMemoryDir(custom, host.opts.cwd) : undefined;
    const freeIn = memory && !linkedAway(memory, custom?.memory === 'user' ? configDir() : host.opts.cwd) ? { freeIn: memory } : {};
    const approver: Approval = {
      request: (request) => {
        const mode = custom?.permissionMode && custom.permissionMode !== 'default' ? { mode: custom.permissionMode } : {};
        return host.opts.approver.request({ ...request, ...(live.asker ? { asker: live.asker } : {}), ...mode, ...freeIn });
      },
    };
    // MCP servers of its own, if its definition names some; they are closed when it is done.
    const servers =
      custom?.mcpServers?.length && host.opts.connectMcp && !readOnly
        ? await host.opts.connectMcp(custom.mcpServers).catch((err: unknown) => {
            term.log(pc.yellow(`  The MCP servers of the sub-agent "${custom.name}" could not be started: ${errorText(err)}`));
            return undefined;
          })
        : undefined;
    // Its own record of what it has read; its file changes still count for /undo.
    const all: ToolSet = {
      ...createTools(
        host.toolContext({
          cwd,
          approver,
          seen: new Map(),
          todos: undefined,
          showImage: capabilitiesOf(profile).images === false ? undefined : imageFiles(images),
          busy: (label) => (live.quiet ? undefined : term.startSpinner(label, true)),
          detachable: undefined, // it is moved to the background as a whole, not command by command
          ...(tree && host.opts.sandbox ? { sandbox: host.opts.sandboxFor?.(tree.path) } : {}),
          // A path into the project folder means the same file in the copy, so the original cannot be changed by mistake.
          ...(tree ? { remap: { from: tree.repo, to: tree.path } } : {}),
        }),
      ),
      ...(mayDelegate ? { task: this.taskTool(depth + 1, input, live) } : {}),
      ...(readOnly ? {} : host.opts.extraTools),
      ...servers?.tools,
    };
    const banned = new Set(custom?.disallowedTools);
    const fromServers = new Set(Object.keys(servers?.tools ?? {}));
    const allowed = Object.keys(all).filter((name) => {
      if (readOnly) return EXPLORE_TOOLS.includes(name) || (kind === 'plan' && PLAN_EXTRA_TOOLS.includes(name));
      if (banned.has(name)) return false;
      return !custom?.tools || custom.tools.includes(name) || fromServers.has(name);
    });

    // When sub-agents work at the same time, every line says whose it is, for all of them from then on.
    // One that waits for a sub-agent of its own does not count: it prints nothing meanwhile.
    this.running.set(input, { parent, live });
    const startedMe = (other: object) => {
      for (let task = parent; task; task = this.running.get(task)?.parent) if (task === other) return true;
      return false;
    };
    for (const [other, state] of this.running) {
      if (live.quiet || state.live.quiet || other === input || startedMe(other)) continue;
      this.sideBySide.add(other);
      this.sideBySide.add(input);
    }
    const paint = colorOf(custom?.color);
    const label = () => (this.sideBySide.has(input) ? paint(truncate(input.description.replace(/\s+/g, ' ').trim() || kind, 28)) : '');
    const busy = () => (live.quiet ? undefined : this.showWorking());
    /** What its lines start with: deeper levels stand further in. */
    const margin = `  ${`${GLYPH.bar}   `.repeat(depth - 1)}${GLYPH.bar}`;
    let calls = 0;
    const tools = wrapTools(
      Object.fromEntries(Object.entries(all).filter(([name]) => allowed.includes(name))),
      {
        call: (name, args) => {
          calls++;
          if (stats) stats.calls = calls;
          if (!live.quiet) term.log(describeNestedCall(name, args, label(), depth));
        },
        result: () => undefined,
        error: (message) => (live.quiet ? undefined : term.log(pc.dim(`${margin}   ${pc.red(preview(message, 1))}`))),
        after: busy,
      },
      { lock: new CallLock(), images, asker: () => live.asker, agent: who, hooks: custom?.hooks },
      host.toolWrapHost,
    );

    const window = profile.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const preloaded = await this.preloadSkills(custom, live, signal);
    const instructions = [
      buildSystemPrompt({
        cwd: host.opts.cwd,
        tools: true,
        profile,
        // In a worktree it is told about that folder, not about the one of the session.
        environment: tree ? snapshotEnvironment(cwd) : host.environment,
        extra: host.opts.extraSystem,
        without: allowed.includes('task') ? ['todo_write'] : ['task', 'todo_write'],
        language: host.opts.language,
        attribution: host.opts.attribution,
        instructions: custom?.omitInstructions ? [] : host.standingParts(),
      }),
      SUBAGENT_NOTE,
      ...(kind === 'plan' ? [PLAN_AGENT_NOTE] : []),
      ...(allowed.includes('task') ? [DELEGATE_NOTE] : []),
      ...(memory ? [memoryNote(memory)] : []),
      ...preloaded,
      ...(tree ? [worktreeNote(tree, cwd)] : []),
      ...(custom ? [`Your role in this task, as the user defined it for the sub-agent "${custom.name}":\n${custom.prompt}`] : []),
    ].join('\n\n');
    const trimmer = new ContextTrimmer(() => window);
    let size = OVERHEAD_TOKENS + estimateTokens(input.prompt);
    let used = emptyUsage();
    let everything = '';
    let lastStep = '';
    let lastFinish: string | undefined;
    /** Said at the end of the report when the work is in a worktree. */
    let where = '';
    if (!live.quiet) term.stopSpinner(); // one that is running may still count the sub-agents before this one
    busy();
    const reasoning = custom?.effort ?? host.reasoning;
    let history: ModelMessage[] = [];
    try {
      // Hooks may give it something to know on its way, and may send it back to work when it wants to stop.
      const started = await host.hook('SubagentStart', who, signal, custom?.hooks);
      const first: ModelMessage = { role: 'user', content: withContext(started.output ? `${input.prompt}\n\n${started.output}` : input.prompt) };
      history = [...(earlier?.history ?? []), first];
      host.opts.onEvent?.({ type: 'user', message: first, parentToolUseId: callId });
      for (let round = 0; ; round++) {
        const completed: ModelMessage[] = [];
        if (round > 0) steering = createSteering();
        const result = streamText({
          model,
          instructions,
          messages: history,
          tools,
          stopWhen: isStepCount(Math.min(maxSteps, custom?.maxTurns ?? SUBAGENT_MAX_STEPS)),
          ...(reasoning ? { reasoning } : {}),
          // Its calls start together; its own `CallLock` lets only tasks for further sub-agents run side by side.
          abortSignal: signal,
          experimental_steering: steering,
          onError: () => {},
          onStepFinish: (step) => {
            const sent = [...(step.experimental_steeringMessages ?? []), ...step.response.messages];
            completed.push(...sent);
            for (const message of sent) host.opts.onEvent?.({ type: message.role === 'assistant' ? 'assistant' : 'user', message, parentToolUseId: callId });
          },
          prepareStep: ({ messages, steps }) => {
            const counted = conversationTokens(steps.at(-1)?.usage);
            if (counted !== undefined) size = counted + estimateTokens(messages.at(-1));
            return { messages: trimmer.apply(messages, size) };
          },
        });
        for await (const part of result.fullStream) {
          if (part.type === 'start-step') lastStep = '';
          else if (part.type === 'text-delta') {
            lastStep += part.text;
            everything += part.text;
            if (progress) progress.text = everything.slice(-PROGRESS_CHARS);
          } else if (part.type === 'finish-step') {
            used = addUsage(used, usageOfStep(part.usage));
            lastFinish = part.finishReason;
          } else if (part.type === 'error') throw part.error;
        }
        history = [...history, ...completed];
        if (signal?.aborted) break;
        const stop = await host.hook('SubagentStop', { ...who, stop_hook_active: round > 0, last_assistant_message: lastStep.trim() }, signal, custom?.hooks);
        if (!stop.blocked || stop.halt || round >= MAX_STOP_ROUNDS) break;
        history = [...history, { role: 'user', content: withContext(`A check of the user that runs when you finish reported the following. Deal with it before you stop:\n${stop.reason}`) }];
      }
    } finally {
      host.count(used, profile);
      this.running.delete(input);
      if (stats) Object.assign(stats, { calls, tokens: used.input + used.output });
      await servers?.close().catch(() => undefined);
      if (tree) {
        // A worktree nothing was done in is not kept; one with work in it stays, and the report says where it is.
        if (await worktreeHasWork(tree)) where = `\n\n(The sub-agent worked in a worktree of its own: ${tree.path}, on the branch ${tree.branch}. What it changed is there, not in the project folder.)`;
        else {
          await host.dropWorktree(tree).catch(() => undefined);
          tree = undefined;
        }
      }
    }
    if (signal?.aborted) throw new TaskError('The sub-agent was stopped.');
    this.remember({ id: who.agent_id, kind, history: trimmer.clear(history), tree });
    const whose = label();
    if (!live.quiet) term.log(pc.dim(`${margin} ${whose ? `${whose}: ` : ''}${plural(calls, 'tool call', 'tool calls')} · ${formatTokens(used.input + used.output)} tokens`));
    const report = lastStep.trim() || everything.trim();
    // Only the model that handed out the task can continue it; a skill the user ran or a hook needs no such note.
    const continuing = depth === 1 && callId !== undefined ? `\n\n(Sub-agent ${who.agent_id}: send_message continues it with what it knows.)` : '';
    if (!report) return `The sub-agent finished without a report.${where}${continuing}`;
    return `${report}${lastFinish === 'tool-calls' ? '\n\n(The sub-agent ran out of steps before it finished.)' : ''}${where}${continuing}`;
  }

  /** The skills the definition of a sub-agent names, ready to be part of its instructions from the start. */
  private async preloadSkills(custom: AgentDefinition | undefined, live: TaskLive, signal: AbortSignal | undefined): Promise<string[]> {
    if (!custom?.skills) return [];
    const { term } = this.host.opts;
    const warn = (text: string) => (live.quiet ? undefined : term.log(pc.yellow(`  ${text}`)));
    const preloaded: string[] = [];
    for (const name of custom.skills) {
      const skill = this.host.skills.find((candidate) => candidate.name === name);
      if (!skill) {
        warn(`The sub-agent "${custom.name}" names the skill "${name}", which does not exist.`);
        continue;
      }
      try {
        preloaded.push(`The skill "${skill.name}" (its files are in ${skill.dir}):\n${await this.host.prepareSkill(skill, '', signal)}`);
      } catch (err) {
        warn(errorText(err));
      }
    }
    return preloaded;
  }

  /** Keeps a finished sub-agent for a while, so that the assistant can give it a further message (send_message). */
  private remember(agent: FinishedAgent): void {
    this.finished.delete(agent.id);
    this.finished.set(agent.id, agent);
    for (const id of this.finished.keys()) {
      if (this.finished.size <= MAX_FINISHED_AGENTS) break;
      this.finished.delete(id);
    }
  }

  /**
   * Starts a sub-agent that works on its own while the conversation goes on. Returns what the
   * model is told right away; the report follows as a message when the sub-agent is done.
   * `grant` is what it may do without asking, e.g. what the skill it works on allows: that alone,
   * not what is allowed for the conversation while it is at work, nor the other way round.
   */
  startInBackground(input: TaskInput, grant: string[] = [], callId?: string): string {
    this.definition(agentKind(input.type)); // an unknown kind is refused at once, not later in a report
    const { description, abort, stats, progress } = this.prepare(input);
    const work = this.host.opts.approver.withGrants(grant, () => this.run(input, abort.signal, 1, { live: { quiet: true, asker: description }, stats, callId, progress }), false);
    return this.intoBackground(description, input, work, abort, stats, progress, false);
  }

  /** What every sub-agent of the main assistant starts with: its name, a way of its own to be stopped, and its numbers. */
  private prepare(input: TaskInput): { description: string; abort: AbortController; stats: TaskStats; progress: { text: string } } {
    const description = input.description.replace(/\s+/g, ' ').trim() || input.type || 'task';
    // Once in the background, a stop of the turn does not end it.
    return { description, abort: new AbortController(), stats: { calls: 0, tokens: 0 }, progress: { text: '' } };
  }

  /**
   * Starts a sub-agent of the main assistant. In the background the call returns at once.
   * Otherwise it waits for the report, unless the user moves the sub-agent to the background
   * meanwhile (Ctrl+B): then it returns at that moment, and the sub-agent goes on working.
   */
  private launch(input: TaskInput, background: boolean, turn: AbortSignal | undefined, callId: string): Promise<string> | string {
    if (background) return this.startInBackground(input, [], callId);
    this.definition(agentKind(input.type));
    const { description, abort, stats, progress } = this.prepare(input);
    const live: TaskLive = { quiet: false };
    // While the turn waits for it, what is allowed in the turn holds for it; moved to the background, no more.
    const work = this.host.opts.approver.withGrants([], () => this.run(input, abort.signal, 1, { live, stats, callId, progress }), () => !live.quiet);
    const { detachables } = this.host;
    return new Promise<string>((resolve, reject) => {
      const stop = () => abort.abort();
      // A call whose turn was stopped already does not get here (see tool-wrapper.ts): the stop comes later.
      turn?.addEventListener('abort', stop, { once: true });
      const settle = () => {
        detachables.delete(move);
        turn?.removeEventListener('abort', stop);
      };
      const move = () => {
        settle();
        live.quiet = true;
        live.asker = description;
        resolve(this.intoBackground(description, input, work, abort, stats, progress, true));
        return `the sub-agent "${description}"`;
      };
      detachables.add(move);
      work.then(resolve, reject).finally(settle);
    });
  }

  /** Lets a sub-agent that is at work go on in the background, and returns what the model is told about that. */
  private intoBackground(description: string, input: TaskInput, work: Promise<string>, abort: AbortController, stats: TaskStats, progress: { text: string }, moved: boolean): string {
    const { host } = this;
    const { term } = host.opts;
    const id = `task${++this.backgroundCount}`;
    const done = work
      .then(
        (report) => ({ report, failed: false }),
        (err: unknown) => ({ report: errorText(err), failed: true }),
      )
      .then(({ report, failed }) => {
        this.inBackground.delete(id);
        if (abort.signal.aborted) return; // stopped on purpose: there is nothing to report
        term.section();
        const numbers = pc.dim(`(${id} · ${plural(stats.calls, 'tool call', 'tool calls')} · ${formatTokens(stats.tokens)} tokens)`);
        term.log(`${theme.tool(GLYPH.bullet)} ${pc.bold(failed ? 'Sub-agent failed:' : 'Sub-agent finished:')} ${description} ${numbers}`);
        host.notify('agent_completed', `The sub-agent "${description}" has ${failed ? 'failed' : 'finished'}`);
        host.deliverReport(
          [
            `This message comes from brain, not from the user: the sub-agent you started in the background as ${id} ("${description}") has ${failed ? 'failed' : 'finished'}.`,
            failed ? `What went wrong:\n${report}` : `Its report:\n${report}`,
            'Go on with what depended on it, or tell the user what came of it.',
          ].join('\n\n'),
        );
      });
    this.inBackground.set(id, { id, description, type: agentKind(input.type), started: Date.now(), abort, done, stats, progress });
    const what = moved ? `The user moved this sub-agent to the background, where it goes on working as ${id}.` : `Started in the background as ${id}.`;
    return `${what} Do not wait for it: go on with other work, or end your turn. Its report reaches you as a message when it is done.`;
  }

  /** The tools with which the main assistant looks after its sub-agents in the background. */
  backgroundTools(): { task_output: ToolSet[string]; task_stop: ToolSet[string] } {
    return {
      task_output: tool({
        description: 'See how far a sub-agent that works in the background has come: its tool calls so far and what it has written. Its report still reaches you by itself when it is done.',
        inputSchema: z.object({ id: z.string().describe('The id it was started with, e.g. "task1"') }),
        execute: async ({ id }) => {
          const task = this.inBackground.get(id);
          if (!task) return `No sub-agent "${id}" is working in the background (one that finished has sent its report).`;
          const seconds = Math.round((Date.now() - task.started) / 1000);
          const wrote = task.progress.text.trim();
          return `${id} ("${task.description}") is at work for ${seconds} s, ${task.stats.calls} tool calls so far.${wrote ? `\nWhat it wrote last:\n${wrote}` : ''}`;
        },
      }),
      task_stop: tool({
        description: 'Stop a sub-agent that works in the background. Its report so far is lost.',
        inputSchema: z.object({ id: z.string().describe('The id it was started with, e.g. "task1"') }),
        execute: async ({ id }) => (this.stop(id) ? `Stopped ${id}.` : `No sub-agent "${id}" is working in the background.`),
      }),
    };
  }

  /** Resolves when one of the sub-agents in the background has ended; at once when there is none. */
  async settled(): Promise<void> {
    if (this.inBackground.size) await Promise.race([...this.inBackground.values()].map((task) => task.done));
  }

  /** Stops a sub-agent in the background. Returns false when there is none of that id. */
  stop(id: string): boolean {
    const task = this.inBackground.get(id);
    if (!task) return false;
    task.abort.abort();
    this.inBackground.delete(id);
    return true;
  }

  /** Stops every sub-agent in the background. */
  stopAll(): void {
    for (const id of [...this.inBackground.keys()]) this.stop(id);
  }
}
