import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { resolveProfile } from '../src/config.js';
import { FakeModel, removeDir, runBrain, silentTerminal } from './helpers.js';

/** Runs the built CLI against a fake OpenAI-compatible server that replays scripted answers. */

const model = new FakeModel();
let workDir: string;
const brain = (args: string[], stdin?: string, env?: Record<string, string>) => runBrain(workDir, args, stdin, env);
const endpoint = () => ['--base-url', model.baseURL, '--model', 'm'];

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-test-'));
  await model.start();
});

afterEach(async () => {
  await model.stop();
  await removeDir(workDir);
});

describe('conversation history', () => {
  it('keeps tool calls and results of earlier turns', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'remember me\n');
    model.script = [{ tool: { name: 'read_file', args: { path: 'notes.txt' } } }, { text: 'Read it.' }, { text: 'Second answer.' }];
    const { term } = silentTerminal();
    const profile = resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {});
    const agent = new Agent(profile, { term, approver: new Approver(term, { yes: true }), cwd: workDir, maxSteps: 10, tools: true });

    expect(await agent.send('read notes.txt', new AbortController().signal)).toBe('ok');
    expect(await agent.send('and now?', new AbortController().signal)).toBe('ok');

    const { requests } = model;
    const roles = requests[2]!.body.messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
    // The instructions and the earlier messages are sent unchanged, so servers can reuse what they processed.
    expect(requests[2]!.body.messages[0]!.content).toBe(requests[0]!.body.messages[0]!.content);
    expect(requests[2]!.body.messages[1]!.content).toBe(requests[0]!.body.messages[1]!.content);
    expect(requests[0]!.body.messages[0]!.content).toContain('Files in the working directory: notes.txt');
    expect(requests[0]!.body.messages[0]!.content).toContain('do it and report the result');
    expect(requests[2]!.body.messages[3]!.content).toContain('remember me');
    expect(agent.messages).toHaveLength(6);

    agent.clear();
    model.script = [{ text: 'fresh' }];
    await agent.send('hi', new AbortController().signal);
    expect(requests[3]!.body.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });
});

