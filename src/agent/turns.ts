import type { UserModelMessage } from 'ai';
import { SUMMARIZE_AT } from '../compact.js';
import type { Effort } from '../config.js';
import { withContext } from '../context.js';
import type { HookConfig, HookEvent, HookOutcome } from '../hooks.js';
import { attachMentions, describeAttachment, type Attachment, type PastedImage } from '../mentions.js';
import type { ModelChoice } from '../model-tiers.js';
import type { Checkpoint } from '../session.js';
import type { Skill } from '../skills.js';
import { GLYPH, pc, preview } from '../ui.js';
import { addCheckpoint } from './checkpoints.js';
import { AgentError } from './errors.js';
import type { AgentOptions, TurnResult } from './options.js';
import { withSkill, type TurnSkill } from './skills.js';
import { MAX_STOP_ROUNDS } from './subagents.js';
import { tooManyMcpTools } from './tool-search.js';
import { runAttempt, type RunOutcome, type StreamHost, type StreamSession, type TurnSettings } from './turn-stream.js';

/**
 * Turns: a message goes to the model, which works on it (with its tool calls) until it is done.
 * Hooks are asked before and after; what a skill allows or sets holds for the turn only.
 */

/** A message for the model, and what is shown of it in the transcript: what came along with it, and what could not. */
interface ComposedMessage {
  message: UserModelMessage;
  text: string;
  attached: Attachment[];
  problems: string[];
}

/** How a turn is sent: see `SessionTurns.send`. */
export interface SendOptions {
  images?: PastedImage[];
  grant?: string[];
  automatic?: boolean;
  skill?: Skill;
  /**
   * The user did not type the text (the output of a command, a skill, a scheduled prompt): what it
   * mentions with "@" is attached only from the project, as the model may read there without asking.
   */
  untyped?: boolean;
}

/** The session, as far as a turn reads and changes it. */
export interface TurnSession extends StreamSession {
  checkpoints: Checkpoint[];
  /** False when the model cannot read images: images of a message are then left out. */
  readonly seesImages: boolean;
  readonly reasoning: Effort | undefined;
  hook(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal): Promise<HookOutcome>;
  /** Share of the context window the conversation takes, 0 to 1. */
  contextShare(): number;
  compact(signal: AbortSignal, instructions?: string, trigger?: 'manual' | 'auto'): Promise<boolean>;
  /** The text of the latest answer of the model. */
  lastAnswer(): string;
}

/** What turns need of the session. */
export interface TurnHost extends StreamHost {
  readonly opts: StreamHost['opts'] & Pick<AgentOptions, 'approver' | 'cwd' | 'resources' | 'extraContext' | 'checkpointing' | 'autoCompact' | 'deferToolsAbove'>;
  readonly session: TurnSession;
  /** The model a skill names: a size, or the name of a model. */
  modelNamed(name: string): ModelChoice;
  /** Files the model has read, with their modification time then. */
  readonly seen: Map<string, number>;
  /** MCP tools the model found with tool_search; only these of them are offered while there are very many. */
  readonly found: Set<string>;
  /** Where the hooks that hold for the running turn only are kept. */
  readonly hooks: { turnHooks: HookConfig[] };
  /** Runs the hooks for the start of a session, once per conversation. */
  startSession(signal: AbortSignal): Promise<void>;
  /** What the model must be told with the next message; they are told only once. */
  takeNotes(): string[];
  saveCheckpoints(): void;
}

export class SessionTurns {
  /** Where the running turn records the files it changes: the checkpoint of its message. */
  files?: Record<string, string | null>;
  /** Takes back what was allowed for the running turn only, e.g. by a skill. */
  private grants: Array<() => void> = [];
  /** What a skill in use sets for the running turn: model, effort, and tools that are not offered. */
  private skill?: TurnSkill;
  /** Stops the running turn; set while one runs. A hook can ask for that. */
  private stopTurn?: () => void;
  /** Why a hook stopped the running turn, if one did. */
  private halted?: string;
  private readonly settings: TurnSettings = {
    reasoning: () => this.skill?.effort ?? this.host.session.reasoning,
    step: () => this.stepSettings(),
  };

  constructor(private host: TurnHost) {}

  /** Allows what `rules` name without asking, for the running turn only. */
  grant(rules: string[]): void {
    this.grants.push(this.host.opts.approver.grant(rules));
  }

  /** What a skill in use sets for the running turn: hooks, model, effort, and tools that are not offered. */
  useSkill(skill: Skill): void {
    if (skill.hooks) this.host.hooks.turnHooks.push(skill.hooks);
    this.skill = withSkill(skill, this.skill, (model) => this.host.modelNamed(model), { model: this.host.model, profile: this.host.session.profile });
  }

