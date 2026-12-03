import type { ModelMessage } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeadlessOutput, InputStreamError, readInputLine, toBlocks, type ResultInfo } from '../src/headless.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A HeadlessOutput that collects what it writes, one parsed object per line. */
function collecting(format: 'text' | 'json' | 'stream-json', partial = false) {
  const lines: unknown[] = [];
  const output = new HeadlessOutput(format, { partial, write: (line) => void lines.push(JSON.parse(line)) });
  return { output, lines };
}

const usage = { requests: 1, input: 10, cached: 4, cacheWrite: 0, output: 5 };

describe('toBlocks', () => {
  it('takes the context brain added off a message of the user, but not off an answer', () => {
    const context = '<context>\nthe date\n</context>\n\n';
    expect(toBlocks({ role: 'user', content: `${context}hello` })).toEqual([{ type: 'text', text: 'hello' }]);
    expect(toBlocks({ role: 'assistant', content: `${context}hello` })).toEqual([{ type: 'text', text: `${context}hello` }]);
    expect(toBlocks({ role: 'user', content: [{ type: 'text', text: `${context}hi` }] })).toEqual([{ type: 'text', text: 'hi' }]);
    expect(toBlocks({ role: 'assistant', content: [{ type: 'text', text: `${context}hi` }] })).toEqual([{ type: 'text', text: `${context}hi` }]);
  });

  it('writes thinking, tool calls and pictures the way Claude Code does', () => {
    const message: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hmm' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'grep', input: { pattern: 'x' } },
        { type: 'file', data: 'AAAA', mediaType: 'image/jpeg' },
      ],
    };
    expect(toBlocks(message)).toEqual([
      { type: 'thinking', thinking: 'hmm' },
      { type: 'tool_use', id: 'c1', name: 'grep', input: { pattern: 'x' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg' } },
    ]);
    expect(toBlocks({ role: 'user', content: [{ type: 'image', image: 'AAAA' }] })).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png' } }]);
  });

  it('writes tool results as text, with errors marked', () => {
    const message: ModelMessage = {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'a', toolName: 't', output: { type: 'text', value: 'plain' } },
        { type: 'tool-result', toolCallId: 'b', toolName: 't', output: { type: 'json', value: { n: 1 } } },
        { type: 'tool-result', toolCallId: 'c', toolName: 't', output: { type: 'error-text', value: 'broke' } },
        { type: 'tool-result', toolCallId: 'd', toolName: 't', output: { type: 'error-json', value: null } },
        { type: 'tool-result', toolCallId: 'e', toolName: 't', output: { type: 'execution-denied', reason: 'no' } },
      ],
    };
    expect(toBlocks(message)).toEqual([
      { type: 'tool_result', tool_use_id: 'a', content: 'plain', is_error: false },
      { type: 'tool_result', tool_use_id: 'b', content: '{"n":1}', is_error: false },
      { type: 'tool_result', tool_use_id: 'c', content: 'broke', is_error: true },
      { type: 'tool_result', tool_use_id: 'd', content: '{"type":"error-json","value":null}', is_error: true },
      { type: 'tool_result', tool_use_id: 'e', content: '{"type":"execution-denied","reason":"no"}', is_error: false },
    ]);
  });

  it('leaves out kinds of parts that Claude Code does not write', () => {
    const message: ModelMessage = { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: 'x', approved: true }] };
    expect(toBlocks(message)).toEqual([]);
  });
});

