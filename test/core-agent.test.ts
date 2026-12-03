import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, type AgentEvent, type AgentOptions } from '../src/agent.js';
import { Approver, callScope } from '../src/approval.js';
import type { ResolvedProfile } from '../src/config.js';
import { Scheduler } from '../src/cron.js';
import type { Hook } from '../src/hooks.js';
import { loadSession } from '../src/session.js';
import { parseSkill } from '../src/skills.js';
import type { LanguageServers } from '../src/tools/session.js';
import { removeDir } from './helpers.js';
import { byMain, contentText, CoreModel, type RequestBody } from './support/core-model.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** The agent itself, in-process against a fake server: the session, its settings, turns, hooks, compaction and skills. */

const model = new CoreModel();
let workDir: string;
beforeEach(async () => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-core-agent-')));
  model.script = [];
  model.requests.length = 0;
  await model.start();
});
afterEach(async () => {
  await model.stop();
  await removeDir(workDir);
});

const never = () => new AbortController().signal;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** Hooks answered in-process: an MCP tool per server name, whose answer is what the test says. */
const answers: Record<string, (input: Record<string, unknown>) => unknown> = {};
const callMcp = async (server: string, _tool: string, input: Record<string, unknown>) => {
  const answer = await answers[server]?.(input);
  return typeof answer === 'string' ? answer : JSON.stringify(answer ?? {});
};
const mcpHook = (server: string, more: Partial<Hook> = {}): Hook => ({ type: 'mcp_tool', server, tool: 't', input: { tool: '${tool_name}', path: '${tool_input.path}' }, ...more });

interface Made {
  agent: Agent;
  approver: Approver;
  term: ScriptedTerminal;
  events: AgentEvent[];
}

function makeAgent(options: Partial<AgentOptions> = {}, { yes = true, interactive = false, profile = {} as Partial<ResolvedProfile> } = {}): Made {
  const term = new ScriptedTerminal(interactive);
  const approver = new Approver(term.term, { yes });
  const events: AgentEvent[] = [];
  const resolved: ResolvedProfile = { provider: 'openai-compatible', name: 'test', model: 'm', baseURL: model.baseURL, ...profile };
  const agent = new Agent(resolved, { term: term.term, approver, cwd: workDir, maxSteps: 20, tools: true, callMcp, onEvent: (event) => events.push(event), ...options });
  return { agent, approver, term, events };
}

