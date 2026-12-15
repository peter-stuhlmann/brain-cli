import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import { Approver, PLAN_DENIED } from '../src/approval.js';
import { estimateTokens } from '../src/compact.js';
import { resolveProfile } from '../src/config.js';
import { hookMatches, normalizeHooks, runHooks } from '../src/hooks.js';
import { findImagePaths, formatBytes, imageType, loadImage } from '../src/images.js';
import { bwrapArgs, detectSandbox, sandboxWrapper, seatbeltProfile, writableDirs } from '../src/sandbox.js';
import { runShell } from '../src/tools/shell.js';
import { FakeModel, partsOf, removeDir, runBrain, silentTerminal } from './helpers.js';

const model = new FakeModel();
let workDir: string;
const configDir = () => join(workDir, '.brain-config');
const brain = (args: string[], stdin?: string, env?: Record<string, string>) => runBrain(workDir, args, stdin, env);
const endpoint = () => ['--base-url', model.baseURL, '--model', 'm'];
const toolResults = () => model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const roles = (request = model.requests.at(-1)!) => request.body.messages.map((m) => m.role);
const never = () => new AbortController().signal;
const until = async (condition: () => boolean, ms = 5000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** The smallest valid PNG: one transparent pixel. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

function localAgent(options: Partial<AgentOptions> = {}) {
  const { term, logs } = silentTerminal();
  const profile = resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {});
  const approver = new Approver(term, { yes: true });
  const agent = new Agent(profile, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...options });
  return { agent, approver, logs, text: () => logs.join('\n') };
}

/** Writes the config file the CLI reads in these tests. */
function writeConfig(config: object): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ profiles: {}, ...config }));
}

let savedConfigDir: string | undefined;
beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-extra-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir();
  writeFileSync(join(workDir, 'wait.js'), 'setTimeout(() => console.log("waited"), 700);\n');
  await model.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await model.stop();
  await removeDir(workDir);
});

