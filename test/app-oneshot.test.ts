import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fromMain, fromSubAgent } from './helpers.js';
import { MCP_SERVER, mcpServer, runPiped, Sink, workspace, type Workspace } from './support/app-kit.js';

/** `brain -p` in the test process: the formats, the input stream, slash commands, the wait for the background, and the exit codes. */

let ws: Workspace;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const run = (argv: string[], options: Parameters<typeof runPiped>[1] = {}) => runPiped([...argv, ...ws.endpoint()], { cwd: ws.dir, env: ws.env(), ...options });

/** True while a process of this id runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const jsonLines = (text: string): Array<Record<string, unknown>> => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
const task = (args: object) => ({ name: 'task', args: { description: 'look around', prompt: 'Find it.', ...args } });

describe('the formats', () => {
  it('text: the answer; piped input and the words after the options go with the prompt', async () => {
    ws.model.script = [{ text: 'Plain answer.' }];
    const r = await run(['-p', 'first', 'second', 'words'], { stdin: 'piped text\n' });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('Plain answer.\n');
    expect(ws.model.lastUserMessage).toContain('first\n\nsecond words\n\npiped text');
  });

  it('piped input alone is a one-shot run', async () => {
    ws.model.script = [{ text: 'From the pipe.' }];
    const r = await run([], { stdin: 'only piped' });
    expect(r.stdout).toContain('From the pipe.');
    expect(ws.model.lastUserMessage).toContain('only piped');
  });

  it('json: one object at the end, with what was refused', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'echo hi' } } }, { text: 'Could not run it.' }];
    const r = await run(['-p', 'run it', '--output-format', 'json', '--permission-mode', 'dontAsk']);
    expect(r.code).toBe(0);
    const [result] = jsonLines(r.stdout);
    expect(result).toMatchObject({ type: 'result', subtype: 'success', is_error: false, result: 'Could not run it.', num_turns: 2 });
    expect(result!.permission_denials).toEqual([expect.objectContaining({ tool_name: 'shell' })]);
  });

  it.each([
    [['--permission-mode', 'plan'], 'plan'],
    [['--permission-mode', 'acceptEdits'], 'acceptEdits'],
    [['--permission-mode', 'dontAsk'], 'dontAsk'],
    [['--dangerously-skip-permissions'], 'bypassPermissions'],
    [['--permission-mode', 'bypassPermissions'], 'bypassPermissions'],
    [[], 'default'],
  ])('stream-json: system/init gives the permission mode in force (%j)', async (options, mode) => {
    ws.model.script = [{ text: 'ok' }];
    const r = await run(['-p', 'x', '--output-format', 'stream-json', '--verbose', ...options]);
    expect(r.code).toBe(0);
    const [init] = jsonLines(r.stdout);
    expect(init).toMatchObject({ type: 'system', subtype: 'init', permissionMode: mode, output_style: 'default', cwd: ws.dir });
  });

  it('stream-json with --include-partial-messages: the answer as it arrives', async () => {
    ws.model.script = [{ text: 'Two words.' }];
    const r = await run(['-p', 'x', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']);
    const lines = jsonLines(r.stdout);
    expect(lines.some((line) => line.type === 'stream_event')).toBe(true);
    expect(lines.at(-1)).toMatchObject({ type: 'result', result: 'Two words.' });
  });
});

describe('a stream of messages', () => {
  const user = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });

  it('answers each message with a result of its own; empty lines and other kinds are skipped', async () => {
    ws.model.script = [{ text: 'One.' }, { text: 'Two.' }];
    const image = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', data: 'iVBORw0KGgo=', media_type: 'image/png' } }] } });
    const r = await run(['-p', '', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'], { stdin: `${user('first')}\n\n{"type":"control"}\n${image}\n` });
    expect(r.code).toBe(0);
    const results = jsonLines(r.stdout).filter((line) => line.type === 'result');
    expect(results.map((line) => line.result)).toEqual(['One.', 'Two.']);
    expect(results.map((line) => line.num_turns)).toEqual([1, 1]);
  });

  it('stops at a message that fails', async () => {
    ws.model.script = [{ status: 500, error: 'down' }, { status: 500, error: 'down' }, { status: 500, error: 'down' }, { text: 'never' }];
    const r = await run(['-p', '', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'], { stdin: `${user('first')}\n${user('second')}\n` });
    expect(r.code).toBe(1);
    const results = jsonLines(r.stdout).filter((line) => line.type === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ is_error: true, subtype: 'error_during_execution' });
  });

  it('a line that is no JSON ends the run with a message', async () => {
    const r = await run(['-p', '', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'], { stdin: '{ not json\n' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('The input stream has a line that is not JSON');
  });
});

describe('what is sent', () => {
  it('without a prompt it says how to give one', async () => {
    const r = await run(['-p', '']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No prompt given. Usage: brain -p "your question"');
  });

  it('the first message of the agent the session runs as, when nothing else is given', async () => {
    ws.write('.brain/agents/greeter.md', '---\nname: greeter\ndescription: Greets.\ninitialPrompt: Say hello to the team.\n---\nYou greet.\n');
    ws.model.script = [{ text: 'Hello, team.' }];
    const r = await run(['-p', '', '--agent', 'greeter']);
    expect(r.stdout).toContain('Hello, team.');
    expect(ws.model.lastUserMessage).toContain('Say hello to the team.');
  });

  it('a skill runs as a command; with --disable-slash-commands the line goes to the model as it is', async () => {
    ws.write('.brain/skills/shout/SKILL.md', '---\nname: shout\ndescription: Shouts.\n---\nSay it loudly: $ARGUMENTS\n');
    ws.model.script = [{ text: 'LOUD.' }, { text: 'plain' }];
    await run(['-p', '/shout hello']);
    expect(ws.model.lastUserMessage).toContain('Say it loudly: hello');
    await run(['-p', '/shout hello', '--disable-slash-commands']);
    expect(ws.model.lastUserMessage).toContain('/shout hello');
    expect(ws.model.lastUserMessage).not.toContain('Say it loudly');
  });

  it('a skill a sub-agent works on leaves nothing to send', async () => {
    ws.write('.brain/skills/delegate/SKILL.md', '---\nname: delegate\ndescription: Delegates.\ncontext: fork\n---\nLook into it.\n');
    ws.model.script = [{ text: 'The sub-agent looked.', when: fromSubAgent }];
    const r = await run(['-p', '/delegate']);
    expect(r.code).toBe(0);
    expect(ws.model.requests).toHaveLength(1);
    expect(r.stdout).toContain('The sub-agent looked.');
  });

  it('a prompt of an MCP server, with its image; an unknown one is an error', async () => {
    const server = mcpServer(ws);
    ws.writeConfig({ profiles: {}, mcpServers: { test: server } });
    ws.model.script = [{ text: 'Reviewed.' }];
    const r = await run(['-p', '/mcp__test__review 12']);
    expect(r.code).toBe(0);
    const content = ws.model.lastMessages.filter((message) => message.role === 'user').at(-1)!.content;
    expect(JSON.stringify(content)).toContain('Review change 12.');
    expect(JSON.stringify(content)).toContain('image');
    const unknown = await run(['-p', '/mcp__test__nothing']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('There is no MCP prompt /mcp__test__nothing.');
  });
});

describe('the end of a run', () => {
  it('waits for sub-agents in the background and gives their reports to the model', async () => {
    ws.model.script = [
      { tool: task({ background: true }), when: fromMain },
      { text: 'Started it.', when: fromMain },
      { text: 'The report.', delayMs: 300, when: fromSubAgent },
      { text: 'All done with the report.', when: fromMain },
    ];
    const r = await run(['-p', 'go', '--yes']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('All done with the report.');
  });

  it('waits no longer than it may', async () => {
    ws.model.script = [
      { tool: task({ background: true }), when: fromMain },
      { text: 'Started it.', when: fromMain },
      { text: 'Too late.', delayMs: 3000, when: fromSubAgent },
    ];
    const started = Date.now();
    const r = await run(['-p', 'go', '--yes'], { backgroundWaitMs: 200 });
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.stdout).not.toContain('Too late.');
  });

  it('--json-schema: the result as data, from text or from a file', async () => {
    ws.model.script = [{ text: 'The answer.' }, { text: '{"answer": 42}' }];
    const schema = '{"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"]}';
    const inline = await run(['-p', 'x', '--json-schema', schema]);
    expect(inline.code).toBe(0);
    expect(inline.stdout).toContain('"answer": 42');
    ws.write('schema.json', schema);
    ws.model.script = [{ text: 'The answer.' }, { text: '{"answer": 7}' }];
    const fromFile = await run(['-p', 'x', '--json-schema', 'schema.json', '--output-format', 'json']);
    expect(jsonLines(fromFile.stdout)[0]).toMatchObject({ structured_output: { answer: 7 } });
  });

  it('--json-schema that is no object fails the run with a message', async () => {
    ws.model.script = [{ text: 'The answer.' }];
    const r = await run(['-p', 'x', '--json-schema', '[1, 2]', '--output-format', 'json']);
    expect(r.code).toBe(1);
    const [result] = jsonLines(r.stdout);
    expect(result!.errors).toEqual(['The structured output could not be made: --json-schema must be a JSON object.']);
    expect(r.stderr).toContain('The structured output could not be made');
  });

  it('--json-schema is not asked for when the run failed', async () => {
    ws.model.script = [{ status: 401, error: 'bad key' }];
    const r = await run(['-p', 'x', '--json-schema', '{"type":"object"}', '--output-format', 'json']);
    expect(r.code).toBe(1);
    expect(ws.model.requests).toHaveLength(1);
  });

  it('1 when the steps ran out', async () => {
    ws.model.script = [{ tool: { name: 'list_dir', args: {} } }, { tool: { name: 'list_dir', args: {} } }];
    const r = await run(['-p', 'x', '--max-turns', '1', '--output-format', 'json']);
    expect(r.code).toBe(1);
    expect(jsonLines(r.stdout)[0]).toMatchObject({ subtype: 'error_max_turns', is_error: true });
  });

  it('130 when it was stopped with Ctrl+C', async () => {
    const events = new EventEmitter();
    ws.model.script = [{ text: 'slow', delayMs: 3000 }];
    const running = run(['-p', 'x'], { events });
    await new Promise<void>((done) => {
      const check = () => (ws.model.requests.length ? done() : setTimeout(check, 10));
      check();
    });
    events.emit('SIGINT');
    expect((await running).code).toBe(130);
    expect(events.listenerCount('SIGINT')).toBe(0);
  });

  it('--init-only runs the Setup hooks and exits, without asking the model', async () => {
    ws.writeConfig({ profiles: {}, hooks: { Setup: [{ matcher: 'init', command: 'echo setup-ran' }, { matcher: 'maintenance', command: 'echo maintenance-ran' }] } });
    const init = await run(['--init-only']);
    expect(init.code).toBe(0);
    expect(init.stdout.trim()).toBe('setup-ran');
    expect((await run(['--init-only', '--maintenance'])).stdout.trim()).toBe('maintenance-ran');
    ws.writeConfig({ profiles: {}, hooks: { Setup: [{ command: 'node -e "process.exit(1)"' }] } });
    const failing = await run(['--init-only']);
    expect(failing.code).toBe(0);
    expect(failing.stdout).toBe('');
    expect(failing.stderr).toMatch(/hook/i);
    expect(ws.model.requests).toHaveLength(0);
  });

  it('--init gives what the Setup hooks print to the model, and warns about one that fails', async () => {
    ws.writeConfig({ profiles: {}, hooks: { Setup: [{ command: 'echo setup-ran' }, { command: 'node -e "process.exit(1)"' }] } });
    ws.model.script = [{ text: 'ok' }];
    const r = await run(['-p', 'x', '--init']);
    expect(r.code).toBe(0);
    expect(ws.model.lastUserMessage).toContain("Output of the user's hook for setting up the project:\nsetup-ran");
    ws.writeConfig({ profiles: {}, hooks: { Setup: [{ command: 'node -e "process.exit(1)"' }] } });
    ws.model.script = [{ text: 'ok' }];
    const quiet = await run(['-p', 'x', '--maintenance']);
    expect(quiet.code).toBe(0);
    expect(ws.model.lastUserMessage).not.toContain('setting up the project');
  });
});

describe('--permission-prompt-tool', () => {
  it('lets an MCP tool answer the questions for approval', async () => {
    ws.writeConfig({ profiles: {}, mcpServers: { perm: mcpServer(ws) } });
    ws.model.script = [
      { tool: { name: 'write_file', args: { path: 'ok.txt', content: 'allowed' } } },
      { tool: { name: 'shell', args: { command: 'echo nojson' } } },
      { tool: { name: 'shell', args: { command: 'echo broken' } } },
      { tool: { name: 'shell', args: { command: 'echo other' } } },
      { text: 'done' },
    ];
    const r = await run(['-p', 'go', '--permission-prompt-tool', 'mcp__perm__approve', '--output-format', 'json']);
    expect(r.code).toBe(0);
    expect(readFileSync(join(ws.dir, 'ok.txt'), 'utf8')).toBe('allowed');
    const [result] = jsonLines(r.stdout);
    const reasons = (result!.permission_denials as Array<{ reason: string }>).map((denial) => denial.reason).join('\n');
    expect(reasons).toContain('the approval tool said no');
    expect(reasons).toContain('not this one');
    expect(result!.permission_denials).toHaveLength(3);
  });

  it('names the tool it does not find, and ends the servers it had started', async () => {
    // The server says its process id; it would run as long as brain does, were it not ended.
    const pidFile = join(ws.dir, 'server.pid');
    const telling = ["import { writeFileSync } from 'node:fs';", 'writeFileSync(process.env.PID_FILE, String(process.pid));', MCP_SERVER].join('\n');
    ws.writeConfig({ profiles: {}, mcpServers: { perm: { command: process.execPath, args: [ws.write('pid-server.mjs', telling)], env: { PID_FILE: pidFile } } } });
    const r = await run(['-p', 'go', '--permission-prompt-tool', 'mcp__none__approve']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--permission-prompt-tool: there is no MCP tool "mcp__none__approve". Give it as mcp__<server>__<tool>.');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(pid)).toBe(false);
  });
});

describe('more of a run', () => {
  it('system/init names the output style in use', async () => {
    ws.writeConfig({ profiles: {}, outputStyle: 'concise' });
    ws.model.script = [{ text: 'ok' }];
    const r = await run(['-p', 'x', '--output-format', 'stream-json', '--verbose']);
    expect(jsonLines(r.stdout)[0]).toMatchObject({ output_style: 'concise' });
  });

  it('a report that arrives while another one is answered is answered next, without waiting', async () => {
    ws.model.script = [
      { tools: [task({ background: true, description: 'first' }), task({ background: true, description: 'second' })], when: fromMain },
      { text: 'Started both.', when: fromMain },
      { text: 'Report one.', delayMs: 200, when: fromSubAgent },
      { text: 'Report two.', delayMs: 700, when: fromSubAgent },
      { text: 'About the first report.', delayMs: 1500, when: fromMain },
      { text: 'About the second report.', when: fromMain },
      { text: 'Anything else.', when: fromMain },
    ];
    const r = await run(['-p', 'go', '--yes']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('About the second report.');
  });

  it('system/init says "default" when the style of the settings is not there', async () => {
    ws.writeConfig({ profiles: {}, outputStyle: 'no-such-style' });
    ws.model.script = [{ text: 'ok' }];
    const r = await run(['-p', 'x', '--output-format', 'stream-json', '--verbose']);
    expect(jsonLines(r.stdout)[0]).toMatchObject({ output_style: 'default' });
  });

  it('--ide or BRAIN_IDE_PORT without an editor: the run goes on', async () => {
    ws.model.script = [{ text: 'ok' }];
    const r = await run(['-p', 'x'], { env: ws.env({ BRAIN_IDE_PORT: '1' }) });
    expect(r.code).toBe(0);
  });
});
describe('stopping while the background is waited for', () => {
  it('Ctrl+C then ends the run', async () => {
    const events = new EventEmitter();
    ws.model.script = [
      { tool: task({ background: true }), when: fromMain },
      { text: 'Started it.', when: fromMain },
      { text: 'Too late.', delayMs: 3000, when: fromSubAgent },
    ];
    const stdout = new Sink();
    // Long enough that only Ctrl+C can end the wait, however slowly the machine runs.
    const running = run(['-p', 'go', '--yes'], { events, backgroundWaitMs: 20_000, stdout });
    // Ctrl+C only once the answer is out, so that it stops the wait for the background and not the answer.
    await new Promise<void>((done) => {
      const check = () => (stdout.text.includes('Started it.') ? done() : setTimeout(check, 10));
      check();
    });
    const pressed = Date.now();
    events.emit('SIGINT');
    const r = await running;
    // The sub-agent would only be done after 3 s: the run ended because of Ctrl+C.
    expect(Date.now() - pressed).toBeLessThan(2500);
    expect(r.stdout).toContain('Started it.');
    expect(r.stdout).not.toContain('Too late.');
  });
});