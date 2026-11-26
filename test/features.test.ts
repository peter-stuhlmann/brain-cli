import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolSet } from 'ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import { Approver, DENIED } from '../src/approval.js';
import { CLEARED } from '../src/compact.js';
import { resolveProfile } from '../src/config.js';
import { McpHub } from '../src/mcp.js';
import { FakeModel, removeDir, runBrain, silentTerminal } from './helpers.js';

const model = new FakeModel();
let workDir: string;
const configDir = () => join(workDir, '.brain-config');
const brain = (args: string[], stdin?: string, env?: Record<string, string>) => runBrain(workDir, args, stdin, env);
const endpoint = () => ['--base-url', model.baseURL, '--model', 'm'];
const toolResults = () => model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const never = () => new AbortController().signal;

/** An agent running in this process, with its own config folder so nothing leaks between tests. */
function localAgent(options: Partial<AgentOptions> & { contextWindow?: number; yes?: boolean } = {}) {
  const { term, logs } = silentTerminal();
  const { contextWindow, yes = true, ...rest } = options;
  const profile = resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm', contextWindow }, {});
  const approver = new Approver(term, { yes });
  const agent = new Agent(profile, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...rest });
  return { agent, approver, logs, text: () => logs.join('\n') };
}

let savedConfigDir: string | undefined;
beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-feat-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir();
  await model.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await model.stop();
  await removeDir(workDir);
});

describe('token usage', () => {
  it('counts input, cached and output tokens for the session and in total', async () => {
    model.script = [
      { tool: { name: 'list_dir', args: {} }, usage: { input: 1000, output: 20, cached: 0 } },
      { text: 'done', usage: { input: 1200, output: 30, cached: 1000 } },
    ];
    await brain(['-p', 'x', ...endpoint()]);
    const store = () => JSON.parse(readFileSync(join(configDir(), 'usage.json'), 'utf8'));
    expect(store().total).toEqual({ requests: 2, input: 2200, cached: 1000, cacheWrite: 0, output: 50 });
    expect(store().models).toEqual({ 'm (openai-compatible)': store().total });

    // The saved conversation carries the same numbers.
    const sessions = readdirSync(join(configDir(), 'sessions'));
    expect(sessions).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(configDir(), 'sessions', sessions[0]!), 'utf8')).usage).toEqual(store().total);

    // Another conversation adds to the total.
    model.script = [{ text: 'again', usage: { input: 100, output: 5, cached: 50 } }];
    await brain(['-p', 'y', ...endpoint()]);
    expect(store().total).toEqual({ requests: 3, input: 2300, cached: 1050, cacheWrite: 0, output: 55 });

    const report = await brain(['usage']);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain('Costs are in US dollars');
    expect(report.stdout).toMatch(/All time\s+3\s+2,300\s+1,050 \(46%\)\s+55/);
    expect(report.stdout).not.toContain('This session');
  });

  it('keeps counting in the agent, and continues the count of a resumed conversation', async () => {
    model.script = [{ text: 'a', usage: { input: 300, output: 10, cached: 100 } }, { text: 'b', usage: { input: 400, output: 20, cached: 300 } }];
    const first = localAgent();
    await first.agent.send('one', never());
    await first.agent.send('two', never());
    expect(first.agent.usage).toEqual({ requests: 2, input: 700, cached: 400, cacheWrite: 0, output: 30 });
    expect(first.agent.contextTokens).toBe(420);

    const { listSessions } = await import('../src/session.js');
    const saved = listSessions(workDir)[0]!;
    model.script = [{ text: 'c', usage: { input: 500, output: 5, cached: 400 } }];
    const second = localAgent({ resume: saved });
    await second.agent.send('three', never());
    expect(second.agent.usage).toEqual({ requests: 3, input: 1200, cached: 800, cacheWrite: 0, output: 35 });

    second.agent.clear(); // a new conversation starts at zero
    expect(second.agent.usage.requests).toBe(0);
  });
});

