import type { ModelMessage } from 'ai';
import type { AgentEvent } from './agent.js';
import type { ApprovalRequest, CallScope } from './approval.js';
import { withoutContext } from './context.js';
import type { Usage } from './usage.js';
import { isRecord } from './values.js';

/**
 * What a one-shot run (`-p`) writes to stdout, in the formats of Claude Code:
 *
 *   text         the answer (the default)
 *   json         one object at the end: the answer, the session, the tokens used, what was refused
 *   stream-json  one JSON object per line as things happen: "system" (init), "assistant" and
 *                "user" messages, "stream_event" for parts of answers (with
 *                --include-partial-messages), and "result" at the end
 *
 * The input can be a stream as well (`--input-format stream-json`): one user message per line,
 * `{"type":"user","message":{"role":"user","content":"…"}}`.
 */

export const OUTPUT_FORMATS = ['text', 'json', 'stream-json'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** A content block in the form Claude Code writes it. */
type Block = Record<string, unknown>;

/** One part of a message whose content is a list. */
type MessagePart = Exclude<ModelMessage['content'], string>[number];

/** A message of the conversation in the form Claude Code writes it. */
export function toBlocks(message: ModelMessage): Block[] {
  // What brain put in front of a message of the user about the surroundings is not part of what the user wrote.
  const fromUser = message.role === 'user';
  if (typeof message.content === 'string') return [{ type: 'text', text: fromUser ? withoutContext(message.content) : message.content }];
  const parts: MessagePart[] = message.content;
  return parts.flatMap<Block>((part) => toBlock(part, fromUser) ?? []);
}

/** A conversation as a program that shows it is given it: the messages of the user and the model, in the form Claude Code writes them. */
export function historyOf(messages: readonly ModelMessage[]): Array<{ role: 'assistant' | 'user'; content: Block[] }> {
  return messages.filter((message) => message.role !== 'system').map((message) => ({ role: message.role === 'assistant' ? 'assistant' : 'user', content: toBlocks(message) }));
}

/** One part of a message as a content block. Undefined for kinds of parts that Claude Code does not write. */
function toBlock(part: MessagePart, fromUser: boolean): Block | undefined {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: fromUser ? withoutContext(part.text) : part.text };
    case 'reasoning':
      return { type: 'thinking', thinking: part.text };
    case 'tool-call':
      return { type: 'tool_use', id: part.toolCallId, name: part.toolName, input: part.input };
    case 'tool-result': {
      const { output } = part;
      const value = 'value' in output ? output.value : undefined;
      return { type: 'tool_result', tool_use_id: part.toolCallId, content: typeof value === 'string' ? value : JSON.stringify(value ?? output), is_error: output.type === 'error-text' || output.type === 'error-json' };
    }
    case 'file':
    case 'image':
      return { type: 'image', source: { type: 'base64', media_type: part.mediaType ?? 'image/png' } };
    default:
      return undefined;
  }
}

export interface InitInfo {
  sessionId: string;
  cwd: string;
  model: string;
  tools: string[];
  mcpServers: Array<{ name: string; status: string }>;
  permissionMode: string;
  slashCommands: string[];
  agents: string[];
  skills: string[];
  plugins: Array<{ name: string; path: string }>;
  outputStyle: string;
  version: string;
}

export interface ResultInfo {
  sessionId: string;
  ok: boolean;
  /** Why it did not succeed: the steps ran out, or something failed. */
  subtype: 'success' | 'error_max_turns' | 'error_during_execution';
  /** The work was stopped (Esc, an interrupt of the program, Ctrl+C) rather than failing. */
  interrupted: boolean;
  result: string;
  started: number;
  turns: number;
  usage: Usage;
  /** What the run cost in US dollars, as far as the prices of the models are known. */
  cost: number;
  structured?: unknown;
  errors?: string[];
}

/** Writes what a one-shot run produces in one of the formats. */
export class HeadlessOutput {
  /** What was refused during the run, for the result. */
  readonly denials: Array<{ tool_name: string; tool_use_id?: string; tool_input: unknown; reason: string }> = [];

  constructor(
    readonly format: OutputFormat,
    private options: { partial?: boolean; write?: (line: string) => void } = {},
  ) {}

  private write(object: unknown): void {
    (this.options.write ?? ((line) => process.stdout.write(line)))(`${JSON.stringify(object)}\n`);
  }

