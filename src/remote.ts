import { createInterface } from 'node:readline';
import { inputMessageOf, parseInputObject, readInputLine, type InputMessage } from './headless.js';
import type { RemoteQuestions, Terminal } from './terminal.js';
import { isRecord } from './values.js';

/**
 * The control lines of a stream of JSON (`--input-format stream-json`), as Claude Code's SDK
 * writes them, for a program that drives brain, such as the chat window of the editor.
 *
 * From the program to brain:
 *   {"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}
 *     and the subtypes set_permission_mode {mode}, set_model {model}, brain_models, set_effort {effort},
 *     set_web {enabled}, brain_status, brain_history, brain_record {action: start|stop|cancel}; set_model,
 *     set_effort, set_web and brain_status answer with the status (`SessionStatus`), brain_history with
 *     {messages} as the "history" line holds them (for a window that loads again), brain_record stop with {text}
 *     initialize (as Claude Code's SDK starts) is answered with {}
 *   {"type":"control_response","response":{"subtype":"success","request_id":"brain-1","response":{…}}}
 *     the answer to a question of brain
 *
 * From brain to the program, with `--remote-questions`:
 *   {"type":"control_request","request_id":"brain-1","request":{"subtype":"brain_choose","title":"…",
 *     "choices":[{"label":"…","hint":"…"}],"initial":0,"multi":false,"context":"…"}}  answered with {"picked":[0]}
 *   {"type":"control_request","request_id":"brain-2","request":{"subtype":"brain_question","prompt":"…","context":"…"}}
 *     answered with {"answer":"…"}
 *   "context" is what brain showed since its last question, such as the command it wants to run.
 *   {"type":"control_cancel_request","request_id":"brain-1"} when a question is withdrawn, also when the
 *     input stream ends while it waits
 *   {"type":"system","subtype":"history","messages":[…]} after "init", when brain goes on with an earlier
 *     conversation (--resume, --continue): what it held, for the program to show
 *   {"type":"control_response","response":{"subtype":"success"|"error","request_id":"…",…}} for each request
 */

/** A line of the input stream, sorted by what it is. */
export type StreamLine =
  | { kind: 'message'; message: InputMessage }
  | { kind: 'request'; id: string; request: Record<string, unknown> }
  | { kind: 'response'; id: string; answer: Record<string, unknown> | undefined };

/**
 * Reads one line of the input stream; undefined for an empty line or one of a kind brain does not
 * take. Throws InputStreamError for a line that starts as JSON and is none.
 */
export function readStreamLine(line: string): StreamLine | undefined {
  const trimmed = line.trim();
  const parsed = trimmed.startsWith('{') ? parseInputObject(trimmed) : undefined;
  if (parsed?.type === 'control_request') {
    if (typeof parsed.request_id !== 'string' || !isRecord(parsed.request)) return undefined;
    return { kind: 'request', id: parsed.request_id, request: parsed.request };
  }
  if (parsed?.type === 'control_response') {
    const response = isRecord(parsed.response) ? parsed.response : {};
    if (typeof response.request_id !== 'string') return undefined;
    return { kind: 'response', id: response.request_id, answer: response.subtype === 'success' && isRecord(response.response) ? response.response : undefined };
  }
  const message = parsed ? inputMessageOf(parsed) : readInputLine(trimmed);
  return message && { kind: 'message', message };
}

/** Puts the questions of the session to the program at the other end of the stream. */
export class RemoteControl implements RemoteQuestions {
  private count = 0;
  private waiting = new Map<string, (answer: Record<string, unknown> | undefined) => void>();

  constructor(private send: (line: Record<string, unknown>) => void) {}

