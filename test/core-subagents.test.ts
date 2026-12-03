import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, type AgentOptions } from '../src/agent.js';
import { colorOf } from '../src/agent/subagents.js';
import type { AgentDefinition } from '../src/agents.js';
import { Approver, DENIED, forbiddenBy, PLAN_DENIED } from '../src/approval.js';
import { configDir, type ResolvedProfile } from '../src/config.js';
import type { Hook } from '../src/hooks.js';
import { parseSkill } from '../src/skills.js';
import { pc } from '../src/ui.js';
import { removeDir } from './helpers.js';
import { byMain, bySubAgent, contentText, CoreModel, type RequestBody } from './support/core-model.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** Sub-agents in the foreground and the background, their definitions and worktrees, and how every tool call is guarded. */

const model = new CoreModel();
let workDir: string;
beforeEach(async () => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-core-sub-')));
  model.script = [];
  model.requests.length = 0;
  await model.start();
});
afterEach(async () => {
  await model.stop();
  await removeDir(workDir);
});

const never = () => new AbortController().signal;
const answers: Record<string, (input: Record<string, unknown>) => unknown> = {};
const callMcp = async (server: string, _tool: string, input: Record<string, unknown>) => {
  const answer = await answers[server]?.(input);
  return typeof answer === 'string' ? answer : JSON.stringify(answer ?? {});
};
const mcpHook = (server: string): Hook => ({ type: 'mcp_tool', server, tool: 't', input: { tool: '${tool_name}', agent: '${agent_type}' } });

function makeAgent(options: Partial<AgentOptions> = {}, { yes = true, interactive = false, profile = {} as Partial<ResolvedProfile> } = {}) {
  const term = new ScriptedTerminal(interactive);
  const approver = new Approver(term.term, { yes });
  const resolved: ResolvedProfile = { provider: 'openai-compatible', name: 'test', model: 'm', baseURL: model.baseURL, ...profile };
  const agent = new Agent(resolved, { term: term.term, approver, cwd: workDir, maxSteps: 20, tools: true, callMcp, ...options });
  return { agent, approver, term };
}
const definition = (name: string, more: Partial<AgentDefinition> = {}): AgentDefinition => ({ name, description: `the ${name} agent`, prompt: `You are ${name}.`, source: 'project', file: '', ...more });
const systemOf = (body: RequestBody) => contentText(body.messages[0]?.content);
/** All tool results the model was sent, each once. */
const results = () => [...new Set(model.requests.filter(byMain).flatMap((body) => model.toolResults(body)))];
const task = (args: object) => ({ name: 'task', args: { description: 'look around', prompt: 'Find it.', ...args } });
async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((wait) => setTimeout(wait, 20));
  }
}

describe('kinds of sub-agents', () => {
  it('shows the user what each kind can do', () => {
    const { agent } = makeAgent({
      agents: [definition('a', { tools: ['read_file', 'grep'], profile: 'fast', model: 'small', background: true, isolation: 'worktree' }), definition('b')],
    });
    expect(agent.subAgents.slice(3)).toEqual([
      { name: 'a', description: 'the a agent', source: 'project', detail: 'tools: read_file, grep · profile fast · model small · in the background · in a worktree of its own' },
      { name: 'b', description: 'the b agent', source: 'project', detail: 'all tools' },
    ]);
  });

  it('paints each sub-agent in the colour its definition names', () => {
    expect(colorOf('Red')).toBe(pc.red);
    expect(colorOf('blue')).toBe(pc.blue);
    expect(colorOf('green')).toBe(pc.green);
    expect(colorOf('orange')).toBe(pc.yellow);
    expect(colorOf('yellow')).toBe(pc.yellow);
    expect(colorOf('pink')).toBe(pc.magenta);
    expect(colorOf('purple')).toBe(pc.magenta);
    expect(colorOf('magenta')).toBe(pc.magenta);
    expect(colorOf('cyan')).toBe(pc.cyan);
    expect(colorOf(undefined)('plain')).toBe('plain');
  });

  it('tells the model about the kinds the user defined', () => {
    const { agent } = makeAgent({ agents: [definition('reviewer')] });
    model.script = [{ text: 'x' }];
    return agent.send('hi', never()).then(() => {
      const described = JSON.stringify(model.last.tools?.find((entry) => entry.function.name === 'task'));
      expect(described).toContain('Types the user defined: \\"reviewer\\": the reviewer agent');
    });
  });

  it('refuses a kind that does not exist', async () => {
    const forked = parseSkill('---\nname: odd\ncontext: fork\nagent: nobody\n---\nDo it.', 'odd', join(workDir, 'SKILL.md'), { source: 'project' });
    const { agent } = makeAgent({ skills: [forked] });
    await expect(agent.useSkill(forked, '', never())).rejects.toThrow('There is no sub-agent of the type "nobody". Use one of: explore, plan, general.');
  });
});

