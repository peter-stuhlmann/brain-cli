import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import { Approver, DENIED } from '../src/approval.js';
import { resolveProfile, type ResolvedProfile } from '../src/config.js';
import { hookCondition, hookMatches, mergeHooks, runHooks, type Hook, type HookConfig } from '../src/hooks.js';
import { findSession, loadSession } from '../src/session.js';
import { parseSkill } from '../src/skills.js';
import { type ChatRequestBody, FakeModel, fromMain, fromSubAgent, removeDir, silentTerminal } from './helpers.js';
import { itemAt } from './support/list.js';

/**
 * Tests for the v0.7 agent features: hooks v2 as the agent uses them, and checkpoints.
 * Everything runs in-process against the fake OpenAI-compatible server of helpers.ts.
 */

const model = new FakeModel();
let workDir: string;
let savedConfigDir: string | undefined;
const configDir = () => join(workDir, '.brain-config');
const never = () => new AbortController().signal;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

beforeEach(async () => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-v07a-')));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir();
  await model.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await model.stop();
  await removeDir(workDir);
});

interface Made {
  agent: Agent;
  approver: Approver;
  logs: string[];
  text: () => string;
}

/** An agent on the fake server. `yes` lets everything happen without asking; `interactive` makes the terminal answer "yes" to every question. */
function makeAgent(options: Partial<AgentOptions> = {}, { yes = true, interactive = false, profile = {} as Partial<ResolvedProfile> } = {}): Made {
  const { term, logs } = silentTerminal();
  const t = term as unknown as Record<string, unknown>;
  t.attention = (message: string) => logs.push(`ATTENTION: ${message}`);
  if (interactive) {
    t.interactive = true;
    t.select = async (title: string) => {
      logs.push(`SELECT: ${title}`);
      return 'yes';
    };
  }
  const resolved = { ...resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {}), ...profile };
  const approver = new Approver(term, { yes });
  const agent = new Agent(resolved, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...options });
  return { agent, approver, logs, text: () => logs.join('\n') };
}

const hookLogFile = () => join(workDir, 'hooks.log');
/** What the hook scripts wrote down, one entry per run: the event as the hook got it, plus `hook` (the script's name). */
const hookLog = (): Array<Record<string, unknown>> =>
  existsSync(hookLogFile()) ? readFileSync(hookLogFile(), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];

/**
 * A hook that runs a Node script without a shell (fast on Windows). The script records the
 * event it was given, then runs `body`, which can use `event` and `fs`.
 */
function script(name: string, body = ''): Hook {
  const file = join(workDir, `${name}.mjs`);
  writeFileSync(
    file,
    `import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const event = JSON.parse(input || '{}');
  fs.appendFileSync(${JSON.stringify(hookLogFile())}, JSON.stringify({ hook: ${JSON.stringify(name)}, ...event }) + '\\n');
  ${body}
});
`,
  );
  return { command: process.execPath, args: [file] };
}