  private ask(request: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const id = `brain-${++this.count}`;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({ type: 'control_request', request_id: id, request });
    });
  }

  async choose(title: string, choices: Array<{ label: string; hint?: string }>, { initial, multi, context }: { initial: number; multi: boolean; context: string }): Promise<number[] | null> {
    const answer = await this.ask({ subtype: 'brain_choose', title, choices, initial, multi, context });
    const picked = answer?.picked;
    if (!Array.isArray(picked)) return null;
    const indexes = picked.filter((index): index is number => Number.isInteger(index) && index >= 0 && index < choices.length);
    if (multi) return indexes;
    return indexes.length ? indexes.slice(0, 1) : null;
  }

  async question(prompt: string, context: string): Promise<string | null> {
    const answer = await this.ask({ subtype: 'brain_question', prompt, context });
    return typeof answer?.answer === 'string' ? answer.answer : null;
  }

  cancel(): boolean {
    const ids = [...this.waiting.keys()];
    for (const id of ids) {
      this.send({ type: 'control_cancel_request', request_id: id });
      this.answered(id, undefined);
    }
    return ids.length > 0;
  }

  /** The answer to a question came; one that nobody waits for any more is dropped. */
  answered(id: string, answer: Record<string, unknown> | undefined): void {
    const resolve = this.waiting.get(id);
    this.waiting.delete(id);
    resolve?.(answer);
  }
}

/** A request of the program that cannot be done; its message is the answer. */
export class ControlError extends Error {}

/**
 * What the session offers now, for the controls of a window: the model and its effort, whether
 * the model reads images, whether speech can be written down, and whether the web tools are on
 * ("none" when the session has none to offer).
 */
export type SessionStatus = {
  model: string;
  effort: string;
  efforts: string[];
  images: boolean;
  voice: boolean;
  web: 'on' | 'off' | 'none';
};

/** What the requests of the program act on. */
export interface ControlTarget {
  /** Stops the work on the current message; the next one is still read. */
  interrupt(): void;
  /** Sets the permission mode, as Claude Code names it; returns the one in force. */
  setMode(mode: string): string;
  /** Switches the model. */
  setModel(model: string): Promise<void>;
  /** The models to choose from, and the one in use. */
  models(): Promise<{ models: string[]; current: string }>;
  /** Sets how hard the model thinks; "auto" lets the model decide. Throws ControlError for an unknown level. */
  setEffort(effort: string): void;
  /** Switches the web tools on or off. */
  setWeb(on: boolean): void;
  status(): SessionStatus;
  /**
   * The conversation as the "history" line gives it, up to the last "result" written: the turn that
   * runs is left out, also when it is stored already, since the program has its lines and its end to come.
   */
  history(): unknown[];
  /** Starts recording from the microphone. Throws ControlError when nothing can record or write it down. */
  startRecording(): void;
  /** Ends the recording and gives what was said. */
  stopRecording(): Promise<string>;
  /** Throws a recording away; nothing happens when none runs. */
  cancelRecording(): void;
}

/** Does what a request of the program asks for and gives back the answer. Throws ControlError when it cannot. */
export async function answerControl(request: Record<string, unknown>, target: ControlTarget): Promise<Record<string, unknown>> {
  switch (request.subtype) {
    case 'interrupt':
      target.interrupt();
      return {};
    case 'set_permission_mode':
      if (typeof request.mode !== 'string') throw new ControlError('set_permission_mode needs a "mode".');
      return { mode: target.setMode(request.mode) };
    case 'set_model':
      if (typeof request.model !== 'string' || !request.model.trim()) throw new ControlError('set_model needs a "model".');
      await target.setModel(request.model.trim());
      return target.status();
    case 'brain_models':
      return target.models();
    case 'set_effort':
      if (typeof request.effort !== 'string') throw new ControlError('set_effort needs an "effort".');
      target.setEffort(request.effort);
      return target.status();
    case 'set_web':
      if (typeof request.enabled !== 'boolean') throw new ControlError('set_web needs "enabled", true or false.');
      target.setWeb(request.enabled);
      return target.status();
    case 'brain_status':
      return target.status();
    case 'brain_history':
      return { messages: target.history() };
    case 'brain_record':
      if (request.action === 'start') {
        target.startRecording();
        return { recording: true };
      }
      if (request.action === 'stop') return { text: await target.stopRecording() };
      if (request.action === 'cancel') {
        target.cancelRecording();
        return { recording: false };
      }
      throw new ControlError('brain_record needs an "action": start, stop or cancel.');
    case 'initialize':
      // Claude Code's SDK starts with it; what brain has is in the "init" line.
      return {};
    default:
      throw new ControlError(`Unknown control request "${String(request.subtype)}".`);
  }
}

