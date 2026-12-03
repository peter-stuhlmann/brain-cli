import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ImageData } from './protocol.js';
import { isRecord } from './values.js';

/**
 * brain running for the chat window: a process that reads user messages and answers to its
 * questions as JSON lines on stdin, and writes what happens as JSON lines on stdout.
 */

/** How brain is started for the window: messages and its questions go over JSON lines. */
export const CHAT_FLAGS = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--remote-questions'];

/** At most this much of what brain wrote on stderr is kept, to show when it ends with an error. */
const STDERR_KEPT = 4000;

/** A session id as brain makes them, "20261128-135202-4vr6": a word first, so that it is never taken for an option, and nothing else a shell reads. */
const SESSION_ID = /^\w[\w.-]*$/;

/** Whether `id` may go on brain's command line as the conversation to go on with. */
export const isSessionId = (id: unknown): id is string => typeof id === 'string' && SESSION_ID.test(id);

/** The process, as far as the session needs it. */
export interface BrainProcess {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  /** "close" comes once the process has ended and all it wrote is read. */
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** Ends brain and what it started. */
  kill(): void;
}

/** Starts brain; replaced in tests. */
export type StartBrain = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => BrainProcess;

/** brain started through the shell. */
class ShellProcess implements BrainProcess {
  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly platform: NodeJS.Platform,
  ) {}

  get stdin(): NodeJS.WritableStream {
    return this.child.stdin;
  }

  get stdout(): NodeJS.ReadableStream {
    return this.child.stdout;
  }

  get stderr(): NodeJS.ReadableStream {
    return this.child.stderr;
  }

  on(event: 'close' | 'error', listener: ((code: number | null) => void) | ((error: Error) => void)): this {
    this.child.on(event, listener);
    return this;
  }

  /**
   * The end of the shell is not the end of brain under it, nor of what brain started: the whole
   * tree is ended, with taskkill on Windows, and elsewhere as the process group brain was started in.
   */
  kill(): void {
    const pid = this.child.pid;
    // A shell that could not be started has nothing to end.
    if (pid === undefined) return;
    if (this.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // The group has ended already.
    }
  }
}

/**
 * Starts brain through the shell, as the terminal would: the command is the user's setting,
 * which may name a program with arguments, and on Windows `brain` is a .cmd file that only
 * a shell runs. The flags are fixed words, and `ChatSession` lets only a session id through
 * (`isSessionId`): word characters, dots and dashes, starting with a word character.
 * Outside Windows it runs in a process group of its own, which `kill` ends as a whole.
 */
export function startBrain(command: string, args: string[], { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }, platform = process.platform): BrainProcess {
  return new ShellProcess(spawn([command, ...args].join(' '), { cwd, env, shell: true, windowsHide: true, detached: platform !== 'win32' }), platform);
}

/** What the session tells the window. */
export interface ChatEvents {
  line(line: Record<string, unknown>): void;
  exited(code: number | null, problem: string): void;
}

export class ChatSession {
  private process: BrainProcess | undefined;
  private stderr = '';
  private count = 0;
  /** The requests of the window that wait for brain's answer, by id. */
  private readonly waiting = new Map<string, (response: Record<string, unknown> | undefined) => void>();

  constructor(
    private readonly start: StartBrain,
    private readonly events: ChatEvents,
  ) {}

  get running(): boolean {
    return this.process !== undefined;
  }

  /**
   * Starts brain for a new conversation, or for the earlier one `resume` names. A brain that runs
   * is ended first. An id that is no session id of brain starts a new conversation: it never
   * reaches the command line.
   */
  open(command: string, cwd: string, env: NodeJS.ProcessEnv, resume?: string): void {
    this.close();
    const child = this.start(command, [...CHAT_FLAGS, ...(isSessionId(resume) ? ['--resume', resume] : [])], { cwd, env });
    this.process = child;
    this.stderr = '';
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (text) => {
      if (child === this.process) this.read(text);
    });
    child.stderr.on('data', (chunk: unknown) => {
      if (child === this.process) this.stderr = (this.stderr + String(chunk)).slice(-STDERR_KEPT);
    });
    const ended = (code: number | null) => {
      if (child !== this.process) return;
      this.process = undefined;
      this.dropWaiting();
      this.events.exited(code, this.stderr.trim());
    };
    child.on('close', ended);
    // brain may end before it read what it was sent: the pipe breaks then, which the end says already.
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => {
      if (child === this.process) this.stderr += error.message;
      ended(null);
    });
  }

  /** Ends brain, without telling the window: it asked for it. */
  close(): void {
    const child = this.process;
    this.process = undefined;
    this.dropWaiting();
    // The end of its input stops brain as well, should the process outlive the kill.
    child?.stdin.end();
    child?.kill();
  }

  private dropWaiting(): void {
    for (const resolve of this.waiting.values()) resolve(undefined);
    this.waiting.clear();
  }

  private read(text: string): void {
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      return; // not a line of the stream
    }
    if (!isRecord(line)) return;
    // The answer to a request of the window goes to it; everything else, answers nobody waits for included, to the page.
    const response = line.type === 'control_response' && isRecord(line.response) ? line.response : {};
    const id = typeof response.request_id === 'string' ? response.request_id : '';
    const resolve = this.waiting.get(id);
    if (!resolve) return this.events.line(line);
    this.waiting.delete(id);
    resolve(response);
  }

  private write(line: Record<string, unknown>): boolean {
    if (!this.process) return false;
    this.process.stdin.write(`${JSON.stringify(line)}\n`);
    return true;
  }

  /** Sends a message of the user; false when brain does not run. */
  send(text: string, images: ImageData[]): boolean {
    const content = [{ type: 'text', text }, ...images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }))];
    return this.write({ type: 'user', message: { role: 'user', content } });
  }

  /** Answers a question of brain. */
  answer(id: string, response: Record<string, unknown>): void {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  }

  /** Asks brain for something; resolves with its answer ({subtype, response} or {subtype, error}), or undefined when brain does not answer. */
  request(subtype: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown> | undefined> {
    return new Promise((resolve) => this.ask(subtype, fields, resolve));
  }

  /**
   * As `request`, but `answered` is called the moment the answer is read, before the lines after
   * it: for what has to match the point in the stream where brain gave it.
   */
  ask(subtype: string, fields: Record<string, unknown>, answered: (response: Record<string, unknown> | undefined) => void): void {
    const id = `vscode-${++this.count}`;
    if (this.write({ type: 'control_request', request_id: id, request: { subtype, ...fields } })) this.waiting.set(id, answered);
    else answered(undefined);
  }
}
