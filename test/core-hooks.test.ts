import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { describeHook, hookCondition, hookMatches, mergeHooks, normalizeHooks, runHooks, type Hook, type HookConfig, type HookContext, type HookEvent } from '../src/hooks.js';
import { removeDir } from './helpers.js';

/** Hooks of every kind: commands (Node scripts, no shell), web addresses on 127.0.0.1, checks by the model, and MCP tools. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-core-hooks-'));
});
afterEach(async () => {
  await removeDir(dir);
});

/** A hook that runs a Node script: `body` sees the event as `event`. */
const script = (body: string, more: Partial<Hook> = {}): Hook => {
  const file = join(dir, `hook-${Math.random().toString(36).slice(2)}.cjs`);
  writeFileSync(file, `let input = ''; process.stdin.on('data', (d) => (input += d)); process.stdin.on('end', () => { const event = JSON.parse(input); ${body} });`);
  return { command: process.execPath, args: [file], ...more };
};
const print = (value: unknown) => `process.stdout.write(${JSON.stringify(typeof value === 'string' ? value : JSON.stringify(value))});`;
const context = (over: Partial<HookContext> = {}): HookContext => ({ cwd: dir, sessionId: 's1', ...over });
const run = (event: HookEvent, hooks: Hook[], details: Record<string, unknown> = {}, over: Partial<HookContext> = {}) => runHooks({ [event]: hooks }, event, details, context(over));

describe('reading the hooks setting', () => {
  it('reads the plain and the nested form, and skips what lacks what its kind needs', () => {
    const config = normalizeHooks({
      PreToolUse: [
        { matcher: 'shell', command: 'check', args: ['a', 1], shell: 'bash', timeout: 5, if: 'shell:git', statusMessage: 'Checking', once: true, async: true, onFailure: 'block', env: { X: '1' } },
        { matcher: 'edit_file|write_file', hooks: [{ type: 'command', command: 'fmt' }, { type: 'http', url: 'http://h', headers: { A: 1 }, allowedEnvVars: ['T'] }, 'junk', { type: 'unknown', command: 'x' }] },
        { hooks: [{ type: 'prompt', prompt: 'ok?', model: 'small' }, { type: 'agent', prompt: '  ' }, { type: 'mcp_tool', server: 's', tool: 't', input: { a: '${cwd}' } }, { type: 'mcp_tool', server: 's' }] },
        null,
        [],
        { command: '   ' },
        { type: 'http', command: 'ignored', url: 'http://u', timeout: -1, onFailure: 'continue', headers: ['x'], input: ['y'] },
      ],
      Stop: 'not a list',
      SessionEnd: [{ command: '' }],
      NotAnEvent: [{ command: 'x' }],
    });
    expect(config).toEqual({
      PreToolUse: [
        { matcher: 'shell', command: 'check', args: ['a', '1'], shell: 'bash', timeout: 5, if: 'shell:git', statusMessage: 'Checking', once: true, async: true, onFailure: 'block' },
        { matcher: 'edit_file|write_file', command: 'fmt', timeout: undefined },
        { matcher: 'edit_file|write_file', type: 'http', url: 'http://h', headers: { A: '1' }, allowedEnvVars: ['T'], timeout: undefined },
        { matcher: undefined, type: 'prompt', prompt: 'ok?', model: 'small', timeout: undefined },
        { matcher: undefined, type: 'mcp_tool', server: 's', tool: 't', input: { a: '${cwd}' }, timeout: undefined },
        { matcher: undefined, type: 'http', url: 'http://u', timeout: undefined },
      ],
    });
    expect(normalizeHooks(null)).toEqual({});
    expect(normalizeHooks(['x'])).toEqual({});
  });

  it('runs the same hook named twice only once', () => {
    const merged = mergeHooks({ Stop: [{ command: 'a' }, { command: 'a', matcher: '' }] }, { Stop: [{ command: 'a' }, { command: 'b' }], SessionEnd: [{ command: 'c' }] });
    expect(merged).toEqual({ Stop: [{ command: 'a' }, { command: 'b' }], SessionEnd: [{ command: 'c' }] });
  });

  it('describes each kind of hook in a few words', () => {
    expect(describeHook({ type: 'http', url: 'http://x' })).toBe('POST http://x');
    expect(describeHook({ type: 'prompt', prompt: 'is it\n  done?' })).toBe('asks the model: is it done?');
    expect(describeHook({ type: 'agent' })).toBe('asks the model: ');
    expect(describeHook({ type: 'mcp_tool', server: 's', tool: 't' })).toBe('calls s/t');
    expect(describeHook({ command: 'node', args: ['a.js', 'b'] })).toBe('node a.js b');
    expect(describeHook({})).toBe('');
  });
});

