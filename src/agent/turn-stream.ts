import { isStepCount, streamText, type LanguageModel, type LanguageModelUsage, type ModelMessage, type SystemModelMessage, type TextStreamPart, type ToolSet } from 'ai';
import { estimateTokens, isContextOverflow, type ContextTrimmer } from '../compact.js';
import type { Effort, ResolvedProfile } from '../config.js';
import { describeCall, renderError } from '../display.js';
import type { HookEvent, HookOutcome } from '../hooks.js';
import { cacheMarker } from '../providers.js';
import { pc } from '../ui.js';
import { modelKeyOf } from '../model-tiers.js';
import { addUsage, conversationTokens, emptyUsage, usageOfStep, type Usage } from '../usage.js';
import type { ToolCallGate } from './call-lock.js';
import { estimatedSize } from './conversation.js';
import { errorKind, errorText, formatError, isUnavailable } from './errors.js';
import type { AgentOptions, TurnResult } from './options.js';
import type { Steering, TurnChannel } from './steering.js';

/** One attempt at a turn: the answer is streamed to the screen, the tools run, and what happened is stored. */

export interface RunOutcome {
  status: TurnResult;
  /** The provider refused the request as too long, before anything was shown. */
  overflow: boolean;
}

/** The session, as far as an attempt at a turn reads and changes it. */
export interface StreamSession {
  messages: ModelMessage[];
  /** Size of the conversation in tokens, as of the last request. */
  contextTokens: number;
  /** The turn stopped because it used all its steps, not because the model was done. */
  ranOutOfSteps: boolean;
  readonly profile: ResolvedProfile;
  setProfile(profile: ResolvedProfile): void;
  note(text: string): void;
  hook(event: HookEvent, details: Record<string, unknown>): Promise<HookOutcome>;
}

/** What an attempt at a turn needs of the session. */
export interface StreamHost {
  readonly opts: Pick<AgentOptions, 'term' | 'maxSteps' | 'onEvent' | 'fallbackModel'>;
  readonly session: StreamSession;
  readonly model: LanguageModel;
  readonly trimmer: Pick<ContextTrimmer, 'apply' | 'clear'>;
  readonly gate: ToolCallGate;
  readonly channel: TurnChannel;
  instructions(): string | SystemModelMessage;
  tools(): ToolSet | undefined;
  /** Counts what requests used, for the model of `profile` (the session's when it is left out). */
  count(usage: Usage, profile?: ResolvedProfile): void;
  save(): void;
}

/** What a skill in use changes for the running turn. */
export interface TurnSettings {
  /** The level of reasoning the model is asked for. */
  reasoning(): Effort | undefined;
  /** What changes for the next step: the model (with the profile it is made from), and which tools are offered. */
  step(): { model?: LanguageModel; profile?: ResolvedProfile; activeTools?: string[] };
}

/** What an attempt has got done so far. */
interface Attempt {
  readonly history: ModelMessage[];
  /** Messages of the steps that ran to their end, with the messages sent into the turn in their place. */
  readonly completed: ModelMessage[];
  /** What the steps used, by the model that did them: a skill can change the model during the turn. */
  readonly spent: Map<string, { profile: ResolvedProfile; usage: Usage }>;
  /** The profile of the model of the step that runs. */
  stepProfile: ResolvedProfile;
  /** Something of the answer is on screen, so the request cannot be made again unnoticed. */
  visible: boolean;
  aborted: boolean;
  lastFinish?: string;
  steps: number;
}

const outcome = (status: TurnResult, overflow = false): RunOutcome => ({ status, overflow });