describe('continuing a conversation', () => {
  it('--continue picks up the latest conversation of the folder', async () => {
    model.script = [{ text: 'I will remember 42.' }];
    await brain(['-p', 'remember 42', ...endpoint()]);
    model.script = [{ text: 'It was 42.' }];
    const r = await brain(['-p', 'what number?', '--continue', ...endpoint()]);
    expect(r.stdout).toBe('It was 42.\n');
    expect(model.lastMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(String(model.lastMessages[1]!.content)).toMatch(/remember 42$/);
    expect(model.lastUserMessage).toContain('Note: This conversation was resumed after a break.');
    expect(readdirSync(join(configDir(), 'sessions'))).toHaveLength(1); // the same conversation, not a new one

    // Another folder has its own conversations.
    const other = join(workDir, 'other');
    mkdirSync(other);
    model.script = [{ text: 'new here' }];
    const elsewhere = await runBrain(other, ['-p', 'hi', '--continue', ...endpoint()], undefined, { BRAIN_CONFIG_DIR: configDir() });
    expect(elsewhere.stderr).toContain('no earlier conversation from this folder');
    expect(model.lastMessages.map((m) => m.role)).toEqual(['system', 'user']);
  });
});

describe('changing files safely', () => {
  it('requires reading a file before changing it', async () => {
    writeFileSync(join(workDir, 'f.txt'), 'old text\n');
    model.script = [
      { tool: { name: 'edit_file', args: { path: 'f.txt', old_string: 'old', new_string: 'new' } } },
      { tool: { name: 'write_file', args: { path: 'f.txt', content: 'overwritten\n' } } },
      { tool: { name: 'read_file', args: { path: 'f.txt' } } },
      { tool: { name: 'edit_file', args: { path: 'f.txt', old_string: 'old', new_string: 'new' } } },
      { text: 'done' },
    ];
    await brain(['-p', 'x', '--yes', ...endpoint()]);
    const results = toolResults();
    expect(results[0]).toContain('Read f.txt with read_file before changing it');
    expect(results[1]).toContain('Read f.txt with read_file before changing it');
    expect(results[3]).toBe('Edited f.txt.');
    expect(readFileSync(join(workDir, 'f.txt'), 'utf8')).toBe('new text\n');
  });

  it('refuses to change a file that changed on disk after it was read', async () => {
    writeFileSync(join(workDir, 'f.txt'), 'old text\n');
    writeFileSync(join(workDir, 'touch.js'), "require('fs').appendFileSync('f.txt', 'added by someone else\\n');\n");
    model.script = [
      { tool: { name: 'read_file', args: { path: 'f.txt' } } },
      { tool: { name: 'shell', args: { command: 'node touch.js' } } },
      { tool: { name: 'edit_file', args: { path: 'f.txt', old_string: 'old', new_string: 'new' } } },
      { text: 'done' },
    ];
    await brain(['-p', 'x', '--yes', ...endpoint()]);
    expect(toolResults()[2]).toContain('f.txt has changed on disk since you read it');
    expect(readFileSync(join(workDir, 'f.txt'), 'utf8')).toBe('old text\nadded by someone else\n');
  });

  it('undoes the file changes of an answer', async () => {
    writeFileSync(join(workDir, 'keep.txt'), 'original\n');
    const { agent } = localAgent();
    model.script = [
      { tool: { name: 'write_file', args: { path: 'new/created.txt', content: 'fresh\n' } } },
      { tool: { name: 'read_file', args: { path: 'keep.txt' } } },
      { tool: { name: 'edit_file', args: { path: 'keep.txt', old_string: 'original', new_string: 'first change' } } },
      { tool: { name: 'edit_file', args: { path: 'keep.txt', old_string: 'first change', new_string: 'second change' } } },
      { text: 'changed' },
    ];
    await agent.send('change things', never());
    expect(readFileSync(join(workDir, 'keep.txt'), 'utf8')).toBe('second change\n');
    expect(agent.undoable).toBe(1);

    expect(agent.undo().sort()).toEqual(['keep.txt', 'new/created.txt']);
    expect(readFileSync(join(workDir, 'keep.txt'), 'utf8')).toBe('original\n'); // back to before the answer, not just one step
    expect(existsSync(join(workDir, 'new', 'created.txt'))).toBe(false);
    expect(agent.undo()).toEqual([]);

    // The model is told, and has to read the file again before the next change.
    model.script = [{ tool: { name: 'edit_file', args: { path: 'keep.txt', old_string: 'original', new_string: 'x' } } }, { text: 'ok' }];
    await agent.send('again', never());
    expect(model.requests.at(-2)!.body.messages.at(-1)!.content).toContain('Note: The user undid your file changes.');
    expect(toolResults().at(-1)).toContain('Read keep.txt with read_file before changing it');
  });
});

describe('what may happen without asking', () => {
  it('changes nothing in plan mode', async () => {
    model.script = [
      { tool: { name: 'write_file', args: { path: 'new.txt', content: 'x' } } },
      { tool: { name: 'shell', args: { command: 'node -e "1"' } } },
      { text: 'Here is my plan.' },
    ];
    const r = await brain(['-p', 'do it', '--mode', 'plan', '--yes', ...endpoint()]);
    expect(existsSync(join(workDir, 'new.txt'))).toBe(false);
    expect(toolResults()).toEqual([expect.stringContaining('Plan mode is on'), expect.stringContaining('Plan mode is on')]);
    expect(String(model.requests[0]!.body.messages.at(-1)!.content)).toContain('Plan mode is on: do not change files or run commands.');
    expect(r.stderr).toContain('Not done: plan mode is on');
    expect((await brain(['-p', 'x', '--mode', 'bogus', ...endpoint()])).stderr).toContain('Unknown mode "bogus"');
  });

  it('runs commands that only look without asking, and asks for the rest', async () => {
    model.script = [{ tool: { name: 'shell', args: { command: 'pwd' } } }, { tool: { name: 'shell', args: { command: 'node -e "1"' } } }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    const results = toolResults();
    expect(results[0]).toContain('Exit code: 0');
    expect(results[1]).toBe(DENIED);
  });

  it('follows --allow and the permissions in the config', async () => {
    model.script = [
      { tool: { name: 'shell', args: { command: 'echo allowed-by-rule' } } },
      { tool: { name: 'shell', args: { command: 'echo a; echo b' } } },
      { tool: { name: 'write_file', args: { path: 'a.txt', content: 'a' } } },
      { text: 'ok' },
    ];
    await brain(['-p', 'x', '--allow', 'shell:echo', ...endpoint()]);
    const results = toolResults();
    expect(results[0]).toContain('allowed-by-rule');
    expect(results[1]).toBe(DENIED); // two commands in one: the rule for "echo" does not cover it
    expect(results[2]).toBe(DENIED);

    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ profiles: {}, permissions: { allow: ['edit'] } }));
    model.script = [{ tool: { name: 'write_file', args: { path: 'b.txt', content: 'b' } } }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(readFileSync(join(workDir, 'b.txt'), 'utf8')).toBe('b');
  });

  it('asks before reading outside the project folder', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'brain-outside-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'top secret\n');
      const script = () => [
        { tool: { name: 'read_file', args: { path: join(outside, 'secret.txt') } } },
        { tool: { name: 'list_dir', args: { path: outside } } },
        { tool: { name: 'grep', args: { pattern: 'secret', path: outside } } },
        { text: 'ok' },
      ];
      model.script = script();
      await brain(['-p', 'x', ...endpoint()]);
      expect(toolResults()).toEqual([DENIED, DENIED, DENIED]);

      model.script = script();
      await brain(['-p', 'x', '--allow', `read:${outside}`, ...endpoint()]);
      expect(toolResults()[0]).toBe('1\ttop secret');
      expect(toolResults()[1]).toBe('secret.txt');
      expect(toolResults()[2]).toContain('secret.txt:1:top secret');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('web tools', () => {
  let site: Server;
  let url: string;
  beforeAll(async () => {
    site = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/long' ? `<p>${'word '.repeat(10_000)}</p>` : '<h1>Weather</h1><p>Sunny, 21 degrees.</p>');
    });
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((done) => site.close(done)));

  it('fetches a page once web requests are allowed', async () => {
    model.script = [{ tool: { name: 'web_fetch', args: { url: `${url}/now` } } }, { text: 'It is sunny.' }];
    const denied = await brain(['-p', 'weather?', ...endpoint()]);
    expect(toolResults()[0]).toBe(DENIED);
    expect(denied.stderr).toContain('--allow web');

    model.script = [{ tool: { name: 'web_fetch', args: { url: `${url}/now` } } }, { text: 'It is sunny.' }];
    const r = await brain(['-p', 'weather?', '--allow', 'web', ...endpoint()]);
    expect(toolResults()[0]).toBe(`${url}/now (status 200)\n\n# Weather\n\nSunny, 21 degrees.`);
    expect(r.stderr).toContain(`Fetch ${url}/now`);
    expect(r.stdout).toBe('It is sunny.\n');
  });

  it('returns long pages in pieces', async () => {
    model.script = [{ tool: { name: 'web_fetch', args: { url: `${url}/long` } } }, { tool: { name: 'web_fetch', args: { url: `${url}/long`, start: 30_000 } } }, { text: 'ok' }];
    await brain(['-p', 'x', '--allow', `web:127.0.0.1:${new URL(url).port}`, ...endpoint()]);
    const [first, second] = toolResults();
    expect(first).toMatch(/… \[19999 more characters, continue with start=30000\]$/);
    expect(second).not.toContain('more characters');
    expect(second!.length).toBeGreaterThan(19_000);
  });
});

describe('working through longer tasks', () => {
  it('keeps a task list the older way with BRAIN_ENABLE_TASKS=0', async () => {
    const todos = [
      { content: 'read the code', status: 'completed' },
      { content: 'fix the bug', status: 'in_progress' },
    ];
    model.script = [{ tool: { name: 'todo_write', args: { todos } } }, { text: 'ok' }];
    const r = await brain(['-p', 'x', ...endpoint()], undefined, { BRAIN_ENABLE_TASKS: '0' });
    expect(toolResults()[0]).toBe('Task list updated, 1 still open.');
    expect(r.stderr).toMatch(/Tasks\n.*read the code\n.*fix the bug/);
  });

  it('runs commands in the background and reads their output later', async () => {
    writeFileSync(join(workDir, 'tick.js'), "setTimeout(() => console.log('tick from the background'), 200);\n");
    writeFileSync(join(workDir, 'wait.js'), 'setTimeout(() => {}, 1500);\n');
    model.script = [
      { tool: { name: 'shell', args: { command: 'node tick.js', background: true } } },
      { tool: { name: 'shell', args: { command: 'node wait.js' } } },
      { tool: { name: 'shell_output', args: { id: 'bg1' } } },
      { tool: { name: 'shell_output', args: { id: 'nope' } } },
      { tool: { name: 'shell_stop', args: { id: 'bg1' } } },
      { text: 'ok' },
    ];
    await brain(['-p', 'x', '--yes', ...endpoint()]);
    const results = toolResults();
    expect(results[0]).toContain('Started in the background as bg1');
    expect(results[2]).toMatch(/tick from the background\s+Status: exited with code 0/);
    expect(results[3]).toBe('There is no background command "nope".');
    expect(results[4]).toBe('Stopped bg1.');
  });

  it('stops a model that repeats the same call over and over', async () => {
    model.script = [...Array.from({ length: 5 }, () => ({ tool: { name: 'list_dir', args: {} } })), { text: 'I am stuck.' }];
    await brain(['-p', 'x', ...endpoint()]);
    const results = toolResults();
    expect(results.slice(0, 3)).toEqual(['(empty directory)', '(empty directory)', '(empty directory)']);
    expect(results[3]).toContain('You made this exact call several times in a row');
  });

  it('tells the model about a tool that does not exist and carries on', async () => {
    model.script = [{ tool: { name: 'does_not_exist', args: {} } }, { text: 'Sorry.' }];
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('Sorry.\n');
    expect(toolResults()[0]).toContain("unavailable tool 'does_not_exist'");
    expect(r.stderr).toContain('does_not_exist');
  });

  it('says so when the model answers with nothing', async () => {
    model.script = [{ text: '' }];
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('The model returned an empty answer.');
  });

  it('keeps what was finished when an answer is stopped', async () => {
    const { agent } = localAgent();
    model.script = [{ tool: { name: 'list_dir', args: {} } }, { text: 'too late', delayMs: 3000 }];
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 500);
    expect(await agent.send('look around', stop.signal)).toBe('aborted');
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);

    model.script = [{ text: 'continuing' }];
    await agent.send('go on', never());
    expect(model.lastMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(model.lastUserMessage).toContain('Note: Your previous turn was cut short before you finished it.');
  });
});

describe('a conversation that outgrows the context window', () => {
  it('clears old tool output first', async () => {
    for (let i = 1; i <= 6; i++) writeFileSync(join(workDir, `f${i}.txt`), `file ${i} ${'x'.repeat(1500)}\n`);
    const { agent } = localAgent({ contextWindow: 2000 });
    // The provider reports 1700 of 2000 tokens in use: nearly full.
    model.script = [
      ...Array.from({ length: 6 }, (_, i) => ({ tool: { name: 'read_file', args: { path: `f${i + 1}.txt` } }, usage: { input: 1700, output: 10 } })),
      { text: 'read them all', usage: { input: 900, output: 10 } },
    ];
    await agent.send('read the files', never());
    const results = toolResults();
    expect(results).toHaveLength(6);
    expect(results.slice(0, 3)).toEqual([CLEARED, CLEARED, CLEARED]);
    for (const [i, result] of results.slice(3).entries()) expect(result).toContain(`file ${i + 4} `);
    // The stored conversation is cleared the same way, so it stays small when saved.
    expect(JSON.stringify(agent.messages)).not.toContain('file 1 ');
  });

  it('summarizes the conversation before the next message when it is nearly full', async () => {
    const { agent, text } = localAgent({ contextWindow: 1000 });
    model.script = [{ text: 'First answer.', usage: { input: 880, output: 20 } }];
    await agent.send('first question', never());
    expect(agent.contextShare()).toBe(0.9);

    model.script = [{ text: 'SUMMARY: the user asked a first question.', usage: { input: 900, output: 30 } }, { text: 'Second answer.', usage: { input: 120, output: 10 } }];
    expect(await agent.send('second question', never())).toBe('ok');

    const [, summaryRequest, nextRequest] = model.requests;
    expect(summaryRequest!.body.stream).toBeFalsy();
    expect(summaryRequest!.body.messages.at(-1)!.content).toContain('Summarize the conversation so far');
    expect(summaryRequest!.body.messages[0]!.content).toContain('handover notes');
    const sent = nextRequest!.body.messages;
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(sent[1]!.content).toContain('replaced by the following summary');
    expect(sent[1]!.content).toContain('SUMMARY: the user asked a first question.');
    expect(sent[3]!.content).toMatch(/second question$/);
    expect(text()).toContain('Summarized the conversation to save space');
    expect(agent.contextTokens).toBe(130);
    // The summary request is counted as well.
    expect(agent.usage).toEqual({ requests: 3, input: 1900, cached: 0, cacheWrite: 0, output: 60 });
  });

  it('summarizes and tries again when the provider says the request is too long', async () => {
    const { agent, text } = localAgent();
    model.script = [{ text: 'hello' }];
    await agent.send('hi', never());

    model.script = [
      { status: 400, error: "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens." },
      { text: 'SUMMARY so far' },
      { text: 'Now it fits.' },
    ];
    expect(await agent.send('a long question', never())).toBe('ok');
    expect(text()).toContain('Summarized the conversation');
    expect(model.lastMessages[1]!.content).toContain('SUMMARY so far');
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('/compact on request keeps the conversation when summarizing fails', async () => {
    const { agent, text } = localAgent();
    model.script = [{ text: 'hello' }];
    await agent.send('hi', never());
    model.script = [{ status: 400, error: 'boom' }];
    expect(await agent.compact(never())).toBe(false);
    expect(agent.messages).toHaveLength(2);
    expect(text()).toContain('Could not summarize the conversation');
  });
});

describe('project knowledge', () => {
  it('attaches files mentioned with @', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'alpha\nbeta\n');
    model.script = [{ text: 'It lists two words.' }];
    const r = await brain(['-p', 'explain @notes.txt please', '--no-tools', ...endpoint()]);
    expect(model.lastUserMessage).toContain('explain @notes.txt please');
    expect(model.lastUserMessage).toContain('<file path="notes.txt">\n1\talpha\n2\tbeta\n</file>');
    expect(r.stderr).toContain('attached notes.txt (2 lines)');
  });

  it('lets the model change an attached file without reading it again', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'alpha\n');
    model.script = [{ tool: { name: 'edit_file', args: { path: 'notes.txt', old_string: 'alpha', new_string: 'omega' } } }, { text: 'done' }];
    await brain(['-p', 'rename in @notes.txt', '--yes', ...endpoint()]);
    expect(readFileSync(join(workDir, 'notes.txt'), 'utf8')).toBe('omega\n');
  });

  it("follows the project's and the user's standing instructions", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'AGENTS.md'), 'Always answer in German.');
    writeFileSync(join(workDir, 'CLAUDE.md'), 'Use tabs.');
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    let system = String(model.requests[0]!.body.messages[0]!.content);
    expect(system).toMatch(/Instructions from the user that apply to every project \(from [^)]*AGENTS\.md\):\nAlways answer in German\./);
    expect(system).toContain('Instructions for this project (from CLAUDE.md):\nUse tabs.');

    writeFileSync(join(workDir, 'AGENTS.md'), 'Use spaces.'); // AGENTS.md wins over CLAUDE.md
    await brain(['-p', 'x', ...endpoint()]);
    system = String(model.requests[1]!.body.messages[0]!.content);
    expect(system).toContain('Use spaces.');
    expect(system).not.toContain('Use tabs.');
  });
});