describe('which hooks apply', () => {
  it('matches names, lists and patterns', () => {
    expect(hookMatches(undefined, 'x')).toBe(true);
    expect(hookMatches('*', undefined)).toBe(true);
    expect(hookMatches('shell', undefined)).toBe(false);
    expect(hookMatches('edit_file | write_file', 'write_file')).toBe(true);
    expect(hookMatches('edit_file', 'edit_files')).toBe(false);
    expect(hookMatches('^mcp__.*', 'mcp__gh__x')).toBe(true);
    expect(hookMatches('([', 'x')).toBe(false);
  });

  it('checks the further condition of a tool hook', () => {
    expect(hookCondition(undefined, undefined, {})).toBe(true);
    expect(hookCondition('shell', undefined, {})).toBe(false);
    expect(hookCondition('not valid!', 'shell', {})).toBe(false);
    expect(hookCondition('mcp', 'read_file', {})).toBe(false);
    expect(hookCondition('mcp', 'mcp__gh__x', {})).toBe(true);
    expect(hookCondition('mcp:GH/x', 'mcp__gh__x', {})).toBe(true);
    expect(hookCondition('mcp:other', 'mcp__gh__x', {})).toBe(false);
    expect(hookCondition('edit', 'write_file', { path: 'a' })).toBe(true);
    expect(hookCondition('read', 'grep', null)).toBe(true);
    expect(hookCondition('web', 'shell', {})).toBe(false);
    expect(hookCondition('toString', 'shell', {})).toBe(false);
    expect(hookCondition('Bash(*)', 'shell', { command: 'x' })).toBe(true);
    expect(hookCondition('Bash(git push:*)', 'shell', { command: 'cd x && git push -f' })).toBe(true);
    expect(hookCondition('shell:npm run', 'shell', { command: 'NPM run build' })).toBe(true);
    expect(hookCondition('shell:git', 'shell', { command: 'ls' })).toBe(false);
    expect(hookCondition('shell:git', 'shell', {})).toBe(false);
  });

  it('matches paths by glob, by their end, and addresses by a part', () => {
    expect(hookCondition('Edit(*.ts)', 'edit_file', { path: 'src\\a.ts' })).toBe(true);
    expect(hookCondition('Edit(./src/**)', 'edit_file', { path: './src/x/y.js' })).toBe(true);
    expect(hookCondition('Edit(config.json)', 'edit_file', { path: 'C:/p/config.json' })).toBe(true);
    expect(hookCondition('Edit(*.md)', 'edit_file', { path: 'a.ts' })).toBe(false);
    expect(hookCondition('Edit(*.ts)', 'edit_file', {})).toBe(false);
    expect(hookCondition('web_fetch(domain:example.com)', 'web_fetch', { url: 'https://docs.example.com/x' })).toBe(true);
    expect(hookCondition('web_fetch(other.org)', 'web_fetch', { url: 'https://example.com' })).toBe(false);
  });
});

