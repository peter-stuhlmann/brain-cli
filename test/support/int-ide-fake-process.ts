import { EventEmitter } from 'node:events';
import type { SpawnOptions } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { encodeMessage, MessageReader, type WireMessage } from '../../src/lsp-framing.js';
import type { ServerProcess, Spawn } from '../../src/lsp-process.js';

/**
 * A language server that lives in the test process: a stand-in for a child process whose
 * pipes are in-memory streams, and a server on the other end of them that a test scripts
 * message by message. Everything brain does with it runs in the test process, so it counts
 * for coverage, and nothing depends on how fast a real process starts.
 */

/** A process as the system would report it, but ended by the test. */
export class FakeProcess extends EventEmitter implements ServerProcess {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** The signals `kill` was called with, in order. */
  readonly kills: Array<NodeJS.Signals | undefined> = [];

  /** `pid` null makes a process that never started, which has no id. */
  constructor(pid: number | null = 4242) {
    super();
    this.pid = pid ?? undefined;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    this.end(null, signal ?? 'SIGTERM');
    return true;
  }

  /** The process ends: first `exit`, then `close` once its pipes are shut, as Node reports it. */
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('close', code, signal));
  }
}

/** What a scripted server does with one message from brain. */
export type Handler = (message: WireMessage, server: FakeServer) => void;

/** The server end of the pipes of a FakeProcess. */
export class FakeServer {
  /** Every message brain sent, in order. */
  readonly received: WireMessage[] = [];
  private readonly reader = new MessageReader();

  constructor(
    readonly process: FakeProcess,
    private readonly handler: Handler,
  ) {
    process.stdin.on('data', (chunk: Buffer) => {
      for (const message of this.reader.push(chunk)) {
        this.received.push(message);
        this.handler(message, this);
      }
    });
  }

  /** Writes messages to brain, all in one chunk. */
  send(...messages: WireMessage[]): void {
    this.process.stdout.write(Buffer.concat(messages.map(encodeMessage)));
  }

  reply(to: WireMessage, result: unknown): void {
    this.send({ jsonrpc: '2.0', id: to.id, result });
  }

  /** The messages brain sent with this method. */
  sent(method: string): WireMessage[] {
    return this.received.filter((message) => message.method === method);
  }
}

/**
 * A handler that starts and stops as a server should, and leaves everything else to
 * `more`. `capabilities` is the answer to `initialize`.
 */
export function standardHandler(more: Handler = () => undefined, capabilities: unknown = { textDocumentSync: 1 }): Handler {
  return (message, server) => {
    if (message.method === 'initialize') return server.reply(message, { capabilities });
    if (message.method === 'shutdown') return server.reply(message, null);
    if (message.method === 'exit') return server.process.end(0);
    more(message, server);
  };
}

export interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
}

/** A `spawn` that starts fake processes: `start` makes the one for each call, and every call is written down. */
export function fakeSpawn(start: (call: SpawnCall) => ServerProcess): { spawn: Spawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawn: (command, args, options) => {
      const call = { command, args, options };
      calls.push(call);
      return start(call);
    },
  };
}

/** Waits until `condition` holds, checking every few milliseconds, but no longer than `ms`. */
export async function until(condition: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise<void>((done) => setTimeout(done, 5));
  }
}