  /** Stops the running turn because a hook asked for it. */
  halt(why: string): never {
    this.halted = why;
    this.stopTurn?.();
    throw new AgentError(`A hook of the user stopped the work: ${why}`);
  }

  /**
   * Sends one message and runs the model (and its tool calls) until it is done. `grant` is
   * what may happen without asking during this turn only (what a skill allows). An `automatic`
   * message is not from the user, e.g. the report of a sub-agent that worked in the background.
   * `skill` is the skill the message comes from: its model, effort, hooks and banned tools hold for the turn.
   */
  async send(text: string, signal: AbortSignal, options: SendOptions = {}): Promise<TurnResult> {
    if (options.grant?.length) this.grant(options.grant);
    if (options.skill) this.useSkill(options.skill);
    // A hook can stop the turn as well as the user can.
    const halter = new AbortController();
    this.halted = undefined;
    this.stopTurn = () => halter.abort();
    try {
      const result = await this.turn(text, AbortSignal.any([signal, halter.signal]), options);
      if (this.halted === undefined) return result;
      this.host.opts.term.section();
      this.host.opts.term.log(pc.yellow(`  A hook stopped the work: ${preview(this.halted, 3)}`));
      return 'aborted';
    } finally {
      this.stopTurn = undefined;
      this.host.hooks.turnHooks = [];
      this.skill = undefined;
      for (const release of this.grants.splice(0)) release();
    }
  }

  /**
   * Sends a message into the turn that is running. The model receives it after its
   * current step. Returns false when the turn ended first; the caller then sends it normally.
   */
  async steer(text: string, images: PastedImage[] = []): Promise<boolean> {
    const { channel, opts } = this.host;
    const steering = channel.current;
    if (!steering) return false;
    const composed = await this.compose(text, images);
    if (channel.current !== steering) return false; // the turn ended while the files were read
    const outcome = await steering.steer(composed.message);
    if (outcome.type !== 'delivered') return false;
    // The model has it now: it becomes part of the conversation and of the transcript. (A delivered message
    // is taken while the turn still runs, so this is the turn it was sent into.)
    channel.taken(outcome);
    opts.term.userMessage(text);
    this.showAttachments(composed);
    opts.term.startSpinner();
    return true;
  }

  /** A turn: the hooks for a new message, a summary if the context is full, the model at work, and the Stop hooks. */
  private async turn(text: string, signal: AbortSignal, options: SendOptions): Promise<TurnResult> {
    const { session, opts } = this.host;
    await this.host.startSession(signal);
    if (!options.automatic && !(await this.accepted(text, signal))) return 'error';
    if (opts.autoCompact !== false && session.contextShare() >= SUMMARIZE_AT) await session.compact(signal, undefined, 'auto');
    if (signal.aborted) return 'aborted';
    const composed = options.automatic ? this.report(text) : await this.compose(text, options.images, this.host.takeNotes(), options.untyped);
    this.showAttachments(composed);
    this.recordChangesFor(text, options.automatic);
    const outcome = await this.untilStopHooksAgree(await this.attempt(composed.message, signal), signal);
    this.host.saveCheckpoints();
    return outcome.status;
  }

  /** Asks the hooks for new messages. Returns false when they block the message or stop the work. */
  private async accepted(text: string, signal: AbortSignal): Promise<boolean> {
    const { term } = this.host.opts;
    const submitted = await this.host.session.hook('UserPromptSubmit', { prompt: text }, signal);
    if (submitted.halt) this.halted = submitted.halt;
    if (submitted.blocked || submitted.halt) {
      term.section();
      if (submitted.blocked) term.log(pc.yellow(`  A hook blocked this message: ${submitted.reason}`));
      return false;
    }
    if (submitted.output) this.host.session.note(`Output of the user's hook for new messages:\n${submitted.output}`);
    return true;
  }

  /** A report from the background, taken as it is: nothing it names comes along. */
  private report(text: string): ComposedMessage {
    const content = withContext(text, { plan: this.host.opts.approver.mode === 'plan', notes: this.host.takeNotes() });
    return { message: { role: 'user', content }, text, attached: [], problems: [] };
  }

  /** A message of the user gets a checkpoint; what a report from the background changes counts to the message before it. */
  private recordChangesFor(text: string, automatic: boolean | undefined): void {
    const { session, opts } = this.host;
    if (automatic) this.files = session.checkpoints.at(-1)?.files;
    else this.files = opts.checkpointing === false ? undefined : addCheckpoint(session.checkpoints, text, session.messages.length).files;
  }