describe('command hooks', () => {
  it('get the event as JSON and the session in their environment', async () => {
    const env = '[process.env.BRAIN_EVENT, process.env.BRAIN_TOOL, process.env.BRAIN_FILE, process.env.BRAIN_EFFORT, process.env.CLAUDE_PROJECT_DIR, process.env.OWN]';
    const hook = script(`process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: JSON.stringify({ ...event, env: ${env} }) } }));`, { env: { OWN: 'own' } });
    const outcome = await run('PostToolUse', [hook], { tool_name: 'edit_file', tool_input: { path: 'a.ts' } }, { transcriptPath: 't.jsonl', permissionMode: 'plan', effort: 'high' });
    const seen = JSON.parse(outcome.output);
    expect(seen).toMatchObject({ hook_event_name: 'PostToolUse', session_id: 's1', cwd: dir, transcript_path: 't.jsonl', permission_mode: 'plan', effort: { level: 'high' }, tool_name: 'edit_file' });
    expect(seen.env).toEqual(['PostToolUse', 'edit_file', 'a.ts', 'high', dir, 'own']);
  });

  it('give plain output to the model only at the events where that is meant', async () => {
    expect((await run('SessionStart', [script(print('remember this'))])).output).toBe('remember this');
    expect((await run('Stop', [script(print('only for the log'))])).output).toBe('');
    expect((await run('SessionStart', [script(print('[1, 2]'))])).output).toBe('[1, 2]');
    expect((await run('SessionStart', [script(print('{ broken'))])).output).toBe('{ broken');
  });

  it('read a JSON answer: stop everything, a message for the user, and context', async () => {
    const outcome = await run('Stop', [script(print({ continue: false, systemMessage: 'Tests are red', hookSpecificOutput: { additionalContext: 'more' } })), script(print({ continue: false, stopReason: 'second' }))]);
    expect(outcome).toMatchObject({ halt: 'A hook asked to stop.', notices: ['Tests are red'], output: 'more' });
    expect((await run('Stop', [script(print({ continue: false, stopReason: 'Enough' }))])).halt).toBe('Enough');
  });

  it('decide about a tool call, the older way of writing it included', async () => {
    const decide = (answer: unknown) => run('PreToolUse', [script(print(answer))], { tool_name: 'shell' });
    expect(await decide({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { command: 'ls' } } })).toMatchObject({ permission: 'allow', updatedInput: { command: 'ls' }, blocked: false });
    expect(await decide({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'no' } })).toMatchObject({ permission: 'deny', blocked: true, reason: 'no' });
    expect(await decide({ hookSpecificOutput: { permissionDecision: 'ask', updatedInput: 'not an object' } })).toEqual({ blocked: false, reason: '', output: '', warnings: [], permission: 'ask' });
    expect(await decide({ decision: 'approve' })).toMatchObject({ permission: 'allow' });
    expect(await decide({ decision: 'block' })).toMatchObject({ permission: 'deny', reason: 'a hook denied it' });
    expect((await decide({ hookSpecificOutput: { permissionDecision: 'maybe' } })).permission).toBeUndefined();
    expect((await decide({ decision: 'other' })).permission).toBeUndefined();
  });

  it('answer a request for approval', async () => {
    const answer = (decision: unknown, reason?: string) => run('PermissionRequest', [script(print({ reason, hookSpecificOutput: { decision } }))], { tool_name: 'shell' });
    expect(await answer({ behavior: 'allow' })).toMatchObject({ permission: 'allow', blocked: false });
    expect(await answer({ behavior: 'deny', message: 'not here' })).toMatchObject({ permission: 'deny', reason: 'not here' });
    expect(await answer({ behavior: 'deny' }, 'general reason')).toMatchObject({ reason: 'general reason' });
    expect(await answer({ behavior: 'deny' })).toMatchObject({ reason: 'a hook denied it' });
    expect((await answer('nonsense')).permission).toBeUndefined();
  });

  it('block where blocking makes sense, and replace the output of a tool', async () => {
    expect(await run('UserPromptSubmit', [script(print({ decision: 'block', reason: 'not that' }))])).toMatchObject({ blocked: true, reason: 'not that' });
    expect(await run('UserPromptSubmit', [script(print({ decision: 'block' }))])).toMatchObject({ reason: 'no reason given' });
    expect((await run('Notification', [script(print({ decision: 'block' }))])).blocked).toBe(false);
    expect((await run('PostToolUse', [script(print({ hookSpecificOutput: { updatedToolOutput: 'shorter' } }))], { tool_name: 'x' })).updatedOutput).toBe('shorter');
    expect((await run('PostToolUse', [script(print({ hookSpecificOutput: { updatedToolOutput: 5 } }))], { tool_name: 'x' })).updatedOutput).toBeUndefined();
  });

  it('block with exit code 2, and report other exit codes', async () => {
    expect(await run('Stop', [script(`process.stderr.write('tests fail'); process.exit(2);`)])).toMatchObject({ blocked: true, reason: 'tests fail' });
    expect(await run('Stop', [script(`${print({ continue: false })} process.exit(2);`)])).toMatchObject({ blocked: true, reason: '{"continue":false}', halt: 'A hook asked to stop.' });
    expect(await run('Stop', [script('process.exit(2);')])).toMatchObject({ reason: 'no reason given' });
    expect(await run('Notification', [script(`process.stderr.write('just so you know'); process.exit(2);`)])).toMatchObject({ blocked: false, notices: ['just so you know'] });
    expect((await run('Notification', [script('process.exit(2);')])).notices).toBeUndefined();
  });

  it('warn about a hook that failed, or block where the hook says so', async () => {
    const failing = script(`process.stderr.write('first line\\nsecond'); process.exit(3);`);
    const warned = await run('Stop', [failing]);
    expect(warned.blocked).toBe(false);
    expect(warned.warnings[0]).toMatch(/^Hook ".+" exited with code 3: first line$/);
    expect((await run('Stop', [script('process.exit(4);')])).warnings[0]).toMatch(/exited with code 4$/);
    expect(await run('Stop', [{ ...failing, onFailure: 'block' }])).toMatchObject({ blocked: true, reason: 'first line\nsecond' });
    // Where nothing can be blocked, a hook that fails is only reported.
    expect((await run('Notification', [{ ...failing, onFailure: 'block' }])).warnings[0]).toMatch(/exited with code 3: first line$/);
    const slow = script('setTimeout(() => {}, 20000);', { timeout: 0.3 });
    expect((await run('Stop', [slow])).warnings[0]).toMatch(/timed out$/);
    expect(await run('Stop', [{ ...slow, onFailure: 'block' }])).toMatchObject({ blocked: true, reason: 'the hook took too long' });
    expect((await run('Stop', [{ command: 'no-such-program-brain-test', args: [] }])).warnings[0]).toMatch(/exited with code unknown: Failed to start/);
    expect((await run('Stop', [{ args: ['-e', '0'] }])).warnings).toEqual(['Hook " -e 0" has no command to run.']);
  });

  it('run a command line in the shell, or in bash when asked', async () => {
    expect((await run('Stop', [{ command: 'exit 5' }])).warnings[0]).toBe('Hook "exit 5" exited with code 5');
    // Whether there is a working bash differs from machine to machine; the hook fares as bash itself does.
    let bash = true;
    try {
      execFileSync('bash', ['-c', 'exit 0'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      bash = false;
    }
    const outcome = await run('SessionStart', [{ command: 'echo from-bash', shell: 'bash' }]);
    if (bash) expect(outcome.output).toBe('from-bash');
    else expect(outcome.warnings[0]).toMatch(/^Hook "echo from-bash" exited with code /);
  });

  it('run once per session when marked so, and report later when not waited for', async () => {
    const ran = new Set<Hook>();
    const once = script(print('once'), { once: true });
    expect((await run('SessionStart', [once], {}, { ran })).output).toBe('once');
    expect((await run('SessionStart', [once], {}, { ran })).output).toBe('');
    const later: string[] = [];
    const reported = new Promise<void>((done) => {
      const background = script(`process.stderr.write('lint: 2 warnings'); process.exit(2);`, { async: true });
      const silent = script('process.exit(0);', { async: true });
      void run('Stop', [background, silent], {}, { later: (text) => (later.push(text), done()) }).then((outcome) => expect(outcome.blocked).toBe(false));
    });
    await reported;
    expect(later[0]).toMatch(/^A hook of the user that ran in the background \(.+\) reported:\nlint: 2 warnings$/);
  });

  it('put together what several hooks came to', async () => {
    const outcome = await run(
      'PreToolUse',
      [
        script(print({ hookSpecificOutput: { permissionDecision: 'allow', additionalContext: 'one' } })),
        script(print({ hookSpecificOutput: { permissionDecision: 'ask', updatedInput: { a: 1 } } })),
        script(print({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'first' } })),
        script(print({ hookSpecificOutput: { permissionDecision: 'allow', permissionDecisionReason: 'x', additionalContext: 'x'.repeat(20_000) } })),
        script(print({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'second' } })),
      ],
      { tool_name: 'shell' },
    );
    expect(outcome.permission).toBe('deny');
    expect(outcome.reason).toBe('first');
    expect(outcome.updatedInput).toEqual({ a: 1 });
    expect(outcome.output).toHaveLength(10_000);
    expect(outcome.output.startsWith('one\nxxx')).toBe(true);
  });

  it('are filtered by their matcher and condition, and show their status', async () => {
    const busy: string[] = [];
    const hooks: HookConfig = {
      PreToolUse: [script(print({ hookSpecificOutput: { additionalContext: 'git' } }), { matcher: 'shell', if: 'shell:git', statusMessage: 'Checking git' }), script(print('never'), { matcher: 'read_file' })],
      SessionStart: [script(print('resumed'), { matcher: 'resume' })],
    };
    expect((await runHooks(hooks, 'PreToolUse', { tool_name: 'shell', tool_input: { command: 'git push' } }, context({ busy: (label) => busy.push(label) }))).output).toBe('git');
    expect((await runHooks(hooks, 'PreToolUse', { tool_name: 'shell', tool_input: { command: 'ls' } }, context())).output).toBe('');
    expect((await runHooks(hooks, 'SessionStart', { source: 'startup' }, context())).output).toBe('');
    expect((await runHooks(hooks, 'SessionStart', { source: 'resume' }, context())).output).toBe('resumed');
    expect((await runHooks(hooks, 'Stop', {}, context())).output).toBe('');
    expect(busy).toEqual(['Checking git']);
  });
});