const systemOf = (body: RequestBody) => contentText(body.messages[0]?.content);
const write = (path: string, content: string | Buffer) => {
  const file = join(workDir, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
  return file;
};
const skill = (name: string, head: string, body = 'Do the thing.') => parseSkill(`---\nname: ${name}\n${head}\n---\n${body}`, name, join(workDir, 'skills', name, 'SKILL.md'), { source: 'project' });

describe('the session and its settings', () => {
  it('offers no tools in a plain chat, and says so in its instructions', async () => {
    const { agent } = makeAgent({ tools: false });
    expect(agent.usesTools).toBe(false);
    expect(agent.toolNames).toEqual([]);
    model.script = [{ text: 'just talk' }];
    expect(await agent.send('hi', never())).toBe('ok');
    expect(model.last.tools).toBeUndefined();
    expect(systemOf(model.last)).toContain('You have no tools in this session');
  });

  it('keeps its settings', () => {
    const { agent } = makeAgent({ hooks: { Stop: [{ command: 'x' }] } }, { profile: { contextWindow: 1000 } });
    expect(agent.hooks).toEqual({ Stop: [{ command: 'x' }] });
    expect(makeAgent().agent.hooks).toEqual({});
    expect(agent.window).toBe(1000);
    expect(agent.modelKey).toBe('m (openai-compatible)');
    expect(agent.canSteer).toBe(false);
    expect(agent.style).toBeUndefined();
    agent.style = { name: 'brief', description: '', prompt: 'Be brief.', keepCodingInstructions: true, source: 'user', file: '' };
    expect(agent.style.name).toBe('brief');
    expect(agent.systemPrompt()).toContain('Be brief.');
    expect(agent.autoCompact).toBe(true);
    agent.autoCompact = false;
    expect(agent.autoCompact).toBe(false);
    expect(agent.reasoning).toBeUndefined();
    agent.thinking = true;
    expect(agent.reasoning).toBe('high');
    agent.thinking = false;
    expect(agent.reasoning).toBe('none');
    agent.effort = 'low';
    expect(agent.reasoning).toBe('low');
    agent.setGoal('   ');
    expect(agent.goal).toBeUndefined();
    agent.setGoal(' ship it ');
    expect(agent.goal).toBe('ship it');
    expect(agent.backgroundTasks).toEqual([]);
    expect(agent.hasReports).toBe(false);
    expect(agent.subAgents.map((kind) => kind.name)).toEqual(['explore', 'plan', 'general']);
  });

  it('finds the latest answer of the model, skipping what has no text', () => {
    const { agent } = makeAgent();
    expect(agent.lastAnswer()).toBe('');
    agent.messages = [
      { role: 'assistant', content: [{ type: 'text', text: ' first ' }] },
      { role: 'user', content: 'go on' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c', toolName: 'x', input: {} }] },
      { role: 'tool', content: [] },
    ];
    expect(agent.lastAnswer()).toBe('first');
  });

  it('adds a folder to the project once, and tells the model and the hooks', async () => {
    const seen: string[] = [];
    answers.dirs = (input) => (seen.push(String(input.tool)), {});
    const { agent } = makeAgent({ hooks: { DirectoryAdded: [{ type: 'mcp_tool', server: 'dirs', tool: 't', input: { tool: '${directory}' } }] } });
    await agent.addDirectory(join(workDir, 'extra'));
    await agent.addDirectory(join(workDir, 'extra'));
    expect(agent.directories).toEqual([join(workDir, 'extra')]);
    expect(seen).toEqual([join(workDir, 'extra')]);
  });

  it('names a saved conversation by its first message, and a branch after the original', async () => {
    const { agent } = makeAgent();
    agent.messages = [{ role: 'assistant', content: 'nothing asked' }];
    agent.rename('mine');
    expect(loadSession(agent.sessionId)).toMatchObject({ title: '(no text)', name: 'mine' });

    const second = makeAgent().agent;
    write('a.txt', 'content');
    model.script = [{ text: 'read it' }];
    await second.send('look at @a.txt please', never());
    expect(loadSession(second.sessionId)?.title).toBe('look at @a.txt please');
    const original = second.branch();
    expect(second.sessionId).not.toBe(original);
    expect(loadSession(second.sessionId)?.title).toBe('look at @a.txt please (branch)');
    expect(second.checkpoints).toHaveLength(1);

    const empty = makeAgent().agent;
    empty.branch();
    expect(loadSession(empty.sessionId)).toBeUndefined(); // nothing to save yet
  });

  it('tells the hooks how much the user is asked', async () => {
    const { agent, approver } = makeAgent({ hooks: { Notification: [{ type: 'prompt', prompt: '$ARGUMENTS' }] } }, { yes: false });
    const modes: string[] = [];
    for (const mode of ['ask', 'edits', 'plan'] as const) {
      approver.mode = mode;
      model.script = [{ text: '{"ok": true}' }];
      agent.notify('message', 'x');
      await until(() => model.requests.length === modes.length + 1);
      modes.push(/"permission_mode":"(\w+)"/.exec(contentText(model.last.messages.at(-1)?.content))![1]!);
    }
    approver.autoApprove = true;
    model.script = [{ text: '{"ok": true}' }];
    agent.notify('message', 'x');
    await until(() => model.requests.length === 4);
    modes.push(/"permission_mode":"(\w+)"/.exec(contentText(model.last.messages.at(-1)?.content))![1]!);
    expect(modes).toEqual(['default', 'acceptEdits', 'plan', 'bypassPermissions']);
  });

  it('does not let a failing terminal break notifications, the end of a session or a failed turn', async () => {
    const { agent, term } = makeAgent({ hooks: { Notification: [{ ...mcpHook('n'), statusMessage: 'boom' }], SessionEnd: [{ ...mcpHook('n'), statusMessage: 'boom' }], StopFailure: [{ ...mcpHook('n'), statusMessage: 'boom' }] } });
    const start = term.startSpinner.bind(term);
    term.startSpinner = (label = 'Thinking') => {
      if (label === 'boom') throw new Error('terminal broken');
      start(label);
    };
    agent.notify('idle_prompt', 'waiting');
    expect(term.attentions).toEqual(['waiting']);
    model.script = [{ text: 'hi' }, { status: 400, error: 'bad request' }];
    await agent.send('one', never());
    await agent.endSession('other');
    expect(await agent.send('two', never())).toBe('error');
    await agent.endSession('other'); // not started again: nothing to end
    await new Promise((wait) => setTimeout(wait, 50));
    expect(term.text).toContain('API error 400');
  });
});

describe('the instructions', () => {
  it('replaces brain\'s own instructions but keeps the standing ones and the skills', () => {
    const standing = { prompt: () => ['STANDING'], forFile: () => undefined };
    const { agent } = makeAgent({ systemPrompt: 'OWN PROMPT', standing, instructions: () => ['MORE'], extraSystem: 'EXTRA', skills: [skill('deploy', 'description: Deploys')] });
    expect(agent.systemPrompt()).toBe(`OWN PROMPT\n\nSTANDING\n\nMORE\n\nEXTRA\n\n${agent.systemPrompt().split('\n\n').slice(4).join('\n\n')}`);
    expect(agent.systemPrompt()).toContain('deploy');
    const chat = makeAgent({ systemPrompt: 'OWN', tools: false, skills: [skill('deploy', 'description: Deploys')] }).agent;
    expect(chat.systemPrompt()).toBe('OWN');
  });

  it('acts as the agent the session runs as, with or without the instruction files', () => {
    write('AGENTS.md', 'project rules');
    const main = { name: 'reviewer', description: '', prompt: 'Review only.', source: 'user' as const, file: '' };
    const keeping = makeAgent({ mainAgent: main }).agent.systemPrompt();
    expect(keeping).toContain('In this session you act as "reviewer", as the user defined it:\nReview only.');
    expect(keeping).toContain('project rules');
    expect(makeAgent({ mainAgent: { ...main, omitInstructions: true } }).agent.systemPrompt()).not.toContain('project rules');
    expect(makeAgent({ instructions: () => ['ONLY THIS'] }).agent.systemPrompt()).not.toContain('project rules');
  });

  it('offers a skill for paths only once the model worked there, and gives the instructions of the folder', async () => {
    write('src/a.ts', 'code');
    const standing = { prompt: () => [], forFile: (file: string) => (file.endsWith('a.ts') ? 'Use tabs here.' : undefined) };
    const { agent } = makeAgent({ standing, skills: [skill('ts-help', 'description: TypeScript help\npaths: src/**/*.ts')] });
    expect(agent.systemPrompt()).not.toContain('ts-help');
    model.script = [{ tools: [{ name: 'read_file', args: { path: 'src/a.ts' } }, { name: 'todo_write', args: { todos: [{ content: 'a', status: 'pending' }] } }] }, { text: 'done' }];
    await agent.send('read it', never());
    expect(model.toolResults()[0]).toContain('These instructions apply to the files there, and you have to follow them:\nUse tabs here.');
    expect(agent.todos).toEqual([{ content: 'a', status: 'pending' }]);
    expect(agent.systemPrompt()).toContain('ts-help');
  });
});

describe('turns', () => {
  it('shows reasoning, and says why a turn ended early', async () => {
    const { agent, term, events } = makeAgent({ maxSteps: 1 });
    model.script = [{ reasoning: 'let me think', text: 'cut', finish: 'length' }];
    await agent.send('a', never());
    expect(events).toContainEqual({ type: 'partial', text: 'let me think', kind: 'reasoning' });
    expect(term.text).toContain('The model hit its output limit');
    model.script = [{ blank: true }];
    await agent.send('b', never());
    expect(term.text).toContain('(The model returned an empty answer.)');
    model.script = [{ tools: [{ name: 'list_dir', args: {} }] }];
    await agent.send('c', never());
    expect(agent.ranOutOfSteps).toBe(true);
    expect(term.text).toContain('Stopped after 1 steps. Send "continue" to keep going.');
  });

  it('estimates the size of the conversation when the server reports no tokens', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'no numbers' }];
    await agent.send('hello', never());
    expect(agent.contextTokens).toBeGreaterThan(3000);
    model.script = [{ text: 'numbers', usage: { input: 100, output: 20 } }];
    await agent.send('again', never());
    expect(agent.contextTokens).toBe(120);
    model.script = [{ tools: [{ name: 'list_dir', args: {} }], usage: { input: 150 } }, { text: 'input only', usage: { input: 160 } }];
    await agent.send('once more', never());
    expect(agent.contextTokens).toBe(160);
    expect(agent.contextShare()).toBeCloseTo(120 / agent.window);
  });

  it('marks what the provider may cache, for Anthropic', async () => {
    const { agent } = makeAgent({ tools: false }, { profile: { provider: 'anthropic', apiKey: 'k', baseURL: model.baseURL } });
    model.script = [{ text: 'cached' }];
    expect(await agent.send('hello', never())).toBe('ok');
    const body = model.last as unknown as { system: Array<{ cache_control?: unknown }>; messages: Array<{ content: Array<{ cache_control?: unknown }> }> };
    expect(body.system[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.messages.at(-1)!.content.at(-1)!.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('keeps what a turn that failed got done, but not the images in it', async () => {
    write('shot.png', PNG);
    const { agent } = makeAgent();
    model.script = [{ tools: [{ name: 'view_image', args: { path: 'shot.png' } }] }, { status: 400, error: 'bad request' }];
    expect(await agent.send('look', never())).toBe('error');
    expect(agent.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool']);
    expect(JSON.stringify(agent.messages)).not.toContain('image/png');
    model.script = [{ text: 'next' }];
    await agent.send('go on', never());
    expect(model.userMessages().at(-1)).toContain('Your previous turn was cut short before you finished it.');
  });

  it('keeps a message sent into a turn that failed afterwards', async () => {
    const { agent } = makeAgent({ extraTools: { nudge: tool({ description: 'nudge', inputSchema: z.object({}), execute: async () => (void agent.steer('also this'), 'nudged') }) } });
    model.script = [{ tools: [{ name: 'nudge', args: {} }] }, { status: 400, error: 'bad request' }];
    expect(await agent.send('start', never())).toBe('error');
    expect(agent.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(contentText(agent.messages.at(-1)!.content)).toContain('also this');
  });

  it('takes a message during a turn, and says when the turn ended first', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    // With one step only, a message that comes during it finds no further step to go into.
    const { agent, term } = makeAgent({ maxSteps: 1 });
    model.script = [{ text: 'working', holdUntil: held }];
    const turn = agent.send('start', never());
    await until(() => agent.canSteer && model.requests.length === 1);
    const steered = agent.steer('one more thing');
    await new Promise((wait) => setTimeout(wait, 50));
    release();
    expect(await steered).toBe(false); // the last step had begun: it is sent as a message of its own instead
    expect(await turn).toBe('ok');
    expect(await agent.steer('too late')).toBe(false);
    expect(term.logs).not.toContain('USER: one more thing');
  });

  it('gives up a message whose files were read while the turn ended', async () => {
    let release!: () => void;
    const slow = new Promise<void>((done) => (release = done));
    const resources = { hasResources: () => true, readResource: async () => (await slow, { text: 'doc', images: [] }) };
    const { agent } = makeAgent({ resources });
    model.script = [{ text: 'quick', delayMs: 100 }];
    const turn = agent.send('start', never());
    await until(() => agent.canSteer);
    const steered = agent.steer('@docs:readme');
    await turn;
    release();
    expect(await steered).toBe(false);
  });

  it('stops when the turn is stopped while the conversation is summarized', async () => {
    const { agent, term } = makeAgent({}, { profile: { contextWindow: 4000 } });
    agent.messages = [
      { role: 'user', content: 'x'.repeat(4000) },
      { role: 'assistant', content: 'y' },
    ];
    agent.contextTokens = 3900;
    const stop = new AbortController();
    model.script = [{ text: 'summary', delayMs: 2000 }];
    const turn = agent.send('next', stop.signal);
    await until(() => model.requests.length === 1);
    stop.abort();
    expect(await turn).toBe('aborted');
    expect(term.text).not.toContain('Could not summarize');
  });

  it('summarizes and tries again when the request is too long, once', async () => {
    const { agent, term } = makeAgent();
    agent.messages = [
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer' },
    ];
    const tooLong = { status: 400, error: "This model's maximum context length is 8192 tokens." };
    model.script = [tooLong, { text: 'the summary' }, tooLong];
    expect(await agent.send('new question', never())).toBe('error');
    expect(term.text).toContain('The request is still too long for the model.');
    expect(contentText(agent.messages[0]!.content)).toContain('the summary');
  });

  it('stops a turn whose request is cut off when the user stopped it', async () => {
    const { agent } = makeAgent();
    const stop = new AbortController();
    model.script = [{ text: 'partial answer ', cut: true, delayMs: 50 }];
    const turn = agent.send('go', stop.signal);
    stop.abort();
    expect(await turn).toBe('aborted');
  });
});

describe('checkpoints and the conversation', () => {
  it('goes back to the state before a message: the files, the conversation, or both', async () => {
    const { agent } = makeAgent();
    const file = write('a.txt', 'one');
    model.script = [{ tools: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { tools: [{ name: 'write_file', args: { path: 'a.txt', content: 'two' } }, { name: 'write_file', args: { path: 'new.txt', content: 'x' } }] }, { text: 'changed' }];
    await agent.send('change it', never());
    model.script = [{ tools: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { tools: [{ name: 'write_file', args: { path: 'a.txt', content: 'three' } }] }, { text: 'again' }];
    await agent.send('once more', never());
    expect(agent.checkpoints.map((checkpoint) => checkpoint.prompt)).toEqual(['change it', 'once more']);
    expect(agent.changedSince(0).sort()).toEqual(['a.txt', 'new.txt']);
    expect(agent.undoable).toBe(2);
    expect(agent.undo()).toEqual(['a.txt']);
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(agent.undoable).toBe(1);
    expect(() => agent.rewind(5, 'both')).toThrow('There is no such checkpoint.');
    const code = agent.rewind(0, 'code');
    expect(code.files.sort()).toEqual(['a.txt', 'new.txt']);
    expect(readFileSync(file, 'utf8')).toBe('one');
    expect(agent.messages.length).toBeGreaterThan(2);
    const talk = agent.rewind(1, 'conversation');
    expect(talk).toEqual({ files: [], text: 'once more' });
    expect(agent.checkpoints).toHaveLength(1);
    agent.rewind(0, 'both');
    expect(agent.messages).toEqual([]);
    expect(agent.contextTokens).toBe(0);
    expect(agent.undo()).toEqual([]);
  });

  it('continues a saved conversation with its checkpoints, and starts a new one', async () => {
    const first = makeAgent().agent;
    model.script = [{ text: 'hello back' }];
    await first.send('hello', never());
    first.rename('  ');
    const saved = loadSession(first.sessionId)!;
    expect(saved.name).toBeUndefined();
    const { agent } = makeAgent({ resume: saved });
    expect(agent.sessionId).toBe(first.sessionId);
    expect(agent.checkpoints).toHaveLength(1);
    expect(agent.contextTokens).toBeGreaterThan(3000);
    model.script = [{ text: 'resumed' }];
    await agent.send('go on', never());
    expect(model.userMessages().at(-1)).toContain('This conversation was resumed after a break.');
    agent.clear();
    expect(agent.messages).toEqual([]);
    expect(agent.sessionId).not.toBe(first.sessionId);
    expect(agent.checkpoints).toEqual([]);
  });

  it('keeps no checkpoints when asked not to, and saves nothing when told so', async () => {
    const { agent } = makeAgent({ checkpointing: false, persist: false });
    model.script = [{ tools: [{ name: 'write_file', args: { path: 'x.txt', content: 'x' } }] }, { text: 'ok' }];
    await agent.send('write', never());
    expect(agent.checkpoints).toEqual([]);
    expect(loadSession(agent.sessionId)).toBeUndefined();
  });
});

describe('hooks around a turn', () => {
  it('lets a hook block a message, stop everything, or add to it', async () => {
    const submitted = [{ decision: 'block', reason: 'not that' }, { continue: false, stopReason: 'enough for today' }, { hookSpecificOutput: { additionalContext: 'the branch is main' } }];
    answers.submit = () => submitted.shift();
    answers.start = () => ({ hookSpecificOutput: { additionalContext: 'welcome' } });
    const { agent, term } = makeAgent({ hooks: { UserPromptSubmit: [mcpHook('submit')], SessionStart: [mcpHook('start')] } });
    expect(await agent.send('one', never())).toBe('error');
    expect(term.text).toContain('A hook blocked this message: not that');
    expect(await agent.send('two', never())).toBe('aborted');
    expect(term.text).toContain('A hook stopped the work: enough for today');
    model.script = [{ text: 'fine' }];
    expect(await agent.send('three', never())).toBe('ok');
    const told = model.userMessages().at(-1)!;
    expect(told).toContain("Output of the user's hook for new messages:\nthe branch is main");
    expect(told).toContain("Output of the user's hook for the start of a session:\nwelcome");
  });

  it('sends the model back to work while a Stop hook says so, at most eight times', async () => {
    answers.stop = () => ({ decision: 'block', reason: 'tests fail' });
    const { agent, term } = makeAgent({ hooks: { Stop: [mcpHook('stop')] } });
    model.script = Array.from({ length: 10 }, (_, i) => ({ text: `try ${i}` }));
    expect(await agent.send('fix', never())).toBe('ok');
    expect(model.requests).toHaveLength(9);
    expect(term.text).toContain('A hook sent the model back to work 8 times in a row. brain stops here');
    answers.stop = () => ({ continue: false, stopReason: 'done here' });
    model.script = [{ text: 'last' }];
    expect(await agent.send('again', never())).toBe('aborted');
  });

  it('lets a PreCompact hook keep the conversation, or add to what the summary keeps', async () => {
    const answersOfHook = [{ decision: 'block', reason: 'not now' }, { hookSpecificOutput: { additionalContext: 'keep the ports' } }];
    answers.compact = () => answersOfHook.shift();
    answers.start = () => 'fresh start';
    const { agent, term } = makeAgent({ hooks: { PreCompact: [mcpHook('compact')], SessionStart: [{ ...mcpHook('start'), matcher: 'compact' }] } });
    agent.messages = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
    ];
    expect(await agent.compact(never())).toBe(false);
    expect(term.text).toContain('A hook kept the conversation from being summarized: not now');
    model.script = [{ text: 'the summary' }, { text: 'after' }];
    expect(await agent.compact(never(), undefined, 'auto')).toBe(true);
    expect(contentText(model.requests[0]!.messages.at(-1)?.content)).toContain('Additional instructions from the user: keep the ports');
    await agent.send('next', never());
    expect(model.userMessages().at(-1)).toContain("Output of the user's hook for the start of a session:\nfresh start");
  });

  it('allows for one turn what a skill allows, and tells the hooks when the user is asked', async () => {
    const notified: string[] = [];
    answers.note = (input) => (notified.push(String(input.tool)), {});
    const { agent, term } = makeAgent({ hooks: { Notification: [{ type: 'mcp_tool', server: 'note', tool: 't', input: { tool: '${notification_type}' } }] } }, { yes: false, interactive: true });
    term.answers = ['no'];
    model.script = [{ tools: [{ name: 'shell', args: { command: 'npm test' } }] }, { text: 'ran' }, { tools: [{ name: 'shell', args: { command: 'npm test' } }] }, { text: 'asked' }];
    await agent.send('test', never(), { grant: ['shell:npm test'] });
    expect(model.toolResults(model.requests[1]!)[0]).not.toContain('denied');
    await agent.send('test again', never());
    expect(model.toolResults().at(-1)).toContain('The user denied this action');
    await until(() => notified.includes('permission_prompt'));
  });

  it('passes on what a hook that was not waited for reported, and the hooks a skill brings along', async () => {
    let release!: () => void;
    const reported = new Promise<void>((done) => (release = done));
    answers.later = async () => (setTimeout(release, 10), { hookSpecificOutput: { additionalContext: 'lint: 2 warnings' } });
    const fromSkill: string[] = [];
    answers.skillhook = (input) => (fromSkill.push(String(input.tool)), {});
    const { agent } = makeAgent({ hooks: { Stop: [{ ...mcpHook('later'), async: true }] } });
    const withHooks = { ...skill('checked', 'description: Checked'), hooks: { PreToolUse: [mcpHook('skillhook')] } };
    model.script = [{ tools: [{ name: 'list_dir', args: {} }] }, { text: 'done' }, { text: 'next' }];
    await agent.send('go', never(), { skill: withHooks });
    expect(fromSkill).toEqual(['list_dir']);
    await reported;
    await new Promise((wait) => setTimeout(wait, 20));
    await agent.send('again', never());
    expect(model.userMessages().at(-1)).toContain('lint: 2 warnings');
    await makeAgent().agent.endSession('other'); // never started: nothing to end
  });

  it('summarizes and tries again when the request is too long, and goes on when that worked', async () => {
    const { agent } = makeAgent();
    agent.messages = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answer' },
    ];
    model.script = [{ status: 400, error: 'prompt is too long' }, { text: 'summary' }, { text: 'now it fits' }];
    expect(await agent.send('new', never())).toBe('ok');
    expect(agent.lastAnswer()).toBe('now it fits');
    const fresh = makeAgent().agent;
    model.script = [{ text: 'hi' }];
    await fresh.send('first', never());
    expect(await fresh.summarizePart(0, 'upTo', never())).toBe(false); // nothing came before the first message
  });
});

describe('more about the tools of the agent', () => {
  it('attaches images named in a message, and notes the notebooks the model worked with', async () => {
    write('shot.png', PNG);
    write('book.ipynb', JSON.stringify({ cells: [{ cell_type: 'code', id: 'c1', source: ['1'], metadata: {}, outputs: [], execution_count: null }], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
    const touched: string[] = [];
    const standing = { prompt: () => [], forFile: (file: string) => (touched.push(file), undefined) };
    const { agent } = makeAgent({ standing });
    model.script = [{ tools: [{ name: 'read_file', args: { path: 'book.ipynb' } }] }, { tools: [{ name: 'notebook_edit', args: { notebook_path: 'book.ipynb', cell_id: 'c1', new_source: '2' } }] }, { text: 'seen' }];
    await agent.send('look at @shot.png', never());
    expect(JSON.stringify(model.requests[0]!.messages)).toContain('image');
    expect(touched).toEqual([join(workDir, 'book.ipynb'), join(workDir, 'book.ipynb')]);
  });

  it('asks before watching a command, and the language servers about the project', async () => {
    const lsp: LanguageServers = { names: ['ts'], handles: () => true, diagnostics: async () => [{ file: join(workDir, 'a.ts'), line: 1, column: 1, severity: 'error', message: 'bad' }], workspaceSymbols: async () => [{ name: 'X', kind: 'class', file: join(workDir, 'a.ts'), line: 2, column: 1 }], documentSymbols: async () => [], definition: async () => [], references: async () => [], hover: async () => '' };
    const { agent } = makeAgent({ lsp }, { yes: false });
    model.script = [
      { tools: [{ name: 'monitor', args: { command: 'npm run watch', description: 'build' } }] },
      { tools: [{ name: 'lsp', args: { operation: 'workspace_symbols', query: 'X' } }] },
      { tools: [{ name: 'write_file', args: { path: 'a.ts', content: 'x' } }] },
      { text: 'ok' },
    ];
    await agent.send('go', never());
    const told = model.toolResults();
    expect(told[0]).toContain('The user denied this action');
    expect(told[1]).toBe('class X  a.ts:2:1');
    expect(told[2]).toContain('The user denied this action');
  });

  it("asks before watching a reading Git command where the repository's config names a program for it", async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workDir, windowsHide: true });
    git('init', '-q');
    const { agent } = makeAgent({}, { yes: false });
    model.script = [{ tools: [{ name: 'monitor', args: { command: 'git status', description: 'status' } }] }, { text: 'ok' }];
    await agent.send('watch', never());
    // A reading command runs without a question where the repository names nothing.
    expect(model.toolResults()[0]).toMatch(/^Watching "status"/);
    agent.stopAllBackground();
    git('config', 'core.fsmonitor', 'node monitor.js');
    model.script = [{ tools: [{ name: 'monitor', args: { command: 'git status', description: 'status' } }] }, { text: 'ok' }];
    await agent.send('watch again', never());
    expect(model.toolResults().at(-1)).toContain('The user denied this action');
  });

  it('watches a command outside a sandbox', async () => {
    const { agent } = makeAgent();
    model.script = [{ tools: [{ name: 'monitor', args: { command: 'exit 0', description: 'nothing' } }] }, { text: 'ok' }];
    await agent.send('watch', never());
    expect(model.toolResults()[0]).toBe('Watching "nothing" as bg1. New output reaches you as messages; shell_stop bg1 ends it.');
    agent.stopAllBackground();
  });

  it('drops an image the model asked for in the last step of a turn', async () => {
    write('shot.png', PNG);
    const { agent } = makeAgent({ maxSteps: 1 });
    model.script = [{ tools: [{ name: 'view_image', args: { path: 'shot.png' } }] }];
    await agent.send('look', never());
    expect(JSON.stringify(agent.messages)).not.toContain('image/png');
  });

  it('tells the model about the problems a change caused', async () => {
    const lsp: LanguageServers = { names: ['ts'], handles: () => true, diagnostics: async () => [{ file: join(workDir, 'a.ts'), line: 1, column: 1, severity: 'error', message: 'bad' }], workspaceSymbols: async () => [], documentSymbols: async () => [], definition: async () => [], references: async () => [], hover: async () => '' };
    const { agent } = makeAgent({ lsp });
    model.script = [{ tools: [{ name: 'write_file', args: { path: 'a.ts', content: 'x' } }] }, { text: 'ok' }];
    await agent.send('go', never());
    expect(model.toolResults()[0]).toBe('Created a.ts (1 line).\n\nThe language server reports these problems in the file now:\na.ts:1:1 error: bad');
  });

  it('changes nothing for a turn with a skill that bans no tools', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'plain' }];
    await agent.send('x', never(), { skill: skill('plain', 'description: Plain') });
    expect(model.last.tools?.length).toBeGreaterThan(10);
  });
});

describe('which tools there are', () => {
  it('narrows the tools by --tools, --disallowedTools and the agent the session runs as', () => {
    const extraTools: ToolSet = { mcp__gh__issue: tool({ description: 'x', inputSchema: z.object({}), execute: async () => '' }), mcp__db__query: tool({ description: 'x', inputSchema: z.object({}), execute: async () => '' }) };
    expect(makeAgent({ extraTools, onlyTools: ['read_file', 'mcp__gh'] }).agent.toolNames).toEqual(['read_file', 'mcp__gh__issue']);
    expect(makeAgent({ extraTools, withoutTools: ['shell'] }).agent.toolNames).not.toContain('shell');
    const main = { name: 'reader', description: '', prompt: '', source: 'user' as const, file: '', tools: ['grep'], disallowedTools: ['grep'] };
    expect(makeAgent({ mainAgent: main }).agent.toolNames).toEqual([]);
  });

  it('shows a call the model made to a tool that does not exist', async () => {
    const { agent, term } = makeAgent();
    model.script = [{ tools: [{ name: 'no_such_tool', args: {} }] }, { text: 'sorry' }];
    await agent.send('go', never());
    expect(term.text).toMatch(/no_such_tool/);
  });

  it('switches to the fallback model when the model is not there, once', async () => {
    const { agent, term } = makeAgent({ fallbackModel: 'backup' });
    model.script = [{ status: 404, error: 'model not found' }, { text: 'from the backup' }];
    expect(await agent.send('hi', never())).toBe('ok');
    expect(agent.profile.model).toBe('backup');
    expect(term.text).toContain('The model m is not available');
    expect(model.requests.map((body) => body.model)).toEqual(['m', 'backup']);
  });

  it('the attempt with the fallback model can still show the model an image: its channel stays open', async () => {
    writeFileSync(join(workDir, 'pic.png'), PNG);
    const { agent, term } = makeAgent({ fallbackModel: 'backup' });
    model.script = [{ status: 404, error: 'model not found' }, { tools: [{ name: 'view_image', args: { path: 'pic.png' } }] }, { text: 'I see it' }];
    expect(await agent.send('look', never())).toBe('ok');
    expect(term.text).not.toContain('can only be shown while a turn is running');
    expect(model.requests).toHaveLength(3);
    expect(JSON.stringify(model.last.messages)).toContain('This is the image');
  });

  it('asks the model for the reasoning effort of the session', async () => {
    const { agent } = makeAgent({ effort: 'high' });
    model.script = [{ text: 'thought hard' }];
    await agent.send('think', never());
    expect(model.last.reasoning_effort).toBe('high');
  });
});

describe('more about turns', () => {
  it('builds the tools anew when asked, e.g. after an MCP server came', async () => {
    const extraTools: ToolSet = {};
    const { agent } = makeAgent({ extraTools });
    expect(agent.toolNames).not.toContain('mcp__new__tool');
    extraTools.mcp__new__tool = tool({ description: 'new', inputSchema: z.object({}), execute: async () => 'x' });
    expect(agent.toolNames).not.toContain('mcp__new__tool');
    agent.refreshTools();
    expect(agent.toolNames).toContain('mcp__new__tool');
  });

  it('keeps a report that came during the last step for a turn of its own', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { agent, term } = makeAgent({ maxSteps: 1 });
    model.script = [
      { text: 'busy', holdUntil: held, when: byMain },
      { text: 'the background report', when: (body) => !byMain(body) },
    ];
    const turn = agent.send('start', never());
    await until(() => model.requests.length === 1);
    agent.delegate('look around');
    await agent.backgroundSettled();
    expect(term.text).toContain('Sub-agent finished: subtask');
    release();
    await turn;
    expect(agent.hasReports).toBe(true);
  });

  it('lists what could not be attached to a message', async () => {
    const { agent, term } = makeAgent();
    model.script = [{ text: 'ok' }];
    await agent.send('see this', never(), { images: [{ label: '[Image #1]', file: join(workDir, 'gone.png') }] });
    expect(term.text).toMatch(/ENOENT|no such file/);
  });

  it('applies what a skill bans also in a chat without tools', async () => {
    const { agent } = makeAgent({ tools: false });
    model.script = [{ text: 'fine' }];
    expect(await agent.send('x', never(), { skill: skill('quiet', 'description: Quiet\ndisallowed-tools: shell') })).toBe('ok');
    expect(model.last.tools).toBeUndefined();
  });

  it('does not count an empty piece of text as an answer (Gemini sends one with its thought signature)', async () => {
    const { agent, term } = makeAgent({ tools: false }, { profile: { provider: 'google', apiKey: 'k', baseURL: model.baseURL } });
    model.script = [{ text: '' }];
    expect(await agent.send('hello', never())).toBe('ok');
    expect(term.text).toContain('(The model returned an empty answer.)');
  });

  it('measures the conversation by what the provider counted, also without output tokens', async () => {
    const { agent } = makeAgent({}, { profile: { provider: 'google', apiKey: 'k', baseURL: model.baseURL } });
    model.script = [{ tools: [{ name: 'list_dir', args: {} }], usage: { input: 40 } }, { text: 'listed', usage: { input: 60 } }];
    expect(await agent.send('list', never())).toBe('ok');
    expect(agent.contextTokens).toBe(60);
  });

  it('counts a turn as stopped when it fails after the user stopped it', async () => {
    const stop = new AbortController();
    const { agent } = makeAgent({
      onEvent: (event) => {
        if (event.type !== 'partial') return;
        stop.abort();
        throw new Error('a listener broke');
      },
    });
    model.script = [{ text: 'some text' }];
    expect(await agent.send('go', stop.signal)).toBe('aborted');
  });

  it('leaves the result of a call alone when the turn was stopped during its hooks', async () => {
    const stop = new AbortController();
    answers.post = () => (stop.abort(), { hookSpecificOutput: { updatedToolOutput: 'never used' } });
    const { agent } = makeAgent({ hooks: { PostToolUse: [mcpHook('post')] } });
    model.script = [{ tools: [{ name: 'list_dir', args: {} }] }, { text: 'never' }];
    expect(await agent.send('go', stop.signal)).toBe('aborted');
    expect(JSON.stringify(agent.messages)).not.toContain('never used');
  });

  it('makes up a name for a worktree the model does not name', async () => {
    const made = join(workDir, 'unnamed');
    mkdirSync(made);
    const names: string[] = [];
    answers.tree = (input) => (names.push(String(input.tool)), made);
    const { agent } = makeAgent({ hooks: { WorktreeCreate: [{ type: 'mcp_tool', server: 'tree', tool: 't', input: { tool: '${name}' } }] } });
    model.script = [{ tools: [{ name: 'enter_worktree', args: {} }] }, { text: 'in' }];
    await agent.send('go', never());
    expect(names[0]).toMatch(/^[a-z]+-[a-z]+/);
    expect(agent.cwd).toBe(made);
  });
});