describe('running a sub-agent', () => {
  it('runs on the model its definition names, made once', async () => {
    const { agent } = makeAgent({ agents: [definition('small', { model: 'tiny' }), definition('far', { target: { provider: 'openai-compatible', model: 'remote', baseURL: model.baseURL } })] });
    model.script = [
      { tools: [task({ type: 'small' })], when: byMain },
      { text: 'one', when: bySubAgent },
      { tools: [task({ type: 'small' })], when: byMain },
      { text: 'two', when: bySubAgent },
      { tools: [task({ type: 'far' })], when: byMain },
      { text: 'three', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    expect(model.requests.filter(bySubAgent).map((body) => body.model)).toEqual(['tiny', 'tiny', 'remote']);
    expect(results()[0]).toMatch(/^one\n\n\(Sub-agent agent1: send_message continues it with what it knows\.\)$/);
    agent.setProfile({ ...agent.profile, model: 'switched' });
    model.script = [{ tools: [task({ type: 'small' })], when: byMain }, { text: 'four', when: bySubAgent }, { text: 'done', when: byMain }];
    await agent.send('again', never());
    expect(model.requests.filter(bySubAgent).at(-1)!.model).toBe('tiny');
  });

  it('continues a finished sub-agent with a further message, and says which can be continued', async () => {
    const { agent } = makeAgent();
    model.script = [
      { tools: [{ name: 'send_message', args: { to: 'agent9', message: 'more' } }], when: byMain },
      { tools: [task({})], when: byMain },
      { text: 'first report', when: bySubAgent },
      { tools: [{ name: 'send_message', args: { to: 'agent9', message: 'more' } }], when: byMain },
      { tools: [{ name: 'send_message', args: { to: 'agent1', message: 'and the tests?' } }], when: byMain },
      { text: 'second report', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const told = results();
    expect(told[0]).toContain('There is no finished sub-agent "agent9" to continue.');
    expect(told.find((text) => text.includes('These can be continued: agent1.'))).toBeDefined();
    expect(told.some((text) => text.startsWith('second report'))).toBe(true);
    const continued = model.requests.filter(bySubAgent).at(-1)!;
    expect(continued.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });

  it('keeps only the latest twenty finished sub-agents', async () => {
    const { agent } = makeAgent();
    for (let i = 0; i < 21; i++) {
      model.script = [{ text: `report ${i}` }];
      agent.delegate(`job ${i}`);
      await agent.backgroundSettled();
    }
    model.script = [{ tools: [{ name: 'send_message', args: { to: 'nobody', message: 'x' } }], when: byMain }, { text: 'ok', when: byMain }];
    await agent.send('who is there?', never());
    const listed = /These can be continued: (.*)\./.exec(results()[0]!)![1]!.split(', ');
    expect(listed).toHaveLength(20);
    expect(listed[0]).toBe('agent2');
  });

  it('lets a sub-agent that may change files start its own, down to the limit', async () => {
    const { agent } = makeAgent({ maxTaskDepth: 2 });
    const level = (body: RequestBody) => (bySubAgent(body) ? (systemOf(body).includes('hand parts of your task on to sub-agents') ? 1 : 2) : 0);
    model.script = [
      { tools: [task({ type: 'general', description: 'outer' })], when: (body) => level(body) === 0 && model.requests.filter(byMain).length === 1 },
      { tools: [task({ description: 'inner', prompt: 'Inner job.' })], when: (body) => level(body) === 1 && !body.messages.some((message) => message.role === 'tool') },
      { text: 'inner report', when: (body) => level(body) === 2 },
      { text: 'outer report', when: (body) => level(body) === 1 },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const outer = model.requests.find((body) => level(body) === 1)!;
    expect(outer.tools?.map((entry) => entry.function.name)).toContain('task');
    expect(JSON.stringify(outer.tools?.find((entry) => entry.function.name === 'task'))).not.toContain('background');
    const inner = model.requests.find((body) => level(body) === 2)!;
    expect(inner.tools?.map((entry) => entry.function.name)).not.toContain('task');
    expect(results().some((text) => text.startsWith('outer report'))).toBe(true);
  });

  it('gives a plan sub-agent the plan note and only tools that read', async () => {
    const { agent } = makeAgent();
    model.script = [{ tools: [task({ type: 'plan' })], when: byMain }, { text: 'the plan', when: bySubAgent }, { text: 'done', when: byMain }];
    await agent.send('plan it', never());
    const planner = model.requests.find(bySubAgent)!;
    expect(systemOf(planner)).toContain('Your task is to work out a plan, not to carry it out');
    expect(planner.tools?.map((entry) => entry.function.name).sort()).toEqual(['glob', 'grep', 'list_dir', 'read_file', 'shell_output', 'view_image', 'web_fetch', 'web_search']);
  });

  it('gives a defined sub-agent only its tools, its skills, its notes and its mode', async () => {
    mkdirSync(join(workDir, 'skills', 'helper'), { recursive: true });
    const helper = parseSkill('---\nname: helper\n---\nHelper text.', 'helper', join(workDir, 'skills', 'helper', 'SKILL.md'), { source: 'project' });
    const broken = parseSkill('---\nname: broken\n---\nRun !`no-such-program-brain-test`', 'broken', join(workDir, 'skills', 'broken', 'SKILL.md'), { source: 'project' });
    const custom = definition('writer', { tools: ['read_file', 'write_file', 'todo_write'], disallowedTools: ['read_file'], skills: ['helper', 'missing', 'broken'], memory: 'project', permissionMode: 'plan', color: 'green' });
    const { agent, term } = makeAgent({ agents: [custom], skills: [helper, broken] }, { yes: false });
    const notes = join(workDir, '.brain', 'agent-memory', 'writer');
    model.script = [
      { tools: [task({ type: 'writer' })], when: byMain },
      { tools: [{ name: 'write_file', args: { path: join(notes, 'MEMORY.md'), content: 'remember' } }, { name: 'write_file', args: { path: 'other.txt', content: 'x' } }], when: bySubAgent },
      { text: 'wrote', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const sub = model.requests.find(bySubAgent)!;
    expect(sub.tools?.map((entry) => entry.function.name)).toEqual(['write_file']);
    expect(systemOf(sub)).toContain('The skill "helper"');
    expect(systemOf(sub)).toContain(`You keep notes across sessions in the folder ${notes}`);
    expect(systemOf(sub)).toContain('Your role in this task, as the user defined it for the sub-agent "writer":\nYou are writer.');
    expect(term.text).toContain('The sub-agent "writer" names the skill "missing", which does not exist.');
    expect(term.text).toContain('The skill /broken cannot be used');
    expect(readFileSync(join(notes, 'MEMORY.md'), 'utf8')).toBe('remember');
    expect(model.toolResults(model.requests.filter(bySubAgent).at(-1))).toContain(PLAN_DENIED);
    expect(existsSync(join(workDir, 'other.txt'))).toBe(false);
  });

  it('lets a sub-agent keep its notes without asking only where no rule forbids it and no link leads elsewhere', async () => {
    const custom = definition('noter', { tools: ['write_file'], memory: 'project' });
    const notes = join(workDir, '.brain', 'agent-memory', 'noter');
    const tryToWrite = () => {
      model.requests.length = 0;
      model.script = [
        { tools: [task({ type: 'noter' })], when: byMain },
        { tools: [{ name: 'write_file', args: { path: join(notes, 'MEMORY.md'), content: 'remember' } }], when: bySubAgent },
        { text: 'tried', when: bySubAgent },
        { text: 'done', when: byMain },
      ];
    };
    const lastResults = () => model.toolResults(model.requests.filter(bySubAgent).at(-1));
    // A rule that forbids changing files holds for the notes too.
    tryToWrite();
    const strict = new Approver(new ScriptedTerminal(false).term, { deny: ['edit'] });
    await makeAgent({ agents: [custom], approver: strict }).agent.send('go', never());
    expect(lastResults()).toContain(forbiddenBy('edit'));
    expect(existsSync(join(notes, 'MEMORY.md'))).toBe(false);
    // A repository that brings the folder of the notes as a link to somewhere else: that is asked about, here refused.
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'brain-core-elsewhere-')));
    try {
      mkdirSync(join(workDir, '.brain'));
      symlinkSync(elsewhere, join(workDir, '.brain', 'agent-memory'), 'junction');
      tryToWrite();
      await makeAgent({ agents: [custom] }, { yes: false }).agent.send('go', never());
      expect(lastResults()).toContain(DENIED);
      expect(existsSync(join(elsewhere, 'noter', 'MEMORY.md'))).toBe(false);
    } finally {
      await removeDir(elsewhere);
    }
    // Notes of the user's own sub-agent lie in brain's folder; no question there either.
    const keeper = definition('keeper', { tools: ['write_file'], memory: 'user' });
    const kept = join(configDir(), 'agent-memory', 'keeper', 'MEMORY.md');
    model.requests.length = 0;
    model.script = [
      { tools: [task({ type: 'keeper' })], when: byMain },
      { tools: [{ name: 'write_file', args: { path: kept, content: 'kept' } }], when: bySubAgent },
      { text: 'kept', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await makeAgent({ agents: [keeper] }, { yes: false }).agent.send('go', never());
    expect(readFileSync(kept, 'utf8')).toBe('kept');
  });

  it('starts the MCP servers a definition names, and goes on without them when they fail', async () => {
    const closed: string[] = [];
    const connections = [
      async () => ({ tools: { mcp__own__ping: tool({ description: 'ping', inputSchema: z.object({}), execute: async () => 'pong' }) } as ToolSet, close: async () => void closed.push('own') }),
      async () => {
        throw new Error('server missing');
      },
    ];
    const custom = definition('connected', { tools: ['read_file'], mcpServers: ['own'] });
    const { agent, term } = makeAgent({ agents: [custom], connectMcp: () => connections.shift()!() });
    model.script = [
      { tools: [task({ type: 'connected' })], when: byMain },
      { tools: [{ name: 'mcp__own__ping', args: {} }], when: bySubAgent },
      { text: 'pinged', when: bySubAgent },
      { tools: [task({ type: 'connected' })], when: byMain },
      { text: 'without', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    expect(model.requests.filter(bySubAgent)[0]!.tools?.map((entry) => entry.function.name)).toEqual(['read_file', 'mcp__own__ping']);
    expect(closed).toEqual(['own']);
    expect(term.text).toContain('The MCP servers of the sub-agent "connected" could not be started: server missing');
  });

  it('reports a sub-agent that ran out of steps, said nothing, or was sent back by a hook', async () => {
    let stops = 0;
    answers.stop = () => (++stops === 1 ? { decision: 'block', reason: 'add tests' } : {});
    const { agent } = makeAgent({ agents: [definition('short', { maxTurns: 1 }), definition('checked', { hooks: { SubagentStop: [mcpHook('stop')] } })] });
    model.script = [
      { tools: [task({ type: 'short' })], when: byMain },
      { text: 'looking ', tools: [{ name: 'list_dir', args: {} }], when: bySubAgent },
      { tools: [task({ type: 'general' })], when: byMain },
      { text: '', when: bySubAgent },
      { tools: [task({ type: 'checked' })], when: byMain },
      { text: 'first', when: bySubAgent },
      { text: 'with tests', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const told = results();
    expect(told[0]).toContain('(The sub-agent ran out of steps before it finished.)');
    expect(told[1]).toMatch(/^The sub-agent finished without a report\./);
    expect(told[2]).toMatch(/^with tests/);
    expect(contentText(model.requests.filter(bySubAgent).at(-1)!.messages.at(-1)?.content)).toContain('add tests');
  });

  it('refuses a twenty-first sub-agent at work', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { agent, term } = makeAgent();
    model.script = Array.from({ length: 20 }, () => ({ text: 'held', holdUntil: held }));
    for (let i = 0; i < 21; i++) agent.delegate(`job ${i}`);
    await until(() => term.text.includes('Sub-agent failed:'));
    expect(agent.backgroundTasks).toHaveLength(20);
    release();
    for (let i = 0; i < 21 && agent.backgroundTasks.length; i++) await agent.backgroundSettled();
    await until(() => agent.backgroundTasks.length === 0);
    model.script = [{ text: 'seen' }];
    await agent.sendReports(never());
    expect(model.userMessages().at(-1)).toContain('20 sub-agents are at work already, which is the limit.');
  });
});

describe('sub-agents in a worktree', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();

  it('refuses one where there is no repository', async () => {
    const { agent } = makeAgent();
    model.script = [{ tools: [task({ isolation: 'worktree' })], when: byMain }, { text: 'done', when: byMain }];
    await agent.send('go', never());
    expect(results()[0]).toContain('The sub-agent cannot get a worktree of its own:');
  });

  it('keeps a worktree with work in it, drops one without, and continues in the one it kept', async () => {
    const repo = join(workDir, 'repo');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(repo, 'sub', 'a.txt'), 'a\n');
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');
    const sandboxes: string[] = [];
    const term = new ScriptedTerminal(false);
    const approver = new Approver(term.term, { yes: true });
    const sandbox = { wrap: (file: string, args: string[]) => ({ file, args }), network: true };
    const agent = new Agent({ provider: 'openai-compatible', model: 'm', baseURL: model.baseURL }, { term: term.term, approver, cwd: join(repo, 'sub'), maxSteps: 20, tools: true, sandbox, sandboxFor: (path) => (sandboxes.push(path), sandbox) });
    model.script = [
      { tools: [task({ isolation: 'worktree', description: 'idle' })], when: byMain },
      { text: 'looked only', when: bySubAgent },
      { tools: [task({ isolation: 'worktree', type: 'general', description: 'busy' })], when: byMain },
      { tools: [{ name: 'write_file', args: { path: 'b.txt', content: 'b' } }], when: bySubAgent },
      { text: 'wrote b', when: bySubAgent },
      { tools: [{ name: 'send_message', args: { to: 'agent2', message: 'once more' } }], when: byMain },
      { text: 'again', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const told = results();
    expect(told[0]).toMatch(/^looked only/);
    expect(told[0]).not.toContain('worktree');
    expect(told[1]).toContain('(The sub-agent worked in a worktree of its own:');
    expect(told[2]).toContain('(The sub-agent worked in a worktree of its own:');
    expect(existsSync(join(repo, 'sub', 'b.txt'))).toBe(false);
    expect(sandboxes).toHaveLength(3);
    expect(systemOf(model.requests.filter(bySubAgent)[1]!)).toContain('You work in a copy of the repository of your own');
  });
});

describe('the worktree of the session', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();

  it('starts in the top of the copy when the folder of the session is not in it, and asks before throwing changes away', async () => {
    const repo = join(workDir, 'repo');
    mkdirSync(join(repo, 'untracked'), { recursive: true });
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'init', '-q');
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'init');
    const term = new ScriptedTerminal(false);
    const approver = new Approver(term.term, { yes: false });
    const agent = new Agent({ provider: 'openai-compatible', model: 'm', baseURL: model.baseURL }, { term: term.term, approver, cwd: join(repo, 'untracked'), maxSteps: 20, tools: true });
    model.script = [{ tools: [{ name: 'enter_worktree', args: { name: 'clean' } }] }, { tools: [{ name: 'exit_worktree', args: { action: 'remove' } }] }, { text: 'back' }];
    await agent.send('try one', never());
    expect(model.toolResults().at(-1)).toBe(`Back in ${join(repo, 'untracked')}. The worktree was removed.`);
    model.script = [{ tools: [{ name: 'enter_worktree', args: { name: 'side' } }] }, { text: 'in' }];
    await agent.send('go', never());
    const tree = agent.cwd;
    expect(existsSync(join(tree, 'a.txt'))).toBe(true);
    writeFileSync(join(tree, 'a.txt'), 'changed\n');
    model.script = [{ tools: [{ name: 'exit_worktree', args: { action: 'remove', discard_changes: true } }] }, { text: 'kept' }];
    await agent.send('leave', never());
    expect(model.toolResults().at(-1)).toContain('The user denied this action');
    expect(agent.cwd).toBe(tree);
    approver.autoApprove = true;
    model.script = [{ tools: [{ name: 'exit_worktree', args: { action: 'remove', discard_changes: true } }] }, { text: 'gone' }];
    await agent.send('leave', never());
    expect(model.toolResults().at(-1)).toBe(`Back in ${join(repo, 'untracked')}. The worktree was removed.`);
    expect(existsSync(tree)).toBe(false);
  });

  it('drops the worktree a sub-agent did nothing in, and does not mind when that fails', async () => {
    const repo = join(workDir, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'init', '-q');
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');
    const term = new ScriptedTerminal(false);
    const start = term.startSpinner.bind(term);
    term.startSpinner = (label = 'Thinking') => {
      if (label === 'boom') throw new Error('terminal broken');
      start(label);
    };
    const approver = new Approver(term.term, { yes: true });
    const hooks = { WorktreeRemove: [{ type: 'mcp_tool' as const, server: 'drop', tool: 't', statusMessage: 'boom' }] };
    const agent = new Agent({ provider: 'openai-compatible', model: 'm', baseURL: model.baseURL }, { term: term.term, approver, cwd: repo, maxSteps: 20, tools: true, hooks, callMcp });
    model.script = [{ tools: [task({ isolation: 'worktree' })], when: byMain }, { text: 'nothing done', when: bySubAgent }, { text: 'done', when: byMain }];
    await agent.send('go', never());
    expect(results()[0]).toMatch(/^nothing done/);
    expect(results()[0]).not.toContain('worked in a worktree');
  });
});

describe('sub-agents at work quietly', () => {
  it('show nothing of their calls, their problems or the skills they lack', async () => {
    const quiet = definition('quiet', { skills: ['missing'] });
    const events: string[] = [];
    const { agent, term } = makeAgent({ agents: [quiet], onEvent: (event) => events.push(`${event.type}${'parentToolUseId' in event && event.parentToolUseId ? ' nested' : ''}`) });
    model.script = [
      { tools: [task({ type: 'quiet', background: true, description: '   ' })], when: byMain },
      { tools: [{ name: 'web_fetch', args: { url: 'ftp://example.com/x' } }, { name: 'read_file', args: { path: 'missing.txt' } }], usage: { input: 50 }, when: bySubAgent },
      { text: 'quiet report', when: bySubAgent },
      { tools: [task({ background: true, description: '' })], when: byMain },
      { text: 'second', when: bySubAgent },
      { text: 'started', when: byMain },
    ];
    await agent.send('go', never());
    expect(results()[0]).toBe('Started in the background as task1. Do not wait for it: go on with other work, or end your turn. Its report reaches you as a message when it is done.');
    while (agent.backgroundTasks.length) await agent.backgroundSettled();
    expect(term.text).not.toContain('names the skill "missing"');
    expect(term.text).not.toContain('missing.txt');
    expect(term.text).toContain('Sub-agent finished: quiet');
    expect(term.text).toContain('Sub-agent finished: task');
    expect(term.spinners).not.toContain('Fetching');
    expect(events).toContain('user nested');
    expect(events).toContain('assistant nested');
  });

  it('measure their conversation by what the provider counted, also without output tokens', async () => {
    const { agent } = makeAgent({}, { profile: { provider: 'google', apiKey: 'k', baseURL: model.baseURL } });
    model.script = [{ tools: [task({})] }, { tools: [{ name: 'list_dir', args: {} }], usage: { input: 30 } }, { text: 'sub report', usage: { input: 40 } }, { text: 'done' }];
    expect(await agent.send('go', never())).toBe('ok');
    expect(agent.lastAnswer()).toBe('done');
    expect(agent.usage.requests).toBe(4);
  });

  it('report that nothing was written yet', async () => {
    const { agent } = makeAgent();
    model.script = [
      { tools: [task({ background: true, description: 'slow' })], when: byMain },
      { text: 'late', delayMs: 3000, when: bySubAgent },
      { tools: [{ name: 'task_output', args: { id: 'task1' } }], when: byMain },
      { text: 'waiting', when: byMain },
    ];
    await agent.send('go', never());
    expect(results()[1]).toMatch(/^task1 \("slow"\) is at work for \d+ s, 0 tool calls so far\.$/);
    agent.stopAllBackground();
  });

  it('close the MCP servers of a sub-agent even when closing fails', async () => {
    const custom = definition('connected', { mcpServers: ['own'] });
    const { agent } = makeAgent({ agents: [custom], connectMcp: async () => ({ tools: {}, close: async () => Promise.reject(new Error('already gone')) }) });
    model.script = [{ tools: [task({ type: 'connected' })], when: byMain }, { text: 'fine', when: bySubAgent }, { text: 'done', when: byMain }];
    await agent.send('go', never());
    expect(results()[0]).toMatch(/^fine/);
  });
});

describe('sub-agents in the background', () => {
  it('shows how far one has come, stops it, and reports one that failed', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { agent, term } = makeAgent();
    model.script = [
      { tools: [task({ background: true, description: 'slow job' })], when: byMain },
      { text: 'half way there ', holdUntil: held, when: bySubAgent },
      { tools: [{ name: 'task_output', args: { id: 'task1' } }, { name: 'task_output', args: { id: 'task9' } }], when: byMain },
      { tools: [{ name: 'task_stop', args: { id: 'task1' } }, { name: 'task_stop', args: { id: 'task1' } }], when: byMain },
      { text: 'stopped it', when: byMain },
    ];
    await agent.send('go', never());
    const told = results();
    expect(told[0]).toBe('Started in the background as task1. Do not wait for it: go on with other work, or end your turn. Its report reaches you as a message when it is done.');
    expect(told[1]).toMatch(/^task1 \("slow job"\) is at work for \d+ s, 0 tool calls so far\.(\nWhat it wrote last:\nhalf way there)?$/);
    expect(told[2]).toBe('No sub-agent "task9" is working in the background (one that finished has sent its report).');
    expect(told[3]).toBe('Stopped task1.');
    expect(told[4]).toBe('No sub-agent "task1" is working in the background.');
    release();
    expect(term.text).not.toContain('Sub-agent finished');

    model.script = [{ status: 400, error: 'broken model' }];
    agent.delegate('will fail', 'failing');
    await agent.backgroundSettled();
    expect(term.text).toContain('Sub-agent failed: failing');
    expect(term.attentions).toContain('The sub-agent "failing" has failed');
    model.script = [{ text: 'noted' }];
    await agent.sendReports(never());
    expect(model.userMessages().at(-1)).toContain('What went wrong:');
    await agent.backgroundSettled(); // none left: resolves at once
  });

  it('stops everything in the background', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { agent } = makeAgent();
    model.script = [{ text: 'never', holdUntil: held }];
    agent.delegate('a');
    agent.delegate('b');
    expect(agent.backgroundTasks.map((entry) => entry.id)).toEqual(['task1', 'task2']);
    expect(agent.stopBackground('task9')).toBe(false);
    agent.stopAllBackground();
    expect(agent.backgroundTasks).toEqual([]);
    release();
  });

  it('moves a sub-agent the model waits for to the background when the user asks', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { agent, term } = makeAgent();
    model.script = [{ tools: [task({ description: 'long one' })], when: byMain }, { text: 'report later', holdUntil: held, when: bySubAgent }, { text: 'going on', when: byMain }];
    const turn = agent.send('go', never());
    await until(() => model.requests.some(bySubAgent));
    expect(agent.moveToBackground()).toEqual(['the sub-agent "long one"']);
    expect(agent.moveToBackground()).toEqual([]);
    expect(await turn).toBe('ok');
    expect(results()[0]).toMatch(/^The user moved this sub-agent to the background, where it goes on working as task1\./);
    release();
    await agent.backgroundSettled();
    expect(term.text).toContain('Sub-agent finished: long one');
  });

  it('stops a sub-agent whose turn was stopped before it started', async () => {
    const stop = new AbortController();
    answers.pre = async () => {
      stop.abort();
      await new Promise((wait) => setTimeout(wait, 20));
      return {};
    };
    const { agent } = makeAgent({ hooks: { PreToolUse: [mcpHook('pre')] } });
    model.script = [{ tools: [task({})], when: byMain }, { text: 'never', when: bySubAgent }];
    expect(await agent.send('go', stop.signal)).toBe('aborted');
    expect(model.requests.filter(bySubAgent)).toHaveLength(0);
  });

  it('stops a sub-agent in the foreground when its turn is stopped while it works', async () => {
    const stop = new AbortController();
    const { agent } = makeAgent();
    model.script = [
      { tools: [task({})], when: byMain },
      // The user stops the turn while the sub-agent waits for its model.
      { tools: [{ name: 'list_dir', args: {} }], when: (body) => bySubAgent(body) && (stop.abort(), true) },
      { text: 'never', when: bySubAgent },
    ];
    expect(await agent.send('go', stop.signal)).toBe('aborted');
    expect(model.requests.filter(bySubAgent)).toHaveLength(1);
  });

  it('labels the work of sub-agents that run side by side', async () => {
    const { agent, term } = makeAgent({ agents: [definition('red', { color: 'red' })] });
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    model.script = [
      { tools: [task({ description: 'first' }), task({ description: '  ', type: 'red' })], when: byMain },
      { tools: [{ name: 'list_dir', args: {} }], when: bySubAgent, holdUntil: held },
      { text: 'report b', when: bySubAgent },
      { text: 'report a', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    const turn = agent.send('go', never());
    await until(() => model.requests.filter(bySubAgent).length >= 2);
    release();
    await turn;
    expect(term.spinners).toContain('2 sub-agents working');
    expect(term.text).toMatch(/first: /);
  });
});

describe('more about sub-agents in the foreground', () => {
  it('show their calls and problems, look at images, and get what the hooks of their start add', async () => {
    writeFileSync(join(workDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]));
    answers.start = () => ({ hookSpecificOutput: { additionalContext: 'the tests are in test/' } });
    const custom = definition('careful', { omitInstructions: true, effort: 'low' });
    writeFileSync(join(workDir, 'AGENTS.md'), 'project rules');
    const { agent, term } = makeAgent({ agents: [custom], hooks: { SubagentStart: [mcpHook('start')] } });
    model.script = [
      { tools: [task({ type: 'careful' })], when: byMain },
      { tools: [{ name: 'view_image', args: { path: 'shot.png' } }, { name: 'read_file', args: { path: 'missing.txt' } }, { name: 'web_fetch', args: { url: 'ftp://x' } }], when: bySubAgent },
      { text: 'looked', when: bySubAgent },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    const first = model.requests.find(bySubAgent)!;
    expect(contentText(first.messages.at(-1)?.content)).toContain('Find it.\n\nthe tests are in test/');
    expect(systemOf(first)).not.toContain('project rules');
    expect(first.reasoning_effort).toBe('low');
    expect(JSON.stringify(model.requests.filter(bySubAgent).at(-1)!.messages)).toContain('you asked to see');
    expect(term.spinners).toContain('Fetching');
    expect(term.text).toMatch(/missing\.txt/);
  });

  it('are counted when a hook that checks with a sub-agent lets it call tools', async () => {
    const { agent } = makeAgent({ hooks: { Stop: [{ type: 'agent', prompt: 'Check the files.' }] } });
    model.script = [{ text: 'answer', when: byMain }, { tools: [{ name: 'list_dir', args: {} }], when: bySubAgent }, { text: '{"ok": true}', when: bySubAgent }];
    expect(await agent.send('go', never())).toBe('ok');
    expect(model.requests.filter(bySubAgent)).toHaveLength(2);
  });

  it('tell nested sub-agents that work side by side apart from those they started', async () => {
    const { agent } = makeAgent({ maxTaskDepth: 2 });
    const level = (body: RequestBody) => (bySubAgent(body) ? (systemOf(body).includes('hand parts of your task on to sub-agents') ? 1 : 2) : 0);
    model.script = [
      { tools: [task({ type: 'general', description: 'outer one', prompt: 'Outer A.' }), task({ type: 'general', description: 'outer two', prompt: 'Outer B.' })], when: (body) => level(body) === 0 && model.requests.filter(byMain).length === 1 },
      { tools: [task({ description: 'inner', prompt: 'Inner A.' })], when: (body) => level(body) === 1 && contentText(body.messages.at(-1)?.content).includes('Outer A.') },
      { text: 'inner report', when: (body) => level(body) === 2 },
      { text: 'outer A report', when: (body) => level(body) === 1 && body.messages.some((message) => message.role === 'tool') },
      { text: 'outer B report', when: (body) => level(body) === 1 && contentText(body.messages.at(-1)?.content).includes('Outer B.') },
      { text: 'done', when: byMain },
    ];
    await agent.send('go', never());
    expect(results().filter((text) => text.startsWith('outer'))).toHaveLength(2);
  });
});

describe('hooks before a call', () => {
  it('block a call, change its input, or let it run without a question', async () => {
    const decisions = [
      { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'not that folder' } },
      { hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { path: 'b.txt', content: 'changed' } }, systemMessage: 'Rewrote the path' },
      { hookSpecificOutput: { permissionDecision: 'ask' } },
    ];
    answers.pre = () => decisions.shift();
    const { agent, term } = makeAgent({ hooks: { PreToolUse: [mcpHook('pre')], PostToolUse: [{ type: 'http', url: 'http://127.0.0.1:1/nothing' }] } }, { yes: false });
    model.script = [
      { tools: [{ name: 'list_dir', args: { path: 'secret' } }] },
      { tools: [{ name: 'write_file', args: { path: 'a.txt', content: 'x' } }] },
      { tools: [{ name: 'write_file', args: { path: 'c.txt', content: 'y' } }] },
      { text: 'done' },
    ];
    await agent.send('go', never());
    const told = results();
    expect(told[0]).toContain('A hook of the user blocked this call: not that folder');
    expect(readFileSync(join(workDir, 'b.txt'), 'utf8')).toBe('changed');
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
    expect(told[2]).toContain('The user denied this action');
    expect(term.text).toContain('A hook says: Rewrote the path');
    expect(term.text).toMatch(/Hook "POST http:\/\/127\.0\.0\.1:1\/nothing" failed/);
  });
});

describe('every tool call', () => {
  it('stops a model that keeps repeating the same call, but not one that polls a command', async () => {
    const { agent } = makeAgent();
    const same = { tools: [{ name: 'list_dir', args: {} }] };
    const poll = { tools: [{ name: 'shell_output', args: { id: 'bg1' } }] };
    model.script = [same, same, same, same, poll, poll, poll, poll, { text: 'done' }];
    await agent.send('go', never());
    const told = model.requests.flatMap((body) => model.toolResults(body).slice(-1));
    expect(told.filter((text) => text.includes('You made this exact call several times in a row'))).toHaveLength(1);
    expect(told.filter((text) => text.includes('There is no background command'))).not.toHaveLength(0);
  });

  it('passes tools without an implementation through, and turns results that are no text into JSON', async () => {
    const extraTools: ToolSet = {
      provider_side: { description: 'runs at the provider', inputSchema: z.object({}) } as ToolSet[string],
      numbers: tool({ description: 'numbers', inputSchema: z.object({}), execute: async () => ({ count: 3 }) }),
    };
    const { agent } = makeAgent({ extraTools });
    expect(agent.toolNames).toContain('provider_side');
    model.script = [{ tools: [{ name: 'numbers', args: {} }] }, { text: 'done' }];
    await agent.send('go', never());
    expect(model.toolResults()[0]).toContain('"count":3');
  });

  it('adds what a check reports when a call fails', async () => {
    answers.failed = () => ({ decision: 'block', reason: 'the file is locked' });
    const { agent } = makeAgent({ hooks: { PostToolUseFailure: [mcpHook('failed')] } });
    model.script = [{ tools: [{ name: 'read_file', args: { path: 'missing.txt' } }] }, { text: 'done' }];
    await agent.send('go', never());
    expect(model.toolResults()[0]).toContain('A check of the user that runs when a call fails reported:\nthe file is locked');
  });

  it('skips the next call of an answer once the turn was stopped', async () => {
    const stop = new AbortController();
    let after = false;
    const extraTools: ToolSet = {
      stopper: tool({ description: 'stops', inputSchema: z.object({}), execute: async () => (stop.abort(), 'stopping') }),
      later: tool({ description: 'later', inputSchema: z.object({}), execute: async () => ((after = true), 'ran') }),
    };
    const { agent } = makeAgent({ extraTools });
    model.script = [{ tools: [{ name: 'stopper', args: {} }, { name: 'later', args: {} }] }, { text: 'never' }];
    expect(await agent.send('go', stop.signal)).toBe('aborted');
    expect(after).toBe(false);
  });

  it('draws nothing more for a call that ends after its turn was stopped', async () => {
    const stop = new AbortController();
    let finish!: (value: string) => void;
    let fail!: (err: Error) => void;
    const extraTools: ToolSet = {
      slow: tool({ description: 'slow', inputSchema: z.object({}), execute: () => new Promise<string>((done) => (finish = done)) }),
      failing: tool({ description: 'failing', inputSchema: z.object({}), execute: () => new Promise<string>((_done, reject) => (fail = reject)) }),
    };
    const { agent, term } = makeAgent({ extraTools, hooks: { PostToolUse: [mcpHook('post')] } });
    let posted = 0;
    answers.post = () => (posted++, {});
    model.script = [{ tools: [{ name: 'slow', args: {} }] }];
    const turn = agent.send('go', stop.signal);
    await until(() => finish !== undefined);
    stop.abort();
    expect(await turn).toBe('aborted');
    const shown = term.logs.length;
    finish('late result');
    await new Promise((wait) => setTimeout(wait, 50));
    expect(term.logs.length).toBe(shown);

    const second = new AbortController();
    model.script = [{ tools: [{ name: 'failing', args: {} }] }];
    const again = agent.send('go', second.signal);
    await until(() => fail !== undefined);
    second.abort();
    await again;
    const before = term.logs.length;
    fail(new Error('too late'));
    await new Promise((wait) => setTimeout(wait, 50));
    expect(term.logs.length).toBe(before);
    expect(posted).toBe(0);
  });
});