describe('hooks that post to a web address', () => {
  let server: Server;
  let url = '';
  const received: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  let answer: { status: number; body: string } = { status: 200, body: '' };
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(answer.status).end(answer.body);
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  });
  afterAll(() => new Promise((done) => server.close(done)));

  it('post the event, with only the allowed variables in the headers', async () => {
    process.env.BRAIN_TEST_TOKEN = 'secret';
    process.env.BRAIN_TEST_OTHER = 'hidden';
    try {
      answer = { status: 200, body: JSON.stringify({ decision: 'block', reason: 'from the web' }) };
      const hook: Hook = { type: 'http', url, headers: { authorization: 'Bearer $BRAIN_TEST_TOKEN', 'x-other': '${BRAIN_TEST_OTHER}', 'x-unset': '${BRAIN_TEST_UNSET}' }, allowedEnvVars: ['BRAIN_TEST_TOKEN', 'BRAIN_TEST_UNSET'] };
      const outcome = await run('Stop', [hook], {}, { signal: new AbortController().signal });
      expect(outcome).toMatchObject({ blocked: true, reason: 'from the web' });
      const last = received.at(-1)!;
      expect(last.headers.authorization).toBe('Bearer secret');
      expect(last.headers['x-other']).toBe('${BRAIN_TEST_OTHER}');
      expect(last.headers['x-unset']).toBe('');
      expect(JSON.parse(last.body)).toMatchObject({ hook_event_name: 'Stop', session_id: 's1' });
      answer = { status: 200, body: '' };
      expect((await run('Stop', [{ type: 'http', url }])).blocked).toBe(false);
    } finally {
      delete process.env.BRAIN_TEST_TOKEN;
      delete process.env.BRAIN_TEST_OTHER;
    }
  });

  it('warn when the address fails, or block where the hook says so', async () => {
    answer = { status: 500, body: 'down' };
    expect((await run('Stop', [{ type: 'http', url }])).warnings).toEqual([`Hook "POST ${url}" failed: answered with status 500`]);
    expect(await run('Stop', [{ type: 'http', url, onFailure: 'block' }])).toMatchObject({ blocked: true, reason: `the hook POST ${url} failed: answered with status 500` });
    expect((await run('Notification', [{ type: 'http', url, onFailure: 'block' }])).warnings).toHaveLength(1);
    expect((await run('Stop', [{ type: 'http' }])).warnings[0]).toMatch(/^Hook "POST undefined" failed: /);
  });
});