describe('brain -p against an OpenAI-compatible server', () => {
  it('streams a plain answer to stdout and sends model, key and prompt', async () => {
    model.script = [{ text: 'Hello from the model.' }];
    const r = await brain(['-p', 'say hi', '--base-url', model.baseURL, '--model', 'my-model', '--api-key', 'sk-test', '--no-tools']);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('Hello from the model.\n');
    expect(r.code).toBe(0);
    const request = model.requests[0]!;
    expect(request.auth).toBe('Bearer sk-test');
    expect(request.body.model).toBe('my-model');
    expect(request.body.tools).toBeUndefined();
    const user = request.body.messages.at(-1)!;
    expect(user.role).toBe('user');
    // Every message carries the current local time, so the model can answer "what time is it?".
    expect(user.content).toMatch(/^<context>\nCurrent local time: \w+day, \d{4}-\d\d-\d\d \d\d:\d\d \(.+, UTC[+-]\d\d:\d\d\)\n<\/context>\n\nsay hi$/);
    const system = request.body.messages[0]!;
    expect(system.role).toBe('system');
    expect(system.content).toContain('powered by the model "my-model"');
    expect(system.content).toContain('- Operating system: ');
    // The folder as the system names it: on macOS the temp folder lies behind a link, on Windows it may have a short 8.3 name.
    const shown = /- Working directory: (.*)/.exec(String(system.content))?.[1] ?? '';
    expect(realpathSync.native(shown)).toBe(realpathSync.native(workDir));
    expect(system.content).toContain('You have no tools in this session');
  });

  it('adds piped stdin to the prompt', async () => {
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'summarize', ...endpoint()], 'piped text');
    expect(model.lastUserMessage).toMatch(/<\/context>\n\nsummarize\n\npiped text$/);
  });

  it('runs a read tool and feeds the result back', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'first line\nsecond line\n');
    model.script = [{ tool: { name: 'read_file', args: { path: 'notes.txt' } } }, { text: 'It has two lines.' }];
    const r = await brain(['-p', 'what is in notes.txt?', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('It has two lines.\n');
    expect(r.stderr).toContain('Read notes.txt');
    expect(r.stderr).toContain('2 lines');
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]!.body.tools!.map((t) => t.function.name).sort()).toEqual(
      ['ask_user', 'cron_create', 'cron_delete', 'cron_list', 'edit_file', 'enter_plan_mode', 'enter_worktree', 'exit_plan_mode', 'exit_worktree', 'glob', 'grep', 'list_dir', 'monitor', 'notebook_edit', 'notify', 'read_file', 'schedule_wakeup', 'send_message', 'shell', 'shell_output', 'shell_stop', 'task', 'task_create', 'task_get', 'task_list', 'task_output', 'task_stop', 'task_update', 'view_image', 'web_fetch', 'web_search', 'write_file'].filter((name) => name !== 'ask_user'),
    );
    expect(model.lastToolResult).toContain('1\tfirst line\n2\tsecond line');
  });

  it('finds files with glob and grep', async () => {
    writeFileSync(join(workDir, 'a.ts'), 'const needle = 1;\nconst other = 2;\n');
    writeFileSync(join(workDir, 'b.md'), 'nothing\n');
    model.script = [
      { tool: { name: 'glob', args: { pattern: '*.ts' } } },
      { tool: { name: 'grep', args: { pattern: 'needle' } } },
      { tool: { name: 'grep', args: { pattern: 'NEEDLE', ignore_case: true, context: 1 } } },
      { tool: { name: 'grep', args: { pattern: 'n', files_only: true, glob: '*.md' } } },
      { text: 'done' },
    ];
    await brain(['-p', 'search', ...endpoint()]);
    const results = model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(results).toEqual(['a.ts', 'a.ts:1:const needle = 1;', 'a.ts:1:const needle = 1;\na.ts-2-const other = 2;', 'b.md']);
  });

  it('denies writes when nobody can approve them', async () => {
    model.script = [{ tool: { name: 'write_file', args: { path: 'new.txt', content: 'hi\n' } } }, { text: 'I could not write it.' }];
    const r = await brain(['-p', 'create new.txt', ...endpoint()]);
    expect(existsSync(join(workDir, 'new.txt'))).toBe(false);
    expect(model.lastToolResult).toMatch(/denied/);
    expect(r.stderr).toContain('--yes');
  });

  it('writes, edits and runs shell commands with --yes', async () => {
    model.script = [
      { tool: { name: 'write_file', args: { path: 'sub/new.txt', content: 'hello world\n' } } },
      { tool: { name: 'edit_file', args: { path: 'sub/new.txt', old_string: 'world', new_string: 'brain' } } },
      { tool: { name: 'shell', args: { command: 'echo shell-works' } } },
      { text: 'All done.' },
    ];
    const r = await brain(['-p', 'do it', '--yes', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(workDir, 'sub/new.txt'), 'utf8')).toBe('hello brain\n');
    expect(model.lastToolResult).toMatch(/shell-works\s+Exit code: 0/);
    expect(r.stdout).toBe('All done.\n');
  });

  it('reports a failing shell command with its exit code', async () => {
    model.script = [{ tool: { name: 'shell', args: { command: 'exit 3' } } }, { text: 'failed' }];
    await brain(['-p', 'x', '-y', ...endpoint()]);
    expect(model.lastToolResult).toContain('Exit code: 3');
  });

  it('stops at --max-steps', async () => {
    model.script = Array.from({ length: 5 }, (_, i) => ({ tool: { name: 'list_dir', args: { path: i % 2 ? '.' : './' } } }));
    const r = await brain(['-p', 'loop', '--max-steps', '2', ...endpoint()]);
    expect(model.requests).toHaveLength(2);
    expect(r.stderr).toContain('Stopped after 2 steps');
  });

  it('uses a profile from the config file, including env: keys', async () => {
    model.script = [{ text: 'from profile' }];
    const r = await brain(['config', 'path']);
    const file = r.stdout.trim();
    expect(file).toBe(join(workDir, '.brain-config', 'config.json'));
    mkdirSync(join(workDir, '.brain-config'));
    writeFileSync(
      file,
      JSON.stringify({ default: 'p1', profiles: { p1: { provider: 'openai-compatible', baseURL: model.baseURL, model: 'profile-model', apiKey: 'env:PATH_TEST_KEY', tools: false } } }),
    );
    const answer = await brain(['-p', 'hi'], undefined, { PATH_TEST_KEY: 'sk-from-env' });
    expect(answer.stdout).toBe('from profile\n');
    expect(model.requests[0]!.auth).toBe('Bearer sk-from-env');
    expect(model.requests[0]!.body.model).toBe('profile-model');
    expect(model.requests[0]!.body.tools).toBeUndefined();
  });

  it('explains API errors and exits with 1', async () => {
    model.script = [{ status: 401 }];
    const r = await brain(['-p', 'hi', ...endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('API error 401');
    expect(r.stderr).toContain('check the API key');
  });

  it('tells first-time users how to configure a model', async () => {
    const r = await brain(['-p', 'hi']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('brain config');
  });
});