/** The answer to a request of the program, as a line of the output stream. */
export function controlResponse(id: string, outcome: { answer: Record<string, unknown> } | { error: string }): Record<string, unknown> {
  const response = 'answer' in outcome ? { subtype: 'success', request_id: id, response: outcome.answer } : { subtype: 'error', request_id: id, error: outcome.error };
  return { type: 'control_response', response };
}

/** What the input stream hands on as it comes, besides the messages. */
export interface StreamHandlers {
  /** The answer to a question of brain. */
  answer(id: string, answer: Record<string, unknown> | undefined): void;
  /** The stream ended, or held a line that cannot be read: nothing more comes, no answer either. */
  ended(): void;
}

/**
 * Reads the input stream as it comes, from the start of the program on: requests and answers of
 * the program are handled at once, also while a message is being answered; messages wait to be
 * taken, one after the other. Requests that come before anyone handles them wait as well.
 */
export class InputStream {
  private queue: InputMessage[] = [];
  private requests: Array<{ id: string; request: Record<string, unknown> }> = [];
  private handle?: (id: string, request: Record<string, unknown>) => void;
  private ended = false;
  private problem?: unknown;
  private wake?: () => void;
  /** The program closed the stream: it has gone. */
  private closed = false;
  private closeListeners: Array<() => void> = [];

  constructor(
    input: NodeJS.ReadableStream,
    private readonly handlers: StreamHandlers,
  ) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => this.take(line));
    lines.on('close', () => {
      this.closed = true;
      this.stop();
      for (const listener of this.closeListeners.splice(0)) listener();
    });
  }

  /** From now on requests go to `handle`; those that came before go first. */
  handleRequests(handle: (id: string, request: Record<string, unknown>) => void): void {
    this.handle = handle;
    for (const { id, request } of this.requests.splice(0)) handle(id, request);
  }

  private take(line: string): void {
    if (this.ended) return;
    let read: StreamLine | undefined;
    try {
      read = readStreamLine(line);
    } catch (err) {
      this.problem = err;
      return this.stop();
    }
    if (read?.kind === 'request') {
      if (this.handle) this.handle(read.id, read.request);
      else this.requests.push({ id: read.id, request: read.request });
    } else if (read?.kind === 'response') this.handlers.answer(read.id, read.answer);
    else if (read) {
      this.queue.push(read.message);
      this.wake?.();
    }
  }

  private stop(): void {
    if (this.ended) return;
    this.ended = true;
    this.wake?.();
    this.handlers.ended();
  }

  /**
   * Calls `listener` once the program closed the stream, now when it has already. A line that
   * cannot be read ends the stream too, but the program is still there to be told so.
   */
  whenClosed(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  /** The next message; undefined at the end of the stream. Throws when the stream held a line that cannot be read. */
  async next(): Promise<InputMessage | undefined> {
    while (!this.queue.length && !this.ended) await new Promise<void>((resolve) => (this.wake = resolve));
    const message = this.queue.shift();
    if (message) return message;
    if (this.problem) throw this.problem;
    return undefined;
  }
}

/**
 * Starts reading a stream of messages (`--input-format stream-json`). With `remoteQuestions`
 * the questions of the session go to the program at the other end from now on, those while the
 * session is set up included.
 */
export function openInputStream(app: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream }, term: Terminal, remoteQuestions: boolean): InputStream {
  const remote = remoteQuestions ? new RemoteControl((line) => void app.stdout.write(`${JSON.stringify(line)}\n`)) : undefined;
  term.remote = remote;
  return new InputStream(app.stdin, {
    answer: (id, answer) => remote?.answered(id, answer),
    // The questions that wait would wait for ever: they count as not answered.
    ended: () => void remote?.cancel(),
  });
}
