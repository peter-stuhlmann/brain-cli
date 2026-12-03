import type { ToolSet } from 'ai';
import type { AuditEntry } from '../audit.js';
import { callScope } from '../approval.js';
import type { HookConfig, HookEvent, HookOutcome } from '../hooks.js';
import type { ImageSink } from '../images.js';
import { preview } from '../ui.js';
import type { CallLock, ToolCallGate } from './call-lock.js';
import { AgentError, errorText } from './errors.js';

/** How a tool call and what comes of it are shown. */
export interface CallDisplay {
  call(name: string, input: unknown): void;
  result(name: string, input: unknown, output: string): void;
  error(message: string): void;
  /** After the call, whatever its outcome. */
  after(): void;
}

/** What the wrapped tools need of the session. */
export interface ToolWrapHost {
  /** Runs the hooks of an event; `extra` are hooks that hold for this assistant only. */
  hook(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal, extra?: HookConfig): Promise<HookOutcome>;
  /** Stops the running turn because a hook asked for it. */
  halt(why: string): never;
  /** Notes the file a call worked with, and returns the instructions that apply to it, if any. */
  instructionsAfter(name: string, input: unknown): string | undefined;
  /** Shows the user what a hook reported. */
  warn(text: string): void;
  /** Keeps a line of the audit record (see audit.ts), if the session keeps one. */
  audit?(entry: AuditEntry): void;
}

export interface WrapOptions {
  lock: CallLock;
  /** How a tool hands an image to the assistant that called it. */
  images?: ImageSink;
  /** Calls wait until the text before them has been printed (the main conversation). */
  gate?: ToolCallGate;
  /** Names a sub-agent in the background when it asks for approval. */
  asker?: () => string | undefined;
  /** The sub-agent whose tools these are; hooks are told. */
  agent?: { agent_id: string; agent_type: string };
  /** Hooks that hold for this assistant only: those in the definition of a sub-agent. */
  hooks?: HookConfig;
}

/** What a tool's `execute` gets besides the input, as far as brain uses it. */
type CallOptions = { toolCallId: string; abortSignal?: AbortSignal; showImage?: ImageSink; asker?: string };
type Run = (input: unknown, options: CallOptions) => unknown;

/** How often the same call with the same result may come in a row before the model is told to stop. */
const MAX_REPEATS = 3;

/** What a call stopped before it ran comes to. */
const STOPPED_BEFORE = 'The turn was stopped before this call ran.';

/** A model that is stuck repeats itself. */
export class RepeatedCallError extends AgentError {
  constructor() {
    super('You made this exact call several times in a row with the same result. Repeating it will not help: try something else, or tell the user what is blocking you.');
  }
}

/** The calls of one assistant, to tell when the model repeats itself. */
class RepeatWatch {
  private last?: { signature: string; output: string; count: number };

  /** Throws when the same call came too often in a row. Polling a background command is the one honest repeat. */
  check(name: string, signature: string): void {
    if (this.last?.signature === signature && this.last.count >= MAX_REPEATS && name !== 'shell_output') throw new RepeatedCallError();
  }

  record(signature: string, output: string): void {
    const same = this.last?.signature === signature && this.last.output === output;
    this.last = { signature, output, count: same && this.last ? this.last.count + 1 : 1 };
  }
}

/**
 * Wraps the tools of one assistant so that every call is shown, checked by the user's hooks,
 * and stopped when the model keeps repeating it. The `lock` lets only tasks for sub-agents
 * run side by side; all other calls of that assistant run one after another, so their output
 * never interleaves.
 */
export function wrapTools(tools: ToolSet, display: CallDisplay, options: WrapOptions, host: ToolWrapHost): ToolSet {
  const repeats = new RepeatWatch();
  const wrapped: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    // The SDK types `execute` per tool; here every tool is called the same way.
    const run = definition.execute as Run | undefined;
    if (!run) {
      wrapped[name] = definition;
      continue;
    }
    const guarded = (input: unknown, call: CallOptions) => runGuarded(name, run, input, call, { display, options, host, repeats });
    const execute: Run = async (input, call) => {
      const release = await options.lock.acquire(name === 'task'); // asked for at once, so calls keep their order
      // A stopped turn gives its turn back at once, even if a call takes its time to end.
      call.abortSignal?.addEventListener('abort', release, { once: true });
      try {
        if (call.abortSignal?.aborted) throw new AgentError(STOPPED_BEFORE);
        return await guarded(input, call);
      } finally {
        call.abortSignal?.removeEventListener('abort', release);
        release();
      }
    };
    wrapped[name] = { ...definition, execute } as ToolSet[string];
  }
  return wrapped;
}

