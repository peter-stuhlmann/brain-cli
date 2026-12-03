import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** An error a method of the fake server answers with, as JSON-RPC sends it. */
export class RpcFailure extends Error {
  constructor(
    message: string,
    readonly code = -32000,
  ) {
    super(message);
  }
}

/** Answers one method: its result, or a thrown `RpcFailure`. */
export type Method = (params: Record<string, unknown>) => unknown;

/** A request the fake server received. */
export interface Received {
  method: string;
  params: Record<string, unknown>;
  authorization?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * An MCP server over HTTP (the streamable HTTP transport, answering with plain JSON) that runs in
 * the test process on 127.0.0.1. Each test says what the methods answer; `initialize` answers with
 * `capabilities` and `instructions`. A method in `hanging` never answers.
 */
export class FakeHttpMcp {
  url = '';
  /** What each method answers; by default the server offers nothing. */
  methods: Record<string, Method> = {
    'tools/list': () => ({ tools: [] }),
    'resources/list': () => ({ resources: [] }),
    'resources/templates/list': () => ({ resourceTemplates: [] }),
    'prompts/list': () => ({ prompts: [] }),
  };
  capabilities: Record<string, unknown> = { tools: {}, resources: {}, prompts: {} };
  instructions?: string;
  /** Methods that get no answer at all, to see time limits work. */
  hanging = new Set<string>();
  /** Methods that answer only after so many milliseconds. */
  slow = new Map<string, number>();
  /** Every request with an id, in order. */
  received: Received[] = [];
  /** Set to answer every request with 401, as a server that wants a sign-in does. */
  unauthorized = false;
  private server?: Server;
  private waiting: ServerResponse[] = [];

  async start(): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
  }

  async stop(): Promise<void> {
    for (const response of this.waiting.splice(0)) response.destroy();
    this.server?.closeAllConnections();
    await new Promise((done) => this.server?.close(done));
  }

  /** The methods called, in order. */
  get calls(): string[] {
    return this.received.map((request) => request.method);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (this.unauthorized) return json(401, { error: 'invalid_token' });
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    const message: unknown = JSON.parse(body);
    if (!isRecord(message) || typeof message.method !== 'string') return json(400, { error: 'not JSON-RPC' });
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const params = isRecord(message.params) ? message.params : {};
    const authorization = request.headers.authorization;
    this.received.push({ method: message.method, params, ...(authorization ? { authorization } : {}) });
    if (this.hanging.has(message.method)) {
      this.waiting.push(response);
      return;
    }
    const wait = this.slow.get(message.method) ?? 0;
    await new Promise((done) => setTimeout(done, wait));
    const reply = (result: unknown) => json(200, { jsonrpc: '2.0', id: message.id, result });
    const fail = (code: number, text: string) => json(200, { jsonrpc: '2.0', id: message.id, error: { code, message: text } });
    if (message.method === 'initialize') {
      return reply({ protocolVersion: params.protocolVersion, capabilities: this.capabilities, serverInfo: { name: 'fake', version: '1.0.0' }, ...(this.instructions === undefined ? {} : { instructions: this.instructions }) });
    }
    const method = this.methods[message.method];
    if (!method) return fail(-32601, 'Method not found');
    try {
      reply(await method(params));
    } catch (err) {
      if (err instanceof RpcFailure) fail(err.code, err.message);
      else throw err;
    }
  }
}
