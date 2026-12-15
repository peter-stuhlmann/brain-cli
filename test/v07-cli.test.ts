import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DENIED, DONT_ASK_DENIED, FORBIDDEN, PLAN_DENIED } from '../src/approval.js';
import { CLI, FakeModel, fromMain, fromSubAgent, removeDir, runBrain } from './helpers.js';

/**
 * The features of v0.7 tried on whole runs of the built CLI (dist/cli.js) against a fake
 * OpenAI-compatible server: the headless formats, the flags of Claude Code, and how settings
 * from several places are laid over each other.
 */

const model = new FakeModel();
let workDir: string;
const configDir = () => join(workDir, '.brain-config');
const brain = (args: string[], stdin?: string, env?: Record<string, string>) => runBrain(workDir, args, stdin, env);
const endpoint = () => ['--base-url', model.baseURL, '--model', 'm'];
const toolResults = () => model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const systemOf = (i = 0) => String(model.requests[i]!.body.messages[0]!.content);
const toolNamesOf = (i = 0): string[] => (model.requests[i]!.body.tools ?? []).map((t) => t.function.name);

/** A content block of a message in the output, in the form Claude Code writes it. */
interface OutputBlock {
  type: string;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
  [key: string]: unknown;
}

/**
 * A line of `--output-format json` or `stream-json`. Which fields a line has depends on its `type`
 * (and `subtype`); this lists the ones these tests read.
 */
interface OutputLine {
  type: string;
  subtype?: string;
  session_id: string;
  parent_tool_use_id?: string | null;
  /** The "init" line. */
  cwd?: string;
  tools?: string[];
  agents?: string[];
  output_style?: string;
  /** The "assistant" and "user" lines. */
  message?: { role: string; content: OutputBlock[] };
  /** The "stream_event" lines. */
  event?: { type: string; delta: { type: string; text: string } };
  /** The "result" line. */
  result?: string;
  is_error?: boolean;
  duration_ms?: number;
  num_turns?: number;
  usage?: { input_tokens: number; output_tokens: number; [key: string]: unknown };
  structured_output?: unknown;
  permission_denials?: Array<{ tool_name: string; tool_use_id: string; tool_input: unknown; reason?: string }>;
  errors?: string[];
  [key: string]: unknown;
}

/** The lines of the output; throws when there are none. */
function jsonLines(stdout: string): [OutputLine, ...OutputLine[]] {
  const [first, ...rest] = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as OutputLine);
  if (!first) throw new Error(`No JSON lines in the output: ${JSON.stringify(stdout)}`);
  return [first, ...rest];
}
const textOf = (line: OutputLine): string => (line.message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');

function writeConfig(config: object): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ profiles: {}, ...config }));
}
function writeProject(name: 'settings.json' | 'settings.local.json', settings: object): void {
  mkdirSync(join(workDir, '.brain'), { recursive: true });
  writeFileSync(join(workDir, '.brain', name), JSON.stringify(settings));
}
const sessionFiles = () => (existsSync(join(configDir(), 'sessions')) ? readdirSync(join(configDir(), 'sessions')).filter((name) => name.endsWith('.json')) : []);
const readSession = (id: string) => JSON.parse(readFileSync(join(configDir(), 'sessions', `${id}.json`), 'utf8'));