describe('hooks of the agent', () => {
  it('lets a PermissionRequest hook decide where nobody can be asked', async () => {
    const asked: Array<Record<string, unknown>> = [];
    answers.perm = (input) => (asked.push(input), { hookSpecificOutput: { decision: { behavior: input.tool === 'write_file' ? 'allow' : 'deny', message: 'not that' } } });
    const { agent, approver } = makeAgent({ hooks: { PermissionRequest: [{ type: 'mcp_tool', server: 'perm', tool: 't', input: { tool: '${tool_name}', subject: '${subject}' } }] } }, { yes: false });
    model.script = [{ tools: [{ name: 'write_file', args: { path: 'a.txt', content: 'x' } }] }, { text: 'done' }];
    await agent.send('write', never());
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('x');
    expect(await approver.request({ kind: 'web' })).toBe('A hook of the user denied this: not that Do not retry it; continue differently.');
    expect(asked.at(-1)).toEqual({ tool: 'web', subject: '' });
    expect(await callScope.run({ tool: 'mcp__x__y', input: { a: 1 } }, () => approver.request({ kind: 'mcp', subject: 'x/y' }))).toContain('denied');
    expect(asked.at(-1)).toEqual({ tool: 'mcp__x__y', subject: 'x/y' });
    answers.perm = () => ({});
    expect(await approver.request({ kind: 'web' })).toContain('The user denied this action');
  });

  it('checks the goal of the session after each turn, and sends the model on until it is reached', async () => {
    const { agent } = makeAgent();
    agent.setGoal('all tests pass');
    const judge = (body: RequestBody) => systemOf(body).includes('You are checking a condition');
    model.script = [
      { text: 'first try', when: byMain },
      { text: '{"ok": false, "reason": "two tests fail"}', when: judge },
      { text: 'fixed', when: byMain },
      { text: 'Sure: {"ok": true}', when: judge },
    ];
    expect(await agent.send('make them pass', never())).toBe('ok');
    expect(model.userMessages(model.requests.filter(byMain).at(-1)).at(-1)).toContain('two tests fail');
    expect(agent.lastAnswer()).toBe('fixed');
  });

  it('asks another model for a check when the hook names one, and lets an unreadable verdict pass', async () => {
    const { agent } = makeAgent({ hooks: { Stop: [{ type: 'prompt', prompt: 'ok?', model: 'checker' }] } });
    model.script = [{ text: 'answer', when: byMain }, { text: 'no json here' }];
    expect(await agent.send('go', never())).toBe('ok');
    expect(model.requests.map((body) => body.model)).toEqual(['m', 'checker']);
  });

  it('lets an agent hook look things up with a sub-agent before it decides', async () => {
    const { agent } = makeAgent({ hooks: { Stop: [{ type: 'agent', prompt: 'Are the docs updated?' }] } });
    model.script = [{ text: 'answer', when: byMain }, { text: '{"ok": true}' }];
    expect(await agent.send('go', never())).toBe('ok');
    expect(systemOf(model.requests[1]!)).toContain('You are working as a sub-agent');
    expect(contentText(model.requests[1]!.messages.at(-1)?.content)).toContain('Are the docs updated?');
  });

  it('shows what a hook reports after a call, replaces a result, and stops the work when a hook says so', async () => {
    answers.post = (input) =>
      input.tool === 'list_dir'
        ? { decision: 'block', reason: 'lint failed', hookSpecificOutput: { additionalContext: 'from post' } }
        : input.tool === 'glob'
          ? { hookSpecificOutput: { updatedToolOutput: 'replaced' } }
          : { continue: false, stopReason: 'enough' };
    const { agent, term } = makeAgent({ hooks: { PostToolUse: [mcpHook('post')] } });
    model.script = [{ tools: [{ name: 'list_dir', args: {} }] }, { tools: [{ name: 'glob', args: { pattern: '*' } }] }, { tools: [{ name: 'grep', args: { pattern: 'x' } }] }, { text: 'never' }];
    expect(await agent.send('go', never())).toBe('aborted');
    const results = model.requests.flatMap((body) => model.toolResults(body));
    expect(results[0]).toContain('A check of the user that runs after this kind of call reported:\nlint failed');
    expect(results[0]).toContain('A hook of the user added:\nfrom post');
    expect(results).toContain('replaced');
    expect(term.text).toContain('A hook reported: lint failed');
    expect(term.text).toContain('A hook stopped the work: enough');
  });

  it('stops the work before a call when a hook says so', async () => {
    answers.pre = () => ({ continue: false, stopReason: 'not today' });
    const { agent, term } = makeAgent({ hooks: { PreToolUse: [mcpHook('pre')] } });
    model.script = [{ tools: [{ name: 'list_dir', args: {} }] }, { text: 'never' }];
    expect(await agent.send('go', never())).toBe('aborted');
    expect(term.text).toContain('A hook stopped the work: not today');
  });

  it('makes worktrees with hooks when there are any', async () => {
    const made = join(workDir, 'made-by-hook');
    mkdirSync(made);
    const outputs = [{ decision: 'block', reason: 'not here' }, 'nothing useful\n', `${join(workDir, 'missing')}\n`, `log line\n${made}\n`];
    answers.tree = () => outputs.shift();
    const removed: string[] = [];
    answers.drop = (input) => (removed.push(String(input.tool)), {});
    const { agent } = makeAgent({
      hooks: { WorktreeCreate: [{ type: 'mcp_tool', server: 'tree', tool: 't' }], WorktreeRemove: [{ type: 'mcp_tool', server: 'drop', tool: 't', input: { tool: '${worktree_path}' } }] },
    });
    await expect(agent.makeWorktree('a')).rejects.toThrow('a hook refused: not here');
    await expect(agent.makeWorktree('a')).rejects.toThrow('the hook for WorktreeCreate did not print the folder it made (it printed "nothing useful", which does not exist)');
    await expect(agent.makeWorktree('a')).rejects.toThrow(`(it printed "${join(workDir, 'missing')}"`);
    const tree = await agent.makeWorktree('a');
    expect(tree).toEqual({ name: 'a', path: made, branch: '', repo: workDir, base: '', reused: false });
    await agent.dropWorktree(tree);
    expect(removed).toEqual([made]);
    answers.tree = () => '';
    await expect(agent.makeWorktree('b')).rejects.toThrow(/did not print the folder it made$/);
  });

  it('enters a worktree made by a hook, and leaves it', async () => {
    const made = join(workDir, 'tree');
    mkdirSync(made);
    answers.tree = () => made;
    answers.drop = () => ({});
    const { agent } = makeAgent({ hooks: { WorktreeCreate: [{ type: 'mcp_tool', server: 'tree', tool: 't' }], WorktreeRemove: [{ type: 'mcp_tool', server: 'drop', tool: 't' }] } });
    model.script = [{ tools: [{ name: 'enter_worktree', args: { name: 'my tree!' } }] }, { tools: [{ name: 'enter_worktree', args: {} }] }, { tools: [{ name: 'exit_worktree', args: { action: 'keep' } }] }, { tools: [{ name: 'exit_worktree', args: { action: 'keep' } }] }, { text: 'done' }];
    await agent.send('go', never());
    const results = model.requests.flatMap((body) => model.toolResults(body)).filter((text, i, all) => all.indexOf(text) === i);
    expect(results[0]).toBe(`The session works in the worktree ${made} now. exit_worktree goes back.`);
    expect(results[1]).toBe(`The session is in the worktree ${made} already.`);
    expect(results[2]).toBe(`Back in ${workDir}. The worktree stays in ${made}.`);
    expect(results[3]).toBe('The session did not enter a worktree with enter_worktree, so there is nothing to leave.');
  });
});