/** Streams the answer to `history`, runs the tools, and stores what happened in the conversation. */
export async function runAttempt(host: StreamHost, turn: TurnSettings, history: ModelMessage[], signal: AbortSignal): Promise<RunOutcome> {
  const { term, maxSteps } = host.opts;
  const attempt: Attempt = { history, completed: [], spent: new Map(), stepProfile: host.session.profile, visible: false, aborted: false, steps: 0 };
  host.gate.announced.clear();
  const steering = host.channel.open();
  term.startSpinner();
  try {
    await streamAnswer(host, turn, attempt, steering, signal);
    term.stopSpinner();
    term.endLine();
    if (attempt.aborted || signal.aborted) {
      keepUnfinished(host, attempt, true);
      return outcome('aborted');
    }
    // All steps of this turn: assistant messages, tool calls and results, and what the user sent in between.
    host.session.messages = host.trimmer.clear([...history, ...attempt.completed]);
    host.session.ranOutOfSteps = attempt.lastFinish === 'tool-calls' && attempt.steps >= maxSteps;
    sayHowItEnded(host, attempt);
    return outcome('ok');
  } catch (err) {
    term.stopSpinner();
    term.endLine();
    // Awaited: an attempt with the fallback model uses the channel until it is done, and the clean-up below must not close it.
    return await failed(host, turn, attempt, err, signal);
  } finally {
    host.channel.close();
    for (const { profile, usage } of attempt.spent.values()) host.count(usage, profile);
    host.save();
  }
}

/** Makes the request and follows what streams back, until the model is done or the turn is stopped. */
async function streamAnswer(host: StreamHost, turn: TurnSettings, attempt: Attempt, steering: Steering, signal: AbortSignal): Promise<void> {
  const reasoning = turn.reasoning();
  const result = streamText({
    model: host.model,
    instructions: host.instructions(),
    messages: attempt.history,
    tools: host.tools(),
    stopWhen: isStepCount(host.opts.maxSteps),
    ...(reasoning ? { reasoning } : {}),
    // The calls of one answer start together; `CallLock` decides which of them really run at the same time.
    abortSignal: signal,
    experimental_steering: steering,
    onError: () => {}, // errors arrive as stream parts below
    onStepFinish: (step) => {
      const sent = [...(step.experimental_steeringMessages ?? []), ...step.response.messages];
      attempt.completed.push(...sent);
      host.channel.stepEnded(step.stepNumber);
      for (const message of sent) host.opts.onEvent?.({ type: message.role === 'assistant' ? 'assistant' : 'user', message });
    },
    prepareStep: ({ messages, steps: done }) => {
      const { profile, ...changes } = turn.step();
      // The step is counted for the model that does it.
      attempt.stepProfile = profile ?? host.session.profile;
      return { messages: prepareRequest(host, messages, done.at(-1)?.usage), ...changes };
    },
  });
  for await (const part of result.fullStream) follow(host, attempt, part);
}

/** Shows a part of the answer as it arrives, and notes what it says about the attempt. */
function follow(host: StreamHost, attempt: Attempt, part: TextStreamPart<ToolSet>): void {
  const { term, onEvent } = host.opts;
  switch (part.type) {
    case 'text-delta':
      if (part.text) attempt.visible = true;
      term.out(part.text);
      onEvent?.({ type: 'partial', text: part.text, kind: 'text' });
      break;
    case 'reasoning-delta':
      term.thought(part.text);
      onEvent?.({ type: 'partial', text: part.text, kind: 'reasoning' });
      break;
    case 'tool-call':
      // The call is printed when it runs (see `wrapTools`); everything before it is on screen now.
      attempt.visible = true;
      host.gate.mark(part.toolCallId);
      break;
    case 'tool-error':
      // A call that never ran, e.g. an unknown tool or invalid arguments.
      if (!host.gate.announced.has(part.toolCallId)) {
        term.section();
        term.log(describeCall(part.toolName, part.input));
        term.log(renderError(errorText(part.error)));
        term.startSpinner('Working');
      }
      break;
    case 'finish-step':
      attempt.steps++;
      attempt.lastFinish = part.finishReason;
      spend(attempt, attempt.stepProfile, usageOfStep(part.usage));
      host.session.contextTokens = conversationTokens(part.usage) ?? estimatedSize([...attempt.history, ...attempt.completed]);
      break;
    case 'abort':
      attempt.aborted = true;
      break;
    case 'error':
      throw part.error;
  }
}

