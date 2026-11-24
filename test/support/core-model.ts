import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for an OpenAI-compatible server, for running the agent in-process. Like the
 * FakeModel of helpers.ts, it answers from a script, streaming or not; it can also send
 * reasoning, end with another finish reason, leave out the token counts, or fail mid-stream.
 */
export interface Reply {
  text?: string;
  /** Thinking the model shows before its answer. */
  reasoning?: string;
  /** Tool calls in this answer. */
  tools?: Array<{ name: string; args: unknown }>;
  /** Answer with this HTTP status and error message instead. */
  status?: number;
  error?: string;
  /** The finish reason; "tool_calls" or "stop" by default. */
  finish?: string;
  /** Token counts; without them none are reported, and without `output` only those of the input. */
  usage?: { input: number; output?: number };
  /** Wait this long before answering. */
  delayMs?: number;
  /** Wait for this before the end of the answer (the text has been sent by then). */
  holdUntil?: Promise<unknown>;
  /** Break the connection after the text. */
  cut?: boolean;
  /** Send a piece of text that is empty, as some servers do. */
  blank?: boolean;
  /** Only answer a request this is true for. */
  when?: (body: RequestBody) => boolean;
}

export interface RequestBody {
  model: string;
  stream?: boolean;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
  tools?: Array<{ function: { name: string } }>;
  [key: string]: unknown;
}

/** The text of a message as the server received it. */
export const contentText = (content: unknown): string => (typeof content === 'string' ? content : JSON.stringify(content));

export class CoreModel {
  script: Reply[] = [];
  readonly requests: RequestBody[] = [];
  baseURL = '';
  private server?: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', async () => {
        const body = JSON.parse(raw) as RequestBody;
        this.requests.push(body);
        const at = this.script.findIndex((entry) => !entry.when || entry.when(body));
        const next: Reply = at >= 0 ? (this.script.splice(at, 1)[0] ?? {}) : { text: '(script exhausted)' };
        if (next.delayMs) await new Promise((wait) => setTimeout(wait, next.delayMs));
        if (res.destroyed) return;
        if (next.status) {
          res.writeHead(next.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: next.error ?? 'failed' } }));
          return;
        }
        if (req.url?.endsWith('/messages')) return this.answerAsAnthropic(res, next.text ?? '');
        if (req.url?.includes(':streamGenerateContent')) return this.answerAsGoogle(res, next);
        const calls = (next.tools ?? []).map((call, index) => ({ index, id: `call_${this.requests.length}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
        const finish = next.finish ?? (calls.length ? 'tool_calls' : 'stop');
        const usage = next.usage ? { prompt_tokens: next.usage.input, ...(next.usage.output === undefined ? {} : { completion_tokens: next.usage.output, total_tokens: next.usage.input + next.usage.output }) } : undefined;
        if (!body.stream) {
          const message = { role: 'assistant', content: next.text ?? null, ...(calls.length ? { tool_calls: calls } : {}) };
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message, finish_reason: finish }], ...(usage ? { usage } : {}) }));
          return;
        }
        const chunk = (delta: object, finishReason: string | null = null, withUsage = false) =>
          `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finishReason }], ...(withUsage && usage ? { usage } : {}) })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (next.reasoning) res.write(chunk({ role: 'assistant', reasoning_content: next.reasoning }));
        if (next.blank) res.write(chunk({ role: 'assistant', content: '' }));
        for (const word of (next.text ?? '').split(/(?<= )/)) if (word) res.write(chunk({ role: 'assistant', content: word }));
        if (next.cut) {
          res.destroy();
          return;
        }
        if (next.holdUntil) await next.holdUntil;
        if (calls.length) res.write(chunk({ role: 'assistant', tool_calls: calls }));
        res.write(chunk({}, finish, true));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((done) => this.server?.listen(0, '127.0.0.1', done));
    const address = this.server.address() as AddressInfo;
    this.baseURL = `http://127.0.0.1:${address.port}/v1`;
  }

  /** The same answer in the streaming format of the Anthropic API: text only. */
  private answerAsAnthropic(res: import('node:http').ServerResponse, text: string): void {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }));
    res.write(event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
    res.write(event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }));
    res.write(event('content_block_stop', { index: 0 }));
    res.write(event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
    res.end(event('message_stop', {}));
  }

  /**
   * The same answer in the streaming format of the Gemini API: the text with a thought signature
   * as Gemini sends it, the tool calls, and the token counts (only those of the input without `output`).
   */
  private answerAsGoogle(res: import('node:http').ServerResponse, next: Reply): void {
    const parts = [{ text: next.text ?? '', thoughtSignature: 'c2ln' }, ...(next.tools ?? []).map((call) => ({ functionCall: { name: call.name, args: call.args } }))];
    const usage = next.usage ?? { input: 5, output: 1 };
    const usageMetadata = { promptTokenCount: usage.input, ...(usage.output === undefined ? {} : { candidatesTokenCount: usage.output, totalTokenCount: usage.input + usage.output }) };
    const chunk = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }], usageMetadata };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
  }

  async stop(): Promise<void> {
    await new Promise((done) => this.server?.close(done));
  }

  /** The requests of the main assistant, without those of sub-agents and checks. */
  get last(): RequestBody {
    const body = this.requests.at(-1);
    if (!body) throw new Error('no request yet');
    return body;
  }

  /** The tool results the latest request carried, as text. */
  toolResults(body = this.last): string[] {
    return body.messages.filter((message) => message.role === 'tool').map((message) => contentText(message.content));
  }

  /** The user messages of a request, as text. */
  userMessages(body = this.last): string[] {
    return body.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content));
  }
}

/** True for a request of a sub-agent. */
export const bySubAgent = (body: RequestBody): boolean => contentText(body.messages[0]?.content).includes('You are working as a sub-agent');
/** True for a request of the main assistant (not a sub-agent, not a check of a hook, not a summary). */
export const byMain = (body: RequestBody): boolean => {
  const system = contentText(body.messages[0]?.content);
  return !system.includes('You are working as a sub-agent') && !system.includes('You are checking a condition') && !system.includes('You write handover notes');
};