describe('the language servers after a change', () => {
  it('adds the errors and warnings the server sees, at most twenty', async () => {
    const problems = (count: number) => Array.from({ length: count }, (_, i) => ({ file: join(workDir, 'a.ts'), line: i + 1, column: 1, severity: i % 2 ? ('warning' as const) : ('error' as const), message: `p${i}` }));
    const reports = [problems(25), [{ file: join(workDir, 'a.ts'), line: 1, column: 1, severity: 'hint' as const, message: 'hint' }]];
    const lsp: LanguageServers = { names: ['ts'], handles: (file) => file.endsWith('.ts'), diagnostics: async () => reports.shift() ?? [], workspaceSymbols: async () => [], documentSymbols: async () => [], definition: async () => [], references: async () => [], hover: async () => '' };
    const { agent } = makeAgent({ lsp });
    model.script = [{ tools: [{ name: 'write_file', args: { path: 'a.ts', content: 'x' } }] }, { tools: [{ name: 'write_file', args: { path: 'b.ts', content: 'x' } }] }, { tools: [{ name: 'write_file', args: { path: 'c.md', content: 'x' } }] }, { text: 'done' }];
    await agent.send('write', never());
    const results = model.requests.flatMap((body) => model.toolResults(body)).filter((text, i, all) => all.indexOf(text) === i);
    expect(results[0]).toContain('The language server reports these problems in the file now (the first 20 of 25):');
    expect(results[1]).toBe('Created b.ts (1 line).');
    expect(results[2]).toBe('Created c.md (1 line).');
  });
});