/** A minimal MCP server speaking JSON-RPC over stdin and stdout. */
const MCP_SERVER = `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const tools = [
  { name: 'add', description: 'Adds two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] }, annotations: { readOnlyHint: true } },
  { name: 'fail', description: 'Always fails', inputSchema: { type: 'object' } },
  { name: 'env', description: 'Returns an environment variable', inputSchema: { type: 'object' } },
];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test-server', version: '1.0.0' }, instructions: 'Use add for sums.' });
  } else if (message.method === 'tools/list') reply({ tools });
  else if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params;
    if (name === 'add') reply({ content: [{ type: 'text', text: String(args.a + args.b) }] });
    else if (name === 'env') reply({ content: [{ type: 'text', text: 'value=' + (process.env.TEST_VALUE ?? '') }] });
    else reply({ content: [{ type: 'text', text: 'it broke' }], isError: true });
  } else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

describe('MCP servers', () => {
  const serverFile = () => join(workDir, 'mcp-server.mjs');
  const call = (tools: ToolSet, name: string, input: unknown) => tools[name]!.execute!(input, { toolCallId: 'call', messages: [], abortSignal: never(), context: undefined });
  beforeEach(() => writeFileSync(serverFile(), MCP_SERVER));

  it('connects to a server, lists its tools and calls them', async () => {
    process.env.BRAIN_TEST_SECRET = 'from-env';
    const { term } = silentTerminal();
    const hub = new McpHub({ cwd: workDir, approver: new Approver(term, { allow: ['mcp:test'] }) });
    try {
      const tools = await hub.connect({
        test: { command: process.execPath, args: [serverFile()], env: { TEST_VALUE: '${BRAIN_TEST_SECRET}' } },
        broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] },
        nothing: {},
      });
      const [broken, nothing, test] = hub.statuses;
      expect(test).toMatchObject({ name: 'test', state: 'connected', instructions: 'Use add for sums.' });
      expect(test!.tools.map((tool) => [tool.name, tool.readOnly])).toEqual([
        ['mcp__test__add', true],
        ['mcp__test__fail', false],
        ['mcp__test__env', false],
      ]);
      expect(broken).toMatchObject({ name: 'broken', state: 'failed' });
      expect(broken!.error).toBeTruthy();
      expect(nothing).toMatchObject({ state: 'failed', error: 'The server needs a "command" or a "url".' });
      expect(hub.instructions()).toBe('Instructions from the MCP server "test" for using its tools:\nUse add for sums.');

      expect(Object.keys(tools).sort()).toEqual(['mcp__test__add', 'mcp__test__env', 'mcp__test__fail']);
      expect(await call(tools, 'mcp__test__add', { a: 2, b: 3 })).toBe('5');
      expect(await call(tools, 'mcp__test__env', {})).toBe('value=from-env');
      await expect(call(tools, 'mcp__test__fail', {})).rejects.toThrow('it broke');
    } finally {
      delete process.env.BRAIN_TEST_SECRET;
      await hub.close();
    }
  });

  it('asks before calling a tool, and only lets read-only tools run in plan mode', async () => {
    const { term } = silentTerminal();
    const approver = new Approver(term);
    const hub = new McpHub({ cwd: workDir, approver });
    try {
      const tools = await hub.connect({ test: { command: process.execPath, args: [serverFile()] } });
      expect(await call(tools, 'mcp__test__add', { a: 1, b: 1 })).toBe(DENIED);
      approver.autoApprove = true;
      approver.mode = 'plan';
      expect(await call(tools, 'mcp__test__add', { a: 1, b: 1 })).toBe('2');
      expect(await call(tools, 'mcp__test__env', {})).toContain('Plan mode is on');
    } finally {
      await hub.close();
    }
  });

  it('is managed with "brain mcp" and used by the model', async () => {
    const added = await brain(['mcp', 'add', 'test', process.execPath, serverFile()]);
    expect(added.stderr).toContain('Added MCP server "test"');
    expect(added.stderr).toContain('It works: 3 tools available.');
    expect(added.code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir(), 'config.json'), 'utf8')).mcpServers).toEqual({ test: { command: process.execPath, args: [serverFile()] } });

    const listed = await brain(['mcp', 'list']);
    expect(listed.stderr).toMatch(/test\s/);
    expect(listed.stderr).toContain('Adds two numbers');

    model.script = [{ tool: { name: 'mcp__test__add', args: { a: 20, b: 22 } } }, { text: 'The sum is 42.' }];
    const r = await brain(['-p', 'add 20 and 22', '--allow', 'mcp:test', ...endpoint()]);
    expect(r.stdout).toBe('The sum is 42.\n');
    expect(toolResults()[0]).toBe('42');
    expect(r.stderr).toContain('test · add {"a":20,"b":22}');
    const first = model.requests.at(-2)!.body;
    expect(first.tools!.map((tool) => tool.function.name)).toContain('mcp__test__add');
    expect(first.tools!.find((tool) => tool.function.name === 'mcp__test__add')!.function.parameters.required).toEqual(['a', 'b']);
    expect(String(first.messages[0]!.content)).toContain('Instructions from the MCP server "test"');

    // Without permission the call is refused; with --no-mcp the tools are not offered at all.
    model.script = [{ tool: { name: 'mcp__test__add', args: { a: 1, b: 1 } } }, { text: 'no' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(toolResults()[0]).toBe(DENIED);
    model.script = [{ text: 'plain' }];
    await brain(['-p', 'x', '--no-mcp', ...endpoint()]);
    expect(model.requests.at(-1)!.body.tools!.map((tool) => tool.function.name)).not.toContain('mcp__test__add');

    const removed = await brain(['mcp', 'remove', 'test']);
    expect(removed.stderr).toContain('Removed MCP server "test"');
    expect((await brain(['mcp', 'remove', 'test'])).code).toBe(1);
    expect((await brain(['mcp', 'list'])).stderr).toContain('No MCP servers are configured.');
  });

  it('reports a server that cannot be started, and still works', async () => {
    const added = await brain(['mcp', 'add', 'ghost', 'this-program-does-not-exist-anywhere']);
    expect(added.code).toBe(1);
    expect(added.stderr).toContain('It is saved, but connecting failed');
    model.script = [{ text: 'fine' }];
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(r.stdout).toBe('fine\n');
    expect(r.stderr).toContain('MCP server "ghost" is not available');
  });

  it("does not start a project's servers without the user's agreement", async () => {
    writeFileSync(join(workDir, '.mcp.json'), JSON.stringify({ mcpServers: { fromproject: { command: process.execPath, args: [serverFile()] } } }));
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(r.stderr).toContain('Skipping the MCP servers of .mcp.json');
    expect(model.requests[0]!.body.tools!.map((tool) => tool.function.name)).not.toContain('mcp__fromproject__add');

    // Once the user has agreed to exactly this file, they are started.
    const { readProjectServers, trustProject } = await import('../src/mcp.js');
    trustProject(workDir, readProjectServers(workDir)!.hash);
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', ...endpoint()]);
    expect(model.requests[1]!.body.tools!.map((tool) => tool.function.name)).toContain('mcp__fromproject__add');

    // A changed file needs a new agreement.
    writeFileSync(join(workDir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'something-else' } } }));
    model.script = [{ text: 'ok' }];
    expect((await brain(['-p', 'x', ...endpoint()])).stderr).toContain('Skipping the MCP servers of .mcp.json');
  });
});
