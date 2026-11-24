import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import type { Terminal } from '../src/ui.js';

/** The built CLI. Run `npm run build` first (`npm test` does). */
export const CLI = resolve('dist/cli.js');

/**
 * A command for the shell that runs the model's commands on this system (PowerShell on Windows, sh
 * elsewhere) that runs Node with `script` and then `rest`. PowerShell runs a program whose path is
 * quoted only after `&`; sh has no such operator. `script` must not contain double quotes.
 */
export function nodeCommand(script: string, rest = ''): string {
  const node = JSON.stringify(process.execPath);
  return `${process.platform === 'win32' ? '& ' : ''}${node} -e "${script}"${rest ? ` ${rest}` : ''}`;
}

export interface Scripted {
  text?: string;
  /** One tool call. */
  tool?: { name: string; args: unknown };
  /** Several tool calls in one response. */
  tools?: Array<{ name: string; args: unknown }>;
  /** Answer with this HTTP status instead. */
  status?: number;
  /** The error message sent with `status`. */
  error?: string;
  /** Token counts to report; `cached` is the part of `input` read from the cache. */
  usage?: { input: number; output: number; cached?: number };
  /** Wait this long before answering. */
  delayMs?: number;
  /**
   * Only answer a request this is true for. Without it the entry answers whatever comes next.
   * Needed where requests of the main assistant and of a sub-agent may arrive in any order.
   */
  when?: (body: ChatRequestBody) => boolean;
}

/** A part of a message's content in an OpenAI-compatible request: text, an image or a file. */
export interface ChatContentPart {
  type: string;
  text?: string;
  image_url?: { url: string; detail?: string };
  [key: string]: unknown;
}

/** A tool call the assistant made, as it is sent back to the model. */
export interface ChatToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

/** One message of an OpenAI-compatible chat request. */
export interface ChatMessage {
  role: string;
  content: string | ChatContentPart[] | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  [key: string]: unknown;
}

/** The part of a JSON schema the tests read. */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  items?: JsonSchema;
  [key: string]: unknown;
}

/** A tool offered to the model. */
export interface ChatTool {
  type: string;
  function: { name: string; description?: string; parameters: JsonSchema; [key: string]: unknown };
}

/** The body of an OpenAI-compatible chat completion request, as the fake model receives it. */
export interface ChatRequestBody {
  model: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: ChatTool[];
  [key: string]: unknown;
}

/** The content parts of a message; throws when it has none or its content is plain text. */
export function partsOf(message: ChatMessage | undefined): ChatContentPart[] {
  const content = message?.content;
  if (!Array.isArray(content)) throw new Error(`Expected content parts, got ${JSON.stringify(content)}`);
  return content;
}

/** True for a request made by a sub-agent, false for one of the main assistant. */
export const fromSubAgent = (body: ChatRequestBody): boolean => String(body.messages?.[0]?.content ?? '').includes('You are working as a sub-agent');
export const fromMain = (body: ChatRequestBody): boolean => !fromSubAgent(body);

/** A stand-in for an OpenAI-compatible server that answers from a script, streaming or not. */
export class FakeModel {
  script: Scripted[] = [];
  readonly requests: Array<{ auth?: string; body: ChatRequestBody }> = [];
  baseURL = '';
  private server?: Server;

  async start(): Promise<void> {
    this.script = [];
    this.requests.length = 0;
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', async () => {
        let body: ChatRequestBody;
        try {
          body = JSON.parse(raw) as ChatRequestBody;
        } catch {
          res.writeHead(400).end('not JSON');
          return;
        }
        this.requests.push({ auth: req.headers.authorization, body });
        const at = this.script.findIndex((entry) => !entry.when || entry.when(body));
        const next = at >= 0 ? this.script.splice(at, 1)[0]! : { text: '(script exhausted)' };
        if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
        if (res.destroyed) return;
        if (next.status) {
          res.writeHead(next.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: next.error ?? 'Incorrect API key provided' } }));
          return;
        }
        const usage = {
          prompt_tokens: next.usage?.input ?? 5,
          completion_tokens: next.usage?.output ?? 7,
          total_tokens: (next.usage?.input ?? 5) + (next.usage?.output ?? 7),
          ...(next.usage?.cached !== undefined ? { prompt_tokens_details: { cached_tokens: next.usage.cached } } : {}),
        };
        const calls = (next.tools ?? (next.tool ? [next.tool] : [])).map((tool, index) => ({
          index,
          id: `call_${this.requests.length}_${index}`,
          type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.args) },
        }));
        const finish = calls.length ? 'tool_calls' : 'stop';

        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-test',
              object: 'chat.completion',
              created: 1,
              model: 'test-model',
              choices: [{ index: 0, message: { role: 'assistant', content: next.text ?? null, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish }],
              usage,
            }),
          );
          return;
        }

        const chunk = (delta: object, finishReason: string | null = null, withUsage = false) =>
          `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finishReason }], ...(withUsage ? { usage } : {}) })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const word of (next.text ?? '').split(/(?<= )/)) if (word) res.write(chunk({ role: 'assistant', content: word }));
        if (calls.length) res.write(chunk({ role: 'assistant', tool_calls: calls }));
        res.write(chunk({}, finish, true));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done));
    this.baseURL = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    await new Promise((done) => this.server?.close(done));
  }

  /** The messages of the latest request. */
  get lastMessages(): ChatMessage[] {
    return this.requests.at(-1)!.body.messages;
  }

  /** The latest tool result the model was sent. */
  get lastToolResult(): string {
    return String(this.lastMessages.filter((m) => m.role === 'tool').at(-1)?.content);
  }

  /** The text of the latest user message, as the model received it. */
  get lastUserMessage(): string {
    return String(this.lastMessages.filter((m) => m.role === 'user').at(-1)?.content);
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in `cwd` with its own config folder and without colors. */
export function runBrain(cwd: string, args: string[], stdin?: string, env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        BRAIN_CONFIG_DIR: join(cwd, '.brain-config'),
        NO_COLOR: '1',
        BRAIN_PROFILE: '',
        BRAIN_MODEL: '',
        BRAIN_BASE_URL: '',
        BRAIN_API_KEY: '',
        BRAIN_PROVIDER: '',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', fail);
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}

/**
 * Removes a test folder. On Windows a folder stays locked for a moment after a program
 * that ran in it has ended, so this waits and tries again.
 */
export async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 50) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** A terminal that records what is logged and answers no questions, for running the agent in-process. */
export function silentTerminal(): { term: Terminal; logs: string[]; spinners: string[] } {
  const logs: string[] = [];
  /** What the spinner was asked to say, in order. */
  const spinners: string[] = [];
  const term = {
    interactive: false,
    chat: false,
    startSpinner: (label = 'Thinking') => spinners.push(label),
    stopSpinner() {},
    endLine() {},
    section() {},
    out: (text: string) => logs.push(text),
    userMessage: (text: string) => logs.push(`USER: ${text}`),
    refresh() {},
    thought() {},
    log: (text = '') => logs.push(text),
    error: (text: string) => logs.push(text),
    attention() {},
    flash() {},
    detail() {},
  } as unknown as Terminal;
  return { term, logs, spinners };
}