describe('a message sent while the model works', () => {
  it('reaches the model after its current step and is kept in the conversation', async () => {
    const { agent, logs } = localAgent();
    model.script = [{ tool: { name: 'shell', args: { command: 'node wait.js' } } }, { text: 'Doing both.' }];
    expect(agent.canSteer).toBe(false);
    expect(await agent.steer('too early')).toBe(false);

    const turn = agent.send('do the work', never());
    await until(() => agent.canSteer && model.requests.length === 1);
    const delivered = agent.steer('also add tests');
    expect(await turn).toBe('ok');
    expect(await delivered).toBe(true);

    expect(roles()).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(model.lastUserMessage).toMatch(/^<context>\nCurrent local time: .*\n<\/context>\n\nalso add tests$/);
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(logs).toContain('USER: also add tests');
    expect(agent.canSteer).toBe(false);

    // The next turn sends the conversation with the message in its place.
    model.script = [{ text: 'ok' }];
    await agent.send('thanks', never());
    expect(roles()).toEqual(['system', 'user', 'assistant', 'tool', 'user', 'assistant', 'user']);
  });

  it('makes the model go on when it arrives during the final answer', async () => {
    const { agent } = localAgent();
    model.script = [{ text: 'First answer.', delayMs: 400 }, { text: 'Second answer.' }];
    const turn = agent.send('one', never());
    await until(() => model.requests.length === 1);
    const delivered = agent.steer('two');
    expect(await turn).toBe('ok');
    expect(await delivered).toBe(true);
    expect(model.requests).toHaveLength(2);
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('is not lost when the turn is stopped before the model answers it', async () => {
    const { agent } = localAgent();
    model.script = [{ tool: { name: 'shell', args: { command: 'node wait.js' } } }, { text: 'too late', delayMs: 3000 }];
    const stop = new AbortController();
    const turn = agent.send('look', stop.signal);
    await until(() => model.requests.length === 1);
    const delivered = agent.steer('and hurry'); // while the command runs
    await until(() => model.requests.length === 2); // the model has the message, but has not answered
    stop.abort();
    expect(await turn).toBe('aborted');
    expect(await delivered).toBe(true);
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(String(agent.messages[3]!.content)).toMatch(/and hurry$/);
  });

  it('tells the caller when the turn ended before the message could be passed on', async () => {
    const { agent } = localAgent();
    model.script = [{ text: 'slow answer', delayMs: 3000 }];
    const stop = new AbortController();
    const turn = agent.send('look', stop.signal);
    await until(() => model.requests.length === 1);
    const delivered = agent.steer('never mind');
    stop.abort();
    expect(await turn).toBe('aborted');
    expect(await delivered).toBe(false); // the session then sends it as a message of its own, or hands it back
    expect(agent.messages).toEqual([]);
  });
});

describe('images', () => {
  beforeEach(() => writeFileSync(join(workDir, 'pic.png'), PNG));

  it('knows which files are images and loads them', async () => {
    expect([imageType('a.PNG'), imageType('b.jpeg'), imageType('c.webp'), imageType('d.txt'), imageType('e')]).toEqual(['image/png', 'image/jpeg', 'image/webp', undefined, undefined]);
    const image = await loadImage(join(workDir, 'pic.png'), 'pic.png');
    expect(image).toEqual({ path: 'pic.png', mediaType: 'image/png', data: PNG.toString('base64'), bytes: PNG.length });
    await expect(loadImage(join(workDir, 'wait.js'))).rejects.toThrow(/not an image/);
    writeFileSync(join(workDir, 'huge.png'), Buffer.alloc(5_000_001));
    await expect(loadImage(join(workDir, 'huge.png'), 'huge.png')).rejects.toThrow('huge.png is too large to attach (5.0 MB, the limit is 5.0 MB).');
    expect([formatBytes(70), formatBytes(123_456), formatBytes(2_400_000)]).toEqual(['70 B', '123 KB', '2.4 MB']);
  });

  it('finds image paths that were written or dropped into a message', () => {
    const file = join(workDir, 'pic.png');
    mkdirSync(join(workDir, 'my shots'));
    const spaced = join(workDir, 'my shots', 'screen 1.png');
    writeFileSync(spaced, PNG);
    expect(findImagePaths(`look at ${file} and "${spaced}" please`)).toEqual([file, spaced]);
    expect(findImagePaths(`'${spaced}'`)).toEqual([spaced]);
    // Not a file, not absolute, not an image, or an @ mention (handled elsewhere): no match.
    expect(findImagePaths(`${join(workDir, 'missing.png')} pic.png ${join(workDir, 'wait.js')} @${file}`)).toEqual([]);
  });

  it('sends an attached image to the model as an image, and keeps it with the conversation', async () => {
    model.script = [{ text: 'A pixel.' }];
    const r = await brain(['-p', 'what is on @pic.png ?', '--no-tools', ...endpoint()]);
    const content = model.lastMessages.at(-1)!.content;
    expect(content).toEqual([
      { type: 'text', text: expect.stringMatching(/what is on @pic\.png \?$/) },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } },
    ]);
    expect(r.stderr).toContain('attached pic.png (image, 70 B)');
    const saved = readdirSync(join(configDir(), 'sessions'));
    const session = JSON.parse(readFileSync(join(configDir(), 'sessions', saved[0]!), 'utf8'));
    expect(session.title).toBe('what is on @pic.png ?');
    expect(JSON.stringify(session.messages)).toContain(PNG.toString('base64'));

    // It is sent again when the conversation continues.
    model.script = [{ text: 'Still a pixel.' }];
    await brain(['-p', 'and now?', '--continue', '--no-tools', ...endpoint()]);
    expect(partsOf(model.lastMessages[1])[1]).toEqual({ type: 'image_url', image_url: { url: expect.stringContaining('base64,iVBOR') } });
  });

  it('attaches an image whose full path stands in the message, and says what it could not attach', async () => {
    writeFileSync(join(workDir, 'huge.png'), Buffer.alloc(5_000_001));
    model.script = [{ text: 'ok' }];
    const r = await brain(['-p', `compare ${join(workDir, 'pic.png')} with @huge.png`, '--no-tools', ...endpoint()]);
    const content = partsOf(model.lastMessages.at(-1));
    expect(content.filter((part) => part.type === 'image_url')).toHaveLength(1);
    expect(r.stderr).toContain('huge.png is too large to attach');
  });

  it('lets the model look at an image file', async () => {
    model.script = [{ tool: { name: 'view_image', args: { path: 'pic.png' } } }, { text: 'I see one pixel.' }, { tool: { name: 'read_file', args: { path: 'pic.png' } } }, { text: 'ok' }];
    const r = await brain(['-p', 'look at pic.png', ...endpoint()]);
    expect(r.stdout).toBe('I see one pixel.\n');
    expect(roles(model.requests[1])).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(String(model.requests[1]!.body.messages[3]!.content)).toBe('The image pic.png (70 B) is shown to you in the next message.');
    expect(model.requests[1]!.body.messages[4]!.content).toEqual([
      { type: 'text', text: 'This is the image pic.png that you asked to see.' },
      { type: 'image_url', image_url: { url: expect.stringContaining('data:image/png;base64,iVBOR') } },
    ]);
    expect(r.stderr).toContain('Look at pic.png');
    // Reading it as text points to the right tool instead of failing as "binary".
    await brain(['-p', 'read it', ...endpoint()]);
    expect(toolResults().at(-1)).toBe('pic.png is an image. Use view_image to look at it.');
  });

  it('does not let image data distort the size estimate', () => {
    const big = 'A'.repeat(400_000);
    const message = { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'file', data: big, mediaType: 'image/png' }] };
    expect(estimateTokens(message)).toBeGreaterThan(1500);
    expect(estimateTokens(message)).toBeLessThan(1600);
  });
});