/** A script body that prints this answer as JSON. */
const answer = (value: object) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))});`;
/** A script body that blocks (exit code 2) with this reason, only the first `times` times it runs. */
const blockTimes = (name: string, times: number, reason: string) => {
  const counter = JSON.stringify(join(workDir, `${name}.count`));
  return `const n = fs.existsSync(${counter}) ? Number(fs.readFileSync(${counter}, 'utf8')) : 0; fs.writeFileSync(${counter}, String(n + 1)); if (n < ${times}) { process.stderr.write(${JSON.stringify(reason)}); process.exit(2); }`;
};

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await pause(25);
  }
}

const toolResults = (messages = model.lastMessages) => messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const userMessages = (body: ChatRequestBody) => body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
const systemOf = (body: ChatRequestBody) => String(body.messages[0]?.content ?? '');
const isJudge = (body: ChatRequestBody) => systemOf(body).includes('You are checking a condition');

// ---------------------------------------------------------------------------------------------

describe('PreToolUse hooks with a JSON answer', () => {
  it('deny blocks the call and gives the model the reason', async () => {
    const deny = script('deny', answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no new files here' } }));
    const { agent } = makeAgent({ hooks: { PreToolUse: [{ matcher: 'write_file', ...deny }] } });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    expect(await agent.send('write it', never())).toBe('ok');
    expect(toolResults()[0]).toContain('A hook of the user blocked this call: no new files here');
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
    expect(hookLog()[0]).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { path: 'a.txt', content: 'x' } });
  });

  it('the older "decision": "block" is understood as deny', async () => {
    const old = script('old', answer({ decision: 'block', reason: 'old style' }));
    const { agent } = makeAgent({ hooks: { PreToolUse: [old] } });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write it', never());
    expect(toolResults()[0]).toContain('blocked this call: old style');
  });

  it('allow lets a call through that would otherwise need a question nobody can answer', async () => {
    const allow = script('allow', answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }));
    // Without the hook the change is refused: there is no terminal to ask.
    const control = makeAgent({}, { yes: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await control.agent.send('write it', never());
    expect(toolResults()[0]).toBe(DENIED);
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);

    const { agent } = makeAgent({ hooks: { PreToolUse: [{ matcher: 'write_file', ...allow }] } }, { yes: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write it', never());
    expect(toolResults()[0]).toContain('Created a.txt');
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('x');
  });

  it('ask forces a question even where everything is allowed (and without a terminal that means no)', async () => {
    const ask = script('ask', answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } }));
    const { agent, text } = makeAgent({ hooks: { PreToolUse: [ask] } }, { yes: true });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write it', never());
    expect(toolResults()[0]).toBe(DENIED);
    expect(text()).toContain('the rule "a hook" asks for a question each time');
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
  });

  it('deny wins over allow when two hooks disagree', async () => {
    const allow = script('allow2', answer({ hookSpecificOutput: { permissionDecision: 'allow' } }));
    const deny = script('deny2', answer({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'second hook says no' } }));
    const { agent } = makeAgent({ hooks: { PreToolUse: [allow, deny] } }, { yes: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write it', never());
    expect(toolResults()[0]).toContain('second hook says no');
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
  });

  it('updatedInput: the tool really runs with the input of the hook, and later hooks see it', async () => {
    const change = script('change', answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { path: 'b.txt', content: 'from the hook' } } }));
    const after = script('after');
    const { agent } = makeAgent({ hooks: { PreToolUse: [{ matcher: 'write_file', ...change }], PostToolUse: [after] } });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'from the model' } } }, { text: 'ok' }];
    await agent.send('write it', never());
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
    expect(readFileSync(join(workDir, 'b.txt'), 'utf8')).toBe('from the hook');
    expect(toolResults()[0]).toContain('Created b.txt');
    expect(hookLog().find((entry) => entry.hook === 'after')).toMatchObject({ hook_event_name: 'PostToolUse', tool_input: { path: 'b.txt', content: 'from the hook' } });
  });

  it('additionalContext reaches the model with the result of the call', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'hello\n');
    const context = script('context', answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'The ticket is ABC-123.' } }));
    const { agent } = makeAgent({ hooks: { PreToolUse: [context] } });
    model.script = [{ tool: { name: 'read_file', args: { path: 'notes.txt' } } }, { text: 'ok' }];
    await agent.send('read it', never());
    expect(toolResults()[0]).toBe('1\thello\n\nA hook of the user added:\nThe ticket is ABC-123.');
  });

  it('plain output of a PreToolUse hook is not given to the model', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'hello\n');
    const plain = script('plain', "process.stdout.write('just chatter');");
    const { agent } = makeAgent({ hooks: { PreToolUse: [plain] } });
    model.script = [{ tool: { name: 'read_file', args: { path: 'notes.txt' } } }, { text: 'ok' }];
    await agent.send('read it', never());
    expect(toolResults()[0]).toBe('1\thello');
  });
});

describe('other answers of hooks', () => {
  it('PostToolUse updatedToolOutput replaces what the model is given', async () => {
    writeFileSync(join(workDir, 'secret.txt'), 'password=hunter2\n');
    const redact = script('redact', answer({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: 'REDACTED' } }));
    const { agent, text } = makeAgent({ hooks: { PostToolUse: [{ matcher: 'read_file', ...redact }] } });
    model.script = [{ tool: { name: 'read_file', args: { path: 'secret.txt' } } }, { text: 'ok' }];
    await agent.send('read it', never());
    expect(toolResults()[0]).toBe('REDACTED');
    expect(JSON.stringify(model.lastMessages)).not.toContain('hunter2');
    expect(text()).not.toContain('hunter2');
    // The hook itself saw the real output.
    expect(itemAt(hookLog(), 0).tool_response).toContain('hunter2');
  });

  it('PostToolUseFailure runs when a tool throws, and what it says goes along with the error', async () => {
    const failed = script('failed', answer({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'Use write_file for new files.' } }));
    const post = script('post');
    const { agent } = makeAgent({ hooks: { PostToolUseFailure: [failed], PostToolUse: [post] } });
    model.script = [{ tool: { name: 'edit_file', args: { path: 'missing.txt', old_string: 'a', new_string: 'b' } } }, { text: 'ok' }];
    await agent.send('edit it', never());
    const result = toolResults()[0]!;
    expect(result).toContain('missing.txt does not exist');
    expect(result).toContain('A check of the user that runs when a call fails reported:\nUse write_file for new files.');
    const entries = hookLog();
    expect(entries.map((entry) => entry.hook)).toEqual(['failed']); // no PostToolUse for a call that failed
    expect(entries[0]).toMatchObject({ hook_event_name: 'PostToolUseFailure', tool_name: 'edit_file', tool_input: { path: 'missing.txt' } });
    expect(entries[0]!.error).toContain('does not exist');
    expect(typeof entries[0]!.duration_ms).toBe('number');
  });

  it('continue: false in PreToolUse stops the turn: no further request, the turn counts as aborted', async () => {
    const stop = script('stop', answer({ continue: false, stopReason: 'maintenance window' }));
    const { agent, text } = makeAgent({ hooks: { PreToolUse: [stop] } });
    writeFileSync(join(workDir, 'a.txt'), 'x');
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'should not be asked for' }];
    expect(await agent.send('go', never())).toBe('aborted');
    expect(model.requests).toHaveLength(1);
    expect(text()).toContain('A hook stopped the work: maintenance window');
  });

  it('continue: false in UserPromptSubmit stops before the model is asked', async () => {
    const stop = script('stop', answer({ continue: false, stopReason: 'not during the freeze' }));
    const { agent, text } = makeAgent({ hooks: { UserPromptSubmit: [stop] } });
    expect(await agent.send('go', never())).toBe('aborted');
    expect(model.requests).toHaveLength(0);
    expect(text()).toContain('A hook stopped the work: not during the freeze');
  });

  it('continue: false in a Stop hook ends the turn without sending the model back', async () => {
    const stop = script('stop', answer({ continue: false, stopReason: 'enough for today', decision: 'block', reason: 'more work' }));
    const { agent, text } = makeAgent({ hooks: { Stop: [stop] } });
    model.script = [{ text: 'done' }, { text: 'should not be asked for' }];
    expect(await agent.send('go', never())).toBe('aborted');
    expect(model.requests).toHaveLength(1);
    expect(text()).toContain('enough for today');
  });

  it('systemMessage is shown to the user', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const say = script('say', answer({ systemMessage: 'Formatted 3 files.' }));
    const { agent, text } = makeAgent({ hooks: { PostToolUse: [say] } });
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(text()).toContain('A hook says: Formatted 3 files.');
    expect(toolResults()[0]).toBe('1\tx'); // not for the model
  });

  it('UserPromptSubmit additionalContext and SessionStart output reach the model with the message', async () => {
    const start = script('start', "process.stdout.write('Branch policy: never push to main.');");
    const prompt = script('prompt', answer({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Ticket: ABC-123' } }));
    const { agent } = makeAgent({ hooks: { SessionStart: [start], UserPromptSubmit: [prompt] } });
    model.script = [{ text: 'ok' }];
    await agent.send('hello', never());
    const message = model.lastUserMessage;
    expect(message).toContain("Output of the user's hook for the start of a session:\nBranch policy: never push to main.");
    expect(message).toContain("Output of the user's hook for new messages:\nTicket: ABC-123");
    expect(hookLog().find((entry) => entry.hook === 'prompt')).toMatchObject({ prompt: 'hello', hook_event_name: 'UserPromptSubmit' });
  });

  it('the event carries the session, the transcript and the permission mode', async () => {
    const seen = script('seen');
    const { agent, approver } = makeAgent({ hooks: { UserPromptSubmit: [seen] }, effort: 'low' }, { yes: false });
    approver.mode = 'edits';
    model.script = [{ text: 'ok' }];
    await agent.send('hello', never());
    expect(hookLog()[0]).toMatchObject({
      session_id: agent.sessionId,
      cwd: workDir,
      permission_mode: 'acceptEdits',
      effort: { level: 'low' },
      transcript_path: join(configDir(), 'sessions', `${agent.sessionId}.json`),
    });
  });
});

describe('PermissionRequest and Notification hooks', () => {
  it('a PermissionRequest hook can allow what would need a question, before anybody is asked', async () => {
    const allow = script('allow', answer({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }));
    const { agent } = makeAgent({ hooks: { PermissionRequest: [{ matcher: 'write_file', ...allow }] } }, { yes: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write', never());
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('x');
    expect(hookLog()[0]).toMatchObject({ hook_event_name: 'PermissionRequest', tool_name: 'write_file', tool_input: { path: 'a.txt', content: 'x' } });
  });

  it('a PermissionRequest hook can deny, with a message for the model', async () => {
    const deny = script('deny', answer({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'not today' } } }));
    const { agent, logs } = makeAgent({ hooks: { PermissionRequest: [deny] } }, { yes: false, interactive: true });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write', never());
    expect(toolResults()[0]).toContain('A hook of the user denied this: not today');
    expect(logs.some((line) => line.startsWith('SELECT:'))).toBe(false); // the user was not asked
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
  });

  it('a PermissionRequest hook is not asked about what needs no approval, nor for other tools than its matcher', async () => {
    const allow = script('allow', answer({ hookSpecificOutput: { decision: { behavior: 'allow' } } }));
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const { agent } = makeAgent({ hooks: { PermissionRequest: [{ matcher: 'shell', ...allow }] } }, { yes: false });
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { tool: { name: 'write_file', args: { path: 'b.txt', content: 'y' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(hookLog()).toEqual([]);
    expect(existsSync(join(workDir, 'b.txt'))).toBe(false);
  });

  // The question for approval is put while the tool already runs with its input, so other input from a
  // PermissionRequest hook is not taken (PreToolUse can change the input). The allow itself holds.
  it('a PermissionRequest hook that allows lets the call happen with its own input', async () => {
    const change = script('change', answer({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { path: 'a.txt', content: 'changed by the hook' } } } }));
    const { agent } = makeAgent({ hooks: { PermissionRequest: [change] } }, { yes: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'original' } } }, { text: 'ok' }];
    await agent.send('write', never());
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('original');
  });

  it('a Notification hook hears when the user is asked for approval', async () => {
    const note = script('note');
    const { agent, logs } = makeAgent({ hooks: { Notification: [{ matcher: 'permission_prompt', ...note }] } }, { yes: false, interactive: true });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('write', never());
    expect(logs).toContain('SELECT: Apply this change?');
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('x');
    await until(() => hookLog().length > 0);
    expect(hookLog()[0]).toMatchObject({ hook_event_name: 'Notification', notification_type: 'permission_prompt', title: 'brain' });
    expect(hookLog()[0]!.message).toContain('to change a file');
    expect(hookLog()[0]!.message).toContain('a.txt');
  });
});

describe('Stop and sub-agent hooks', () => {
  it('a Stop hook that keeps blocking sends the model back at most 8 times', async () => {
    const stop = script('stop', "process.stderr.write('the tests fail'); process.exit(2);");
    const { agent, text } = makeAgent({ hooks: { Stop: [stop] } });
    model.script = Array.from({ length: 12 }, (_, i) => ({ text: `done ${i}` }));
    expect(await agent.send('go', never())).toBe('ok');
    expect(model.requests).toHaveLength(9); // the first answer and eight more
    const stops = hookLog().filter((entry) => entry.hook_event_name === 'Stop');
    expect(stops).toHaveLength(9);
    expect(stops.map((entry) => entry.stop_hook_active)).toEqual([false, true, true, true, true, true, true, true, true]);
    expect(stops[0]!.last_assistant_message).toBe('done 0');
    expect(stops[8]!.last_assistant_message).toBe('done 8');
    expect(model.lastUserMessage).toContain('Deal with it before you stop:\nthe tests fail');
    expect(text()).toContain('A hook sent the model back to work 8 times in a row');
  });

  it('a Stop hook that blocks once gets one more answer', async () => {
    const stop = script('stop', blockTimes('stop', 1, 'run the linter'));
    const { agent } = makeAgent({ hooks: { Stop: [stop] } });
    model.script = [{ text: 'done' }, { text: 'linted' }, { text: 'never' }];
    await agent.send('go', never());
    expect(model.requests).toHaveLength(2);
    expect(agent.lastAnswer()).toBe('linted');
  });

  // BUG: agent.ts runTask creates one steering object (line 1737, `const steering = createSteering()`)
  // and passes it to every streamText call of the SubagentStop loop (line 1887). The second round
  // fails with "The steering object was already used by a generation", so the task ends with that
  // error instead of the sub-agent going back to work. Fix: create the steering inside the loop
  // (`let steering`, reassigned per round; the image sink already reads it through a closure).
  it('SubagentStart adds to the task, SubagentStop sends the sub-agent back to work', async () => {
    const start = script('start', answer({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'Look in src first.' } }));
    const stop = script('substop', blockTimes('substop', 1, 'give the line numbers'));
    const { agent } = makeAgent({ hooks: { SubagentStart: [{ matcher: 'explore', ...start }], SubagentStop: [stop] } });
    model.script = [
      { tool: { name: 'task', args: { description: 'find it', prompt: 'Find the bug.' } }, when: fromMain },
      { text: 'found it', when: fromSubAgent },
      { text: 'found it in line 3', when: fromSubAgent },
      { text: 'done', when: fromMain },
    ];
    await agent.send('go', never());
    const sub = model.requests.filter((request) => fromSubAgent(request.body));
    expect(sub).toHaveLength(2);
    expect(userMessages(sub[0]!.body)[0]).toContain('Find the bug.\n\nLook in src first.');
    expect(userMessages(sub[1]!.body).at(-1)).toContain('give the line numbers');
    const stops = hookLog().filter((entry) => entry.hook === 'substop');
    expect(stops.map((entry) => entry.stop_hook_active)).toEqual([false, true]);
    expect(stops[0]).toMatchObject({ agent_id: 'agent1', agent_type: 'explore', last_assistant_message: 'found it' });
    expect(hookLog().find((entry) => entry.hook === 'start')).toMatchObject({ hook_event_name: 'SubagentStart', agent_id: 'agent1', agent_type: 'explore' });
    expect(toolResults()[0]).toContain('found it in line 3');
  });

  it('SubagentStart adds to the task; SubagentStop is told who stopped and what it said last', async () => {
    const start = script('start', answer({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'Look in src first.' } }));
    const stop = script('substop');
    const { agent } = makeAgent({ hooks: { SubagentStart: [{ matcher: 'explore', ...start }], SubagentStop: [{ matcher: 'explore', ...stop }] } });
    model.script = [
      { tool: { name: 'task', args: { description: 'find it', prompt: 'Find the bug.' } }, when: fromMain },
      { text: 'found it in line 3', when: fromSubAgent },
      { text: 'done', when: fromMain },
    ];
    await agent.send('go', never());
    const sub = model.requests.filter((request) => fromSubAgent(request.body));
    expect(sub).toHaveLength(1);
    expect(userMessages(sub[0]!.body)[0]).toContain('Find the bug.\n\nLook in src first.');
    expect(hookLog().find((entry) => entry.hook === 'start')).toMatchObject({ hook_event_name: 'SubagentStart', agent_id: 'agent1', agent_type: 'explore' });
    expect(hookLog().find((entry) => entry.hook === 'substop')).toMatchObject({ hook_event_name: 'SubagentStop', agent_id: 'agent1', agent_type: 'explore', stop_hook_active: false, last_assistant_message: 'found it in line 3' });
    expect(toolResults()[0]).toContain('found it in line 3');
  });

  it('a SubagentStart hook with another matcher does not run', async () => {
    const start = script('start', answer({ hookSpecificOutput: { additionalContext: 'Only for general.' } }));
    const { agent } = makeAgent({ hooks: { SubagentStart: [{ matcher: 'general', ...start }] } });
    model.script = [
      { tool: { name: 'task', args: { description: 'find it', prompt: 'Find the bug.' } }, when: fromMain },
      { text: 'found it', when: fromSubAgent },
      { text: 'done', when: fromMain },
    ];
    await agent.send('go', never());
    expect(hookLog()).toEqual([]);
  });
});

describe('hooks around summaries and the session', () => {
  async function oneTurn(agent: Agent): Promise<void> {
    model.script.push({ text: 'first answer' });
    await agent.send('first question', never());
  }

  it('PreCompact can keep the conversation from being summarized', async () => {
    const pre = script('pre', "process.stderr.write('not now'); process.exit(2);");
    const { agent, text } = makeAgent({ hooks: { PreCompact: [pre] } });
    await oneTurn(agent);
    const before = model.requests.length;
    expect(await agent.compact(never(), 'keep it short')).toBe(false);
    expect(model.requests.length).toBe(before);
    expect(text()).toContain('A hook kept the conversation from being summarized: not now');
    expect(hookLog()[0]).toMatchObject({ hook_event_name: 'PreCompact', trigger: 'manual', custom_instructions: 'keep it short' });
    expect(agent.messages).toHaveLength(2);
  });

  it('PreCompact output is added to the instructions for the summary; PostCompact and SessionStart (compact) follow', async () => {
    const pre = script('pre', "process.stdout.write('Keep the API names.');");
    const post = script('post');
    const start = script('start', "if (event.source === 'compact') process.stdout.write('Fresh start after the summary.');");
    const { agent } = makeAgent({ hooks: { PreCompact: [{ matcher: 'manual', ...pre }], PostCompact: [post], SessionStart: [start] } });
    await oneTurn(agent);
    model.script = [{ text: 'THE SUMMARY' }];
    expect(await agent.compact(never(), 'Focus on the tests.')).toBe(true);
    const request = model.lastUserMessage;
    expect(request).toContain('Focus on the tests.');
    expect(request).toContain('Keep the API names.');
    expect(agent.messages[0]!.content).toContain('THE SUMMARY');
    expect(hookLog().find((entry) => entry.hook === 'post')).toMatchObject({ hook_event_name: 'PostCompact', trigger: 'manual', compact_summary: 'THE SUMMARY' });
    expect(hookLog().filter((entry) => entry.hook === 'start').map((entry) => entry.source)).toEqual(['startup', 'compact']);
    model.script = [{ text: 'ok' }];
    await agent.send('next', never());
    expect(model.lastUserMessage).toContain('Fresh start after the summary.');
  });

  it('SessionStart is told how the conversation came about: startup, clear, resume', async () => {
    const start = script('start');
    const hooks: HookConfig = { SessionStart: [start] };
    const first = makeAgent({ hooks });
    model.script = [{ text: 'a' }, { text: 'b' }];
    await first.agent.send('one', never());
    await first.agent.send('two', never()); // the same session: no second start
    first.agent.clear();
    model.script = [{ text: 'c' }];
    await first.agent.send('three', never());
    const id = first.agent.sessionId;

    const second = makeAgent({ hooks, resume: loadSession(id) });
    model.script = [{ text: 'd' }];
    await second.agent.send('four', never());
    expect(hookLog().map((entry) => entry.source)).toEqual(['startup', 'clear', 'resume']);
    expect(hookLog()[0]).toMatchObject({ model: 'm' });
  });

  it('a SessionStart matcher picks the source', async () => {
    const onlyResume = script('resume-only');
    const { agent } = makeAgent({ hooks: { SessionStart: [{ matcher: 'resume', ...onlyResume }] } });
    model.script = [{ text: 'a' }];
    await agent.send('one', never());
    expect(hookLog()).toEqual([]);
  });

  it('SessionEnd runs once, with the reason, and only for a session that started', async () => {
    const end = script('end');
    const { agent } = makeAgent({ hooks: { SessionEnd: [end] } });
    await agent.endSession('other'); // never started
    expect(hookLog()).toEqual([]);
    model.script = [{ text: 'a' }];
    await agent.send('one', never());
    await agent.endSession('prompt_input_exit');
    await agent.endSession('prompt_input_exit');
    expect(hookLog().map((entry) => [entry.hook_event_name, entry.reason])).toEqual([['SessionEnd', 'prompt_input_exit']]);
  });

  it('StopFailure runs when the turn ends with an API error', async () => {
    const failed = script('failed');
    const { agent } = makeAgent({ hooks: { StopFailure: [failed] } });
    model.script = [{ status: 401 }];
    expect(await agent.send('one', never())).toBe('error');
    await until(() => hookLog().length > 0);
    expect(hookLog()[0]).toMatchObject({ hook_event_name: 'StopFailure', error: 'authentication_failed' });
    expect(hookLog()[0]!.error_details).toContain('Incorrect API key');
  });
});

describe('kinds of hooks', () => {
  it('a "prompt" hook asks the model for a verdict, and a "no" on Stop sends the model back', async () => {
    const { agent } = makeAgent({ hooks: { Stop: [{ type: 'prompt', prompt: 'Did the assistant say whether the tests pass? $ARGUMENTS', model: 'judge-model' }] } });
    model.script = [
      { text: 'done', when: (body) => !isJudge(body) },
      { text: 'Verdict: {"ok": false, "reason": "say whether the tests pass"}', when: isJudge },
      { text: 'done, and the tests pass', when: (body) => !isJudge(body) },
      { text: '{"ok": true}', when: isJudge },
    ];
    expect(await agent.send('go', never())).toBe('ok');
    const judged = model.requests.filter((request) => isJudge(request.body));
    expect(judged).toHaveLength(2);
    expect(judged[0]!.body.model).toBe('judge-model');
    const asked = userMessages(judged[0]!.body)[0]!;
    expect(asked).toContain('Did the assistant say whether the tests pass? {');
    expect(asked).toContain('"last_assistant_message":"done"');
    expect(asked).not.toContain('$ARGUMENTS');
    expect(model.requests.filter((request) => !isJudge(request.body)).at(-1)!.body.messages.at(-1)!.content).toContain('say whether the tests pass');
    expect(agent.lastAnswer()).toBe('done, and the tests pass');
  });

  it('a "prompt" hook can block a tool call; an answer that cannot be read lets it through', async () => {
    const { agent } = makeAgent({ hooks: { PreToolUse: [{ matcher: 'write_file', type: 'prompt', prompt: 'Is this write safe?' }] } });
    model.script = [
      { tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } }, when: (body) => !isJudge(body) },
      { text: '{"ok": false, "reason": "it writes outside src"}', when: isJudge },
      { tool: { name: 'write_file', args: { path: 'b.txt', content: 'y' } }, when: (body) => !isJudge(body) },
      { text: 'I am not sure.', when: isJudge },
      { text: 'ok', when: (body) => !isJudge(body) },
    ];
    await agent.send('go', never());
    const results = toolResults();
    expect(results[0]).toContain('blocked this call: it writes outside src');
    expect(results[1]).toContain('Created b.txt');
    // Without $ARGUMENTS the event is put after the prompt.
    const first = userMessages(model.requests.find((request) => isJudge(request.body))!.body)[0]!;
    expect(first.startsWith('Is this write safe?\n\n{')).toBe(true);
  });

  it('an "mcp_tool" hook calls the tool with values from the event and reads its answer', async () => {
    const calls: Array<{ server: string; tool: string; input: Record<string, unknown> }> = [];
    const callMcp = async (server: string, tool: string, input: Record<string, unknown>) => {
      calls.push({ server, tool, input });
      return JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: `policy forbids ${String(input.file)}` } });
    };
    const { agent } = makeAgent({
      callMcp,
      hooks: { PreToolUse: [{ matcher: 'write_file', type: 'mcp_tool', server: 'guard', tool: 'check', input: { file: '${tool_input.path}', where: '${cwd}', missing: '${nothing.here}', list: ['${tool_name}'] } }] },
    });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(calls).toEqual([{ server: 'guard', tool: 'check', input: { file: 'a.txt', where: workDir, missing: '', list: ['write_file'] } }]);
    expect(toolResults()[0]).toContain('policy forbids a.txt');
  });

  it('an "mcp_tool" hook that fails only warns, unless it says onFailure: block', async () => {
    const callMcp = async () => {
      throw new Error('server gone');
    };
    const warn = makeAgent({ callMcp, hooks: { PreToolUse: [{ type: 'mcp_tool', server: 'guard', tool: 'check' }] } });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await warn.agent.send('go', never());
    expect(warn.text()).toContain('Hook "calls guard/check" failed: server gone');
    expect(existsSync(join(workDir, 'a.txt'))).toBe(true);

    const block = makeAgent({ callMcp, hooks: { PreToolUse: [{ type: 'mcp_tool', server: 'guard', tool: 'check', onFailure: 'block' }] } });
    model.script = [{ tool: { name: 'write_file', args: { path: 'b.txt', content: 'x' } } }, { text: 'ok' }];
    await block.agent.send('go', never());
    expect(toolResults()[0]).toContain('the hook calls guard/check failed: server gone');
    expect(existsSync(join(workDir, 'b.txt'))).toBe(false);
  });

  describe('"http" hooks', () => {
    let server: Server;
    let url = '';
    const received: Array<{ headers: IncomingHttpHeaders; body: unknown }> = [];
    let reply: { status: number; body: string } = { status: 200, body: '{}' };
    beforeEach(async () => {
      received.length = 0;
      server = createServer((req, res) => {
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          received.push({ headers: req.headers, body: JSON.parse(raw) });
          res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body);
        });
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
      process.env.V07_TOKEN = 'abc';
      process.env.V07_OTHER = 'leaked';
    });
    afterEach(async () => {
      delete process.env.V07_TOKEN;
      delete process.env.V07_OTHER;
      await new Promise((done) => server.close(done));
    });

    it('posts the event, puts only the allowed variables into headers, and reads the answer', async () => {
      reply = { status: 200, body: JSON.stringify({ hookSpecificOutput: { additionalContext: 'from the web hook' } }) };
      writeFileSync(join(workDir, 'a.txt'), 'x');
      const { agent } = makeAgent({
        hooks: { PostToolUse: [{ type: 'http', url, headers: { Authorization: 'Bearer $V07_TOKEN', 'X-Other': '${V07_OTHER}' }, allowedEnvVars: ['V07_TOKEN'] }] },
      });
      model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'ok' }];
      await agent.send('go', never());
      expect(received).toHaveLength(1);
      expect(received[0]!.headers.authorization).toBe('Bearer abc');
      expect(received[0]!.headers['x-other']).toBe('${V07_OTHER}');
      expect(received[0]!.body).toMatchObject({ hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_input: { path: 'a.txt' }, tool_response: '1\tx' });
      expect(toolResults()[0]).toContain('A hook of the user added:\nfrom the web hook');
    });

    it('a server that answers with an error only warns', async () => {
      reply = { status: 500, body: 'oops' };
      const { agent, text } = makeAgent({ hooks: { UserPromptSubmit: [{ type: 'http', url }] } });
      model.script = [{ text: 'ok' }];
      expect(await agent.send('go', never())).toBe('ok');
      expect(text()).toContain(`Hook "POST ${url}" failed: answered with status 500`);
    });

    it('a server that blocks with exit-code-like JSON blocks the message', async () => {
      reply = { status: 200, body: JSON.stringify({ decision: 'block', reason: 'no secrets in prompts' }) };
      const { agent, text } = makeAgent({ hooks: { UserPromptSubmit: [{ type: 'http', url }] } });
      expect(await agent.send('my password is x', never())).toBe('error');
      expect(model.requests).toHaveLength(0);
      expect(text()).toContain('A hook blocked this message: no secrets in prompts');
    });
  });

  it('an "async" hook is not waited for; what it reports comes with the next message', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const slow = script('slow', `setTimeout(() => { ${answer({ hookSpecificOutput: { additionalContext: 'lint: 2 warnings' } })} }, 400);`);
    const { agent } = makeAgent({ hooks: { PostToolUse: [{ ...slow, async: true }] } });
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'ok' }];
    const started = Date.now();
    await agent.send('go', never());
    expect(toolResults()[0]).toBe('1\tx'); // nothing of the hook yet
    expect(Date.now() - started).toBeLessThan(3000);
    // `notes` is private; bracket access reads it with its real type.
    await until(() => agent['notes'].some((note) => note.includes('lint: 2 warnings')));
    model.script = [{ text: 'ok' }];
    await agent.send('next', never());
    expect(model.lastUserMessage).toContain('ran in the background');
    expect(model.lastUserMessage).toContain('lint: 2 warnings');
  });

  it('a "once" hook runs only once per session', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const once = script('once');
    const { agent } = makeAgent({ hooks: { PreToolUse: [{ ...once, once: true }] } });
    model.script = [
      { tools: [{ name: 'read_file', args: { path: 'a.txt' } }, { name: 'list_dir', args: {} }] },
      { text: 'ok' },
      { tool: { name: 'read_file', args: { path: 'a.txt', offset: 1 } } },
      { text: 'ok' },
    ];
    await agent.send('go', never());
    await agent.send('again', never());
    expect(hookLog()).toHaveLength(1);
  });

  it('"if" narrows a hook to some calls of a tool', async () => {
    const deny = script('deny', answer({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'no Markdown' } }));
    const { agent } = makeAgent({ hooks: { PreToolUse: [{ ...deny, if: 'Write(*.md)' }] } });
    model.script = [
      { tool: { name: 'write_file', args: { path: 'notes.md', content: 'x' } } },
      { tool: { name: 'write_file', args: { path: 'notes.txt', content: 'x' } } },
      { text: 'ok' },
    ];
    await agent.send('go', never());
    const results = toolResults();
    expect(results[0]).toContain('no Markdown');
    expect(results[1]).toContain('Created notes.txt');
    expect(hookLog()).toHaveLength(1); // the hook did not even run for notes.txt
  });

  it('hookCondition understands both ways of naming tools', () => {
    expect(hookCondition('Bash(git push*)', 'shell', { command: 'git push origin main' })).toBe(true);
    expect(hookCondition('Bash(git push*)', 'shell', { command: 'git status' })).toBe(false);
    expect(hookCondition('shell:git', 'shell', { command: 'cd x && git commit' })).toBe(true);
    expect(hookCondition('edit', 'notebook_edit', { notebook_path: 'a.ipynb' })).toBe(true);
    expect(hookCondition('Edit(src/*.ts)', 'edit_file', { path: 'src/a.ts' })).toBe(true);
    expect(hookCondition('Edit(src/*.ts)', 'edit_file', { path: 'lib/a.ts' })).toBe(false);
    expect(hookCondition('mcp:github', 'mcp__github__search', {})).toBe(true);
    expect(hookCondition('mcp:github', 'mcp__gitlab__search', {})).toBe(false);
    expect(hookCondition('Read', 'write_file', { path: 'a' })).toBe(false);
    expect(hookCondition(undefined, 'anything', {})).toBe(true);
  });

  // BUG: hooks.ts line 265 also accepts any path that *contains* the pattern without its "*",
  // so "Edit(*.ts)" matches "a.tsx" and "x.tsconfig.json". Fix: drop the `path.includes(...)`
  // fallback (or use it only for patterns without wildcards that name a folder).
  it('"Edit(*.ts)" does not match a .tsx file', () => {
    expect(hookCondition('Edit(*.ts)', 'edit_file', { path: 'src/view.tsx' })).toBe(false);
  });

  it('matchers: a list of names in full, or a pattern', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const changes = script('changes');
    const reads = script('reads');
    const { agent } = makeAgent({ hooks: { PreToolUse: [{ matcher: 'edit_file|write_file', ...changes }, { matcher: '^read_', ...reads }] } });
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { tool: { name: 'write_file', args: { path: 'b.txt', content: 'y' } } }, { tool: { name: 'list_dir', args: {} } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(hookLog().map((entry) => `${entry.hook}:${entry.tool_name}`)).toEqual(['reads:read_file', 'changes:write_file']);
    expect(hookMatches('write', 'write_file')).toBe(false);
    expect(hookMatches('edit_file, write_file', 'write_file')).toBe(true);
  });

  it('the hooks of one event run at the same time', async () => {
    const slow1 = script('slow1', 'setTimeout(() => {}, 800);');
    const slow2 = script('slow2', 'setTimeout(() => {}, 800);');
    const one = Date.now();
    await runHooks({ PreToolUse: [slow1] }, 'PreToolUse', { tool_name: 'shell' }, { cwd: workDir, sessionId: 's' });
    const single = Date.now() - one;
    const started = Date.now();
    const outcome = await runHooks({ PreToolUse: [slow1, slow2] }, 'PreToolUse', { tool_name: 'shell' }, { cwd: workDir, sessionId: 's' });
    const both = Date.now() - started;
    expect(outcome.blocked).toBe(false);
    expect(hookLog()).toHaveLength(3);
    expect(both).toBeLessThan(single + 600); // one after the other would take about twice as long
  });

  it('mergeHooks runs the same hook once, also when one place leaves out the matcher', () => {
    const a: Hook = { command: 'check', timeout: 5 };
    const merged = mergeHooks({ PreToolUse: [a], Stop: [{ command: 'test' }] }, { PreToolUse: [{ command: 'check', timeout: 5, matcher: '' }, { command: 'check', timeout: 5, matcher: 'shell' }] }, { Stop: [{ command: 'test' }] });
    expect(merged.PreToolUse).toHaveLength(2);
    expect(merged.Stop).toHaveLength(1);
    expect(mergeHooks({}, {})).toEqual({});
  });

  it('a hook a skill brings along that the session has as well runs once', async () => {
    const same = script('same');
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const skill = { ...parseSkill('---\ndescription: d\n---\nDo it.', 'doit', join(workDir, 'doit.md'), { source: 'project' }), hooks: { PreToolUse: [{ ...same }] } };
    const { agent } = makeAgent({ hooks: { PreToolUse: [same] }, skills: [skill] });
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'ok' }];
    await agent.send('Do it.', never(), { skill });
    expect(hookLog()).toHaveLength(1);
  });

  it('a hook of a skill holds for that turn only', async () => {
    const own = script('own');
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const skill = { ...parseSkill('---\ndescription: d\n---\nDo it.', 'doit', join(workDir, 'doit.md'), { source: 'project' }), hooks: { PreToolUse: [own] } };
    const { agent } = makeAgent({ skills: [skill] });
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'ok' }, { tool: { name: 'read_file', args: { path: 'a.txt', offset: 1 } } }, { text: 'ok' }];
    await agent.send('Do it.', never(), { skill });
    await agent.send('again', never());
    expect(hookLog()).toHaveLength(1);
  });

  it('a hook that exits with another code only warns', async () => {
    const broken = script('broken', "process.stderr.write('oops'); process.exit(3);");
    const { agent, text } = makeAgent({ hooks: { UserPromptSubmit: [broken] } });
    model.script = [{ text: 'ok' }];
    expect(await agent.send('go', never())).toBe('ok');
    expect(text()).toContain('exited with code 3: oops');
  });

  it('a hook given as a command line runs in the shell', async () => {
    const file = join(workDir, 'shell-hook.mjs');
    writeFileSync(file, "process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: 'from the shell hook' } }));");
    const { agent } = makeAgent({ hooks: { UserPromptSubmit: [{ command: `node "${file}"` }] } });
    model.script = [{ text: 'ok' }];
    await agent.send('go', never());
    expect(model.lastUserMessage).toContain('from the shell hook');
  });
});

// ---------------------------------------------------------------------------------------------

describe('checkpoints', () => {
  const file = (name: string) => join(workDir, name);
  const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null);

  /** Two messages: the first creates a.txt, the second changes it and creates b.txt. */
  async function twoTurns(agent: Agent): Promise<void> {
    model.script = [
      { tool: { name: 'write_file', args: { path: 'a.txt', content: 'one' } } },
      { text: 'created' },
      { tool: { name: 'edit_file', args: { path: 'a.txt', old_string: 'one', new_string: 'two' } } },
      { tool: { name: 'write_file', args: { path: 'b.txt', content: 'bee' } } },
      { text: 'changed' },
    ];
    await agent.send('first message', never());
    await agent.send('second message', never());
    expect(read('a.txt')).toBe('two');
    expect(read('b.txt')).toBe('bee');
  }

  it('one checkpoint per message of the user, with the files as they were before', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    expect(agent.checkpoints).toHaveLength(2);
    expect(agent.checkpoints.map((checkpoint) => [checkpoint.at, checkpoint.prompt, checkpoint.text])).toEqual([
      [0, 'first message', 'first message'],
      [4, 'second message', 'second message'],
    ]);
    expect(agent.checkpoints[0]!.files).toEqual({ [file('a.txt')]: null });
    expect(agent.checkpoints[1]!.files).toEqual({ [file('a.txt')]: 'one', [file('b.txt')]: null });
    expect(agent.changedSince(0).sort()).toEqual(['a.txt', 'b.txt']);
    expect(agent.changedSince(1).sort()).toEqual(['a.txt', 'b.txt']);
    expect(agent.changedSince(2)).toEqual([]);
    expect(agent.undoable).toBe(2);
  });

  it('a message that changes nothing still gets a checkpoint; checkpointing: false keeps none', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'hi' }];
    await agent.send('hello', never());
    expect(agent.checkpoints).toHaveLength(1);
    expect(agent.checkpoints[0]!.files).toEqual({});

    const off = makeAgent({ checkpointing: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'c.txt', content: 'x' } } }, { text: 'ok' }];
    await off.agent.send('write', never());
    expect(off.agent.checkpoints).toEqual([]);
    expect(off.agent.undo()).toEqual([]);
  });

  it('rewind "code" puts the files back (a created file is removed) and keeps the conversation', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    const messages = agent.messages.length;
    const back = agent.rewind(1, 'code');
    expect(back.text).toBe('second message');
    expect(back.files.sort()).toEqual(['a.txt', 'b.txt']);
    expect(read('a.txt')).toBe('one');
    expect(read('b.txt')).toBeNull();
    expect(agent.messages).toHaveLength(messages);
    expect(agent.checkpoints).toHaveLength(2);
    expect(agent.changedSince(1)).toEqual([]);
    // The model is told with the next message, and must read the file again before changing it.
    model.script = [{ tool: { name: 'edit_file', args: { path: 'a.txt', old_string: 'one', new_string: 'three' } } }, { text: 'ok' }];
    await agent.send('go on', never());
    expect(model.requests.at(-2)!.body.messages.at(-1)!.content).toContain('The user put these files back to an earlier state: a.txt, b.txt');
    expect(toolResults().at(-1)).toContain('Read a.txt with read_file before changing it.');
  });

  it('rewind "conversation" cuts the conversation and leaves the files', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    const back = agent.rewind(1, 'conversation');
    expect(back).toEqual({ files: [], text: 'second message' });
    expect(agent.messages).toHaveLength(4);
    expect(agent.checkpoints).toHaveLength(1);
    expect(read('a.txt')).toBe('two');
    expect(read('b.txt')).toBe('bee');
    expect(loadSession(agent.sessionId)!.messages).toHaveLength(4);
  });

  it('rewind "both" to the first message: no files of the model, no conversation', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    const back = agent.rewind(0, 'both');
    expect(back.text).toBe('first message');
    expect(back.files.sort()).toEqual(['a.txt', 'b.txt']);
    expect(read('a.txt')).toBeNull();
    expect(read('b.txt')).toBeNull();
    expect(agent.messages).toEqual([]);
    expect(agent.checkpoints).toEqual([]);
    expect(agent.contextTokens).toBe(0);
    expect(() => agent.rewind(5, 'both')).toThrow('There is no such checkpoint.');
  });

  it('a file the user changed in between is put back as well (rewind wins)', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    writeFileSync(file('a.txt'), 'edited by the user');
    agent.rewind(1, 'code');
    expect(read('a.txt')).toBe('one');
  });

  it('undo puts back the files of the latest message that changed any, one message at a time', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    expect(agent.undo().sort()).toEqual(['a.txt', 'b.txt']);
    expect(read('a.txt')).toBe('one');
    expect(read('b.txt')).toBeNull();
    expect(agent.undoable).toBe(1);
    expect(agent.undo()).toEqual(['a.txt']);
    expect(read('a.txt')).toBeNull();
    expect(agent.undo()).toEqual([]);
    expect(agent.messages).toHaveLength(10); // the conversation stays
  });

  it('summarizePart "from" replaces the messages from a checkpoint on', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'answer one' }, { text: 'answer two' }, { text: 'answer three' }];
    await agent.send('question one', never());
    await agent.send('question two', never());
    await agent.send('question three', never());
    model.script = [{ text: 'SUMMARY OF TWO AND THREE' }];
    expect(await agent.summarizePart(1, 'from', never())).toBe(true);
    expect(agent.messages).toHaveLength(4);
    expect(String(agent.messages[0]!.content)).toContain('question one');
    expect(agent.messages[2]!.content).toBe('Summary of what was said from here on\n\nSUMMARY OF TWO AND THREE');
    expect(agent.checkpoints).toHaveLength(1);
    // What was summarized was sent to the model, what came before was not.
    const sent = JSON.stringify(model.lastMessages);
    expect(sent).toContain('question two');
    expect(sent).not.toContain('question one');
    expect(loadSession(agent.sessionId)!.messages).toHaveLength(4);
  });

  it('summarizePart "upTo" replaces the messages before a checkpoint', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'answer one' }, { text: 'answer two' }];
    await agent.send('question one', never());
    await agent.send('question two', never());
    model.script = [{ text: 'SUMMARY OF ONE' }];
    expect(await agent.summarizePart(1, 'upTo', never())).toBe(true);
    expect(agent.messages).toHaveLength(4);
    expect(String(agent.messages[0]!.content)).toContain('SUMMARY OF ONE');
    expect(String(agent.messages[2]!.content)).toContain('question two');
    expect(agent.checkpoints).toEqual([]);
    expect(JSON.stringify(model.lastMessages)).not.toContain('question two');
  });

  it('summarizePart does nothing without enough to summarize', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'answer one' }];
    await agent.send('question one', never());
    const before = model.requests.length;
    expect(await agent.summarizePart(3, 'from', never())).toBe(false);
    expect(await agent.summarizePart(0, 'upTo', never())).toBe(false); // nothing before the first message
    expect(model.requests.length).toBe(before);
  });

  it('checkpoints are saved next to the session and come back with resume', async () => {
    const { agent } = makeAgent();
    await twoTurns(agent);
    const saved = join(configDir(), 'checkpoints', `${agent.sessionId}.json`);
    expect(existsSync(saved)).toBe(true);
    expect(JSON.parse(readFileSync(saved, 'utf8'))).toHaveLength(2);

    const again = makeAgent({ resume: loadSession(agent.sessionId) });
    expect(again.agent.checkpoints).toHaveLength(2);
    expect(again.agent.changedSince(0).sort()).toEqual(['a.txt', 'b.txt']);
    again.agent.rewind(0, 'both');
    expect(read('a.txt')).toBeNull();
    expect(read('b.txt')).toBeNull();
    expect(JSON.parse(readFileSync(saved, 'utf8'))).toEqual([]);
  });

  it('branch goes on in a copy: the original session stays as it was', async () => {
    const { agent } = makeAgent();
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'one' } } }, { text: 'answer one' }];
    await agent.send('question one', never());
    const original = agent.sessionId;
    const returned = agent.branch();
    expect(returned).toBe(original);
    expect(agent.sessionId).not.toBe(original);
    model.script = [{ text: 'answer two' }];
    await agent.send('question two', never());
    expect(loadSession(original)!.messages).toHaveLength(4);
    const copy = loadSession(agent.sessionId)!;
    expect(copy.messages).toHaveLength(6);
    expect(copy.parent).toBe(original);
    expect(copy.title).toBe('question one (branch)');
    expect(existsSync(join(configDir(), 'checkpoints', `${agent.sessionId}.json`))).toBe(true);
    // The checkpoints came along: the file of the first message can still be put back.
    expect(agent.checkpoints).toHaveLength(2);
  });

  it('rename names the saved conversation, by which it can be found', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'answer one' }];
    await agent.send('question one', never());
    agent.rename('  my work  ');
    expect(loadSession(agent.sessionId)!.name).toBe('my work');
    expect(findSession('my work', workDir)!.id).toBe(agent.sessionId);
    agent.rename('  ');
    expect(loadSession(agent.sessionId)!.name).toBeUndefined();
  });
});
