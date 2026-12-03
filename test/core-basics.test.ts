import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError, RetryError, tool, type ModelMessage, type ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CallLock, ToolCallGate } from '../src/agent/call-lock.js';
import { addCheckpoint, changedSince, lastWithChanges, putBack, stateBefore } from '../src/agent/checkpoints.js';
import { AgentError, errorKind, errorText, formatError, isContextOverflow, isUnavailable, lastAttempt } from '../src/agent/errors.js';
import { agentMemoryDir, buildSystemPrompt, memoryNote, readIfPresent, readInstructionFiles, worktreeNote } from '../src/agent/prompt.js';
import { askUser, enterPlanMode, exitPlanMode, scheduleTools, wakeupTime, watchCommand } from '../src/agent/session-tools.js';
import { runSkillCommand, SkillError, skillAgent, withSkill } from '../src/agent/skills.js';
import { searchTools, tooManyMcpTools, toolSearchTool } from '../src/agent/tool-search.js';
import { wrapTools, type CallDisplay, type ToolWrapHost } from '../src/agent/tool-wrapper.js';
import { Approver, type ApprovalRequest } from '../src/approval.js';
import { SessionWorktree } from '../src/agent/session-worktree.js';
import { clearToolResults, ContextTrimmer, CLEARED, estimateTokens, KEEP_WHEN_URGENT } from '../src/compact.js';
import { snapshotEnvironment, withContext } from '../src/context.js';
import { findImagePaths, formatBytes, loadImage } from '../src/images.js';
import type { Worktree } from '../src/worktree.js';
import type { ResolvedProfile } from '../src/config.js';
import { Scheduler } from '../src/cron.js';
import { MAX_CHECKPOINTS, type Checkpoint } from '../src/session.js';
import type { Skill } from '../src/skills.js';
import { addUsage, conversationTokens, emptyUsage, formatTokens, loadUsageStore, recordUsage, usageOfStep, usagePath, usageTable } from '../src/usage.js';
import { nodeCommand, removeDir } from './helpers.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** The small parts of the core: errors, instructions, the call lock, checkpoints, session tools, skills and tool search. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-core-basics-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await removeDir(dir);
});

const profile = (over: Partial<ResolvedProfile> = {}): ResolvedProfile => ({ provider: 'openai-compatible', model: 'm', baseURL: 'http://127.0.0.1:1/v1', ...over });
const apiError = (statusCode: number | undefined, message = 'failed', responseBody?: string) => new APICallError({ message, url: 'http://x', requestBodyValues: {}, statusCode, responseBody });
const retried = (...errors: unknown[]) => new RetryError({ message: 'gave up', reason: 'maxRetriesExceeded', errors });

describe('errors', () => {
  it('names what was thrown, Error or not', () => {
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText('plain')).toBe('plain');
  });

  it('looks through retries at the last attempt', () => {
    const last = apiError(500);
    expect(lastAttempt(retried(apiError(429), last))).toBe(last);
    const empty = retried();
    expect(lastAttempt(empty)).toBe(empty);
    expect(lastAttempt('x')).toBe('x');
  });

  it('recognizes a request that is too long', () => {
    expect(isContextOverflow(apiError(400, 'bad', 'maximum context length is 8192 tokens'))).toBe(true);
    expect(isContextOverflow(retried(apiError(400, 'prompt is too long')))).toBe(true);
    expect(isContextOverflow(new Error('reduce the length of the messages'))).toBe(true);
    expect(isContextOverflow(apiError(400, 'bad request'))).toBe(false);
    expect(isContextOverflow(apiError(400))).toBe(false);
  });

  it('gives each kind of API error its hint', () => {
    const p = profile();
    expect(formatError(apiError(400, 'x', 'context_length_exceeded'), p)).toContain('Run /compact');
    expect(formatError(apiError(401, 'no'), profile({ provider: 'bedrock', region: 'eu-west-1' }))).toContain('in the region eu-west-1');
    expect(formatError(apiError(403, 'no'), profile({ provider: 'bedrock' }))).toContain('in the region you use');
    expect(formatError(apiError(401, 'no'), p)).toContain('check the API key');
    expect(formatError(apiError(404, 'no'), p)).toContain('the model name "m"');
    expect(formatError(apiError(429, 'slow down'), p)).toContain('limiting requests');
    expect(formatError(apiError(400, 'this model has no vision'), p)).toContain('may not accept images');
    expect(formatError(apiError(400, 'tool_choice is not supported'), p)).toContain('may not support tool calls');
    expect(formatError(apiError(400, 'odd'), p)).toBe('API error 400: odd');
    expect(formatError(apiError(500, 'down'), p)).toBe('API error 500: down');
  });

  it('shows the body when the message does not already say it', () => {
    expect(formatError(apiError(500, 'Server error', '{"detail":"database offline"}'), profile())).toBe('API error 500: Server error\n{"detail":"database offline"}');
    expect(formatError(apiError(500, 'database offline', 'database offline'), profile())).toBe('API error 500: database offline');
  });

  it('asks whether the server is reachable when there is no status', () => {
    expect(formatError(apiError(undefined, 'fetch failed'), profile())).toBe('API error: fetch failed\nHint: is the server reachable at http://127.0.0.1:1/v1?');
    expect(formatError(apiError(undefined, 'fetch failed'), profile({ baseURL: undefined }))).toContain('reachable at the provider URL?');
  });

  it('formats other errors with their cause', () => {
    expect(formatError(new Error('outer', { cause: new Error('inner') }), profile())).toBe('Error: outer (inner)');
    expect(formatError(new Error('alone'), profile())).toBe('Error: alone');
    expect(formatError('text', profile())).toBe('Error: text');
  });

  it('tells overloaded and missing models apart from other errors', () => {
    for (const status of [529, 503, 502]) expect(isUnavailable(apiError(status))).toBe(true);
    expect(isUnavailable(apiError(404, 'model not found'))).toBe(true);
    expect(isUnavailable(apiError(404, 'x', 'no such model'))).toBe(true);
    expect(isUnavailable(apiError(404, 'route not found'))).toBe(false);
    expect(isUnavailable(apiError(500))).toBe(false);
    expect(isUnavailable(new Error('x'))).toBe(false);
  });

  it('names the kind of error for the hooks', () => {
    expect(errorKind(apiError(429))).toBe('rate_limit');
    expect(errorKind(apiError(401))).toBe('authentication_failed');
    expect(errorKind(apiError(403))).toBe('authentication_failed');
    expect(errorKind(apiError(402))).toBe('billing_error');
    expect(errorKind(retried(apiError(503)))).toBe('server_error');
    expect(errorKind(apiError(422))).toBe('invalid_request');
    expect(errorKind(apiError(302))).toBe('unknown');
    expect(errorKind(apiError(undefined))).toBe('unknown');
    expect(errorKind(new Error('x'))).toBe('unknown');
  });
});