/** One call: shown, checked by the hooks before and after, and its result completed with what they and the instructions add. */
async function runGuarded(
  name: string,
  run: Run,
  input: unknown,
  call: CallOptions,
  { display, options, host, repeats }: { display: CallDisplay; options: WrapOptions; host: ToolWrapHost; repeats: RepeatWatch },
): Promise<unknown> {
  // A call that is still running when the turn is stopped ends later. By then the turn is
  // over, so nothing more is drawn for it.
  const stopped = () => call.abortSignal?.aborted === true;
  /** A call stopped before it ran does not run: it may be stopped while it waits for its turn, or while the hooks look at it. */
  const mayGoOn = () => {
    if (stopped()) throw new AgentError(STOPPED_BEFORE);
  };
  if (options.gate) {
    await options.gate.wait(call.toolCallId); // the text before the call has been printed
    options.gate.announced.add(call.toolCallId);
    mayGoOn();
  }
  display.call(name, input);
  const began = Date.now();
  /** Why the call failed, for the audit record; undefined while it has not. */
  let failure: string | undefined;
  const signature = `${name} ${JSON.stringify(input)}`;
  try {
    repeats.check(name, signature);
    const event = { tool_name: name, tool_use_id: call.toolCallId, ...options.agent };
    const before = await host.hook('PreToolUse', { ...event, tool_input: input }, call.abortSignal, options.hooks);
    // A hook ended by the stop has not said its piece: the call does not go ahead without it.
    mayGoOn();
    if (before.halt) host.halt(before.halt);
    if (before.blocked) throw new AgentError(`A hook of the user blocked this call: ${before.reason}`);
    // A hook may hand the tool other input than the model gave, and decide whether the user is asked.
    if (before.updatedInput !== undefined) input = before.updatedInput;
    const decision = before.permission === 'allow' || before.permission === 'ask' ? before.permission : undefined;

    const started = Date.now();
    let output: unknown;
    try {
      output = await callScope.run({ tool: name, input, decision, toolUseId: call.toolCallId, signal: call.abortSignal }, () => run(input, { ...call, showImage: options.images, asker: options.asker?.() }));
    } catch (err) {
      if (!stopped()) {
        const failed = await host.hook('PostToolUseFailure', { ...event, tool_input: input, error: errorText(err), duration_ms: Date.now() - started }, call.abortSignal, options.hooks);
        const more = [failed.blocked ? failed.reason : '', failed.output].filter(Boolean).join('\n');
        if (more) throw new AgentError(`${errorText(err)}\n\nA check of the user that runs when a call fails reported:\n${more}`);
      }
      throw err;
    }
    let text = typeof output === 'string' ? output : JSON.stringify(output);
    repeats.record(signature, text);

    if (stopped()) return output;
    const after = await host.hook('PostToolUse', { ...event, tool_input: input, tool_response: text, duration_ms: Date.now() - started }, call.abortSignal, options.hooks);
    if (stopped()) return output;
    if (after.halt) host.halt(after.halt);
    const replaced = after.updatedOutput !== undefined;
    if (after.updatedOutput !== undefined) text = after.updatedOutput;
    display.result(name, input, text);
    // Instruction files of a sub-folder, and rules for the path, apply once the model works there.
    const applying = host.instructionsAfter(name, input);
    if (applying) text = `${text}\n\nThese instructions apply to the files there, and you have to follow them:\n${applying}`;
    const added = [before.output, after.output].filter(Boolean).join('\n');
    if (after.blocked) {
      host.warn(`    A hook reported: ${preview(after.reason, 3)}`);
      text = `${text}\n\nA check of the user that runs after this kind of call reported:\n${after.reason}`;
    }
    if (added) text = `${text}\n\nA hook of the user added:\n${added}`;
    return after.blocked || added || replaced || applying ? text : output;
  } catch (err) {
    failure = errorText(err);
    if (!stopped()) display.error(failure);
    throw err;
  } finally {
    host.audit?.({ event: 'tool', tool: name, input, ok: failure === undefined, ...(failure === undefined ? {} : { error: failure }), ms: Date.now() - began, ...(options.agent ? { agent: options.agent.agent_type } : {}) });
    if (!stopped()) display.after();
  }
}