describe('sub-agents', () => {
  it('work on a task in their own conversation and return only the report', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'the answer is 42\n');
    const { agent, text } = localAgent();
    model.script = [
      { tool: { name: 'task', args: { description: 'find the answer', prompt: 'Find the answer in the text files.' } }, usage: { input: 100, output: 10 } },
      { tool: { name: 'grep', args: { pattern: 'answer' } }, usage: { input: 1000, output: 20 } },
      { text: 'REPORT: a.txt:1 says 42.', usage: { input: 1100, output: 30 } },
      { text: 'It is 42.', usage: { input: 200, output: 5 } },
    ];
    expect(await agent.send('what is the answer?', never())).toBe('ok');

    const [main1, sub1, sub2, main2] = model.requests.map((request) => request.body);
    expect(main1!.tools!.map((t) => t.function.name)).toContain('task');
    expect(roles(model.requests[1])).toEqual(['system', 'user']);
    expect(sub1!.messages[0]!.content).toContain('You are working as a sub-agent');
    expect(sub1!.messages[1]!.content).toMatch(/Find the answer in the text files\.$/);
    expect(sub1!.tools!.map((t) => t.function.name).sort()).toEqual(['glob', 'grep', 'list_dir', 'read_file', 'view_image', 'web_fetch', 'web_search']);
    expect(sub2!.messages.at(-1)!.content).toBe('a.txt:1:the answer is 42');
    expect(main2!.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringMatching(/^REPORT: a\.txt:1 says 42\.\n\n\(Sub-agent agent\d+: send_message/) });
    // The main conversation holds the task and its report, not the sub-agent's steps.
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(JSON.stringify(agent.messages)).not.toContain('a.txt:1:the answer is 42');
    // Its tokens count for the session.
    expect(agent.usage).toEqual({ requests: 4, input: 2400, cached: 0, cacheWrite: 0, output: 65 });
    expect(text()).toContain('1 tool call · 2.1k tokens');
  });

  it('may change things only when asked for the general kind', async () => {
    const { agent } = localAgent();
    model.script = [
      { tool: { name: 'task', args: { description: 'write a file', prompt: 'Create out.txt with "done".', type: 'general' } } },
      { tool: { name: 'write_file', args: { path: 'out.txt', content: 'done\n' } } },
      { text: 'Created out.txt.' },
      { text: 'Done.' },
    ];
    await agent.send('do it', never());
    const names = model.requests[1]!.body.tools!.map((t) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['write_file', 'edit_file', 'shell']));
    expect(names).not.toContain('todo_write');
    expect(readFileSync(join(workDir, 'out.txt'), 'utf8')).toBe('done\n');
    // What a sub-agent changed is undone with the turn.
    expect(agent.undo()).toEqual(['out.txt']);
    expect(existsSync(join(workDir, 'out.txt'))).toBe(false);
  });

  it('report a failure to the main model instead of ending the turn', async () => {
    const { agent } = localAgent();
    model.script = [{ tool: { name: 'task', args: { description: 'x', prompt: 'y' } } }, { status: 400, error: 'the sub request failed' }, { text: 'The sub-agent failed.' }];
    expect(await agent.send('go', never())).toBe('ok');
    expect(toolResults()[0]).toContain('the sub request failed');
  });
});