describe('instructions', () => {
  const input = { cwd: '', tools: true, profile: { model: 'm', provider: 'openai-compatible' as const }, environment: [] as Array<[string, string]>, instructions: [] };

  it('reads files that are there and skips what cannot be read', () => {
    writeFileSync(join(dir, 'a.md'), '  hello  ');
    writeFileSync(join(dir, 'empty.md'), '   ');
    mkdirSync(join(dir, 'folder.md'));
    expect(readIfPresent(join(dir, 'a.md'))).toBe('hello');
    expect(readIfPresent(join(dir, 'a.md'), 4)).toBe('he'); // cut first, then trimmed
    expect(readIfPresent(join(dir, 'empty.md'))).toBeUndefined();
    expect(readIfPresent(join(dir, 'missing.md'))).toBeUndefined();
    expect(readIfPresent(join(dir, 'folder.md'))).toBeUndefined();
  });

  it('takes the project instructions from AGENTS.md, else CLAUDE.md, and the personal ones from the config folder', () => {
    expect(readInstructionFiles(dir)).toEqual([]);
    writeFileSync(join(dir, 'CLAUDE.md'), 'from claude');
    expect(readInstructionFiles(dir)).toEqual(['Instructions for this project (from its AGENTS.md):\nfrom claude']);
    writeFileSync(join(dir, 'AGENTS.md'), 'from agents');
    const config = process.env.BRAIN_CONFIG_DIR!;
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'AGENTS.md'), 'mine');
    try {
      expect(readInstructionFiles(dir)).toEqual(['Instructions from the user that apply to every project:\nmine', 'Instructions for this project (from its AGENTS.md):\nfrom agents']);
      expect(buildSystemPrompt({ ...input, cwd: dir, instructions: undefined })).toContain('from agents');
    } finally {
      writeFileSync(join(config, 'AGENTS.md'), '');
    }
  });

  it('says how commits and pull requests end, or that nothing is added', () => {
    expect(buildSystemPrompt({ ...input, attribution: { commit: 'Co-Authored-By: x', pr: 'Made by y' } })).toContain(
      'End every commit message you write with these lines:\nCo-Authored-By: x\nEnd every pull request description you write with this:\nMade by y',
    );
    expect(buildSystemPrompt({ ...input, attribution: { commit: '', pr: '' } })).toContain(
      'Add nothing about yourself to commit messages you write.\nAdd nothing about yourself to pull request descriptions you write.',
    );
    expect(buildSystemPrompt({ ...input, attribution: {} })).not.toContain('commit message');
  });

  it('leaves out what the assistant does not have, and the coding rules for a style without them', () => {
    const prompt = buildSystemPrompt({ ...input, without: ['task', 'todo_write'], style: { name: 'plain', prompt: 'Be brief.', keepCodingInstructions: false }, language: 'German', extra: 'EXTRA' });
    expect(prompt).not.toContain('- task hands');
    expect(prompt).not.toContain('todo_write');
    expect(prompt).not.toContain('How to work on code');
    expect(prompt).toContain('Answer in German, whatever language');
    expect(prompt.endsWith('Be brief.\n\nEXTRA')).toBe(true);
    expect(buildSystemPrompt(input)).toContain('How to work on code');
    const chat = buildSystemPrompt({ ...input, tools: false, environment: [['Operating system', 'TestOS']] });
    expect(chat).toContain('- Operating system: TestOS');
    expect(chat).toContain('You have no tools in this session');
    expect(chat).not.toContain('How to work on code');
  });

  it('keeps the notes of a sub-agent where its definition says', () => {
    const config = process.env.BRAIN_CONFIG_DIR!;
    expect(agentMemoryDir({ name: 'my agent', memory: 'user' }, dir)).toBe(join(config, 'agent-memory', 'my_agent'));
    expect(agentMemoryDir({ name: 'a', memory: 'local' }, dir)).toBe(join(dir, '.brain', 'agent-memory-local', 'a'));
    expect(agentMemoryDir({ name: 'a', memory: 'project' }, dir)).toBe(join(dir, '.brain', 'agent-memory', 'a'));
  });

  it('tells a sub-agent what its notes say, at most 200 lines of them', () => {
    expect(memoryNote(dir)).toContain('You have no notes yet.');
    writeFileSync(join(dir, 'MEMORY.md'), Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join('\n'));
    const note = memoryNote(dir);
    expect(note).toContain('Your notes so far (MEMORY.md):\nline 1\n');
    expect(note).toContain('line 200');
    expect(note).not.toContain('line 201');
  });

  it('tells a sub-agent in a worktree where it works', () => {
    expect(worktreeNote({ path: '/w', branch: 'b', repo: '/r' }, '/w/sub')).toContain('in the folder /w on the branch b. Relative paths and commands start from /w/sub. The project folder of the user, /r,');
  });
});