describe('HeadlessOutput', () => {
  it('writes the start of a stream only for stream-json', () => {
    const info = {
      sessionId: 's1',
      cwd: '/work',
      model: 'm',
      tools: ['grep'],
      mcpServers: [{ name: 'gh', status: 'connected' }],
      permissionMode: 'default',
      slashCommands: ['/help'],
      agents: ['explore'],
      skills: ['deploy'],
      plugins: [{ name: 'p', path: '/p' }],
      outputStyle: 'default',
      version: '1.2.3',
    };
    const stream = collecting('stream-json');
    stream.output.init(info);
    expect(stream.lines).toEqual([
      {
        type: 'system',
        subtype: 'init',
        session_id: 's1',
        cwd: '/work',
        model: 'm',
        tools: ['grep'],
        mcp_servers: [{ name: 'gh', status: 'connected' }],
        permissionMode: 'default',
        slash_commands: ['/help'],
        agents: ['explore'],
        skills: ['deploy'],
        plugins: [{ name: 'p', path: '/p' }],
        output_style: 'default',
        apiKeySource: 'none',
        brain_version: '1.2.3',
      },
    ]);
    const json = collecting('json');
    json.output.init(info);
    expect(json.lines).toEqual([]);
  });

  it('writes messages and compaction as they happen, and parts of answers only when asked to', () => {
    const quiet = collecting('stream-json');
    quiet.output.event({ type: 'partial', kind: 'text', text: 'Hel' }, 's');
    expect(quiet.lines).toEqual([]);

    const { output, lines } = collecting('stream-json', true);
    output.event({ type: 'partial', kind: 'text', text: 'Hel' }, 's');
    output.event({ type: 'partial', kind: 'reasoning', text: 'think' }, 's');
    output.event({ type: 'compact', trigger: 'auto' }, 's');
    output.event({ type: 'assistant', message: { role: 'assistant', content: 'Hello' } }, 's');
    output.event({ type: 'user', message: { role: 'user', content: 'Hi' }, parentToolUseId: 'call-1' }, 's');
    expect(lines).toEqual([
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } }, session_id: 's', parent_tool_use_id: null },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'think' } }, session_id: 's', parent_tool_use_id: null },
      { type: 'system', subtype: 'compact_boundary', session_id: 's', compact_metadata: { trigger: 'auto' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }, session_id: 's', parent_tool_use_id: null },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Hi' }] }, session_id: 's', parent_tool_use_id: 'call-1' },
    ]);
  });

  it('writes no events for the other formats', () => {
    const { output, lines } = collecting('json', true);
    output.event({ type: 'assistant', message: { role: 'assistant', content: 'Hello' } }, 's');
    expect(lines).toEqual([]);
  });

  it('collects what was refused, with the call where it is known', () => {
    const { output } = collecting('json');
    output.denied({ kind: 'shell', subject: 'rm -rf /' }, 'denied by a rule');
    output.denied({ kind: 'edit' }, 'plan mode');
    output.denied({ kind: 'web', subject: 'x.org' }, 'the user said no', { tool: 'web_fetch', toolUseId: 'c9', input: { url: 'https://x.org' } });
    expect(output.denials).toEqual([
      { tool_name: 'shell', tool_use_id: undefined, tool_input: { subject: 'rm -rf /' }, reason: 'denied by a rule' },
      { tool_name: 'edit', tool_use_id: undefined, tool_input: {}, reason: 'plan mode' },
      { tool_name: 'web_fetch', tool_use_id: 'c9', tool_input: { url: 'https://x.org' }, reason: 'the user said no' },
    ]);
  });

  it('writes the result, with structured output and errors only when there are any', () => {
    vi.useFakeTimers({ now: 10_000 });
    const info: ResultInfo = { sessionId: 's', ok: false, subtype: 'error_max_turns', interrupted: false, result: 'stopped', started: 7_500, turns: 3, usage, cost: 0.25, structured: { a: 1 }, errors: ['too many steps'] };
    const { output, lines } = collecting('json');
    output.denied({ kind: 'edit' }, 'no');
    output.result(info);
    // Tokens written to the cache are reported as Claude Code reports them.
    output.result({ ...info, ok: true, subtype: 'success', interrupted: true, structured: undefined, errors: [], usage: { ...usage, cached: 0, cacheWrite: 3 } });
    expect(lines).toEqual([
      {
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        interrupted: false,
        duration_ms: 2500,
        duration_api_ms: 2500,
        num_turns: 3,
        result: 'stopped',
        session_id: 's',
        total_cost_usd: 0.25,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 },
        permission_denials: [{ tool_name: 'edit', tool_input: {}, reason: 'no' }],
        structured_output: { a: 1 },
        errors: ['too many steps'],
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        interrupted: true,
        duration_ms: 2500,
        duration_api_ms: 2500,
        num_turns: 3,
        result: 'stopped',
        session_id: 's',
        total_cost_usd: 0.25,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 3 },
        permission_denials: [{ tool_name: 'edit', tool_input: {}, reason: 'no' }],
      },
    ]);
  });

  it('writes no result for text: the answer was printed already', () => {
    const { output, lines } = collecting('text');
    output.result({ sessionId: 's', ok: true, subtype: 'success', interrupted: false, result: 'done', started: 0, turns: 1, usage, cost: 0 });
    expect(lines).toEqual([]);
  });

  it('writes to stdout when no writer is given', () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => (written.push(String(chunk)), true));
    new HeadlessOutput('stream-json').event({ type: 'compact', trigger: 'manual' }, 's');
    expect(written).toEqual([`${JSON.stringify({ type: 'system', subtype: 'compact_boundary', session_id: 's', compact_metadata: { trigger: 'manual' } })}\n`]);
  });
});

describe('readInputLine', () => {
  it('skips empty lines and takes plain lines as messages', () => {
    expect(readInputLine(' \t ')).toBeUndefined();
    expect(readInputLine('  just text  ')).toEqual({ text: 'just text', images: [] });
  });

  it('reads user messages and skips other kinds of lines', () => {
    expect(readInputLine('{"type":"user","message":{"role":"user","content":"hi"}}')).toEqual({ text: 'hi', images: [] });
    expect(readInputLine('{"message":{"content":"no type"}}')).toEqual({ text: 'no type', images: [] });
    expect(readInputLine('{"type":"control_request"}')).toBeUndefined();
    expect(readInputLine('{"type":"user"}')).toBeUndefined();
    expect(readInputLine('{"type":"user","message":"text"}')).toBeUndefined();
    expect(readInputLine('{"type":"user","message":{"content":7}}')).toBeUndefined();
  });

  it('reads the texts and the base64 images of a list of blocks, and skips what it cannot use', () => {
    const line = JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'text', text: 'look' },
          null,
          'loose text',
          { type: 'text', text: 5 },
          { type: 'image', source: { type: 'base64', data: 'R0lG', media_type: 'image/gif' } },
          { type: 'image', source: { type: 'base64', data: 'iVBO' } },
          { type: 'image', source: { type: 'base64', data: '' } },
          { type: 'image', source: { type: 'url', url: 'https://x/y.png' } },
          { type: 'image' },
          { type: 'text', text: 'here' },
        ],
      },
    });
    expect(readInputLine(line)).toEqual({
      text: 'look\nhere',
      images: [
        { data: 'R0lG', mediaType: 'image/gif' },
        { data: 'iVBO', mediaType: 'image/png' },
      ],
    });
  });

  it('stops at a line that looks like JSON but is not', () => {
    expect(() => readInputLine('{oops')).toThrow(InputStreamError);
    expect(() => readInputLine('{oops')).toThrow('The input stream has a line that is not JSON: {oops');
  });
});