  /** Runs the model on the message; when the provider finds the request too long, the conversation is summarized and it is tried once more. */
  private async attempt(message: UserModelMessage, signal: AbortSignal): Promise<RunOutcome> {
    const { session } = this.host;
    const outcome = await runAttempt(this.host, this.settings, [...session.messages, message], signal);
    if (!outcome.overflow || !(await session.compact(signal, undefined, 'auto'))) return outcome;
    // Nothing was shown yet, so the shortened conversation can be sent again.
    const again = await runAttempt(this.host, this.settings, [...session.messages, message], signal);
    if (again.overflow) this.host.opts.term.error('The request is still too long for the model. Start over with /clear, or set a smaller context window for this profile.');
    return again;
  }

  /** A Stop hook that exits with 2 sends the model back to work, e.g. because the tests fail. */
  private async untilStopHooksAgree(first: RunOutcome, signal: AbortSignal): Promise<RunOutcome> {
    const { session, opts } = this.host;
    const { term } = opts;
    let outcome = first;
    for (let round = 0; outcome.status === 'ok'; round++) {
      const stop = await session.hook('Stop', { stop_hook_active: round > 0, last_assistant_message: session.lastAnswer() }, signal);
      if (stop.halt) this.halted = stop.halt;
      if (!stop.blocked || stop.halt) break;
      term.section();
      if (round >= MAX_STOP_ROUNDS) {
        // A hook that never lets go would keep the model at work for ever.
        term.log(pc.yellow(`  A hook sent the model back to work ${MAX_STOP_ROUNDS} times in a row. brain stops here; what the hook last reported: ${preview(stop.reason, 2)}`));
        break;
      }
      term.log(pc.dim(`  A hook sends the model back to work: ${preview(stop.reason, 2)}`));
      const message = withContext(`A check of the user that runs when you finish reported the following. Deal with it before you stop:\n${stop.reason}`);
      outcome = await runAttempt(this.host, this.settings, [...session.messages, { role: 'user', content: message }], signal);
    }
    return outcome;
  }

  /** Builds the message for the model: the text with its context, plus what it mentions and images. */
  private async compose(text: string, images: PastedImage[] = [], notes: string[] = [], untyped = false): Promise<ComposedMessage> {
    const { opts, seen } = this.host;
    const mentioned = await attachMentions(text, opts.cwd, seen, images, opts.resources, untyped);
    // A model that cannot read images is sent none; the user is told under the message.
    if (!this.host.session.seesImages && mentioned.images.length) {
      const { model } = this.host.session.profile;
      for (const image of mentioned.images.splice(0)) mentioned.problems.push(`${image.path} was not sent: the model ${model} cannot read images.`);
      mentioned.attached = mentioned.attached.filter((item) => item.kind !== 'image');
    }
    const body = withContext(mentioned.text, { plan: opts.approver.mode === 'plan', notes: [...notes, ...(opts.extraContext?.() ?? [])] });
    const message: UserModelMessage = mentioned.images.length
      ? { role: 'user', content: [{ type: 'text', text: body }, ...mentioned.images.map((image) => ({ type: 'file' as const, data: image.data, mediaType: image.mediaType }))] }
      : { role: 'user', content: body };
    return { message, text, attached: mentioned.attached, problems: mentioned.problems };
  }

  /** Lists under a message what came along with it. */
  private showAttachments(sent: ComposedMessage): void {
    const { term } = this.host.opts;
    for (const item of sent.attached) term.log(pc.dim(`  ${GLYPH.corner} attached ${describeAttachment(item)}`));
    for (const problem of sent.problems) term.log(pc.yellow(`  ${GLYPH.corner} ${problem}`));
  }

  /** What changes for the next step of the running turn: the model of a skill, and the tools it does not want. */
  private stepSettings(): ReturnType<TurnSettings['step']> {
    const { skill } = this;
    const tools = this.host.tools();
    const deferring = tooManyMcpTools(tools, this.host.opts.deferToolsAbove);
    if (!skill && !deferring) return {};
    const banned = skill?.banned ?? new Set<string>();
    const offered = Object.keys(tools ?? {}).filter((name) => !banned.has(name) && (!deferring || !name.startsWith('mcp__') || this.host.found.has(name)));
    return {
      ...(skill?.model ? { model: skill.model } : {}),
      ...(skill?.chosen ? { profile: skill.chosen.profile } : {}),
      ...(banned.size || deferring ? { activeTools: offered } : {}),
    };
  }
}