describe('hooks that ask the model', () => {
  it('put the event in place of $ARGUMENTS, or after the question', async () => {
    const asked: Array<{ kind: string; prompt: string; model?: string }> = [];
    const judge: HookContext['judge'] = async (kind, prompt, model) => {
      asked.push({ kind, prompt, model });
      return { ok: true };
    };
    await run('Stop', [{ type: 'prompt', prompt: 'Look: $ARGUMENTS. Done?', model: 'small' }, { type: 'agent', prompt: 'Check it' }], { last_assistant_message: 'hi' }, { judge });
    expect(asked[0]!.prompt).toMatch(/^Look: \{"hook_event_name":"Stop".*"last_assistant_message":"hi"\}\. Done\?$/);
    expect(asked[0]!.model).toBe('small');
    expect(asked[1]).toMatchObject({ kind: 'agent' });
    expect(asked[1]!.prompt).toMatch(/^Check it\n\n\{/);
  });

  it('block when the check does not pass, tell the user elsewhere, and warn when it fails', async () => {
    const verdicts: Array<{ ok: boolean; reason?: string } | Error | string> = [{ ok: false, reason: 'not done' }, { ok: false }, { ok: false, reason: 'fyi' }, new Error('model down'), 'plain'];
    const judge: HookContext['judge'] = async () => {
      const next = verdicts.shift()!;
      if (next instanceof Error || typeof next === 'string') throw next;
      return next;
    };
    const hook: Hook = { type: 'prompt', prompt: 'ok?' };
    expect(await run('Stop', [hook], {}, { judge })).toMatchObject({ blocked: true, reason: 'not done' });
    expect(await run('Stop', [hook], {}, { judge })).toMatchObject({ blocked: true, reason: 'the check did not pass' });
    expect((await run('Notification', [hook], {}, { judge })).notices).toEqual(['fyi']);
    expect((await run('Stop', [hook], {}, { judge })).warnings).toEqual(['Hook "asks the model: ok?" failed: model down']);
    expect((await run('Stop', [hook], {}, { judge })).warnings).toEqual(['Hook "asks the model: ok?" failed: plain']);
    // One that must block when it fails does so, as a command or web hook does: a model that cannot be reached lets nothing through.
    const down: HookContext['judge'] = async () => Promise.reject(new Error('model down'));
    expect(await run('PreToolUse', [{ ...hook, onFailure: 'block' }], {}, { judge: down })).toMatchObject({ blocked: true, reason: 'the hook asks the model: ok? failed: model down' });
    expect((await run('Notification', [{ ...hook, onFailure: 'block' }], {}, { judge: down })).warnings).toEqual(['Hook "asks the model: ok?" failed: model down']);
    expect(await run('Stop', [{ type: 'prompt' }], {}, { judge: async (_kind, prompt) => ({ ok: prompt.startsWith('\n\n{') }) })).toMatchObject({ blocked: false });
  });

  it('are skipped where the model cannot be asked', async () => {
    expect(await run('Stop', [{ type: 'prompt', prompt: 'ok?' }])).toEqual({ blocked: false, reason: '', output: '', warnings: [] });
  });
});

describe('hooks that call an MCP tool', () => {
  it('fill the input with values from the event', async () => {
    const calls: Array<{ server: string; tool: string; input: Record<string, unknown> }> = [];
    const callMcp: HookContext['callMcp'] = async (server, tool, input) => {
      calls.push({ server, tool, input });
      return JSON.stringify({ hookSpecificOutput: { additionalContext: 'checked' } });
    };
    const hook: Hook = { type: 'mcp_tool', server: 'lint', tool: 'check', input: { file: '${tool_input.path}', where: '${cwd}', missing: '${tool_input.nothing.deeper}', list: ['${tool_name}', 3], nested: { flag: true, name: 'x-${tool_name}' }, nothing: null } };
    const outcome = await run('PostToolUse', [hook], { tool_name: 'edit_file', tool_input: { path: 'a.ts' } }, { callMcp });
    expect(outcome.output).toBe('checked');
    expect(calls).toEqual([{ server: 'lint', tool: 'check', input: { file: 'a.ts', where: dir, missing: '', list: ['edit_file', 3], nested: { flag: true, name: 'x-edit_file' }, nothing: null } }]);
    await run('Stop', [{ type: 'mcp_tool' }], {}, { callMcp });
    expect(calls[1]).toEqual({ server: '', tool: '', input: {} });
  });

  it('warn when the tool fails, or block where the hook says so, and are skipped without MCP', async () => {
    const failures: unknown[] = [new Error('server gone'), 'plain text', new Error('server gone')];
    const callMcp: HookContext['callMcp'] = async () => {
      throw failures.shift();
    };
    const hook: Hook = { type: 'mcp_tool', server: 's', tool: 't' };
    expect((await run('Stop', [hook], {}, { callMcp })).warnings).toEqual(['Hook "calls s/t" failed: server gone']);
    expect((await run('Stop', [hook], {}, { callMcp })).warnings).toEqual(['Hook "calls s/t" failed: plain text']);
    expect(await run('Stop', [{ ...hook, onFailure: 'block' }], {}, { callMcp })).toMatchObject({ blocked: true, reason: 'the hook calls s/t failed: server gone' });
    expect((await run('Stop', [hook])).warnings).toEqual([]);
  });
});