describe('hooks', () => {
  /** A hook that records what it was given and then behaves as told. */
  const hookFile = (name: string, body: string) => {
    const file = join(workDir, name);
    writeFileSync(
      file,
      `const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  fs.appendFileSync(${JSON.stringify(join(workDir, 'hooks.log'))}, JSON.stringify({ ...event, env: { tool: process.env.BRAIN_TOOL, file: process.env.BRAIN_FILE, event: process.env.BRAIN_EVENT } }) + '\\n');
  ${body}
});
`,
    );
    return `node ${name}`;
  };
  const hookLog = () => (existsSync(join(workDir, 'hooks.log')) ? readFileSync(join(workDir, 'hooks.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

  it('reads both ways of writing the setting', () => {
    expect(
      normalizeHooks({
        PreToolUse: [{ matcher: 'shell', command: 'check' }, { command: '' }, 'nonsense'],
        PostToolUse: [{ matcher: 'edit_file|write_file', hooks: [{ type: 'command', command: 'format', timeout: 5 }, { type: 'command' }] }],
        Unknown: [{ command: 'x' }],
        Stop: 'no list',
      }),
    ).toEqual({
      PreToolUse: [{ matcher: 'shell', command: 'check', timeout: undefined }],
      PostToolUse: [{ matcher: 'edit_file|write_file', command: 'format', timeout: 5 }],
    });
    expect(normalizeHooks(undefined)).toEqual({});
  });

  it('matches tools by their whole name', () => {
    expect(hookMatches(undefined, 'shell')).toBe(true);
    expect(hookMatches('*', undefined)).toBe(true);
    expect(hookMatches('edit_file|write_file', 'write_file')).toBe(true);
    expect(hookMatches('edit', 'edit_file')).toBe(false);
    expect(hookMatches('mcp__.*', 'mcp__github__search')).toBe(true);
    expect(hookMatches('shell', undefined)).toBe(false);
    expect(hookMatches('(', 'shell')).toBe(false);
  });

  it('runs them with the event as JSON, and reads the exit code', async () => {
    const ok = hookFile('ok.js', "console.log('all good');");
    const block = hookFile('block.js', "console.error('not allowed'); process.exit(2);");
    const broken = hookFile('broken.js', "console.error('oops'); process.exit(1);");
    const context = { cwd: workDir, sessionId: 's1' };

    const passed = await runHooks({ PreToolUse: [{ command: ok }, { matcher: 'other', command: block }] }, 'PreToolUse', { tool_name: 'shell', tool_input: { command: 'ls', path: 'x.txt' } }, context);
    // What a hook simply prints before a tool call is not given to the model (as in Claude Code); JSON would be.
    expect(passed).toEqual({ blocked: false, reason: '', output: '', warnings: [] });
    expect(hookLog()).toEqual([
      { hook_event_name: 'PreToolUse', session_id: 's1', cwd: workDir, tool_name: 'shell', tool_input: { command: 'ls', path: 'x.txt' }, env: { tool: 'shell', file: 'x.txt', event: 'PreToolUse' } },
    ]);

    const blocked = await runHooks({ PreToolUse: [{ command: broken }, { command: block }, { command: ok }] }, 'PreToolUse', { tool_name: 'shell' }, context);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('not allowed');
    expect(blocked.warnings).toEqual([`Hook "${broken}" exited with code 1: oops`]);
    expect(blocked.output).toBe(''); // the hooks run at the same time; plain output is no context here
    expect(await runHooks({}, 'Stop', {}, context)).toEqual({ blocked: false, reason: '', output: '', warnings: [] });
  });

  it('can block a tool call, and can report on one that ran', async () => {
    writeConfig({
      hooks: {
        PreToolUse: [{ matcher: 'shell', command: hookFile('guard.js', "if (event.tool_input.command.includes('danger')) { console.error('danger is not allowed here'); process.exit(2); }") }],
        PostToolUse: [{ matcher: 'write_file', command: hookFile('lint.js', "console.error('line 1: missing semicolon'); process.exit(2);") }],
      },
    });
    model.script = [
      { tool: { name: 'shell', args: { command: 'echo danger' } } },
      { tool: { name: 'shell', args: { command: 'echo fine' } } },
      { tool: { name: 'write_file', args: { path: 'a.js', content: 'let a = 1\n' } } },
      { text: 'done' },
    ];
    const r = await brain(['-p', 'x', '--yes', ...endpoint()]);
    const results = toolResults();
    expect(results[0]).toContain('A hook of the user blocked this call: danger is not allowed here');
    expect(results[1]).toContain('fine');
    expect(results[2]).toBe('Created a.js (1 line).\n\nA check of the user that runs after this kind of call reported:\nline 1: missing semicolon');
    expect(r.stderr).toContain('A hook reported: line 1: missing semicolon');
    expect(hookLog().map((entry) => `${entry.hook_event_name}:${entry.tool_name}`)).toEqual(['PreToolUse:shell', 'PreToolUse:shell', 'PostToolUse:write_file']);
    expect(hookLog()[2].tool_response).toBe('Created a.js (1 line).');
  });

  it('can add to a message, or refuse it', async () => {
    writeConfig({
      hooks: {
        SessionStart: [{ command: hookFile('start.js', "console.log('Branch policy: never push to main.');") }],
        UserPromptSubmit: [{ command: hookFile('prompt.js', "if (event.prompt.includes('secret')) { console.error('do not paste secrets'); process.exit(2); } console.log('Ticket: ABC-123');") }],
      },
    });
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'hello', '--no-tools', ...endpoint()]);
    expect(model.lastUserMessage).toContain("Note: Output of the user's hook for the start of a session:\nBranch policy: never push to main.");
    expect(model.lastUserMessage).toContain("Note: Output of the user's hook for new messages:\nTicket: ABC-123");

    const refused = await brain(['-p', 'my secret is 123', '--no-tools', ...endpoint()]);
    expect(refused.stderr).toContain('A hook blocked this message: do not paste secrets');
    expect(refused.code).toBe(1);
    expect(model.requests).toHaveLength(1);
  });

  it('can send the model back to work when it wants to stop', async () => {
    // Blocks the first time only, like a test run that fails once.
    const marker = JSON.stringify(join(workDir, 'stopped-once'));
    writeConfig({ hooks: { Stop: [{ command: hookFile('stop.js', `if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); console.error('2 tests fail'); process.exit(2); }`) }] } });
    model.script = [{ text: 'All done.' }, { text: 'Fixed the tests.' }];
    const r = await brain(['-p', 'do it', '--no-tools', ...endpoint()]);
    expect(model.requests).toHaveLength(2);
    expect(model.lastUserMessage).toContain('Deal with it before you stop:\n2 tests fail');
    expect(r.stdout).toBe('All done.\nFixed the tests.\n');
    expect(r.stderr).toContain('A hook sends the model back to work: 2 tests fail');
  });

  it('gives up sending the model back after eight rounds', async () => {
    writeConfig({ hooks: { Stop: [{ command: hookFile('never.js', "console.error('still failing'); process.exit(2);") }] } });
    model.script = Array.from({ length: 12 }, (_, i) => ({ text: `attempt ${i}` }));
    await brain(['-p', 'do it', '--no-tools', ...endpoint()]);
    expect(model.requests).toHaveLength(9);
  });
});

describe('sandbox', () => {
  it('builds the bubblewrap arguments', () => {
    const args = bwrapArgs('/work/project', {}, '/nonexistent-home');
    expect(args.slice(0, 7)).toEqual(['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']);
    expect(args).toContain('--unshare-net');
    expect(args.slice(-4)).toEqual(['--die-with-parent', '--new-session', '--chdir', '/work/project']);
    expect(bwrapArgs('/work/project', { network: true }, '/nonexistent-home')).not.toContain('--unshare-net');
    expect(writableDirs('/work/project', { write: ['/data/cache'] })).toEqual(expect.arrayContaining(['/work/project', '/data/cache']));
  });

  it('builds the macOS profile', () => {
    const profile = seatbeltProfile('/Users/me/my "project"', {}, '/nonexistent-home');
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(subpath "/Users/me/my \\"project\\"")');
    expect(profile).toContain('(deny network*)');
    expect(seatbeltProfile('/p', { network: true }, '/nonexistent-home')).not.toContain('(deny network*)');
    const wrapped = sandboxWrapper('seatbelt', '/p')('sh', ['-c', 'ls']);
    expect(wrapped.file).toBe('/usr/bin/sandbox-exec');
    expect(wrapped.args.slice(-3)).toEqual(['sh', '-c', 'ls']);
    expect(sandboxWrapper('bwrap', '/p')('sh', ['-c', 'ls']).args.slice(-3)).toEqual(['sh', '-c', 'ls']);
  });

  it('hides the folders that hold secrets', () => {
    const home = join(workDir, 'home');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.netrc'), 'machine x');
    const args = bwrapArgs('/p', {}, home);
    expect(args.join(' ')).toContain(`--tmpfs ${realpathSync(join(home, '.ssh'))}`);
    expect(args.join(' ')).toContain(`--ro-bind /dev/null ${realpathSync(join(home, '.netrc'))}`);
    expect(seatbeltProfile('/p', {}, home)).toContain('(deny file-read* (subpath ');
  });

  it('is refused where the system offers none', async () => {
    expect(detectSandbox('win32')).toEqual({ reason: expect.stringContaining('macOS and Linux only') });
    if (process.platform === 'win32') {
      model.script = [{ text: 'never' }];
      const r = await brain(['-p', 'x', '--sandbox', ...endpoint()]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('The sandbox is available on macOS and Linux only');
      expect(model.requests).toHaveLength(0); // nothing runs unprotected
    }
  });

  it('lets sandboxed commands run without asking, but not in plan mode', async () => {
    const approver = new Approver(silentTerminal().term);
    expect(await approver.request({ kind: 'shell', subject: 'npm install', sandboxed: true })).toBeNull();
    approver.mode = 'plan';
    expect(await approver.request({ kind: 'shell', subject: 'npm install', sandboxed: true })).toBe(PLAN_DENIED);
  });

  const bubblewrap = (() => {
    if (process.platform !== 'linux') return false;
    try {
      execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.runIf(bubblewrap)('really confines commands on Linux', async () => {
    const wrap = sandboxWrapper('bwrap', workDir);
    const outside = join(homedir(), `brain-sandbox-test-${process.pid}`);
    const inside = await runShell('echo yes > inside.txt && cat inside.txt', workDir, 20_000, undefined, { wrap });
    expect(inside).toMatchObject({ code: 0, stdout: 'yes\n' });
    expect(readFileSync(join(workDir, 'inside.txt'), 'utf8')).toBe('yes\n');

    // Settings of an editor cannot be made in the project, and no empty folder is left for them after.
    expect(existsSync(join(workDir, '.idea'))).toBe(false);
    expect((await runShell('mkdir -p .idea/run || exit 9', workDir, 20_000, undefined, { wrap })).code).toBe(9);
    expect(existsSync(join(workDir, '.idea'))).toBe(false);

    const escape = await runShell(`echo no > ${outside}`, workDir, 20_000, undefined, { wrap });
    expect(escape.code).not.toBe(0);
    expect(existsSync(outside)).toBe(false);
    expect((await runShell('echo no > /etc/brain-test', workDir, 20_000, undefined, { wrap })).code).not.toBe(0);

    // No network: not even the loopback of the host, where a server of this test listens.
    const site = createServer((_req, res) => res.end('reachable'));
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
    try {
      const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
      const fetchIt = `node -e "fetch('${url}').then(() => process.exit(0), () => process.exit(7))"`;
      expect((await runShell(fetchIt, workDir, 20_000)).code).toBe(0);
      expect((await runShell(fetchIt, workDir, 20_000, undefined, { wrap })).code).toBe(7);
      expect((await runShell(fetchIt, workDir, 20_000, undefined, { wrap: sandboxWrapper('bwrap', workDir, { network: true }) })).code).toBe(0);
    } finally {
      await new Promise((done) => site.close(done));
    }

    // What usually holds secrets cannot be read.
    const ssh = join(homedir(), '.ssh');
    const hadSsh = existsSync(ssh);
    if (!hadSsh) mkdirSync(ssh, { recursive: true });
    writeFileSync(join(ssh, `brain-test-${process.pid}`), 'private key');
    try {
      const freshWrap = sandboxWrapper('bwrap', workDir);
      const read = await runShell(`cat ${join(ssh, `brain-test-${process.pid}`)}`, workDir, 20_000, undefined, { wrap: freshWrap });
      expect(read.code).not.toBe(0);
      expect(read.output).not.toContain('private key');
    } finally {
      rmSync(join(ssh, `brain-test-${process.pid}`), { force: true });
      if (!hadSsh) rmSync(ssh, { recursive: true, force: true });
    }
  });

  it.runIf(bubblewrap)('runs the shell tool in the sandbox without asking, and asks for the way out', async () => {
    const outside = join(homedir(), `brain-sandbox-cli-${process.pid}`);
    model.script = [
      { tool: { name: 'shell', args: { command: 'echo in > in.txt && echo written' } } },
      { tool: { name: 'shell', args: { command: `echo out > ${outside}` } } },
      { tool: { name: 'shell', args: { command: `echo out > ${outside}`, unsandboxed: true } } },
      { text: 'done' },
    ];
    const r = await brain(['-p', 'x', '--sandbox', ...endpoint()]);
    expect(r.code).toBe(0);
    const results = toolResults();
    expect(results[0]).toMatch(/^written\nExit code: 0$/);
    expect(results[1]).toContain('This command ran in a sandbox');
    expect(results[1]).not.toMatch(/Exit code: 0$/);
    expect(results[2]).toMatch(/denied/); // outside the sandbox the user is asked, and nobody is there
    expect(existsSync(outside)).toBe(false);
    expect(model.requests[0]!.body.tools!.find((t) => t.function.name === 'shell')!.function.parameters.properties).toHaveProperty('unsandboxed');
  });
});