describe('questions on the side, structured results and compaction', () => {
  it('answers a question on the side without tools, and with none in a plain chat', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: '  side answer  ' }];
    expect(await agent.aside('what was it?', never())).toBe('side answer');
    expect(model.last.tool_choice).toBe('none');
    const chat = makeAgent({ tools: false }).agent;
    model.script = [{ text: 'plain' }];
    expect(await chat.aside('q', never())).toBe('plain');
    expect(model.last.tools).toBeUndefined();
  });

  it('gives the result of the work in the shape asked for', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: '{"count": 3}' }];
    expect(await agent.structured({ type: 'object', properties: { count: { type: 'number' } }, required: ['count'] }, never())).toEqual({ count: 3 });
    expect(agent.usage.requests).toBe(1);
  });

  it('summarizes only what there is, and reports a summary that failed or came back empty', async () => {
    const { agent, term, events } = makeAgent({ tools: false });
    expect(await agent.compact(never())).toBe(false);
    agent.messages = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
    ];
    model.script = [{ text: '   ' }];
    expect(await agent.compact(never())).toBe(false);
    expect(term.text).toContain('Could not summarize the conversation. Error: The model returned an empty summary.');
    model.script = [{ text: 'short' }];
    expect(await agent.compact(never(), 'keep the names')).toBe(true);
    expect(contentText(model.last.messages.at(-1)?.content)).toContain('Additional instructions from the user: keep the names');
    expect(events.filter((event) => event.type === 'compact')).toEqual([{ type: 'compact', trigger: 'manual' }]);
    expect(term.text).not.toContain('tokens)');
    agent.messages = [
      { role: 'user', content: 'x'.repeat(40_000) },
      { role: 'assistant', content: 'y' },
    ];
    agent.contextTokens = 20_000;
    model.script = [{ text: 'tiny' }];
    expect(await agent.compact(never())).toBe(true);
    expect(term.text).toMatch(/\(20k → \d\.\dk tokens\)/);
  });

  it('summarizes part of the conversation from a checkpoint on, or up to it', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'one' }, { text: 'two' }, { text: 'three' }];
    await agent.send('first', never());
    await agent.send('second', never());
    await agent.send('third', never());
    expect(await agent.summarizePart(9, 'from', never())).toBe(false);
    expect(await agent.summarizePart(2, 'from', never())).toBe(true); // "third" and its answer
    expect(agent.messages).toHaveLength(6);
    expect(contentText(agent.messages[4]!.content)).toMatch(/^Summary of what was said from here on\n\n/);
    model.script = [{ text: 'before' }];
    expect(await agent.summarizePart(1, 'upTo', never())).toBe(true);
    expect(contentText(agent.messages[0]!.content)).toContain('This conversation continues an earlier one');
    expect(agent.checkpoints).toEqual([]);
  });
});