/** Adds what a step used to what its model used in the attempt. */
function spend(attempt: Attempt, profile: ResolvedProfile, usage: Usage): void {
  const key = modelKeyOf(profile);
  attempt.spent.set(key, { profile, usage: addUsage(attempt.spent.get(key)?.usage ?? emptyUsage(), usage) });
}

/**
 * Called before every request of a turn. Clears old tool results once the conversation
 * takes too much of the context window, and marks what the provider may cache.
 */
function prepareRequest(host: StreamHost, messages: ModelMessage[], last?: LanguageModelUsage): ModelMessage[] {
  // What the provider counted last; before it counted anything, an estimate.
  const measured = conversationTokens(last) ?? host.session.contextTokens;
  const size = measured ? measured + estimateTokens(messages.at(-1)) : estimatedSize(host.trimmer.clear(messages));
  const prepared = host.trimmer.apply(messages, size);
  const marker = cacheMarker(host.session.profile);
  const newest = prepared.at(-1);
  if (!marker || !newest) return prepared;
  // Anthropic (also on Bedrock) caches up to a marked message; mark the newest one so each request reuses the one before.
  return [...prepared.slice(0, -1), { ...newest, providerOptions: { ...newest.providerOptions, ...marker } }];
}

/** What comes of an attempt that failed: another try with the fallback model, or the error for the user. */
async function failed(host: StreamHost, turn: TurnSettings, attempt: Attempt, err: unknown, signal: AbortSignal): Promise<RunOutcome> {
  const { term } = host.opts;
  const { session } = host;
  if (signal.aborted) {
    keepUnfinished(host, attempt, true);
    return outcome('aborted');
  }
  if (isContextOverflow(err) && !attempt.visible) return outcome('error', true);
  // An overloaded or missing model gives way to the fallback model, once, if nothing was shown yet.
  const fallback = host.opts.fallbackModel;
  if (fallback && !attempt.visible && !attempt.completed.length && fallback !== session.profile.model && isUnavailable(err)) {
    term.section();
    term.log(pc.yellow(`  The model ${session.profile.model} is not available (${errorText(err).split('\n')[0]}). Switching to ${fallback} for the rest of the session.`));
    session.setProfile({ ...session.profile, model: fallback });
    // What this attempt cost is counted when it is cleaned up, after the one with the fallback model.
    return runAttempt(host, turn, attempt.history, signal);
  }
  keepUnfinished(host, attempt, false);
  term.section();
  term.error(formatError(err, session.profile));
  void session.hook('StopFailure', { error: errorKind(err), error_details: errorText(err) }).catch(() => undefined);
  return outcome('error');
}

/** Stores what a turn that was cut short got done. An image that the model may have refused is left out. */
function keepUnfinished(host: StreamHost, attempt: Attempt, withImages: boolean): void {
  const sent = host.channel.unfinished().filter((message) => withImages || typeof message.content === 'string');
  if (!attempt.completed.length && !sent.length) return;
  host.session.messages = host.trimmer.clear([...attempt.history, ...attempt.completed, ...sent]);
  host.session.note('Your previous turn was cut short before you finished it.');
}

/** Says when a turn did not end because the model was done: it used all its steps, hit its output limit, or said nothing. */
function sayHowItEnded(host: StreamHost, attempt: Attempt): void {
  const { term, maxSteps } = host.opts;
  const said = host.session.ranOutOfSteps
    ? pc.yellow(`Stopped after ${maxSteps} steps. Send "continue" to keep going.`)
    : attempt.lastFinish === 'length'
      ? pc.yellow('The model hit its output limit; the answer may be cut off.')
      : attempt.visible
        ? undefined
        : pc.dim('(The model returned an empty answer.)');
  if (!said) return;
  term.section();
  term.log(said);
}