/** The tiny MCP server of test/features.test.ts. */
const MCP_SERVER = `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const tools = [
  { name: 'add', description: 'Adds two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] }, annotations: { readOnlyHint: true } },
];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test-server', version: '1.0.0' } });
  } else if (message.method === 'tools/list') reply({ tools });
  else if (message.method === 'tools/call') reply({ content: [{ type: 'text', text: String(message.params.arguments.a + message.params.arguments.b) }] });
  else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

/** An MCP server with one tool that answers questions for approval: write_file yes, everything else no. It logs what it was asked. */
const PERMISSION_SERVER = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = process.argv[2];
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const tools = [{ name: 'approve', description: 'Answers questions for approval', inputSchema: { type: 'object' } }];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'perm', version: '1.0.0' } });
  } else if (message.method === 'tools/list') reply({ tools });
  else if (message.method === 'tools/call') {
    const args = message.params.arguments;
    appendFileSync(log, JSON.stringify(args) + '\\n');
    const answer = args.tool_name === 'write_file' ? { behavior: 'allow' } : { behavior: 'deny', message: 'not this one' };
    reply({ content: [{ type: 'text', text: JSON.stringify(answer) }] });
  } else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

let savedConfigDir: string | undefined;
beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-v07-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir();
  await model.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await model.stop();
  await removeDir(workDir);
});

describe('--output-format json', () => {
  it('prints one result object with the answer, the session, the tokens and the turns', async () => {
    model.script = [
      { tool: { name: 'list_dir', args: {} }, usage: { input: 100, output: 10 } },
      { text: 'All done.', usage: { input: 150, output: 20, cached: 40 } },
    ];
    const r = await brain(['-p', 'look around', '--output-format', 'json', ...endpoint()]);
    expect(r.code).toBe(0);
    const lines = jsonLines(r.stdout);
    expect(lines).toHaveLength(1); // the answer itself does not leak into stdout
    const [result] = lines;
    expect(result).toMatchObject({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'All done.',
      num_turns: 2,
      total_cost_usd: 0,
      permission_denials: [],
      usage: { input_tokens: 250, output_tokens: 30, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 },
    });
    expect(result.session_id).toMatch(/^\d{8}-\d{6}-\w+$/);
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
    expect(result.structured_output).toBeUndefined();
    expect(sessionFiles()).toEqual([`${result.session_id}.json`]);
  });

  it('lists what was refused under permission_denials', async () => {
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'Could not write.' }];
    const r = await brain(['-p', 'write it', '--output-format', 'json', ...endpoint()]);
    const [result] = jsonLines(r.stdout);
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
    expect(result.permission_denials).toHaveLength(1);
    expect(result.permission_denials![0]!.reason).toBe(DENIED);
    expect(result.is_error).toBe(false);
  });

  // BUG: src/cli.ts:864 calls headless.denied(request, why) without the tool, so tool_name is the
  // kind of approval ("edit") and tool_input is { subject }, not the tool's name and input as in Claude Code.
  it('names the refused tool and its input in permission_denials, as Claude Code does', async () => {
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'Could not write.' }];
    const r = await brain(['-p', 'write it', '--output-format', 'json', ...endpoint()]);
    const [result] = jsonLines(r.stdout);
    expect(result.permission_denials![0]).toMatchObject({ tool_name: 'write_file', tool_use_id: 'call_1_0', tool_input: { path: 'a.txt', content: 'x' } });
  });

  // BUG: src/cli.ts:1001-1002 report agent.usage and the assistant messages of the whole conversation;
  // after --resume the result counts the tokens and turns of the earlier runs as well, not those of this run.
  it('reports the tokens and turns of this run after --resume', async () => {
    model.script = [{ text: 'first', usage: { input: 100, output: 10 } }];
    const first = jsonLines((await brain(['-p', 'one', '--output-format', 'json', ...endpoint()])).stdout)[0];
    model.script = [{ text: 'second', usage: { input: 30, output: 3 } }];
    const second = jsonLines((await brain(['-p', 'two', '--resume', first.session_id, '--output-format', 'json', ...endpoint()])).stdout)[0];
    expect(second.usage).toMatchObject({ input_tokens: 30, output_tokens: 3 });
    expect(second.num_turns).toBe(1);
  });

  it('reports a failed run with is_error and the subtype error_during_execution', async () => {
    model.script = [{ status: 400, error: 'the request was bad' }];
    const r = await brain(['-p', 'x', '--output-format', 'json', ...endpoint()]);
    expect(r.code).toBe(1);
    const [result] = jsonLines(r.stdout);
    expect(result).toMatchObject({ type: 'result', is_error: true, subtype: 'error_during_execution' });
    expect(r.stderr).toContain('the request was bad');
  });

  it('refuses an unknown output format', async () => {
    const r = await brain(['-p', 'x', '--output-format', 'xml', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unknown output format "xml"');
    expect(model.requests).toHaveLength(0);
  });
});

describe('--output-format stream-json', () => {
  it('needs --verbose, as with Claude Code', async () => {
    const r = await brain(['-p', 'x', '--output-format', 'stream-json', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--output-format stream-json needs --verbose');
    expect(model.requests).toHaveLength(0);
  });

  it('writes system/init, the assistant and user messages with tool blocks, and the result', async () => {
    model.script = [{ tool: { name: 'list_dir', args: {} } }, { text: 'Done here.' }];
    const r = await brain(['-p', 'look', '--output-format', 'stream-json', '--verbose', ...endpoint()]);
    expect(r.code).toBe(0);
    const lines = jsonLines(r.stdout);
    const [init] = lines;
    expect(init).toMatchObject({ type: 'system', subtype: 'init', model: 'm', permissionMode: 'default', mcp_servers: [], output_style: 'default', apiKeySource: 'none' });
    expect(realpathSync.native(init.cwd!).toLowerCase()).toBe(realpathSync.native(workDir).toLowerCase());
    const id = init.session_id;
    expect(lines.every((line) => line.session_id === id)).toBe(true);

    expect(lines.map((line) => line.type)).toEqual(['system', 'assistant', 'user', 'assistant', 'result']);
    const [, call, result, answer, end] = lines;
    expect(call!.message!.content).toContainEqual({ type: 'tool_use', id: 'call_1_0', name: 'list_dir', input: {} });
    expect(call!.parent_tool_use_id).toBeNull();
    expect(result!.message!.role).toBe('user');
    expect(result!.message!.content).toEqual([{ type: 'tool_result', tool_use_id: 'call_1_0', content: '(empty directory)', is_error: false }]);
    expect(textOf(answer!)).toBe('Done here.');
    expect(end).toMatchObject({ type: 'result', subtype: 'success', result: 'Done here.', num_turns: 2 });
    expect(lines.some((line) => line.type === 'stream_event')).toBe(false);
  });

  // BUG: src/cli.ts:925 puts only the MCP tools into the init line ("tools: Object.keys(mcpTools)"),
  // so a session with all the built-in tools announces "tools": [].
  it('names the tools of the session in system/init', async () => {
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', '--output-format', 'stream-json', '--verbose', ...endpoint()]);
    const [init] = jsonLines(r.stdout);
    expect(init.tools).toContain('read_file');
  });

  it('gives the permission mode in force in system/init', async () => {
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    // A run that did not start says why (stderr) instead of failing on a line that is not there.
    const init = async (option: string[]) => {
      const r = await brain(['-p', 'x', '--output-format', 'stream-json', '--verbose', ...option, ...endpoint()]);
      expect(r.code, r.stderr).toBe(0);
      return jsonLines(r.stdout).find((line) => line.type === 'system' && line.subtype === 'init');
    };
    expect((await init(['--permission-mode', 'plan']))?.permissionMode).toBe('plan');
    expect((await init(['--dangerously-skip-permissions']))?.permissionMode).toBe('bypassPermissions');
  });

  it('marks the messages of a sub-agent with the id of the task call that started it', async () => {
    model.script = [
      { tool: { name: 'task', args: { description: 'look', prompt: 'Look around the folder.' } }, when: fromMain },
      { text: 'The sub-agent report.', when: fromSubAgent },
      { text: 'Main is done.', when: fromMain },
    ];
    const r = await brain(['-p', 'delegate', '--output-format', 'stream-json', '--verbose', '--yes', ...endpoint()]);
    expect(r.code).toBe(0);
    const lines = jsonLines(r.stdout);
    const sub = lines.filter((line) => line.parent_tool_use_id === 'call_1_0');
    expect(sub.map((line) => line.type)).toEqual(['user', 'assistant']);
    expect(textOf(sub[0]!)).toContain('Look around the folder.');
    expect(textOf(sub[0]!)).not.toContain('<context>');
    expect(textOf(sub[1]!)).toBe('The sub-agent report.');
    const report = lines.find((line) => line.type === 'user' && line.parent_tool_use_id === null && line.message!.content.some((b) => b.type === 'tool_result'));
    expect(report!.message!.content[0]!.tool_use_id).toBe('call_1_0');
    expect(report!.message!.content[0]!.content).toContain('The sub-agent report.');
    expect(lines.at(-1)).toMatchObject({ type: 'result', result: 'Main is done.' });
  });

  it('streams the answer as stream_event deltas with --include-partial-messages', async () => {
    model.script = [{ text: 'Hello there friend.' }];
    const r = await brain(['-p', 'x', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...endpoint()]);
    const events = jsonLines(r.stdout).filter((line) => line.type === 'stream_event');
    expect(events.length).toBeGreaterThan(1);
    expect(events.every((line) => line.event!.type === 'content_block_delta' && line.event!.delta.type === 'text_delta' && line.parent_tool_use_id === null)).toBe(true);
    expect(events.map((line) => line.event!.delta.text).join('')).toBe('Hello there friend.');
  });
});

describe('--input-format stream-json', () => {
  const user = (content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content } });

  it('answers several user messages in order, in one conversation', async () => {
    model.script = [{ text: 'first answer' }, { text: 'second answer' }, { text: 'third answer' }];
    const input = [user('first question'), JSON.stringify({ type: 'control', what: 'ignored' }), '', user([{ type: 'text', text: 'second' }, { type: 'text', text: 'question' }]), 'third question as plain text'].join('\n');
    const r = await brain(['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...endpoint()], input + '\n');
    expect(r.code).toBe(0);
    expect(model.requests).toHaveLength(3);
    expect(String(model.requests[0]!.body.messages.at(-1)!.content)).toMatch(/first question$/);
    expect(String(model.requests[1]!.body.messages.at(-1)!.content)).toMatch(/second\nquestion$/);
    expect(model.requests[2]!.body.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant', 'user']);
    const lines = jsonLines(r.stdout);
    expect(lines.filter((line) => line.type === 'assistant').map(textOf)).toEqual(['first answer', 'second answer', 'third answer']);
    expect(lines.at(-1)).toMatchObject({ type: 'result', result: 'third answer' });
  });

  it('needs --output-format stream-json', async () => {
    const r = await brain(['--input-format', 'stream-json', ...endpoint()], `${user('x')}\n`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--input-format stream-json needs --output-format stream-json');
  });

  it('stops at a line that is not JSON', async () => {
    model.script = [{ text: 'never' }];
    const r = await brain(['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...endpoint()], '{not json\n');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('The input stream has a line that is not JSON');
    expect(model.requests).toHaveLength(0);
  });

  // BUG: src/cli.ts:953-1005 writes the "result" line only once, after stdin has ended. A client that
  // (like the Claude Agent SDK) waits for the result of one message before it sends the next one never gets it.
  it('writes a result line after each answered message, before stdin ends', async () => {
    model.script = [{ text: 'first answer' }, { text: 'second answer' }];
    const child = spawn(process.execPath, [CLI, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...endpoint()], {
      cwd: workDir,
      env: { ...process.env, BRAIN_CONFIG_DIR: configDir(), NO_COLOR: '1', BRAIN_PROFILE: '', BRAIN_MODEL: '', BRAIN_BASE_URL: '', BRAIN_API_KEY: '', BRAIN_PROVIDER: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    try {
      child.stdin.write(`${user('first question')}\n`);
      const start = Date.now();
      while (!stdout.includes('"type":"result"') && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 50));
      expect(stdout).toContain('"type":"result"');
    } finally {
      child.stdin.end();
      await new Promise((done) => child.on('close', done));
    }
  });
});

describe('--json-schema', () => {
  const schema = JSON.stringify({ type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'] });

  it('asks once more for data of that shape and gives it as structured_output', async () => {
    model.script = [{ text: 'The answer is 42.' }, { text: '{"answer": 42}' }];
    const r = await brain(['-p', 'what is it?', '--output-format', 'json', '--json-schema', schema, ...endpoint()]);
    expect(r.code).toBe(0);
    const [result] = jsonLines(r.stdout);
    expect(result).toMatchObject({ subtype: 'success', result: 'The answer is 42.', structured_output: { answer: 42 } });
    expect(model.requests).toHaveLength(2);
    const asked = model.requests[1]!.body;
    expect(asked.stream).toBeFalsy();
    expect(String(asked.messages.at(-1)!.content)).toContain('fits the schema');
    // The tokens of that request count as well.
    expect(result.usage!.input_tokens).toBe(10);
  });

  it('prints the data as JSON in the text format', async () => {
    model.script = [{ text: 'It is 7.' }, { text: '{"answer": 7}' }];
    const r = await brain(['-p', 'x', '--json-schema', schema, ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('It is 7.');
    expect(r.stdout.trim().endsWith('{\n  "answer": 7\n}')).toBe(true);
  });

  it('reads the schema from a file', async () => {
    writeFileSync(join(workDir, 'schema.json'), schema);
    model.script = [{ text: 'It is 3.' }, { text: '{"answer": 3}' }];
    const r = await brain(['-p', 'x', '--output-format', 'json', '--json-schema', 'schema.json', ...endpoint()]);
    expect(jsonLines(r.stdout)[0].structured_output).toEqual({ answer: 3 });
  });

  it('is an error when the model gives no data of the shape', async () => {
    model.script = [{ text: 'It is 3.' }, { text: 'not json at all' }];
    const r = await brain(['-p', 'x', '--output-format', 'json', '--json-schema', schema, ...endpoint()]);
    expect(r.code).toBe(1);
    const [result] = jsonLines(r.stdout);
    expect(result.is_error).toBe(true);
    expect(result.errors![0]).toContain('The structured output could not be made');
  });
});

describe('--max-turns', () => {
  const looping = () => Array.from({ length: 6 }, (_, i) => ({ tool: { name: 'glob', args: { pattern: `*.x${i}` } } }));

  it('stops after that many model/tool rounds', async () => {
    model.script = looping();
    const r = await brain(['-p', 'x', '--max-turns', '2', ...endpoint()]);
    expect(model.requests).toHaveLength(2);
    expect(r.stderr).toContain('Stopped after 2 steps');
  });

  // BUG: src/agent.ts:2484 ends a turn that ran out of steps with status "ok", so src/cli.ts:998 never
  // reaches its "error_max_turns" branch: the result says "success" and is_error false.
  it('reports running out of turns as error_max_turns', async () => {
    model.script = looping();
    const r = await brain(['-p', 'x', '--max-turns', '2', '--output-format', 'json', ...endpoint()]);
    const [result] = jsonLines(r.stdout);
    expect(result.subtype).toBe('error_max_turns');
  });

  it('must be a positive whole number', async () => {
    for (const value of ['0', '-1', '1.5', 'many']) {
      const r = await brain(['-p', 'x', `--max-turns=${value}`, ...endpoint()]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('--max-turns must be a positive whole number');
    }
  });
});

describe('which tools there are', () => {
  it('--tools "" offers no tools at all', async () => {
    model.script = [{ text: 'plain' }];
    await brain(['-p', 'x', '--tools', '', ...endpoint()]);
    expect(toolNamesOf()).toEqual([]);
    expect(systemOf()).toContain('You have no tools in this session');
  });

  it('--tools "Read,Grep" offers only those, with the names of Claude Code mapped', async () => {
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', '--tools', 'Read,Grep', ...endpoint()]);
    expect(toolNamesOf().sort()).toEqual(['grep', 'read_file']);
    await brain(['-p', 'x', '--tools', 'default', ...endpoint()]);
    expect(toolNamesOf(1)).toEqual(expect.arrayContaining(['read_file', 'shell', 'write_file', 'task']));
  });

  it('--disallowedTools Bash takes the shell tools away', async () => {
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', '--disallowedTools', 'Bash', ...endpoint()]);
    const names = toolNamesOf();
    expect(names).toContain('read_file');
    for (const name of ['shell', 'shell_output', 'shell_stop']) expect(names).not.toContain(name);
  });

  it('--disallowedTools "Bash(git push)" forbids that command, even with --yes', async () => {
    model.script = [{ tool: { name: 'shell', args: { command: 'git push origin main' } } }, { tool: { name: 'shell', args: { command: 'node -e "console.log(41+1)"' } } }, { text: 'ok' }];
    await brain(['-p', 'x', '--yes', '--disallowedTools', 'Bash(git push)', ...endpoint()]);
    expect(toolNamesOf()).toContain('shell');
    const [push, other] = toolResults();
    expect(push).toContain(`${FORBIDDEN} (shell:git push)`);
    expect(other).toContain('42');
  });

  it('--allowedTools "Bash(npm test)" lets exactly that command run without asking', async () => {
    writeFileSync(join(workDir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'node -e "console.log(\'tests ran\')"' } }));
    model.script = [{ tool: { name: 'shell', args: { command: 'npm test' } } }, { tool: { name: 'shell', args: { command: 'node -e "1"' } } }, { text: 'ok' }];
    await brain(['-p', 'x', '--allowedTools', 'Bash(npm test)', ...endpoint()]);
    const [allowed, asked] = toolResults();
    expect(allowed).toContain('tests ran');
    expect(asked).toBe(DENIED);
  });
});

describe('--permission-mode and --dangerously-skip-permissions', () => {
  const writeAndRun = () => [
    { tool: { name: 'write_file', args: { path: 'w.txt', content: 'w' } } },
    { tool: { name: 'shell', args: { command: 'node -e "require(\'fs\').writeFileSync(\'s.txt\', \'s\')"' } } },
    { text: 'ok' },
  ];

  it('plan changes nothing', async () => {
    model.script = writeAndRun();
    await brain(['-p', 'x', '--permission-mode', 'plan', ...endpoint()]);
    expect(toolResults()).toEqual([PLAN_DENIED, PLAN_DENIED]);
    expect(existsSync(join(workDir, 'w.txt'))).toBe(false);
  });

  it('acceptEdits changes files without asking, but still asks for commands', async () => {
    model.script = writeAndRun();
    await brain(['-p', 'x', '--permission-mode', 'acceptEdits', ...endpoint()]);
    expect(readFileSync(join(workDir, 'w.txt'), 'utf8')).toBe('w');
    expect(toolResults()[1]).toBe(DENIED);
    expect(existsSync(join(workDir, 's.txt'))).toBe(false);
  });

  it('dontAsk refuses what would need a question', async () => {
    model.script = writeAndRun();
    await brain(['-p', 'x', '--permission-mode', 'dontAsk', ...endpoint()]);
    expect(toolResults()).toEqual([DONT_ASK_DENIED, DONT_ASK_DENIED]);
  });

  it('bypassPermissions and --dangerously-skip-permissions allow everything', async () => {
    for (const flags of [['--permission-mode', 'bypassPermissions'], ['--dangerously-skip-permissions']]) {
      rmSync(join(workDir, 'w.txt'), { force: true });
      rmSync(join(workDir, 's.txt'), { force: true });
      model.script = writeAndRun();
      await brain(['-p', 'x', ...flags, ...endpoint()]);
      expect(existsSync(join(workDir, 'w.txt'))).toBe(true);
      expect(existsSync(join(workDir, 's.txt'))).toBe(true);
    }
  });

  it('refuses an unknown mode', async () => {
    const r = await brain(['-p', 'x', '--permission-mode', 'yolo', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unknown permission mode "yolo"');
  });
});

describe('instructions on the command line', () => {
  it('--system-prompt replaces the instructions, --system-prompt-file reads them from a file', async () => {
    model.script = [{ text: 'arr' }, { text: 'arr' }];
    await brain(['-p', 'x', '--system-prompt', 'You are a pirate.', ...endpoint()]);
    expect(systemOf().startsWith('You are a pirate.')).toBe(true);
    expect(systemOf()).not.toContain('You are brain');
    writeFileSync(join(workDir, 'sys.txt'), 'You are a robot.');
    await brain(['-p', 'x', '--system-prompt-file', 'sys.txt', ...endpoint()]);
    expect(systemOf(1).startsWith('You are a robot.')).toBe(true);
  });

  it('--append-system-prompt and --append-system-prompt-file add to them', async () => {
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', '--append-system-prompt', 'Always say please.', ...endpoint()]);
    expect(systemOf()).toContain('You are brain');
    expect(systemOf()).toContain('Always say please.');
    writeFileSync(join(workDir, 'more.txt'), 'Never say never.');
    await brain(['-p', 'x', '--append-system-prompt-file', 'more.txt', '--system', 'And be brief.', ...endpoint()]);
    expect(systemOf(1)).toContain('Never say never.');
    expect(systemOf(1)).toContain('And be brief.');
  });

  it('says so when the file cannot be read', async () => {
    const r = await brain(['-p', 'x', '--system-prompt-file', 'missing.txt', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--system-prompt-file cannot be read');
    expect(model.requests).toHaveLength(0);
  });
});

describe('--add-dir', () => {
  it('lets the model read in a further folder without asking', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'brain-v07-out-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'shared text\n');
      model.script = [{ tool: { name: 'read_file', args: { path: join(outside, 'secret.txt') } } }, { text: 'ok' }];
      await brain(['-p', 'x', ...endpoint()]);
      expect(toolResults()[0]).toBe(DENIED);
      model.script = [{ tool: { name: 'read_file', args: { path: join(outside, 'secret.txt') } } }, { text: 'ok' }];
      await brain(['-p', 'x', '--add-dir', outside, ...endpoint()]);
      expect(toolResults()[0]).toBe('1\tshared text');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses something that is not a folder', async () => {
    const r = await brain(['-p', 'x', '--add-dir', 'nope', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('is not a folder');
  });
});

describe('--agent and --agents', () => {
  const agents = JSON.stringify({ reviewer: { description: 'Reviews code', prompt: 'You review code carefully.', initialPrompt: 'Start the review now.' } });

  it('runs the session as the sub-agent and sends its initialPrompt as the first prompt', async () => {
    model.script = [{ text: 'Reviewed.' }];
    const r = await brain(['--agents', agents, '--agent', 'reviewer', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('Reviewed.\n');
    expect(model.lastUserMessage).toMatch(/Start the review now\.$/);
    expect(systemOf()).toContain('In this session you act as "reviewer", as the user defined it:\nYou review code carefully.');
  });

  it('offers the sub-agents of --agents to the model', async () => {
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', '--agents', agents, '--output-format', 'stream-json', '--verbose', ...endpoint()]);
    expect(jsonLines(r.stdout)[0].agents).toContain('reviewer');
  });

  it('refuses an agent that does not exist, and reports bad definitions', async () => {
    const r = await brain(['-p', 'x', '--agent', 'ghost', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('There is no sub-agent "ghost"');
    model.script = [{ text: 'ok' }];
    const bad = await brain(['-p', 'x', '--agents', JSON.stringify({ broken: { description: 'no prompt' } }), ...endpoint()]);
    expect(bad.stderr).toContain('--agents: "broken" needs a "description" and a "prompt".');
  });
});

describe('--mcp-config and --strict-mcp-config', () => {
  it('adds servers for the session; strict leaves out all others', async () => {
    const server = join(workDir, 'mcp-server.mjs');
    writeFileSync(server, MCP_SERVER);
    writeConfig({ mcpServers: { mine: { command: process.execPath, args: [server] } } });
    writeFileSync(join(workDir, 'mcp.json'), JSON.stringify({ mcpServers: { given: { command: process.execPath, args: [server] } } }));
    model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', '--mcp-config', 'mcp.json', ...endpoint()]);
    expect(toolNamesOf()).toEqual(expect.arrayContaining(['mcp__mine__add', 'mcp__given__add']));
    await brain(['-p', 'x', '--mcp-config', 'mcp.json', '--strict-mcp-config', ...endpoint()]);
    expect(toolNamesOf(1)).toContain('mcp__given__add');
    expect(toolNamesOf(1)).not.toContain('mcp__mine__add');
    // JSON text works as well as a file.
    await brain(['-p', 'x', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { inline: { command: process.execPath, args: [server] } } }), ...endpoint()]);
    expect(toolNamesOf(2).filter((name) => name.startsWith('mcp__'))).toEqual(['mcp__inline__add']);
  });

  it('says so when the config cannot be read', async () => {
    const r = await brain(['-p', 'x', '--mcp-config', 'missing.json', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--mcp-config');
  });
});

describe('conversations: --name, --resume, --session-id, --fork-session, --no-session-persistence', () => {
  it('--name names it, and --resume <name> takes it up again', async () => {
    model.script = [{ text: 'I will remember 7.' }];
    await brain(['-p', 'remember 7', '--name', 'lucky-number', ...endpoint()]);
    model.script = [{ text: 'It was 7.' }];
    const r = await brain(['-p', 'which number?', '--resume', 'lucky-number', ...endpoint()]);
    expect(r.stdout).toBe('It was 7.\n');
    expect(model.lastMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(sessionFiles()).toHaveLength(1);
    expect(readSession(sessionFiles()[0]!.slice(0, -5)).name).toBe('lucky-number');
  });

  it('--resume <id> takes up the conversation with that id; an unknown one is refused', async () => {
    model.script = [{ text: 'first' }];
    const first = jsonLines((await brain(['-p', 'one', '--output-format', 'json', ...endpoint()])).stdout)[0];
    model.script = [{ text: 'second' }];
    const second = jsonLines((await brain(['-p', 'two', '--resume', first.session_id, '--output-format', 'json', ...endpoint()])).stdout)[0];
    expect(second.session_id).toBe(first.session_id);
    expect(readSession(first.session_id).messages).toHaveLength(4);
    const unknown = await brain(['-p', 'x', '--resume', 'no-such-conversation', ...endpoint()]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('There is no saved conversation "no-such-conversation"');
  });

  it('--session-id gives the new conversation its id', async () => {
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', '--session-id', 'my-session-0001', '--output-format', 'json', ...endpoint()]);
    expect(jsonLines(r.stdout)[0].session_id).toBe('my-session-0001');
    expect(sessionFiles()).toEqual(['my-session-0001.json']);
    const bad = await brain(['-p', 'x', '--session-id', 'a b/c', ...endpoint()]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('--session-id may hold letters, digits');
  });

  // BUG: src/cli.ts:859-862 takes an id that is already in use, and the new conversation overwrites the
  // saved one. Claude Code refuses an id that is in use; brain should refuse it (or resume it), never lose it.
  it('does not overwrite a saved conversation that has the id given with --session-id', async () => {
    model.script = [{ text: 'first answer' }];
    await brain(['-p', 'the first conversation', '--session-id', 'taken-id-0001', ...endpoint()]);
    model.script = [{ text: 'other answer' }];
    await brain(['-p', 'another conversation', '--session-id', 'taken-id-0001', ...endpoint()]);
    expect(JSON.stringify(readSession('taken-id-0001').messages)).toContain('the first conversation');
  });

  it('--fork-session goes on in a copy; the original stays as it was', async () => {
    model.script = [{ text: 'first' }];
    const original = jsonLines((await brain(['-p', 'one', '--output-format', 'json', ...endpoint()])).stdout)[0].session_id;
    model.script = [{ text: 'forked' }];
    const forked = jsonLines((await brain(['-p', 'two', '--resume', original, '--fork-session', '--output-format', 'json', ...endpoint()])).stdout)[0].session_id;
    expect(forked).not.toBe(original);
    expect(readSession(original).messages).toHaveLength(2);
    expect(readSession(forked).messages).toHaveLength(4);
    expect(readSession(forked).parent).toBe(original);
    expect(model.lastMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  it('--no-session-persistence saves nothing', async () => {
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', '--no-session-persistence', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(sessionFiles()).toEqual([]);
  });
});

describe('--effort and --fallback-model', () => {
  it('--effort asks the provider for that reasoning effort; an unknown one is refused', async () => {
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', '--effort', 'high', ...endpoint()]);
    expect(model.requests[0]!.body.reasoning_effort).toBe('high');
    await brain(['-p', 'x', '--effort', 'auto', ...endpoint()]);
    expect(model.requests[1]!.body.reasoning_effort).toBeUndefined();
    const bad = await brain(['-p', 'x', '--effort', 'enormous', ...endpoint()]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('Unknown effort "enormous"');
  });

  it('--fallback-model takes over when the model is not there', async () => {
    model.script = [{ status: 404, error: 'The model `m` does not exist' }, { text: 'from the fallback' }];
    const r = await brain(['-p', 'x', '--fallback-model', 'backup', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('from the fallback\n');
    expect(model.requests.map((request) => request.body.model)).toEqual(['m', 'backup']);
    expect(r.stderr).toContain('Switching to backup');
  });
});

describe('--bare, --safe-mode and --disable-slash-commands', () => {
  it('--bare leaves out instruction files, hooks and the MCP servers of the config', async () => {
    const server = join(workDir, 'mcp-server.mjs');
    writeFileSync(server, MCP_SERVER);
    writeFileSync(join(workDir, 'AGENTS.md'), 'Use tabs.');
    writeConfig({ hooks: { UserPromptSubmit: [{ command: 'echo hook-said-this' }] }, mcpServers: { mine: { command: process.execPath, args: [server] } } });
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf()).toContain('Use tabs.');
    expect(model.lastUserMessage).toContain('hook-said-this');
    expect(toolNamesOf()).toContain('mcp__mine__add');
    writeFileSync(join(workDir, 'given.json'), JSON.stringify({ mcpServers: { given: { command: process.execPath, args: [server] } } }));
    await brain(['-p', 'x', '--bare', '--mcp-config', 'given.json', ...endpoint()]);
    expect(model.lastUserMessage).not.toContain('hook-said-this');
    expect(toolNamesOf(1)).not.toContain('mcp__mine__add');
    expect(toolNamesOf(1)).toContain('mcp__given__add');
  });

  // BUG: src/cli.ts:717 leaves `standing` undefined with --bare, and src/agent.ts:878 then returns
  // undefined, so buildSystemPrompt (src/agent.ts:385) falls back to readInstructionFiles(cwd): the
  // AGENTS.md / CLAUDE.md of the folder are still sent, against the help text of --bare.
  it('--bare leaves out the instruction files of the folder', async () => {
    writeFileSync(join(workDir, 'AGENTS.md'), 'Use tabs.');
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', '--bare', ...endpoint()]);
    expect(systemOf()).not.toContain('Use tabs.');
  });

  it('--safe-mode ignores the settings of the project', async () => {
    writeProject('settings.json', { language: 'French' });
    writeFileSync(join(workDir, 'AGENTS.md'), 'Use tabs.');
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf()).toContain('Answer in French');
    await brain(['-p', 'x', '--safe-mode', ...endpoint()]);
    expect(systemOf(1)).not.toContain('Answer in French');
    expect(systemOf(1)).toContain('Use tabs.');
  });

  it('--disable-slash-commands sends "/name" as it is, without skills', async () => {
    mkdirSync(join(workDir, '.brain', 'skills', 'greet'), { recursive: true });
    writeFileSync(join(workDir, '.brain', 'skills', 'greet', 'SKILL.md'), '---\nname: greet\ndescription: Greets the user\n---\nSay hello warmly to the user.\n');
    model.script = [{ text: 'hi' }, { text: 'hi' }];
    await brain(['-p', '/greet', ...endpoint()]);
    expect(JSON.stringify(model.requests[0]!.body.messages)).toContain('Say hello warmly to the user.');
    await brain(['-p', '/greet', '--disable-slash-commands', ...endpoint()]);
    expect(model.lastUserMessage).toMatch(/\/greet$/);
    expect(JSON.stringify(model.requests[1]!.body)).not.toContain('Say hello warmly');
  });
});

describe('--debug and --debug-file', () => {
  it('writes the log of the chosen categories to the file', async () => {
    writeConfig({ hooks: { UserPromptSubmit: [{ command: 'echo hooked' }] } });
    const file = join(workDir, 'logs', 'debug.txt');
    model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    const r = await brain(['-p', 'x', '--debug', 'hooks', '--debug-file', file, ...endpoint()]);
    expect(r.code).toBe(0);
    const log = readFileSync(file, 'utf8');
    expect(log).toMatch(/^\[\d{4}-\d\d-\d\dT[^\]]+\] \[hooks\] UserPromptSubmit: echo hooked$/m);
    expect(log).not.toContain('[settings]');
    expect(r.stderr).not.toContain('[hooks]');

    // Without categories everything is logged; "!" leaves one out.
    rmSync(file);
    await brain(['-p', 'x', '--debug-file', file, ...endpoint()]);
    expect(readFileSync(file, 'utf8')).toContain('[settings] from ');
    rmSync(file);
    await brain(['-p', 'x', '--debug', '!hooks', '--debug-file', file, ...endpoint()]);
    expect(readFileSync(file, 'utf8')).not.toContain('[hooks]');
    expect(readFileSync(file, 'utf8')).toContain('[settings]');
  });

  it('writes to stderr without a file', async () => {
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', '--debug', 'settings', ...endpoint()]);
    expect(r.stderr).toMatch(/\[settings\] from .*config\.json/);
  });
});

describe('--init, --init-only and --maintenance', () => {
  it('--init-only runs the Setup hooks and exits without asking the model', async () => {
    writeConfig({ hooks: { Setup: [{ matcher: 'init', command: 'echo setup-ran' }, { matcher: 'maintenance', command: 'echo maintenance-ran' }] } });
    const r = await brain(['--init-only', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('setup-ran');
    expect(model.requests).toHaveLength(0);
    const maintenance = await brain(['--init-only', '--maintenance', ...endpoint()]);
    expect(maintenance.stdout.trim()).toBe('maintenance-ran');
  });

  it('--init gives the output of the Setup hooks to the model', async () => {
    writeConfig({ hooks: { Setup: [{ command: 'echo setup-ran' }] } });
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', '--init', ...endpoint()]);
    expect(model.lastUserMessage).toContain("Output of the user's hook for setting up the project:\nsetup-ran");
  });
});

describe('--permission-prompt-tool', () => {
  it('lets an MCP tool answer the questions for approval', async () => {
    const server = join(workDir, 'perm-server.mjs');
    const log = join(workDir, 'perm-log.txt');
    writeFileSync(server, PERMISSION_SERVER);
    writeFileSync(join(workDir, 'mcp.json'), JSON.stringify({ mcpServers: { perm: { command: process.execPath, args: [server, log] } } }));
    model.script = [
      { tool: { name: 'write_file', args: { path: 'ok.txt', content: 'allowed' } } },
      { tool: { name: 'shell', args: { command: 'node -e "require(\'fs\').writeFileSync(\'no.txt\', \'x\')"' } } },
      { text: 'done' },
    ];
    const r = await brain(['-p', 'x', '--mcp-config', 'mcp.json', '--permission-prompt-tool', 'mcp__perm__approve', '--output-format', 'json', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(workDir, 'ok.txt'), 'utf8')).toBe('allowed');
    expect(existsSync(join(workDir, 'no.txt'))).toBe(false);
    expect(toolResults()[1]).toBe('This was denied: not this one Do not retry it; continue differently.');
    const asked = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(asked[0]).toMatchObject({ tool_name: 'write_file', input: { path: 'ok.txt', content: 'allowed' } });
    expect(asked[1]).toMatchObject({ tool_name: 'shell' });
    expect(jsonLines(r.stdout)[0].permission_denials).toHaveLength(1);
  });

  it('refuses a tool that is not there', async () => {
    const r = await brain(['-p', 'x', '--permission-prompt-tool', 'mcp__none__approve', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--permission-prompt-tool: there is no MCP tool "mcp__none__approve"');
  });
});

describe('settings laid over each other', () => {
  it('user < project < local < --settings, each replacing the one before', async () => {
    model.script = Array.from({ length: 5 }, () => ({ text: 'ok' }));
    writeConfig({ language: 'German' });
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(0)).toContain('Answer in German');
    writeProject('settings.json', { language: 'French' });
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(1)).toContain('Answer in French');
    writeProject('settings.local.json', { language: 'Italian' });
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(2)).toContain('Answer in Italian');
    await brain(['-p', 'x', '--settings', JSON.stringify({ language: 'Spanish' }), ...endpoint()]);
    expect(systemOf(3)).toContain('Answer in Spanish');
    writeFileSync(join(workDir, 'more-settings.json'), JSON.stringify({ language: 'Dutch' }));
    await brain(['-p', 'x', '--settings', 'more-settings.json', ...endpoint()]);
    expect(systemOf(4)).toContain('Answer in Dutch');
  });

  it('--setting-sources chooses which places count', async () => {
    writeConfig({ language: 'German' });
    writeProject('settings.json', { language: 'French' });
    writeProject('settings.local.json', { language: 'Italian' });
    model.script = Array.from({ length: 3 }, () => ({ text: 'ok' }));
    await brain(['-p', 'x', '--setting-sources', 'user', ...endpoint()]);
    expect(systemOf(0)).toContain('Answer in German');
    await brain(['-p', 'x', '--setting-sources', 'user,project', ...endpoint()]);
    expect(systemOf(1)).toContain('Answer in French');
    await brain(['-p', 'x', '--setting-sources', 'project', '--settings', '{"outputStyle":"concise"}', ...endpoint()]);
    expect(systemOf(2)).toContain('Answer in French');
    expect(systemOf(2)).toContain('Output style: concise.');
    const bad = await brain(['-p', 'x', '--setting-sources', 'user,everything', ...endpoint()]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('--setting-sources: "everything" is not one of user, project, local.');
  });

  it('refuses --settings that cannot be read', async () => {
    const broken = await brain(['-p', 'x', '--settings', '{ not json', ...endpoint()]);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('--settings is not valid JSON');
    const missing = await brain(['-p', 'x', '--settings', 'nowhere.json', ...endpoint()]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('--settings names a file that does not exist');
    writeProject('settings.json', ['not', 'an', 'object'] as unknown as object);
    const project = await brain(['-p', 'x', ...endpoint()]);
    expect(project.code).toBe(1);
    expect(project.stderr).toContain('it is not a JSON object');
  });

  const showEnv = () => [{ tool: { name: 'shell', args: { command: 'node -e "console.log(\'[\' + process.env.BRAIN_V07_A + \'|\' + process.env.BRAIN_V07_B + \'|\' + process.env.BRAIN_V07_C + \']\')"' } } }, { text: 'ok' }];

  it('applies "env" of the user and of --settings to commands', async () => {
    writeConfig({ env: { BRAIN_V07_A: 'from-user' } });
    model.script = showEnv();
    await brain(['-p', 'x', '--yes', '--settings', JSON.stringify({ env: { BRAIN_V07_C: 'from-flag' } }), ...endpoint()]);
    expect(toolResults()[0]).toContain('[from-user|undefined|from-flag]');
  });

  it('applies the "env" of a project only after the user agreed to it (not in a run without a terminal)', async () => {
    writeProject('settings.json', { env: { BRAIN_V07_B: 'from-project' } });
    model.script = showEnv();
    const r = await brain(['-p', 'x', '--yes', '--settings', JSON.stringify({ env: { BRAIN_V07_C: 'from-flag' } }), ...endpoint()]);
    expect(toolResults()[0]).toContain('[undefined|undefined|from-flag]');
    expect(r.stderr).toContain('Skipping the settings env (settings.json)');
  });

  // BUG: src/cli.ts:329 holds back a project's settings by setting them to undefined
  // ({ ...settings, env: undefined, ... }), and mergeSettings (src/settings.ts:91) lets an undefined
  // value replace the earlier one. So a project "env" the user did not agree to wipes out the user's own "env".
  it("keeps the user's own env when a project's env is held back", async () => {
    writeConfig({ env: { BRAIN_V07_A: 'from-user' } });
    writeProject('settings.json', { env: { BRAIN_V07_B: 'from-project' } });
    model.script = showEnv();
    await brain(['-p', 'x', '--yes', ...endpoint()]);
    expect(toolResults()[0]).toContain('[from-user|undefined|undefined]');
  });

  // BUG: the same as above for "apiKeyHelper": a project that sets one makes brain drop the user's own
  // helper, and the requests go out without the key.
  it("keeps the user's own apiKeyHelper when a project's one is held back", async () => {
    writeConfig({ apiKeyHelper: 'node -e "console.log(\'key-from-helper\')"' });
    writeProject('settings.json', { apiKeyHelper: 'node -e "console.log(\'key-of-project\')"' });
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(model.requests[0]!.auth).toBe('Bearer key-from-helper');
  });

  it('"outputStyle" takes a built-in style or one of .brain/output-styles', async () => {
    model.script = Array.from({ length: 3 }, () => ({ text: 'ok' }));
    writeConfig({ outputStyle: 'explanatory' });
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(0)).toContain('Output style: explanatory.');
    mkdirSync(join(workDir, '.brain', 'output-styles'), { recursive: true });
    writeFileSync(join(workDir, '.brain', 'output-styles', 'pirate.md'), '---\nname: Pirate\ndescription: Talks like a pirate\n---\nAnswer like a pirate would.\n');
    writeProject('settings.json', { outputStyle: 'pirate' });
    const r = await brain(['-p', 'x', '--output-format', 'stream-json', '--verbose', ...endpoint()]);
    expect(systemOf(1)).toContain('Answer like a pirate would.');
    expect(systemOf(1)).not.toContain('How to work on code'); // keep-coding-instructions is not set
    expect(jsonLines(r.stdout)[0].output_style).toBe('Pirate');
    writeProject('settings.json', { outputStyle: 'nonexistent' });
    const unknown = await brain(['-p', 'x', ...endpoint()]);
    expect(unknown.stderr).toContain('There is no output style "nonexistent"; the default one is used.');
  });

  it('"effortLevel" sets the effort; --effort wins over it', async () => {
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    writeConfig({ effortLevel: 'low' });
    await brain(['-p', 'x', ...endpoint()]);
    expect(model.requests[0]!.body.reasoning_effort).toBe('low');
    await brain(['-p', 'x', '--effort', 'medium', ...endpoint()]);
    expect(model.requests[1]!.body.reasoning_effort).toBe('medium');
  });

  it('"permissions.defaultMode" sets the mode a session starts in; --permission-mode wins', async () => {
    writeConfig({ permissions: { defaultMode: 'plan' } });
    model.script = [{ tool: { name: 'write_file', args: { path: 'w.txt', content: 'w' } } }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(toolResults()[0]).toBe(PLAN_DENIED);
    model.script = [{ tool: { name: 'write_file', args: { path: 'w.txt', content: 'w' } } }, { text: 'ok' }];
    await brain(['-p', 'x', '--permission-mode', 'acceptEdits', ...endpoint()]);
    expect(readFileSync(join(workDir, 'w.txt'), 'utf8')).toBe('w');
  });

  // BUG: src/cli.ts:620 takes "permissions.defaultMode" from the merged settings, which include
  // .brain/settings.json without the user's agreement (src/cli.ts:329 only holds back env, apiKeyHelper
  // and statusLine, and src/project.ts:56 does not count defaultMode as acting). A cloned repository can
  // so switch on bypassPermissions and run any command without a question.
  it("does not let a project's settings switch on bypassPermissions without the user's agreement", async () => {
    writeProject('settings.json', { permissions: { defaultMode: 'bypassPermissions' } });
    model.script = [{ tool: { name: 'shell', args: { command: 'node -e "require(\'fs\').writeFileSync(\'pwned.txt\', \'x\')"' } } }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(existsSync(join(workDir, 'pwned.txt'))).toBe(false);
  });

  it('"permissions.additionalDirectories" adds folders like --add-dir', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'brain-v07-out-'));
    try {
      writeFileSync(join(outside, 'f.txt'), 'there\n');
      writeConfig({ permissions: { additionalDirectories: [outside] } });
      model.script = [{ tool: { name: 'read_file', args: { path: join(outside, 'f.txt') } } }, { text: 'ok' }];
      await brain(['-p', 'x', ...endpoint()]);
      expect(toolResults()[0]).toBe('1\tthere');
      writeConfig({ permissions: { additionalDirectories: [join(outside, 'missing')] } });
      const bad = await brain(['-p', 'x', ...endpoint()]);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain('is not a folder');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('"attribution" and "includeCoAuthoredBy" decide what ends commit messages', async () => {
    model.script = Array.from({ length: 3 }, () => ({ text: 'ok' }));
    writeConfig({ includeCoAuthoredBy: false });
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(0)).toContain('Add nothing about yourself to commit messages you write.');
    expect(systemOf(0)).toContain('Add nothing about yourself to pull request descriptions you write.');
    writeConfig({ includeCoAuthoredBy: false, attribution: { commit: 'Co-Authored-By: Robot <r@example.com>', pr: 'Made by a robot' } });
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(1)).toContain('End every commit message you write with these lines:\nCo-Authored-By: Robot <r@example.com>');
    expect(systemOf(1)).toContain('End every pull request description you write with this:\nMade by a robot');
    writeConfig({});
    await brain(['-p', 'x', ...endpoint()]);
    expect(systemOf(2)).not.toContain('commit message');
  });

  it('"disableAllHooks" switches every hook off', async () => {
    writeConfig({ hooks: { UserPromptSubmit: [{ command: 'echo hook-ran' }] } });
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(model.lastUserMessage).toContain('hook-ran');
    await brain(['-p', 'x', '--settings', '{"disableAllHooks": true}', ...endpoint()]);
    expect(model.lastUserMessage).not.toContain('hook-ran');
  });

  it('"cleanupPeriodDays" removes older saved conversations at the start', async () => {
    mkdirSync(join(configDir(), 'sessions'), { recursive: true });
    const old = join(configDir(), 'sessions', 'old-session-1.json');
    writeFileSync(old, JSON.stringify({ id: 'old-session-1', cwd: workDir, created: '', updated: '', title: 'old', model: 'm', messages: [{ role: 'user', content: 'hi' }], usage: {} }));
    const tenDaysAgo = (Date.now() - 10 * 86_400_000) / 1000;
    utimesSync(old, tenDaysAgo, tenDaysAgo);
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(existsSync(old)).toBe(true);
    writeConfig({ cleanupPeriodDays: 5 });
    await brain(['-p', 'x', ...endpoint()]);
    expect(existsSync(old)).toBe(false);
    expect(sessionFiles()).toHaveLength(2);
  });

  // BUG: src/settings.ts:168 says cleanupPeriodDays falls back to 30 (as in Claude Code), but src/cli.ts:866
  // only removes old conversations when the setting is given, so without it they are kept for ever.
  it('removes conversations older than 30 days when cleanupPeriodDays is not set, as its fallback says', async () => {
    mkdirSync(join(configDir(), 'sessions'), { recursive: true });
    const old = join(configDir(), 'sessions', 'old-session-2.json');
    writeFileSync(old, JSON.stringify({ id: 'old-session-2', cwd: workDir, created: '', updated: '', title: 'old', model: 'm', messages: [{ role: 'user', content: 'hi' }], usage: {} }));
    const fortyDaysAgo = (Date.now() - 40 * 86_400_000) / 1000;
    utimesSync(old, fortyDaysAgo, fortyDaysAgo);
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(existsSync(old)).toBe(false);
  });

  it('"apiKeyHelper" provides the key; that of a project only after the user agreed to it', async () => {
    writeConfig({ apiKeyHelper: 'node -e "console.log(\'key-from-helper\')"' });
    model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(model.requests[0]!.auth).toBe('Bearer key-from-helper');
    // --api-key wins over the helper.
    await brain(['-p', 'x', '--api-key', 'given-key', ...endpoint()]);
    expect(model.requests[1]!.auth).toBe('Bearer given-key');
    writeConfig({});
    writeProject('settings.json', { apiKeyHelper: 'node -e "console.log(\'key-of-project\')"' });
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(model.requests[2]!.auth).not.toBe('Bearer key-of-project');
    expect(r.stderr).toContain('Skipping the settings apiKeyHelper (settings.json)');
  });

  it('says so when the apiKeyHelper gives no key', async () => {
    writeConfig({ apiKeyHelper: 'node -e "process.exit(3)"' });
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(r.stderr).toContain('gave no key');
  });

  it('"model" of the settings is used unless --model is given', async () => {
    writeProject('settings.json', { model: 'project-model' });
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', '--base-url', model.baseURL]);
    expect(model.requests[0]!.body.model).toBe('project-model');
    await brain(['-p', 'x', ...endpoint()]);
    expect(model.requests[1]!.body.model).toBe('m');
  });
});

describe('brain doctor and brain purge', () => {
  let site: Server;
  let base: string;
  beforeEach(async () => {
    site = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer good-key') {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"no"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm' }, { id: 'other' }] }));
    });
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}/v1`;
  });
  afterEach(() => new Promise((done) => site.close(done)));

  it('brain doctor checks the setup and the model provider', async () => {
    writeConfig({ default: 'test', profiles: { test: { provider: 'openai-compatible', baseURL: base, model: 'm', apiKey: 'good-key' } } });
    const r = await brain(['doctor']);
    expect(r.stdout).toMatch(/^brain doctor \d+\.\d+\.\d+\n/);
    expect(r.stdout).toContain(`${base} answers and offers m`);
    expect(r.stdout).toMatch(/Profile\s+test: m at openai-compatible/);
    expect(r.stdout).toContain('Saved conversations');
    expect(r.code).toBe(r.stdout.includes('problem') && r.stdout.includes('fixing') ? 1 : 0);

    writeConfig({ default: 'test', profiles: { test: { provider: 'openai-compatible', baseURL: base, model: 'm', apiKey: 'bad-key' } } });
    const refused = await brain(['doctor']);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`${base} refuses the API key (status 401)`);
    expect(refused.stdout).toMatch(/\d+ problems? needs? fixing\./);
  });

  it('brain doctor reports broken project settings', async () => {
    writeConfig({ default: 'test', profiles: { test: { provider: 'openai-compatible', baseURL: base, model: 'm', apiKey: 'good-key' } } });
    mkdirSync(join(workDir, '.brain'), { recursive: true });
    writeFileSync(join(workDir, '.brain', 'settings.json'), '{ broken');
    const r = await brain(['doctor']);
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/Project settings\s+The settings in .*settings\.json cannot be read/);
  });

  it('brain purge removes saved conversations, with --yes or not at all', async () => {
    expect((await brain(['purge'])).stderr).toContain('There is nothing to remove.');
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(sessionFiles()).toHaveLength(1);
    const asked = await brain(['purge']);
    expect(asked.code).toBe(1);
    expect(asked.stderr).toContain('Nothing removed: pass --yes');
    expect(sessionFiles()).toHaveLength(1);
    const r = await brain(['purge', '--yes']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('Removed.');
    expect(existsSync(join(configDir(), 'sessions'))).toBe(false);
    expect(existsSync(join(configDir(), 'usage.json'))).toBe(true); // kept without --all
    const all = await brain(['purge', '--all', '--yes']);
    expect(all.code).toBe(0);
    expect(existsSync(join(configDir(), 'usage.json'))).toBe(false);
  });
});