  /** The first line of a stream: what the session has. */
  init(info: InitInfo): void {
    if (this.format !== 'stream-json') return;
    this.write({
      type: 'system',
      subtype: 'init',
      session_id: info.sessionId,
      cwd: info.cwd,
      model: info.model,
      tools: info.tools,
      mcp_servers: info.mcpServers,
      permissionMode: info.permissionMode,
      slash_commands: info.slashCommands,
      agents: info.agents,
      skills: info.skills,
      plugins: info.plugins,
      output_style: info.outputStyle,
      apiKeySource: 'none',
      brain_version: info.version,
    });
  }

  /** Something happened in the session. */
  event(event: AgentEvent, sessionId: string): void {
    if (this.format !== 'stream-json') return;
    if (event.type === 'partial') {
      if (!this.options.partial) return;
      const delta = event.kind === 'text' ? { type: 'text_delta', text: event.text } : { type: 'thinking_delta', thinking: event.text };
      this.write({ type: 'stream_event', event: { type: 'content_block_delta', delta }, session_id: sessionId, parent_tool_use_id: null });
      return;
    }
    if (event.type === 'compact') {
      this.write({ type: 'system', subtype: 'compact_boundary', session_id: sessionId, compact_metadata: { trigger: event.trigger } });
      return;
    }
    const role = event.type === 'assistant' ? 'assistant' : 'user';
    this.write({ type: role, message: { role, content: toBlocks(event.message) }, session_id: sessionId, parent_tool_use_id: event.parentToolUseId ?? null });
  }

  /** Something was refused. */
  denied(request: ApprovalRequest, why: string, scope?: CallScope): void {
    this.denials.push({ tool_name: scope?.tool ?? request.kind, tool_use_id: scope?.toolUseId, tool_input: scope?.input ?? (request.subject ? { subject: request.subject } : {}), reason: why });
  }

  /** The end: for "text" the answer was printed already. */
  result(info: ResultInfo): void {
    if (this.format === 'text') return;
    const now = Date.now();
    this.write({
      type: 'result',
      subtype: info.subtype,
      is_error: !info.ok,
      // Beyond Claude Code's fields: a program that shows the result tells a stop from a failure,
      // also for a message that waited behind the one it meant to stop.
      interrupted: info.interrupted,
      duration_ms: now - info.started,
      duration_api_ms: now - info.started,
      num_turns: info.turns,
      result: info.result,
      session_id: info.sessionId,
      // As far as brain knows the prices: 0 for models whose price it does not know (see prices.ts).
      total_cost_usd: info.cost,
      usage: { input_tokens: info.usage.input, output_tokens: info.usage.output, cache_read_input_tokens: info.usage.cached, cache_creation_input_tokens: info.usage.cacheWrite },
      permission_denials: this.denials,
      ...(info.structured !== undefined ? { structured_output: info.structured } : {}),
      ...(info.errors?.length ? { errors: info.errors } : {}),
    });
  }
}

/** A user message read from the input stream. */
export interface InputMessage {
  text: string;
  /** Images as base64 data. */
  images: Array<{ data: string; mediaType: string }>;
}

/** The input stream holds something that cannot be read. */
export class InputStreamError extends Error {}

/**
 * Reads the user messages of an input stream: one JSON object per line. Plain lines of text
 * are taken as messages too. Images in the content are passed on as data.
 */
export function readInputLine(line: string): InputMessage | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith('{')) return { text: trimmed, images: [] };
  return inputMessageOf(parseInputObject(trimmed));
}

/** A line of the input stream that starts with "{", as the object it is; throws InputStreamError when it is no JSON. */
export function parseInputObject(trimmed: string): Record<string, unknown> {
  try {
    // A line that starts with "{" and is JSON is an object.
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new InputStreamError(`The input stream has a line that is not JSON: ${trimmed.slice(0, 80)}`);
  }
}

/** The user message an object of the input stream holds; undefined for a line of another kind. */
export function inputMessageOf(record: Record<string, unknown>): InputMessage | undefined {
  if (record.type && record.type !== 'user') return undefined;
  const content = isRecord(record.message) ? record.message.content : undefined;
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  const images: InputMessage['images'] = [];
  for (const block of content.filter(isRecord)) {
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    const source = isRecord(block.source) ? block.source : {};
    if (block.type === 'image' && source.type === 'base64' && typeof source.data === 'string' && source.data) {
      images.push({ data: source.data, mediaType: typeof source.media_type === 'string' ? source.media_type : 'image/png' });
    }
  }
  return { text: texts.join('\n'), images };
}