describe('skills of the session', () => {
  it('refuses a skill the model cannot load, and loads one that changes the turn', async () => {
    const plain = skill('plain', 'description: Plain\ndisable-model-invocation: true');
    const { agent } = makeAgent({ skills: [plain] });
    expect(agent.toolNames).not.toContain('skill');
    const tuned = skill('tuned', 'description: Tuned\nmodel: other-model\neffort: high\ndisallowed-tools: shell');
    const second = makeAgent({ skills: [tuned, plain] }).agent;
    model.script = [{ tools: [{ name: 'skill', args: { name: 'nope' } }] }, { tools: [{ name: 'skill', args: { name: '/tuned', arguments: 'now' } }] }, { text: 'done' }];
    await second.send('use a skill', never());
    const results = model.requests.flatMap((body) => model.toolResults(body));
    expect(results[0]).toContain('There is no skill "nope" that you can load. The skills: tuned.');
    expect(results.at(-1)).toContain('The skill "tuned".');
    expect(model.last.model).toBe('other-model');
    expect(model.last.reasoning_effort).toBe('high');
    expect(model.last.tools?.map((entry) => entry.function.name)).not.toContain('shell');
    const none = makeAgent({ skills: [skill('only', 'description: Only')] }).agent;
    model.script = [{ tools: [{ name: 'skill', args: { name: 'x' } }] }, { text: 'ok' }];
    await none.send('x', never());
    expect(model.toolResults()[0]).toContain('The skills: only.');
  });

  it('runs a skill the model loads in a sub-agent, in the foreground or the background', async () => {
    const forked = skill('research', 'description: Research\ncontext: fork\nagent: Explore');
    const behind = skill('later', 'description: Later\ncontext: fork\nbackground: true');
    const { agent } = makeAgent({ skills: [forked, behind] });
    model.script = [
      { tools: [{ name: 'skill', args: { name: 'research' } }], when: byMain },
      { text: 'the findings', when: (body) => !byMain(body) && contentText(body.messages.at(-1)?.content).includes('Do the thing') && !body.messages.some((message) => message.role === 'assistant') },
      { tools: [{ name: 'skill', args: { name: 'later' } }], when: byMain },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const results = model.requests.flatMap((body) => model.toolResults(body));
    expect(results.some((text) => text.startsWith('the findings'))).toBe(true);
    expect(results.some((text) => text.startsWith('Started in the background as task1.'))).toBe(true);
    await agent.backgroundSettled();
  });

  it('runs a skill the user calls: in the turn, in a sub-agent, or in the background', async () => {
    const inline = skill('inline', 'description: Inline\nallowed-tools: Bash(npm test)');
    const forked = skill('fork', 'description: Fork\ncontext: fork');
    const behind = skill('behind', 'description: Behind\ncontext: fork\nbackground: true');
    const { agent, term } = makeAgent({ skills: [inline, forked, behind] });
    expect(agent.findSkill('inline')).toBe(inline);
    const used = await agent.useSkill(inline, 'x', never());
    expect(used).toMatchObject({ grant: ['shell:npm test'], skill: inline });
    expect('send' in used && used.send).toContain('Do the thing.');
    model.script = [{ text: 'the report' }];
    expect(await agent.useSkill(forked, '  args here ', never())).toEqual({ done: true });
    expect(contentText(agent.messages.at(-2)!.content)).toMatch(/\/fork args here$/);
    expect(agent.messages.at(-1)).toEqual({ role: 'assistant', content: 'the report' });
    model.script = [{ text: 'no args' }];
    await agent.useSkill(forked, '', never());
    expect(contentText(agent.messages.at(-2)!.content)).toMatch(/\/fork$/);
    model.script = [{ text: 'background report' }];
    expect(await agent.useSkill(behind, '', never())).toEqual({ done: true });
    expect(term.text).toContain('Started in the background as task1. Its result follows when it is done.');
    await agent.backgroundSettled();
    expect(agent.hasReports).toBe(true);
    model.script = [{ text: 'noted' }];
    expect(await agent.sendReports(never())).toBe('ok');
    expect(await agent.sendReports(never())).toBeUndefined();
  });

  it('allows what a skill in a sub-agent allows to that sub-agent, and to nothing else', async () => {
    const forked = skill('fork', 'description: Fork\ncontext: fork\nallowed-tools: Bash(mkdir)');
    const behind = skill('behind', 'description: Behind\ncontext: fork\nbackground: true\nallowed-tools: Bash(mkdir)');
    const { agent } = makeAgent({ skills: [forked, behind] }, { yes: false });
    model.script = [{ tools: [{ name: 'shell', args: { command: 'mkdir by-fork' } }] }, { text: 'made' }];
    expect(await agent.useSkill(forked, '', never())).toEqual({ done: true });
    expect(existsSync(join(workDir, 'by-fork'))).toBe(true);
    model.script = [{ tools: [{ name: 'shell', args: { command: 'mkdir by-behind' } }] }, { text: 'made' }];
    await agent.useSkill(behind, '', never());
    await agent.backgroundSettled();
    expect(existsSync(join(workDir, 'by-behind'))).toBe(true);
    // The conversation itself was granted nothing.
    model.script = [{ tools: [{ name: 'shell', args: { command: 'mkdir by-main' } }] }, { text: 'tried' }];
    await agent.send('go', never());
    expect(existsSync(join(workDir, 'by-main'))).toBe(false);
  });

  it('says when a skill cannot be prepared', async () => {
    const broken = skill('broken', 'description: Broken', 'Status: !`no-such-program-brain-test`');
    const { agent } = makeAgent({ skills: [broken] }, { yes: false });
    await expect(agent.useSkill(broken, '', never())).rejects.toThrow(/^The skill \/broken cannot be used: to prepare itself it runs the command "no-such-program-brain-test"/);
  });
});

describe('tools of the agent', () => {
  it('offers tool_search when there are very many MCP tools, and then only what was found', async () => {
    const extraTools: ToolSet = {};
    for (let i = 0; i < 5; i++) extraTools[`mcp__s__tool${i}`] = tool({ description: `Tool number ${i}`, inputSchema: z.object({}), execute: async () => `ran ${i}` });
    const { agent } = makeAgent({ extraTools, deferToolsAbove: 3 });
    expect(agent.toolNames).toContain('tool_search');
    model.script = [{ tools: [{ name: 'tool_search', args: { query: 'select:mcp__s__tool2' } }] }, { text: 'done' }];
    await agent.send('find', never());
    const offered = (body: RequestBody) => (body.tools ?? []).map((entry) => entry.function.name).filter((name) => name.startsWith('mcp__'));
    expect(offered(model.requests[0]!)).toEqual([]);
    expect(offered(model.requests[1]!)).toEqual(['mcp__s__tool2']);
    expect(makeAgent({ extraTools, deferToolsAbove: 0 }).agent.toolNames).not.toContain('tool_search');
  });

  it('shows images a tool returned, and refuses to show one outside a turn', async () => {
    const image = { path: 'chart', mediaType: 'image/png', data: PNG.toString('base64'), bytes: PNG.length };
    let shown = '';
    const extraTools: ToolSet = {
      chart: tool({
        description: 'chart',
        inputSchema: z.object({}),
        execute: async (_input, options) => {
          const sink = (options as unknown as { showImage: (image: unknown, why: string) => string }).showImage;
          shown = sink(image, 'returned');
          return 'drawn';
        },
      }),
    };
    const { agent } = makeAgent({ extraTools });
    model.script = [{ tools: [{ name: 'chart', args: {} }] }, { text: 'nice' }];
    await agent.send('draw', never());
    expect(shown).toBe('The image chart (11 B) is shown to you in the next message.');
    expect(JSON.stringify(model.last.messages)).toContain('the tool returned');
    const sink = (agent as unknown as { mainImages: (image: unknown) => string }).mainImages;
    expect(() => sink(image)).toThrow('An image can only be shown while a turn is running.');
  });

  it('asks the user the questions of the model, and passes on plan mode', async () => {
    const { agent, term, approver } = makeAgent({}, { interactive: true, yes: true });
    term.answers = ['Postgres', true, 'ask'];
    model.script = [
      { tools: [{ name: 'ask_user', args: { questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'Mongo' }] }] } }] },
      { tools: [{ name: 'enter_plan_mode', args: { reason: 'big' } }] },
      { tools: [{ name: 'exit_plan_mode', args: { plan: '1. do it' } }] },
      { text: 'done' },
    ];
    await agent.send('go', never());
    const results = model.requests.flatMap((body) => model.toolResults(body)).filter((text, i, all) => all.indexOf(text) === i);
    expect(results[0]).toBe('Which database?\n→ Postgres');
    expect(results[1]).toContain('Plan mode is on');
    expect(results[2]).toContain('The user approved the plan.');
    expect(approver.mode).toBe('ask');
  });

  it('watches a command in the sandbox and passes its output on', async () => {
    const sandbox = { wrap: () => ({ file: process.execPath, args: ['-e', "console.log('watched line')"] }), network: false };
    const { agent } = makeAgent({ sandbox });
    model.script = [{ tools: [{ name: 'monitor', args: { command: 'tail', description: 'the log' } }] }, { text: 'watching', delayMs: 2500 }];
    // The output comes while the turn still runs, so the model gets it in that turn.
    await agent.send('watch', never());
    const told = model.requests.flatMap((body) => model.userMessages(body)).join('\n');
    expect(told).toContain('new output of the command you watch as bg1 ("the log"):\nwatched line');
  });

  it('notifies the user, and schedules prompts', async () => {
    const { agent, term } = makeAgent({ scheduler: new Scheduler() });
    model.script = [{ tools: [{ name: 'notify', args: { message: 'all done' } }, { name: 'cron_list', args: {} }] }, { text: 'ok' }];
    await agent.send('go', never());
    expect(term.attentions).toEqual(['all done']);
    expect(model.toolResults()).toEqual(['The user was notified.', 'No prompts are scheduled.']);
  });
});

/** Waits for a condition that the code under test makes true on its own time. */
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((wait) => setTimeout(wait, 20));
  }
}