describe('CallLock', () => {
  it('lets shared calls run side by side up to the limit and a call of its own wait for them', async () => {
    const lock = new CallLock(2);
    const order: string[] = [];
    const a = await lock.acquire(true);
    const b = await lock.acquire(true);
    const c = lock.acquire(true).then((release) => (order.push('c'), release));
    const alone = lock.acquire(false).then((release) => (order.push('alone'), release));
    await Promise.resolve();
    expect(order).toEqual([]);
    a();
    a(); // giving back twice changes nothing
    const releaseC = await c;
    expect(order).toEqual(['c']);
    b();
    releaseC();
    (await alone)();
    expect(order).toEqual(['c', 'alone']);
  });
});

describe('ToolCallGate', () => {
  it('lets a call go once its text is shown, or after a short while', async () => {
    vi.useFakeTimers();
    const gate = new ToolCallGate();
    gate.mark('seen');
    await gate.wait('seen');
    let marked = false;
    const waiting = gate.wait('later').then(() => (marked = true));
    gate.mark('later');
    await waiting;
    expect(marked).toBe(true);
    let timedOut = false;
    const never = gate.wait('never').then(() => (timedOut = true));
    await vi.advanceTimersByTimeAsync(499);
    expect(timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await never;
    expect(timedOut).toBe(true);
  });
});

describe('wrapTools', () => {
  it('runs no call that was stopped while it waited for its text, or while a hook looked at it', async () => {
    const ran: string[] = [];
    const gate = new ToolCallGate();
    const display: CallDisplay = { call: () => undefined, result: () => undefined, error: () => undefined, after: () => undefined };
    let duringHook = () => {};
    const host: ToolWrapHost = {
      hook: async () => (duringHook(), { blocked: false, reason: '', output: '', warnings: [] }),
      halt: (why) => {
        throw new Error(why);
      },
      instructionsAfter: () => undefined,
      warn: () => undefined,
    };
    const act = tool({ inputSchema: z.object({}), execute: async () => (ran.push('act'), 'done') });
    const tools = wrapTools({ act }, display, { lock: new CallLock(), gate }, host);
    const call = (id: string, abortSignal: AbortSignal) => tools.act!.execute!({} as never, { toolCallId: id, messages: [], abortSignal, context: undefined });
    // Stopped while the text before it was still being printed.
    const first = new AbortController();
    const waiting = call('c1', first.signal);
    await new Promise((resolve) => setImmediate(resolve));
    first.abort();
    gate.mark('c1');
    await expect(waiting).rejects.toThrow(new AgentError('The turn was stopped before this call ran.'));
    // Stopped while a PreToolUse hook ran: the hook has not said its piece.
    const second = new AbortController();
    duringHook = () => second.abort();
    gate.mark('c2');
    await expect(call('c2', second.signal)).rejects.toThrow('The turn was stopped before this call ran.');
    expect(ran).toEqual([]);
    // Not stopped, it runs.
    duringHook = () => {};
    gate.mark('c3');
    expect(await call('c3', new AbortController().signal)).toBe('done');
    expect(ran).toEqual(['act']);
  });
});

describe('checkpoints', () => {
  it('keeps the newest checkpoints and a short name for each', () => {
    const list: Checkpoint[] = [];
    for (let i = 0; i < MAX_CHECKPOINTS + 1; i++) addCheckpoint(list, i === MAX_CHECKPOINTS ? `  long ${'x'.repeat(100)}  ` : `message ${i}`, i);
    expect(list).toHaveLength(MAX_CHECKPOINTS);
    expect(list[0]!.text).toBe('message 1');
    expect(list.at(-1)!.prompt).toHaveLength(70);
    expect(addCheckpoint([], ' \n ', 0).prompt).toBe('(no text)');
  });

  it('knows how files were before a checkpoint and puts them back', () => {
    const a = join(dir, 'a.txt');
    const b = join(dir, 'b.txt');
    writeFileSync(a, 'a3');
    writeFileSync(b, 'new');
    const list: Checkpoint[] = [
      { at: 0, prompt: '', text: '', time: '', files: { [a]: 'a1' } },
      { at: 2, prompt: '', text: '', time: '', files: { [a]: 'a2', [b]: null } },
      { at: 4, prompt: '', text: '', time: '', files: {} },
    ];
    expect(changedSince(list, 0, dir).sort()).toEqual(['a.txt', 'b.txt']);
    expect(lastWithChanges(list)).toBe(list[1]);
    expect(lastWithChanges([list[2]!])).toBeUndefined();
    const before = stateBefore(list, 0);
    expect([...before]).toEqual([
      [a, 'a1'],
      [b, null],
    ]);
    const forgotten: string[] = [];
    expect(putBack(before, dir, (file) => forgotten.push(file))).toEqual(['a.txt', 'b.txt']);
    expect(readFileSync(a, 'utf8')).toBe('a1');
    expect(() => readFileSync(b)).toThrow();
    expect(forgotten).toEqual([a, b]);
  });

  it('says which file could not be put back', () => {
    mkdirSync(join(dir, 'taken'));
    expect(() => putBack([[join(dir, 'taken'), 'x']], dir, () => undefined)).toThrow(AgentError);
    expect(() => putBack([[join(dir, 'taken'), 'x']], dir, () => undefined)).toThrow(/^taken could not be put back: /);
  });
});

describe('questions for the user', () => {
  const question = (over = {}) => ({ question: 'Which database?', options: [{ label: 'Postgres', description: 'relational' }, { label: 'Mongo' }], ...over });

  it('takes a choice, several choices, an answer of their own, and no answer', async () => {
    const term = new ScriptedTerminal(true);
    term.answers = ['Postgres', ['Postgres', '\u0000other'], '\u0000other', null, []];
    term.typed = ['  SQLite  ', '   '];
    const answers = await askUser(term.term, [question({ header: 'Database' }), question({ multiSelect: true }), question(), question(), question({ multiSelect: true })]);
    expect(answers).toEqual(['Postgres', 'Postgres, SQLite', '(nothing chosen)', '(the user did not answer)', '(nothing chosen)']);
    expect(term.text).toContain('Database');
  });

  it('stops asking once the turn was stopped', async () => {
    const stop = new AbortController();
    stop.abort();
    expect(await askUser(new ScriptedTerminal(true).term, [question()], stop.signal)).toBeUndefined();
  });
});

describe('plan mode', () => {
  const setup = (interactive: boolean) => {
    const term = new ScriptedTerminal(interactive);
    return { term, approver: new Approver(term.term) };
  };

  it('switches on when the user agrees or nobody can be asked', async () => {
    const asked = setup(true);
    asked.term.answers = [true];
    expect(await enterPlanMode(asked.term.term, asked.approver, 'big change')).toContain('Plan mode is on:');
    expect(asked.term.questions[0]).toContain('plan mode: big change.');
    expect(asked.approver.mode).toBe('plan');
    expect(await enterPlanMode(asked.term.term, asked.approver, undefined)).toBe('Plan mode is on already.');

    const declined = setup(true);
    declined.term.answers = [false];
    expect(await enterPlanMode(declined.term.term, declined.approver, undefined)).toBe('The user wants you to go on without plan mode.');
    expect(declined.term.questions[0]).toContain('switch to plan mode. In plan mode');
    expect(declined.approver.mode).toBe('ask');

    const nobody = setup(false);
    await enterPlanMode(nobody.term.term, nobody.approver, undefined);
    expect(nobody.approver.mode).toBe('plan');
  });

  it('ends with an approved plan, or stays with feedback', async () => {
    const { term, approver } = setup(true);
    const notified: string[] = [];
    const notify = (message: string) => notified.push(message);
    expect(await exitPlanMode(term.term, approver, 'x', notify)).toBe('Plan mode is not on; carry on.');

    approver.mode = 'plan';
    term.answers = ['edits'];
    expect(await exitPlanMode(term.term, approver, '  1. do it  ', notify)).toBe('The user approved the plan. Plan mode is off and file changes need no approval: carry the plan out now.');
    expect(approver.mode).toBe('edits');
    expect(term.logs).toContain('1. do it');
    expect(notified).toEqual(['brain has a plan for you to approve']);

    approver.mode = 'plan';
    term.answers = ['ask'];
    expect(await exitPlanMode(term.term, approver, 'p', notify)).toBe('The user approved the plan. Plan mode is off: carry the plan out now.');
    expect(approver.mode).toBe('ask');

    approver.mode = 'plan';
    term.answers = ['no', 'no'];
    term.typed = ['use fewer files', null];
    expect(await exitPlanMode(term.term, approver, 'p', notify)).toBe('The user does not approve the plan yet. They say: use fewer files Stay in plan mode and work it over.');
    expect(await exitPlanMode(term.term, approver, 'p', notify)).toBe('The user does not approve the plan yet. Stay in plan mode and work it over.');
    expect(approver.mode).toBe('plan');
  });

  it('counts a plan as approved where nobody can be asked', async () => {
    const { term, approver } = setup(false);
    approver.mode = 'plan';
    expect(await exitPlanMode(term.term, approver, 'p', () => undefined)).toContain('counts as approved');
    expect(approver.mode).toBe('ask');
  });
});

describe('scheduled prompts', () => {
  it('rounds a wake-up up to the next full minute, and keeps one on a full minute', () => {
    const at = new Date(2026, 0, 1, 12, 0, 30).getTime();
    expect(wakeupTime(60, at)).toEqual(new Date(2026, 0, 1, 12, 2, 0));
    expect(wakeupTime(90, at)).toEqual(new Date(2026, 0, 1, 12, 2, 0));
    expect(wakeupTime(60, new Date(2026, 0, 1, 12, 0, 0).getTime())).toEqual(new Date(2026, 0, 1, 12, 1, 0));
  });

  it('creates, lists and removes jobs', () => {
    const tools = scheduleTools(new Scheduler());
    expect(tools.list()).toBe('No prompts are scheduled.');
    expect(tools.create('*/10 * * * *', 'check the build', true, false)).toMatch(/^Scheduled job1: .*; next time .*\. It ends after seven days\. It is sent when no turn runs then\.$/);
    expect(tools.create('0 9 * * *', 'once', false, false)).toMatch(/^Scheduled job2: .*, once; next time .*\. It is sent/);
    const listed = tools.list();
    expect(listed).toContain('job1');
    expect(listed).toContain('  check the build');
    expect(listed).toContain('(once)');
    expect(tools.remove('job1')).toBe('Removed job1.');
    expect(tools.remove('job1')).toBe('There is no scheduled prompt "job1".');
    expect(tools.wakeup(120, 'look again', 'two minutes')).toMatch(/^You will be told "look again" again at about .* \(job3; two minutes\)\.$/);
  });

  it('says which jobs are kept across restarts', () => {
    const tools = scheduleTools(new Scheduler({ file: join(dir, 'jobs.json') }));
    tools.create('0 9 * * *', 'kept', true, true);
    expect(tools.list()).toContain('kept across restarts');
  });
});

describe('watching a command', () => {
  /** A background command that prints what the test hands it. */
  const fakeBackground = () => {
    const state = { output: '', status: 'still running', known: true, stopped: false };
    return {
      state,
      background: {
        read: () => {
          if (!state.known) return undefined;
          const output = state.output;
          state.output = '';
          return { output, status: state.status };
        },
        stop: () => ((state.stopped = true), true),
      },
    };
  };

  it('passes output on at most every two seconds, and says when the command ended', async () => {
    vi.useFakeTimers();
    const { state, background } = fakeBackground();
    const told: string[] = [];
    watchCommand(background, 'bg1', 'the log', 60_000, (text) => told.push(text));
    state.output = 'first\n';
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toEqual(['This message comes from brain, not from the user: new output of the command you watch as bg1 ("the log"):\nfirst']);
    state.output = 'second\n';
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toHaveLength(1); // too soon after the last one
    await vi.advanceTimersByTimeAsync(1000);
    expect(told[1]).toContain('second');
    state.output = 'x'.repeat(5000);
    state.status = 'exited with code 0';
    await vi.advanceTimersByTimeAsync(1000);
    expect(told[2]).toMatch(/:\n… x{4000}$/);
    expect(told[3]).toBe('This message comes from brain, not from the user: the command you watched as bg1 ("the log") has ended (exited with code 0).');
    await vi.advanceTimersByTimeAsync(5000);
    expect(told).toHaveLength(4);
  });

  it('stops a command whose time is up', async () => {
    vi.useFakeTimers();
    const { state, background } = fakeBackground();
    const told: string[] = [];
    watchCommand(background, 'bg2', 'tests', 1500, (text) => told.push(text));
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.stopped).toBe(true);
    expect(told).toEqual(['This message comes from brain, not from the user: the command you watched as bg2 ("tests") was stopped after its time limit.']);
  });

  it('gives up on a command that is gone', async () => {
    vi.useFakeTimers();
    const { state, background } = fakeBackground();
    state.known = false;
    const told: string[] = [];
    watchCommand(background, 'bg3', 'x', 60_000, (text) => told.push(text));
    await vi.advanceTimersByTimeAsync(5000);
    expect(told).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('skills', () => {
  const allowAll = { precheck: () => null };

  it('names the kind of sub-agent of a skill', () => {
    expect(skillAgent(undefined)).toBe('general');
    expect(skillAgent('Explore')).toBe('explore');
  });

  it('runs the commands of a skill that are allowed, and explains those that fail', async () => {
    const context = { approver: allowAll, cwd: dir };
    expect(await runSkillCommand(nodeCommand("console.log('  hi  ')"), 30_000, undefined, context)).toBe('hi');
    expect(await runSkillCommand('rg nothing-to-find-here', 30_000, undefined, { ...context, sandbox: { wrap: () => ({ file: process.execPath, args: ['-e', 'process.exit(1)'] }), network: false } })).toBe('');
    await expect(runSkillCommand('x', 30_000, undefined, { ...context, sandbox: { wrap: () => ({ file: process.execPath, args: ['-e', 'process.exit(3)'] }), network: false } })).rejects.toThrow(
      'its command "x" failed with exit code 3: (no output)',
    );
    await expect(runSkillCommand('x', 30_000, undefined, { ...context, sandbox: { wrap: () => ({ file: process.execPath, args: ['-e', "console.log('why'); process.exit(3)"] }), network: false } })).rejects.toThrow(
      /failed with exit code 3: why/,
    );
    await expect(runSkillCommand('x', 30_000, undefined, { ...context, sandbox: { wrap: () => ({ file: 'no-such-program-brain-test', args: [] }), network: false } })).rejects.toThrow(
      /failed with exit code unknown/,
    );
    await expect(runSkillCommand('x', 300, undefined, { ...context, sandbox: { wrap: () => ({ file: process.execPath, args: ['-e', 'setTimeout(() => {}, 20000)'] }), network: false } })).rejects.toThrow(
      new SkillError('its command "x" took too long.'),
    );
  });

  it('refuses commands that are not allowed, and leaves them out when an administrator says so', async () => {
    await expect(runSkillCommand('rm -rf x', 1000, undefined, { approver: { precheck: () => 'it needs your approval' }, cwd: dir })).rejects.toThrow(
      'to prepare itself it runs the command "rm -rf x", and it needs your approval.',
    );
    expect(await runSkillCommand('anything', 1000, undefined, { approver: allowAll, cwd: dir, noSkillCommands: true })).toContain('does not let skills run commands');
  });

  it("does not count a reading Git command as such where the repository's config names a program for it", async () => {
    const checked: ApprovalRequest[] = [];
    const recording = { precheck: (request: ApprovalRequest) => (checked.push(request), 'it needs your approval') };
    execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'core.fsmonitor', 'node monitor.js'], { cwd: dir, windowsHide: true });
    await expect(runSkillCommand('git status', 1000, undefined, { approver: recording, cwd: dir })).rejects.toThrow(SkillError);
    expect(checked).toEqual([{ kind: 'shell', subject: 'git status', sandboxed: false, notReadOnly: true }]);
  });

  it('puts together what skills in use set for a turn', () => {
    const skill = (over: Partial<Skill>) => ({ name: 's', ...over }) as Skill;
    // A model with the profile it is made from, as the session gives it.
    const named = (name: string) => ({ model: { specificationVersion: 'v4', provider: 'p', modelId: name } as never, profile: { provider: 'openai-compatible' as const, model: name } });
    const session = named('session');
    const first = withSkill(skill({ model: 'fast', disallowedTools: ['shell'] }), undefined, named, session);
    expect(first).toEqual({ chosen: named('fast'), model: named('fast').model, effort: undefined, banned: new Set(['shell']) });
    const second = withSkill(skill({ effort: 'high', disallowedTools: ['web_fetch'] }), first, named, session);
    expect(second.effort).toBe('high');
    expect([...second.banned]).toEqual(['shell', 'web_fetch']);
    expect(second.model).not.toBe(first.model); // wrapped, so that the model is asked with that effort
    expect(withSkill(skill({ effort: 'low' }), undefined, named, session).model).toBeDefined();
    expect(withSkill(skill({}), second, named, session).effort).toBe('high');
  });
});

describe('tool search', () => {
  const make = (description: string | (() => string)) => tool({ description: description as string, inputSchema: z.object({}), execute: async () => '' });
  const tools: ToolSet = {
    mcp__gh__create_issue: make('Create an issue in a repository'),
    mcp__gh__list_issues: make('List issues'),
    mcp__db__query: make('Run a SQL query against the database'),
    mcp__odd__tool: make(() => 'made later'),
    read_file: make('Read a file'),
  };

  it('counts MCP tools against the limit', () => {
    expect(tooManyMcpTools(tools, 3)).toBe(true);
    expect(tooManyMcpTools(tools, 4)).toBe(false);
    expect(tooManyMcpTools(tools, 0)).toBe(false);
    expect(tooManyMcpTools(undefined)).toBe(false);
  });

  it('ranks names above descriptions and finds exact names with select:', () => {
    const entries = Object.entries(tools);
    expect(searchTools(entries, 'issue', 8).map(([name]) => name)).toEqual(['mcp__gh__create_issue', 'mcp__gh__list_issues']);
    expect(searchTools(entries, 'database', 8).map(([name]) => name)).toEqual(['mcp__db__query']);
    expect(searchTools(entries, 'select:mcp__db__query, read_file', 8).map(([name]) => name)).toEqual(['mcp__db__query', 'read_file']);
    expect(searchTools(entries, 'issue', 1)).toHaveLength(1);
    expect(searchTools(entries, '!!', 8)).toEqual([]);
  });

  it('offers what it found from the next step on', async () => {
    const found = new Set<string>();
    const search = toolSearchTool(() => tools, found);
    const run = (input: object) => search.execute!(input as never, { toolCallId: 'c', messages: [], context: undefined });
    expect(await run({ query: 'odd' })).toBe('Available from your next step on:\n- mcp__odd__tool: ');
    expect(await run({ query: 'issue', max_results: 1 })).toBe('Available from your next step on:\n- mcp__gh__create_issue: Create an issue in a repository');
    expect(await run({ query: 'read' })).toBe('No tool matches. Try other words.'); // only MCP tools are searched
    expect([...found]).toEqual(['mcp__odd__tool', 'mcp__gh__create_issue']);
    expect(await toolSearchTool(() => undefined, found).execute!({ query: 'x' } as never, { toolCallId: 'c', messages: [], context: undefined })).toBe('No tool matches. Try other words.');
  });
});

describe('the worktree of the session', () => {
  const host = (tree: Partial<Worktree> = {}) => {
    const moves: string[] = [];
    const worktree = new SessionWorktree({
      cwd: () => dir,
      changeDirectory: async (to) => void moves.push(to),
      makeWorktree: async (name) => ({ name, path: join(dir, 'no-repository'), branch: 'b1', repo: dir, base: '', reused: false, ...tree }),
      dropWorktree: async () => undefined,
      approver: { request: async () => null },
    });
    return { worktree, moves };
  };

  it('keeps the worktree and its branch when asked to', async () => {
    const { worktree, moves } = host();
    expect(await worktree.enter('x')).toBe(`The session works in the worktree ${join(dir, 'no-repository')} on the branch b1 now. exit_worktree goes back.`);
    expect(await worktree.exit('keep', false)).toBe(`Back in ${dir}. The worktree stays in ${join(dir, 'no-repository')} (branch b1).`);
    expect(moves).toEqual([join(dir, 'no-repository'), dir]);
  });

  it('removes a worktree with changes only when told to throw them away', async () => {
    const { worktree } = host();
    await worktree.enter('x');
    // Where Git cannot say, the worktree counts as holding changes.
    await expect(worktree.exit('remove', false)).rejects.toThrow(new AgentError(`The worktree ${join(dir, 'no-repository')} holds changes. Keep it, or pass discard_changes to throw them away.`));
    expect(await worktree.exit('remove', true)).toBe(`Back in ${dir}. The worktree was removed.`);
  });
});

describe('compact and usage leftovers', () => {
  it('estimates tokens, counting an image as an image, and clears only long results', () => {
    expect(estimateTokens(undefined)).toBe(1);
    expect(estimateTokens({ type: 'file', data: 'x'.repeat(5000) })).toBeLessThan(1600);
    expect(estimateTokens({ type: 'file', data: 'x'.repeat(5000) })).toBeGreaterThanOrEqual(1500);
    const short: ModelMessage = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c', toolName: 't', output: { type: 'text', value: 'ok' } }] };
    const user: ModelMessage = { role: 'user', content: 'x'.repeat(1000) };
    expect(clearToolResults([short, user], 2)).toEqual([short, user]);
    expect(clearToolResults([short], 0)).toEqual([short]);
  });

  it('puts plan mode and notes into the context of a message', () => {
    const text = withContext('do it', { plan: true, notes: ['one'] });
    expect(text).toContain('Plan mode is on');
    expect(text).toContain('Note: one');
  });

  it('formats token counts and usage tables', () => {
    expect([950, 1234, 34_000, 1_200_000].map(formatTokens)).toEqual(['950', '1.2k', '34k', '1.2M']);
    const table = usageTable([
      ['all', { requests: 2, input: 1000, cached: 500, cacheWrite: 10, output: 20 }],
      ['none', emptyUsage()],
    ]);
    expect(table[0]).toContain('Cache write');
    expect(table[1]).toContain('500 (50%)');
    expect(table[2]).toMatch(/none\s+0\s+0\s+0/);
    expect(usageTable([['x', emptyUsage()]])[0]).not.toContain('Cache write');
    recordUsage('m (p)', emptyUsage()); // nothing used: nothing written
    expect(addUsage(emptyUsage(), { requests: 1, input: 2, cached: 1, cacheWrite: 0, output: 3 })).toEqual({ requests: 1, input: 2, cached: 1, cacheWrite: 0, output: 3 });
  });

  it('reads an image file, and refuses one of another kind', async () => {
    writeFileSync(join(dir, 'a.png'), Buffer.from([1, 2, 3]));
    expect((await loadImage(join(dir, 'a.png'))).path).toBe(join(dir, 'a.png'));
    await expect(loadImage(join(dir, 'a.bmp'), 'a.bmp')).rejects.toThrow('a.bmp is not an image that can be shown (png, jpg, gif or webp).');
    expect(findImagePaths(`${join(dir, 'a.png')} and again ${join(dir, 'a.png')}`)).toEqual([join(dir, 'a.png')]);
  });
  it('clears all but the last few tool results at once when the window is nearly full', () => {
    const result = (i: number): ModelMessage => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${i}`, toolName: 't', output: { type: 'text', value: 'x'.repeat(500) } }] });
    const messages = Array.from({ length: 6 }, (_, i) => result(i));
    const trimmer = new ContextTrimmer(() => 1000);
    const trimmed = trimmer.apply(messages, 900);
    const cleared = trimmed.filter((message) => JSON.stringify(message).includes(CLEARED)).length;
    expect(cleared).toBe(6 - KEEP_WHEN_URGENT);
  });

  it('clears old tool results in one large step once enough have piled up', () => {
    const result = (i: number): ModelMessage => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${i}`, toolName: 't', output: { type: 'text', value: 'x'.repeat(500) } }] });
    const messages = Array.from({ length: 16 }, (_, i) => result(i));
    const trimmer = new ContextTrimmer(() => 1000);
    expect(trimmer.apply(messages.slice(0, 15), 700)).toEqual(messages.slice(0, 15)); // not enough yet
    const trimmed = trimmer.apply(messages, 700);
    expect(trimmed.filter((message) => JSON.stringify(message).includes(CLEARED))).toHaveLength(8);
    expect(trimmer.clear(messages)).toEqual(trimmed);
    trimmer.reset();
    expect(trimmer.clear(messages)).toEqual(messages);
  });

  it('counts the tokens of the conversation as the provider reported them', () => {
    expect(conversationTokens(undefined)).toBeUndefined();
    expect(conversationTokens({ inputTokens: undefined, outputTokens: 3 })).toBeUndefined();
    expect(conversationTokens({ inputTokens: 10, outputTokens: undefined })).toBe(10);
    expect(conversationTokens({ inputTokens: 10, outputTokens: 3 })).toBe(13);
  });

  it('names a package with its scripts, sizes in kilobytes, and an absolute path to a folder as no image', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'x' } }));
    expect(new Map(snapshotEnvironment(dir)).get('Project')).toBe('Node.js package "demo", npm scripts: test');
    expect(formatBytes(2500)).toBe('3 KB');
    mkdirSync(join(dir, 'folder.png'));
    expect(findImagePaths(join(dir, 'folder.png'))).toEqual([]);
  });

  it('reads the cache numbers of a step from where the server put them, and survives a broken usage file', () => {
    expect(usageOfStep({ inputTokens: 10, outputTokens: 2, totalTokens: 12, inputTokenDetails: { cacheReadTokens: 4, cacheWriteTokens: undefined, noCacheTokens: undefined }, outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined }, raw: { cache_creation_input_tokens: 3 } })).toEqual({ requests: 1, input: 10, cached: 4, cacheWrite: 3, output: 2 });
    mkdirSync(process.env.BRAIN_CONFIG_DIR!, { recursive: true });
    writeFileSync(usagePath(), '{ broken');
    expect(loadUsageStore().total).toEqual(emptyUsage());
  });

  it('fills in what an old usage file lacks', () => {
    mkdirSync(process.env.BRAIN_CONFIG_DIR!, { recursive: true });
    writeFileSync(usagePath(), JSON.stringify({ total: { requests: 2 } }));
    const store = loadUsageStore();
    expect(store.models).toEqual({});
    expect(store.total).toEqual({ ...emptyUsage(), requests: 2 });
    expect(Date.parse(store.since)).toBeGreaterThan(0);
  });
});
