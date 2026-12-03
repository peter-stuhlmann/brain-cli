import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, type ToolCallPart, type ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, agentMemoryDir, type AgentEvent, type AgentOptions } from '../src/agent.js';
import { scheduleTools } from '../src/agent/session-tools.js';
import { parseAgentFile, parseAgentsFlag, type AgentDefinition } from '../src/agents.js';
import { Approver, DENIED, DONT_ASK_DENIED, PLAN_DENIED, type ApproverOptions } from '../src/approval.js';
import { resolveProfile, type ResolvedProfile } from '../src/config.js';
import { Scheduler } from '../src/cron.js';
import type { Hook } from '../src/hooks.js';
import { LspHub } from '../src/lsp.js';
import { parseSkill } from '../src/skills.js';
import type { OutputStyle } from '../src/styles.js';
import { type ChatRequestBody, FakeModel, fromMain, fromSubAgent, removeDir, runBrain, silentTerminal } from './helpers.js';
import { itemAt } from './support/list.js';

/**
 * Tests for the v0.7 agent features: sub-agent and skill fields, the session tools, the
 * options of the agent, and line ranges in mentions. In-process against the fake server.
 */

const model = new FakeModel();
let workDir: string;
let savedConfigDir: string | undefined;
const configDir = () => join(workDir, '.brain-config');
const never = () => new AbortController().signal;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

beforeEach(async () => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-v07b-')));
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

function makeAgent(options: Partial<AgentOptions> = {}, { yes = true, rules = {} as ApproverOptions, profile = {} as Partial<ResolvedProfile> } = {}): Made {
  const { term, logs } = silentTerminal();
  (term as unknown as Record<string, unknown>).attention = (message: string) => logs.push(`ATTENTION: ${message}`);
  const resolved = { ...resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {}), ...profile };
  const approver = new Approver(term, { yes, ...rules });
  const agent = new Agent(resolved, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...options });
  return { agent, approver, logs, text: () => logs.join('\n') };
}

const hookLogFile = () => join(workDir, 'hooks.log');
const hookLog = (): Array<Record<string, unknown>> =>
  existsSync(hookLogFile()) ? readFileSync(hookLogFile(), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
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
const answer = (value: object) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))});`;

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await pause(25);
  }
}

const toolResults = (messages = model.lastMessages) => messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const systemOf = (body: ChatRequestBody) => String(body.messages[0]?.content ?? '');
const toolNamesOf = (body: ChatRequestBody): string[] => (body.tools ?? []).map((t) => t.function.name);
const subRequests = () => model.requests.filter((request) => fromSubAgent(request.body));
const mainRequests = () => model.requests.filter((request) => fromMain(request.body));

function definition(name: string, fields: Partial<AgentDefinition> = {}): AgentDefinition {
  return { name, description: `the ${name} agent`, prompt: `You are ${name}.`, source: 'project', file: join(workDir, `${name}.md`), ...fields };
}

/** The main assistant hands one task to `type`; the sub-agent makes these calls, then reports. */
function delegate(type: string, calls: Array<{ name: string; args: unknown }>, report = 'sub report') {
  model.script = [
    { tool: { name: 'task', args: { description: 'the job', prompt: 'Do the job.', type } }, when: fromMain },
    ...calls.map((call) => ({ tool: call, when: fromSubAgent })),
    { text: report, when: fromSubAgent },
    { text: 'main done', when: fromMain },
  ];
}
/** The tool results the sub-agent got, in order. */
const subResults = () => toolResults(subRequests().at(-1)!.body.messages);

// ---------------------------------------------------------------------------------------------

describe('fields of sub-agent definitions', () => {
  it('permissionMode "plan": the sub-agent can change nothing, even where the session allows everything', async () => {
    const { agent } = makeAgent({ agents: [definition('planner', { permissionMode: 'plan' })] }, { yes: true });
    delegate('planner', [{ name: 'write_file', args: { path: 'a.txt', content: 'x' } }]);
    await agent.send('go', never());
    expect(subResults()[0]).toBe(PLAN_DENIED);
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
  });

  it('permissionMode "acceptEdits": file changes without asking, commands still need approval', async () => {
    const { agent } = makeAgent({ agents: [definition('editor', { permissionMode: 'acceptEdits' })] }, { yes: false });
    delegate('editor', [
      { name: 'write_file', args: { path: 'a.txt', content: 'x' } },
      { name: 'shell', args: { command: 'node -e "1"' } },
    ]);
    await agent.send('go', never());
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('x');
    expect(subResults()[1]).toBe(DENIED);
  });

  it('permissionMode "dontAsk": what would need a question is refused at once', async () => {
    const { agent } = makeAgent({ agents: [definition('quiet', { permissionMode: 'dontAsk' })] }, { yes: false, rules: { allow: ['shell:node'] } });
    writeFileSync(join(workDir, 'r.txt'), 'readable');
    delegate('quiet', [
      { name: 'write_file', args: { path: 'a.txt', content: 'x' } },
      { name: 'read_file', args: { path: 'r.txt' } },
    ]);
    await agent.send('go', never());
    expect(subResults()[0]).toBe(DONT_ASK_DENIED);
    expect(subResults()[1]).toBe('1\treadable');
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
  });

  it('permissionMode "bypassPermissions": nothing is asked, but rules that forbid still hold', async () => {
    const { agent } = makeAgent({ agents: [definition('free', { permissionMode: 'bypassPermissions' })] }, { yes: false, rules: { deny: ['web'] } });
    delegate('free', [
      { name: 'write_file', args: { path: 'a.txt', content: 'x' } },
      { name: 'shell', args: { command: 'node -e "process.stdout.write(String(6*7))"' } },
      { name: 'web_fetch', args: { url: 'http://127.0.0.1:9/' } },
    ]);
    await agent.send('go', never());
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('x');
    expect(subResults()[1]).toContain('42');
    expect(subResults()[2]).toContain('forbids this (web)');
  });

  // BUG: approval.ts line 370 (`request.mode === 'plan' || (this.mode === 'plan' && !request.mode)`)
  // lets the permission mode of a sub-agent replace plan mode of the session. In plan mode the
  // model can hand a change to a sub-agent with "acceptEdits" (or "bypassPermissions") and files
  // change although the user asked that nothing be changed. Fix: plan mode of the session wins,
  // i.e. `const planning = request.mode === 'plan' || this.mode === 'plan'`.
  it('plan mode of the session also holds for a sub-agent with permissionMode "acceptEdits"', async () => {
    const { agent, approver } = makeAgent({ agents: [definition('editor', { permissionMode: 'acceptEdits' })] }, { yes: false });
    approver.mode = 'plan';
    delegate('editor', [{ name: 'write_file', args: { path: 'a.txt', content: 'x' } }]);
    await agent.send('go', never());
    expect(existsSync(join(workDir, 'a.txt'))).toBe(false);
  });

  it('skills the definition names are part of its instructions; a missing one is reported', async () => {
    const skill = parseSkill('---\ndescription: house style\n---\nAlways indent with tabs. Project: ${BRAIN_PROJECT_DIR}', 'style-guide', join(workDir, 'skills', 'style-guide', 'SKILL.md'), { source: 'project' });
    const { agent, text } = makeAgent({ skills: [skill], agents: [definition('writer', { skills: ['style-guide', 'missing'] })] });
    delegate('writer', []);
    await agent.send('go', never());
    const system = systemOf(subRequests()[0]!.body);
    expect(system).toContain(`The skill "style-guide" (its files are in ${join(workDir, 'skills', 'style-guide')}):\nAlways indent with tabs. Project: ${workDir}`);
    expect(system).toContain('Your role in this task, as the user defined it for the sub-agent "writer":\nYou are writer.');
    expect(text()).toContain('The sub-agent "writer" names the skill "missing", which does not exist.');
    expect(systemOf(mainRequests()[0]!.body)).not.toContain('Always indent with tabs.');
  });

  it('memory: MEMORY.md is given at the start, and the notes folder can be written without asking', async () => {
    const dir = agentMemoryDir({ name: 'reviewer', memory: 'project' }, workDir);
    expect(dir).toBe(join(workDir, '.brain', 'agent-memory', 'reviewer'));
    expect(agentMemoryDir({ name: 'reviewer', memory: 'local' }, workDir)).toBe(join(workDir, '.brain', 'agent-memory-local', 'reviewer'));
    expect(agentMemoryDir({ name: 'a/b', memory: 'user' }, workDir)).toBe(join(configDir(), 'agent-memory', 'a_b'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'MEMORY.md'), '- The tests run with pnpm here.\n');
    const { agent } = makeAgent({ agents: [definition('reviewer', { memory: 'project' })] }, { yes: false });
    delegate('reviewer', [
      { name: 'write_file', args: { path: join(dir, 'notes.md'), content: 'learned something' } },
      { name: 'write_file', args: { path: 'outside.txt', content: 'x' } },
    ]);
    await agent.send('go', never());
    const system = systemOf(subRequests()[0]!.body);
    expect(system).toContain(`You keep notes across sessions in the folder ${dir}`);
    expect(system).toContain('Your notes so far (MEMORY.md):\n- The tests run with pnpm here.');
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('learned something');
    expect(subResults()[1]).toBe(DENIED);
    expect(existsSync(join(workDir, 'outside.txt'))).toBe(false);
  });

  it('a sub-agent without notes yet is told so', async () => {
    const { agent } = makeAgent({ agents: [definition('fresh', { memory: 'local' })] });
    delegate('fresh', []);
    await agent.send('go', never());
    expect(systemOf(subRequests()[0]!.body)).toContain('You have no notes yet.');
  });

  it('a definition with hooks: its Stop hook becomes a SubagentStop hook, its hooks hold for it alone', () => {
    const parsed = parseAgentFile(
      [
        '---',
        'name: guarded',
        'description: works with its own hooks',
        'color: blue',
        'effort: low',
        'omitClaudeMd: true',
        'permissionMode: manual',
        'hooks:',
        '  Stop:',
        '    - hooks:',
        '        - type: command',
        '          command: node check.js',
        '  PreToolUse:',
        '    - matcher: Write',
        '      hooks:',
        '        - type: command',
        '          command: node guard.js',
        '---',
        'You guard.',
      ].join('\n'),
      'guarded.md',
    );
    expect(parsed).toMatchObject({
      name: 'guarded',
      color: 'blue',
      effort: 'low',
      omitInstructions: true,
      permissionMode: 'default',
      hooks: { SubagentStop: [{ command: 'node check.js' }], PreToolUse: [{ matcher: 'Write', command: 'node guard.js' }] },
    });
    expect((parsed as AgentDefinition).hooks!.Stop).toBeUndefined();
  });

  it('the hooks of a definition run for its calls and its stop, not for the main assistant', async () => {
    const deny = script('deny', answer({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'the guard says no' } }));
    const stop = script('stop');
    const guarded = definition('guarded', { hooks: { PreToolUse: [{ matcher: 'write_file', ...deny }], SubagentStop: [stop] } });
    const { agent } = makeAgent({ agents: [guarded] });
    model.script = [
      { tool: { name: 'task', args: { description: 'the job', prompt: 'Do the job.', type: 'guarded' } }, when: fromMain },
      { tool: { name: 'write_file', args: { path: 'sub.txt', content: 'x' } }, when: fromSubAgent },
      { text: 'sub report', when: fromSubAgent },
      { tool: { name: 'write_file', args: { path: 'main.txt', content: 'x' } }, when: fromMain },
      { text: 'main done', when: fromMain },
    ];
    await agent.send('go', never());
    expect(subResults()[0]).toContain('the guard says no');
    expect(existsSync(join(workDir, 'sub.txt'))).toBe(false);
    expect(existsSync(join(workDir, 'main.txt'))).toBe(true);
    expect(hookLog().map((entry) => `${entry.hook}:${entry.hook_event_name}`)).toEqual(['deny:PreToolUse', 'stop:SubagentStop']);
    expect(hookLog()[0]).toMatchObject({ agent_id: 'agent1', agent_type: 'guarded' });
  });

  it('effort: the requests of the sub-agent carry its level of reasoning; others carry the session\'s', async () => {
    const { agent } = makeAgent({ agents: [definition('thinker', { effort: 'low' })] });
    delegate('thinker', []);
    await agent.send('go', never());
    expect(subRequests()[0]!.body.reasoning_effort).toBe('low');
    expect(mainRequests()[0]!.body.reasoning_effort).toBeUndefined();

    agent.effort = 'high';
    model.requests.length = 0;
    delegate('explore', []);
    await agent.send('again', never());
    expect(subRequests()[0]!.body.reasoning_effort).toBe('high');
    expect(mainRequests()[0]!.body.reasoning_effort).toBe('high');
  });

  it('omitClaudeMd: the sub-agent is not given the instruction files of the project', async () => {
    writeFileSync(join(workDir, 'AGENTS.md'), 'PROJECT RULE XYZ');
    const { agent } = makeAgent({ agents: [definition('lean', { omitInstructions: true }), definition('full')] });
    delegate('lean', []);
    await agent.send('go', never());
    expect(systemOf(subRequests()[0]!.body)).not.toContain('PROJECT RULE XYZ');
    expect(systemOf(mainRequests()[0]!.body)).toContain('PROJECT RULE XYZ');
    model.requests.length = 0;
    delegate('full', []);
    await agent.send('again', never());
    expect(systemOf(subRequests()[0]!.body)).toContain('PROJECT RULE XYZ');
  });

  it('color: sub-agents that work side by side have their lines labelled', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const { agent, text } = makeAgent({ agents: [definition('blue', { color: 'blue' }), definition('red', { color: 'red' })] });
    const forTask = (name: string) => (body: ChatRequestBody) => fromSubAgent(body) && JSON.stringify(body.messages).includes(name);
    model.script = [
      {
        tools: [
          { name: 'task', args: { description: 'first lookup', prompt: 'Task A', type: 'blue' } },
          { name: 'task', args: { description: 'second lookup', prompt: 'Task B', type: 'red' } },
        ],
        when: fromMain,
      },
      { tool: { name: 'read_file', args: { path: 'a.txt' } }, when: forTask('Task A'), delayMs: 100 },
      { tool: { name: 'read_file', args: { path: 'a.txt' } }, when: forTask('Task B'), delayMs: 100 },
      { text: 'report A', when: forTask('Task A') },
      { text: 'report B', when: forTask('Task B') },
      { text: 'main done', when: fromMain },
    ];
    await agent.send('go', never());
    expect(text()).toContain('first lookup');
    expect(text()).toContain('second lookup');
    const results = toolResults(mainRequests().at(-1)!.body.messages);
    expect(results.some((result) => result.includes('report A'))).toBe(true);
    expect(results.some((result) => result.includes('report B'))).toBe(true);
  });

  it('the built-in kind "plan" only reads and is told to work out a plan', async () => {
    const { agent } = makeAgent();
    delegate('plan', []);
    await agent.send('go', never());
    const request = subRequests()[0]!.body;
    expect(toolNamesOf(request).sort()).toEqual(['glob', 'grep', 'list_dir', 'read_file', 'shell_output', 'view_image', 'web_fetch', 'web_search']);
    expect(systemOf(request)).toContain('Your task is to work out a plan, not to carry it out');
    // An unknown kind is refused at once, by the schema of the tool.
    model.script = [{ tool: { name: 'task', args: { description: 'x', prompt: 'y', type: 'nonsense' } } }, { text: 'ok' }];
    await agent.send('again', never());
    expect(toolResults().at(-1)).toContain('Invalid input for tool task');
    expect(toolResults().at(-1)).toContain('Invalid option: expected one of');
    expect(subRequests()).toHaveLength(1);
  });

  it('send_message continues a finished sub-agent with its history', async () => {
    const { agent } = makeAgent();
    model.script = [
      { tool: { name: 'task', args: { description: 'look', prompt: 'Look at a.txt' } }, when: fromMain },
      { text: 'a.txt says hello', when: fromSubAgent },
      { tool: { name: 'send_message', args: { to: 'agent1', message: 'And what about line 2?' } }, when: fromMain },
      { text: 'line 2 is empty', when: fromSubAgent },
      { tool: { name: 'send_message', args: { to: 'agent9', message: 'hello?' } }, when: fromMain },
      { text: 'main done', when: fromMain },
    ];
    await agent.send('go', never());
    const results = toolResults(mainRequests().at(-1)!.body.messages);
    expect(results[0]).toBe('a.txt says hello\n\n(Sub-agent agent1: send_message continues it with what it knows.)');
    expect(results[1]).toBe('line 2 is empty');
    expect(results[2]).toContain('There is no finished sub-agent "agent9" to continue. These can be continued: agent1.');
    const second = subRequests()[1]!.body.messages.filter((m) => m.role !== 'system');
    expect(second.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(String(second[0]!.content)).toContain('Look at a.txt');
    expect(String(second[1]!.content)).toContain('a.txt says hello');
    expect(String(second[2]!.content)).toContain('And what about line 2?');
  });

  it('parseAgentsFlag reads definitions from JSON and reports what cannot be used', () => {
    const { agents, problems } = parseAgentsFlag(
      JSON.stringify({
        reviewer: { description: 'Reviews code', prompt: 'You review.', tools: ['Read', 'Bash'], model: 'sonnet', permissionMode: 'acceptEdits', effort: 'high', maxTurns: 5, memory: 'project', hooks: { Stop: [{ command: 'node t.js' }] } },
        explore: { description: 'x', prompt: 'y' },
        'bad name': { description: 'x', prompt: 'y' },
        empty: { description: 'no prompt' },
      }),
    );
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      name: 'reviewer',
      source: 'flag',
      file: '--agents',
      tools: ['read_file', 'shell', 'shell_output', 'shell_stop'],
      model: 'sonnet', // a short Claude name stands for a size (model-tiers.ts)
      permissionMode: 'acceptEdits',
      effort: 'high',
      maxTurns: 5,
      memory: 'project',
      hooks: { SubagentStop: [{ command: 'node t.js' }] },
    });
    expect(problems).toEqual(['--agents: the name "explore" cannot be used.', '--agents: the name "bad name" cannot be used.', '--agents: "empty" needs a "description" and a "prompt".']);
    expect(parseAgentsFlag('not json').problems[0]).toContain('--agents is not valid JSON');
    expect(parseAgentsFlag('[1]').problems).toEqual(['--agents must be a JSON object with one entry per sub-agent.']);
  });
});

// ---------------------------------------------------------------------------------------------

describe('fields of skills', () => {
  const skillFile = (name: string, head: string, body = 'Follow these steps.') =>
    parseSkill(`---\ndescription: the ${name} skill\n${head}\n---\n${body}`, name, join(workDir, '.brain', 'skills', name, 'SKILL.md'), { source: 'project' });

  it('model and effort hold for the turn the skill is run in, and only then', async () => {
    const skill = skillFile('deep', 'model: big-model\neffort: high');
    expect(skill).toMatchObject({ model: 'big-model', effort: 'high' });
    const { agent } = makeAgent({ skills: [skill] });
    writeFileSync(join(workDir, 'a.txt'), 'x');
    model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'ok' }, { text: 'plain' }];
    await agent.send('Follow these steps.', never(), { skill });
    expect(model.requests.map((request) => [request.body.model, request.body.reasoning_effort])).toEqual([
      ['big-model', 'high'],
      ['big-model', 'high'],
    ]);
    await agent.send('next', never());
    expect([model.requests[2]!.body.model, model.requests[2]!.body.reasoning_effort]).toEqual(['m', undefined]);
  });

  it('a short Claude name as model is kept as a size; "inherit" means the model of the session', () => {
    expect(skillFile('s', 'model: sonnet').model).toBe('sonnet');
    expect(skillFile('s', 'model: inherit').model).toBeUndefined();
  });

  it('a skill the model loads switches the model for the rest of the turn', async () => {
    const skill = skillFile('deep', 'model: big-model');
    const { agent } = makeAgent({ skills: [skill] });
    model.script = [{ tool: { name: 'skill', args: { name: 'deep' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(toolResults()[0]).toContain('Follow these steps.');
    expect(model.requests.map((request) => request.body.model)).toEqual(['m', 'big-model']);
  });

  // BUG: when the model loads a skill with the skill tool, useSkillSettings sets turnSkill.effort,
  // but the effort only goes into the options of streamText (agent.ts line 2420), which were set
  // before the skill was loaded; stepSettings (line 2326) passes on model and tools, not the effort.
  // So "effort" of a skill the model loads never applies in that turn. Fix: also return
  // `providerOptions` (e.g. { openaiCompatible: { reasoningEffort } }) or the like from stepSettings,
  // or restart the step with the new reasoning level.
  it('a skill the model loads raises the effort for the rest of the turn', async () => {
    const skill = skillFile('deep', 'effort: high');
    const { agent } = makeAgent({ skills: [skill] });
    model.script = [{ tool: { name: 'skill', args: { name: 'deep' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(model.requests[1]!.body.reasoning_effort).toBe('high');
  });

  it('paths: the skill is only offered once a matching file was worked with', async () => {
    const skill = skillFile('ts-rules', 'paths: src/**/*.ts');
    expect(skill.paths).toEqual(['src/**/*.ts']);
    mkdirSync(join(workDir, 'src'));
    writeFileSync(join(workDir, 'src', 'app.ts'), 'let a = 1;\n');
    writeFileSync(join(workDir, 'readme.md'), 'hi\n');
    const { agent } = makeAgent({ skills: [skill] });
    model.script = [{ tool: { name: 'read_file', args: { path: 'readme.md' } } }, { text: 'ok' }, { tool: { name: 'read_file', args: { path: 'src/app.ts' } } }, { text: 'ok' }, { text: 'ok' }];
    await agent.send('go', never());
    expect(systemOf(model.requests[0]!.body)).not.toContain('- ts-rules:');
    await agent.send('again', never());
    expect(systemOf(model.requests[2]!.body)).not.toContain('- ts-rules:'); // readme.md does not match
    // The instructions are fixed for a turn: the skill is offered from the next message on.
    expect(systemOf(model.requests[3]!.body)).not.toContain('- ts-rules:');
    await agent.send('third', never());
    expect(systemOf(model.requests[4]!.body)).toContain('- ts-rules: the ts-rules skill');
  });

  it('disallowed-tools: those tools are not offered in the turn of the skill', async () => {
    const skill = skillFile('careful', 'disallowed-tools: Bash, write_file');
    expect(skill.disallowedTools).toEqual(['shell', 'shell_output', 'shell_stop', 'write_file']);
    const { agent } = makeAgent({ skills: [skill] });
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await agent.send('Follow these steps.', never(), { skill });
    const during = toolNamesOf(model.requests[0]!.body);
    expect(during).not.toContain('shell');
    expect(during).not.toContain('write_file');
    expect(during).toContain('read_file');
    await agent.send('next', never());
    expect(toolNamesOf(model.requests[1]!.body)).toContain('shell');
    expect(toolNamesOf(model.requests[1]!.body)).toContain('write_file');
  });

  it('disallowed-tools of a skill the model loads hold from the next step on', async () => {
    const skill = skillFile('careful', 'disallowed-tools: write_file');
    const { agent } = makeAgent({ skills: [skill] });
    model.script = [{ tool: { name: 'skill', args: { name: 'careful' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(toolNamesOf(model.requests[0]!.body)).toContain('write_file');
    expect(toolNamesOf(model.requests[1]!.body)).not.toContain('write_file');
  });
});

// ---------------------------------------------------------------------------------------------

describe('session tools', () => {
  it('enter_plan_mode and exit_plan_mode without a terminal: plan mode goes on, the plan counts as approved', async () => {
    const { agent, approver, text } = makeAgent({}, { yes: true });
    model.script = [
      { tool: { name: 'enter_plan_mode', args: { reason: 'big change' } } },
      { tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } },
      { tool: { name: 'exit_plan_mode', args: { plan: '1. Write a.txt\n2. Test it' } } },
      { tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } },
      { text: 'done' },
    ];
    await agent.send('go', never());
    const results = toolResults();
    expect(results[0]).toContain('Plan mode is on: you can read and search, but change nothing.');
    expect(results[1]).toBe(PLAN_DENIED);
    expect(results[2]).toBe('Nobody can be asked here, so the plan counts as approved. Plan mode is off: carry the plan out.');
    expect(results[3]).toContain('Created a.txt');
    expect(approver.mode).toBe('ask');
    expect(text()).toContain('1. Write a.txt\n2. Test it');
  });

  it('exit_plan_mode outside plan mode, and enter_plan_mode twice', async () => {
    const { agent, approver } = makeAgent();
    model.script = [{ tool: { name: 'exit_plan_mode', args: { plan: 'x' } } }, { tool: { name: 'enter_plan_mode', args: {} } }, { tool: { name: 'enter_plan_mode', args: {} } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(toolResults()).toEqual([
      'Plan mode is not on; carry on.',
      'Plan mode is on: you can read and search, but change nothing. Work out the plan, then present it with exit_plan_mode.',
      'Plan mode is on already.',
    ]);
    expect(approver.mode).toBe('plan');
    // The next message tells the model that plan mode is on.
    model.script = [{ text: 'ok' }];
    await agent.send('next', never());
    expect(model.lastUserMessage).toContain('Plan mode is on: do not change files or run commands.');
  });

  it('notify draws the attention of the user and tells the Notification hooks', async () => {
    const note = script('note');
    const { agent, text } = makeAgent({ hooks: { Notification: [{ matcher: 'message', ...note }] } });
    model.script = [{ tool: { name: 'notify', args: { message: 'The build is done.' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(toolResults()[0]).toBe('The user was notified.');
    expect(text()).toContain('ATTENTION: The build is done.');
    await until(() => hookLog().length > 0);
    expect(hookLog()[0]).toMatchObject({ hook_event_name: 'Notification', notification_type: 'message', message: 'The build is done.' });
  });

  it('monitor: the output of the command reaches the model as messages, and its end', async () => {
    writeFileSync(join(workDir, 'ticker.mjs'), "console.log('tick'); setTimeout(() => console.log('tock'), 300);");
    const { agent } = makeAgent();
    let waiting = 0;
    agent.onReportWaiting = () => waiting++;
    model.script = [{ tool: { name: 'monitor', args: { command: 'node ticker.mjs', description: 'the ticker' } } }, { text: 'watching' }];
    await agent.send('go', never());
    expect(toolResults()[0]).toMatch(/^Watching "the ticker" as bg\d+\. New output reaches you as messages/);
    // `reports` is private; bracket access reads it with its real type.
    await until(() => agent['reports'].join('\n').includes('has ended'), 20_000);
    expect(waiting).toBeGreaterThan(0);
    model.script = [{ text: 'seen it' }];
    expect(await agent.sendReports(never())).toBe('ok');
    const told = model.lastUserMessage;
    expect(told).toContain('new output of the command you watch');
    expect(told).toContain('tick');
    expect(told).toContain('tock');
    expect(told).toMatch(/the command you watched as bg\d+ \("the ticker"\) has ended/);
    expect(await agent.sendReports(never())).toBeUndefined();
  });

  it('monitor needs the same approval as shell', async () => {
    const { agent } = makeAgent({}, { yes: false });
    model.script = [{ tool: { name: 'monitor', args: { command: 'node ticker.mjs', description: 'the ticker' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(toolResults()[0]).toBe(DENIED);
  });

  it('cron_create, cron_list and cron_delete work on the scheduler of the session', async () => {
    const scheduler = new Scheduler();
    const { agent } = makeAgent({ scheduler });
    model.script = [
      { tool: { name: 'cron_create', args: { cron: '*/10 * * * *', prompt: 'check the build' } } },
      { tool: { name: 'cron_create', args: { cron: '0 9 * * 1-5', prompt: 'morning report', recurring: false } } },
      { tool: { name: 'cron_list', args: {} } },
      { tool: { name: 'cron_delete', args: { id: 'job1' } } },
      { tool: { name: 'cron_delete', args: { id: 'job7' } } },
      { tool: { name: 'cron_create', args: { cron: 'not a cron', prompt: 'x' } } },
      { tool: { name: 'cron_create', args: { cron: '* * * * *', prompt: 'x', durable: true } } },
      { text: 'ok' },
    ];
    await agent.send('go', never());
    const results = toolResults();
    expect(results[0]).toMatch(/^Scheduled job1: .*; next time .*\. It ends after seven days\. It is sent when no turn runs then\.$/);
    expect(results[1]).toMatch(/^Scheduled job2: .*, once; next time/);
    expect(results[2]).toContain('job1');
    expect(results[2]).toContain('check the build');
    expect(results[2]).toContain('job2');
    expect(results[2]).toContain('(once)');
    expect(results[3]).toBe('Removed job1.');
    expect(results[4]).toBe('There is no scheduled prompt "job7".');
    expect(results[5]).not.toContain('Scheduled'); // an error for the model
    expect(results[6]).toContain('durable job cannot be kept');
    expect(scheduler.list().map((job) => job.id)).toEqual(['job2']);
  });

  it('without a scheduler there are no cron tools', async () => {
    const { agent } = makeAgent();
    model.script = [{ text: 'ok' }];
    await agent.send('go', never());
    const names = toolNamesOf(model.requests[0]!.body);
    expect(names).not.toContain('cron_create');
    expect(names).not.toContain('schedule_wakeup');
    expect(names).toEqual(expect.arrayContaining(['enter_plan_mode', 'exit_plan_mode', 'enter_worktree', 'exit_worktree', 'monitor', 'notify', 'send_message']));
    expect(names).not.toContain('ask_user'); // nobody can be asked
    expect(names).not.toContain('lsp'); // no language servers
  });

  it('schedule_wakeup makes a prompt that comes back once, after about the delay', async () => {
    const scheduler = new Scheduler();
    const { agent } = makeAgent({ scheduler });
    const before = Date.now();
    model.script = [{ tool: { name: 'schedule_wakeup', args: { delay_seconds: 120, prompt: 'look at the build again', reason: 'it takes two minutes' } } }, { text: 'ok' }];
    await agent.send('go', never());
    expect(toolResults()[0]).toMatch(/^You will be told "look at the build again" again at about .* \(job1; it takes two minutes\)\.$/);
    const [job] = scheduler.list();
    expect(job).toMatchObject({ prompt: 'look at the build again', recurring: false });
    expect(job!.next).toBeGreaterThan(before);
    // Cron fires at the start of a minute: the time is rounded up, so it never comes early.
    expect(job!.next).toBeGreaterThanOrEqual(before + 120_000);
    expect(job!.next).toBeLessThanOrEqual(Date.now() + 180_000);
  });

  // BUG: agent.ts line 1376-1377 turns the delay into a cron expression of the minute the wake-up
  // falls into, which fires at the *start* of that minute: up to 59 seconds early. Asked at
  // 12:00:59.9 with delay_seconds 60, the prompt comes back at 12:01:00, a tenth of a second later.
  // Fix: round up, e.g. `const at = new Date(Math.ceil((Date.now() + seconds * 1000) / 60_000) * 60_000)`.
  it('schedule_wakeup never comes back before the delay has passed', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 23, 12, 0, 59, 900));
      const scheduler = new Scheduler();
      // The schedule tools the session gives the model (agent/session-tools.ts since the split of agent.ts).
      scheduleTools(scheduler).wakeup(60, 'look again', 'one minute');
      expect(scheduler.list()[0]!.next - Date.now()).toBeGreaterThanOrEqual(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('worktrees of the session', () => {
    let repo: string;
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    beforeEach(() => {
      repo = join(workDir, 'repo');
      mkdirSync(repo);
      git('init', '-q');
      git('config', 'core.autocrlf', 'false');
      writeFileSync(join(repo, 'readme.txt'), 'hello\n');
      git('add', '.');
      git('commit', '-q', '-m', 'init');
    });

    it('enter_worktree moves the session into a worktree; exit_worktree "remove" needs discard_changes when there is work in it', async () => {
      const { agent } = makeAgent({ cwd: repo });
      const tree = join(repo, '.brain', 'worktrees', 'feature');
      model.script = [{ tool: { name: 'enter_worktree', args: { name: 'feature' } } }, { text: 'in' }];
      await agent.send('go', never());
      expect(toolResults()[0]).toContain('The session works in the worktree');
      expect(toolResults()[0]).toContain('on the branch worktree-feature');
      // Git names the folder by its long name, the temp folder of the test may have the short one of Windows.
      expect(realpathSync.native(agent.cwd).toLowerCase()).toBe(realpathSync.native(tree).toLowerCase());
      // From the next message on, the tools work there.
      model.script = [{ tool: { name: 'write_file', args: { path: 'new.txt', content: 'x' } } }, { text: 'written' }];
      await agent.send('write', never());
      expect(existsSync(join(tree, 'new.txt'))).toBe(true);
      expect(existsSync(join(repo, 'new.txt'))).toBe(false);
      expect(model.lastUserMessage).toContain(`The user moved the session from ${repo}`);

      model.script = [
        { tool: { name: 'enter_worktree', args: { name: 'other' } } },
        { tool: { name: 'exit_worktree', args: { action: 'remove' } } },
        { tool: { name: 'exit_worktree', args: { action: 'remove', discard_changes: true } } },
        { tool: { name: 'exit_worktree', args: { action: 'keep' } } },
        { text: 'out' },
      ];
      await agent.send('leave', never());
      const results = toolResults().slice(-4);
      expect(results[0]).toContain('The session is in the worktree');
      expect(results[1]).toContain('holds changes. Keep it, or pass discard_changes');
      expect(results[2]).toBe(`Back in ${repo}. The worktree was removed.`);
      expect(results[3]).toBe('The session did not enter a worktree with enter_worktree, so there is nothing to leave.');
      expect(agent.cwd).toBe(repo);
      expect(existsSync(tree)).toBe(false);
      expect(git('branch', '--list', 'worktree-feature')).toBe('');
    });

    it('exit_worktree "keep" leaves the worktree and its branch', async () => {
      const { agent } = makeAgent({ cwd: repo });
      model.script = [{ tool: { name: 'enter_worktree', args: { name: 'kept' } } }, { tool: { name: 'exit_worktree', args: { action: 'keep' } } }, { text: 'ok' }];
      await agent.send('go', never());
      const tree = join(repo, '.brain', 'worktrees', 'kept');
      expect(toolResults()[1]).toContain(`Back in ${repo}. The worktree stays in`);
      expect(toolResults()[1]).toContain('(branch worktree-kept)');
      expect(existsSync(tree)).toBe(true);
      expect(git('branch', '--list', 'worktree-kept')).toContain('worktree-kept');
      expect(agent.cwd).toBe(repo);
      git('worktree', 'remove', '--force', tree);
    });

    // BUG: enter_worktree changes `opts.cwd` and drops the cached tools (agent.ts line 808), but the
    // turn that is running keeps the tool set it started with (line 2418, `tools: this.tools()`),
    // whose context still has the old folder (`createTools(this.toolContext())` reads cwd once).
    // So the calls after enter_worktree in the same turn still work in the project folder, although
    // the tool says "Everything from then on happens there". Fix: let the tool context read the
    // working directory through a getter (`cwd: () => this.opts.cwd`), or end the step and rebuild
    // the tools (prepareStep) after the folder changed.
    it('the calls after enter_worktree in the same turn already work in the worktree', async () => {
      const { agent } = makeAgent({ cwd: repo });
      model.script = [{ tool: { name: 'enter_worktree', args: { name: 'same' } } }, { tool: { name: 'write_file', args: { path: 'new.txt', content: 'x' } } }, { text: 'ok' }];
      await agent.send('go', never());
      const inRepo = existsSync(join(repo, 'new.txt'));
      git('worktree', 'remove', '--force', join(repo, '.brain', 'worktrees', 'same'));
      expect(inRepo).toBe(false);
    });
  });

  describe('lsp', () => {
    const SERVER = String.raw`
let buffer = Buffer.alloc(0);
const send = (message) => { const body = Buffer.from(JSON.stringify(message), 'utf8'); process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n'); process.stdout.write(body); };
const problems = (uri, text) => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: text.split('\n').flatMap((line, index) => { const at = line.indexOf('BUG'); return at < 0 ? [] : [{ range: { start: { line: index, character: at }, end: { line: index, character: at + 3 } }, severity: 1, source: 'fake', message: 'BUG here' }]; }) } });
function handle(m) {
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
  if (m.method === 'textDocument/didOpen') return problems(m.params.textDocument.uri, m.params.textDocument.text);
  if (m.method === 'textDocument/didChange') return problems(m.params.textDocument.uri, m.params.contentChanges[0].text);
  if (m.method === 'textDocument/hover') return send({ jsonrpc: '2.0', id: m.id, result: { contents: { kind: 'plaintext', value: 'const x: number' } } });
  if (m.method === 'shutdown') return send({ jsonrpc: '2.0', id: m.id, result: null });
  if (m.method === 'exit') process.exit(0);
  if (m.id !== undefined && m.method) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } });
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.toString('ascii', 0, end))[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.toString('utf8', end + 4, end + 4 + length));
    buffer = buffer.subarray(end + 4 + length);
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
setTimeout(() => process.exit(9), 60000);
`;

    it('problems after an edit reach the model, and the lsp tool asks the server', async () => {
      writeFileSync(join(workDir, 'fake-lsp.mjs'), SERVER);
      const hub = new LspHub(workDir, { fake: { command: process.execPath, args: [join(workDir, 'fake-lsp.mjs')], extensionToLanguage: { '.ts': 'typescript' } } });
      try {
        const { agent } = makeAgent({ lsp: hub });
        model.script = [
          { tool: { name: 'write_file', args: { path: 'a.ts', content: 'const x = BUG;\n' } } },
          { tool: { name: 'lsp', args: { operation: 'hover', path: 'a.ts', line: 1, column: 7 } } },
          { tool: { name: 'lsp', args: { operation: 'diagnostics', path: 'a.ts' } } },
          { tool: { name: 'lsp', args: { operation: 'hover', path: 'a.ts' } } },
          { tool: { name: 'lsp', args: { operation: 'symbols', path: 'notes.md' } } },
          { tool: { name: 'write_file', args: { path: 'b.txt', content: 'BUG\n' } } },
          { text: 'ok' },
        ];
        await agent.send('go', never());
        const results = toolResults();
        expect(results[0]).toBe('Created a.ts (1 line).\n\nThe language server reports these problems in the file now:\na.ts:1:11 error: BUG here [fake]');
        expect(results[1]).toBe('const x: number');
        expect(results[2]).toBe('a.ts:1:11 error: BUG here [fake]');
        expect(results[3]).toContain('hover needs line and column.');
        expect(results[4]).toContain('No language server handles notes.md. The servers: fake.');
        expect(results[5]).toBe('Created b.txt (1 line).'); // no server for .txt
        expect(toolNamesOf(model.requests[0]!.body)).toContain('lsp');
      } finally {
        await hub.close();
      }
    });
  });

  describe('notebooks and PDFs', () => {
    const notebook = () => ({
      cells: [
        { cell_type: 'markdown', id: 'c1', metadata: {}, source: ['# Title'] },
        { cell_type: 'code', id: 'c2', metadata: {}, execution_count: 1, outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }], source: ['print(1)'] },
      ],
      metadata: { kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' }, language_info: { name: 'python' } },
      nbformat: 4,
      nbformat_minor: 5,
    });

    it('read_file shows a notebook as cells; notebook_edit changes one cell and can be undone', async () => {
      const file = join(workDir, 'nb.ipynb');
      writeFileSync(file, JSON.stringify(notebook(), null, 1));
      const original = readFileSync(file, 'utf8');
      const { agent } = makeAgent();
      model.script = [
        { tool: { name: 'notebook_edit', args: { notebook_path: 'nb.ipynb', cell_id: 'c2', new_source: 'print(2)' } } },
        { tool: { name: 'read_file', args: { path: 'nb.ipynb' } } },
        { tool: { name: 'notebook_edit', args: { notebook_path: 'nb.ipynb', cell_id: 'c2', new_source: 'print(2)' } } },
        { tool: { name: 'notebook_edit', args: { notebook_path: 'nb.ipynb', cell_id: 'c1', edit_mode: 'delete' } } },
        { tool: { name: 'notebook_edit', args: { notebook_path: 'notes.txt', new_source: 'x' } } },
        { text: 'ok' },
      ];
      await agent.send('go', never());
      const results = toolResults();
      expect(results[0]).toContain('Read nb.ipynb with read_file before changing it.');
      expect(results[1]).toContain('<cell id="c1" type="markdown">\n# Title\n</cell>');
      expect(results[1]).toContain('<cell id="c2" type="code"');
      expect(results[1]).toContain('print(1)');
      expect(results[1]).toContain('<output>\n1');
      expect(results[1]).not.toContain('"cell_type"'); // not the JSON
      expect(results[2]).toBe('Changed the cell in nb.ipynb.');
      expect(results[3]).toBe('Deleted the cell in nb.ipynb.');
      expect(results[4]).toContain('notebook_edit is for .ipynb files');
      const changed = JSON.parse(readFileSync(file, 'utf8'));
      expect(changed.cells).toHaveLength(1);
      expect(changed.cells[0]).toMatchObject({ id: 'c2', outputs: [] });
      expect([changed.cells[0].source].flat().join('')).toBe('print(2)');
      expect(agent.undo()).toEqual(['nb.ipynb']);
      expect(readFileSync(file, 'utf8')).toBe(original);
    });

    /** A small PDF whose pages each hold one line of text. */
    function buildPdf(pages: string[]): Buffer {
      const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] /Count ${pages.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
      pages.forEach((text, i) => {
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
        const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
        objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
      });
      let out = '%PDF-1.4\n';
      const offsets: number[] = [];
      objects.forEach((body, i) => {
        offsets.push(out.length);
        out += `${i + 1} 0 obj\n${body}\nendobj\n`;
      });
      const table = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ', ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)].join('\n');
      out += `${table}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`;
      return Buffer.from(out, 'latin1');
    }

    it('read_file reads a PDF page by page, and only the pages asked for', async () => {
      writeFileSync(join(workDir, 'doc.pdf'), buildPdf(['First page text', 'Second page text', 'Third page text']));
      const { agent } = makeAgent();
      model.script = [
        { tool: { name: 'read_file', args: { path: 'doc.pdf', pages: '2' } } },
        { tool: { name: 'read_file', args: { path: 'doc.pdf' } } },
        { tool: { name: 'read_file', args: { path: 'doc.pdf', pages: '2-1' } } },
        { tool: { name: 'read_file', args: { path: 'doc.pdf', pages: '7' } } },
        { text: 'ok' },
      ];
      await agent.send('go', never());
      const results = toolResults();
      expect(results[0]).toContain('PDF, 3 pages; showing page 2');
      expect(results[0]).toContain('--- page 2 ---\nSecond page text');
      expect(results[0]).not.toContain('First page text');
      expect(results[1]).toContain('First page text');
      expect(results[1]).toContain('Third page text');
      expect(results[2]).toContain('is reversed');
      expect(results[3]).not.toContain('page text');
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe('options of the agent', () => {
  it('effort and thinking: what the OpenAI-compatible request carries as reasoning_effort', async () => {
    const { agent } = makeAgent();
    model.script = Array.from({ length: 6 }, () => ({ text: 'ok' }));
    const levels: unknown[] = [];
    const sendOne = async () => {
      await agent.send('x', never());
      levels.push(model.requests.at(-1)!.body.reasoning_effort);
    };
    await sendOne(); // left to the provider: nothing sent
    agent.thinking = true;
    await sendOne();
    agent.thinking = false;
    await sendOne();
    agent.effort = 'xhigh';
    await sendOne(); // effort wins over thinking
    agent.effort = undefined;
    agent.thinking = undefined;
    await sendOne();
    expect(levels).toEqual([undefined, 'high', 'none', 'xhigh', undefined]);
    expect('reasoning_effort' in model.requests[0]!.body).toBe(false);

    const fromOption = makeAgent({ effort: 'minimal' });
    model.script = [{ text: 'ok' }];
    await fromOption.agent.send('x', never());
    expect(model.requests.at(-1)!.body.reasoning_effort).toBe('minimal');
    const fromProfile = makeAgent({}, { profile: { effort: 'medium' } });
    expect(fromProfile.agent.effort).toBe('medium');
  });

  it('systemPrompt replaces brain\'s own instructions; further text and the skills still follow', async () => {
    const skill = parseSkill('---\ndescription: deploys\n---\nDeploy.', 'deploy', join(workDir, 'deploy.md'), { source: 'project' });
    const { agent } = makeAgent({ systemPrompt: 'You are a pirate.', extraSystem: 'Extra rule.', skills: [skill] });
    model.script = [{ text: 'arr' }];
    await agent.send('x', never());
    const system = systemOf(model.requests[0]!.body);
    expect(system.startsWith('You are a pirate.\n\nExtra rule.')).toBe(true);
    expect(system).toContain('- deploy: deploys');
    expect(system).not.toContain('You are brain');
  });

  it('an output style goes into the instructions; keepCodingInstructions false drops the part about code', async () => {
    const style = (keepCodingInstructions: boolean): OutputStyle => ({ name: 'teacher', description: 'd', prompt: 'Explain every step like a teacher.', keepCodingInstructions, source: 'user' });
    const keep = makeAgent({ style: style(true) });
    const drop = makeAgent({ style: style(false) });
    const plain = makeAgent();
    expect(keep.agent.systemPrompt()).toContain('Explain every step like a teacher.');
    expect(keep.agent.systemPrompt()).toContain('How to work on code:');
    expect(drop.agent.systemPrompt()).toContain('Explain every step like a teacher.');
    expect(drop.agent.systemPrompt()).not.toContain('How to work on code:');
    expect(drop.agent.systemPrompt()).toContain('You have tools, and you are expected to use them yourself');
    expect(plain.agent.systemPrompt()).toContain('How to work on code:');
    // The style can be changed during the session.
    plain.agent.style = style(false);
    model.script = [{ text: 'ok' }];
    await plain.agent.send('x', never());
    expect(systemOf(model.requests[0]!.body)).not.toContain('How to work on code:');
  });

  it('language and attribution, also for sub-agents', async () => {
    const { agent } = makeAgent({ language: 'German', attribution: { commit: 'Co-Authored-By: brain <brain@example.com>', pr: '' } });
    const system = agent.systemPrompt();
    expect(system).toContain('Answer in German, whatever language the user writes in.');
    expect(system).toContain('End every commit message you write with these lines:\nCo-Authored-By: brain <brain@example.com>');
    expect(system).toContain('Add nothing about yourself to pull request descriptions you write.');
    delegate('general', []);
    await agent.send('go', never());
    const sub = systemOf(subRequests()[0]!.body);
    expect(sub).toContain('Answer in German');
    expect(sub).toContain('Co-Authored-By: brain <brain@example.com>');
    expect(makeAgent().agent.systemPrompt()).not.toContain('commit message');
  });

  it('directories: reading in a further folder needs no approval, reading elsewhere does', async () => {
    const extra = realpathSync(mkdtempSync(join(tmpdir(), 'brain-v07-extra-')));
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'brain-v07-else-')));
    try {
      writeFileSync(join(extra, 'shared.txt'), 'shared text\n');
      writeFileSync(join(elsewhere, 'private.txt'), 'private\n');
      const { agent } = makeAgent({ directories: [extra] }, { yes: false });
      model.script = [
        { tool: { name: 'read_file', args: { path: join(extra, 'shared.txt') } } },
        { tool: { name: 'grep', args: { pattern: 'shared', path: extra } } },
        { tool: { name: 'read_file', args: { path: join(elsewhere, 'private.txt') } } },
        { text: 'ok' },
      ];
      await agent.send('go', never());
      const results = toolResults();
      expect(results[0]).toBe('1\tshared text');
      expect(results[1]).toContain('shared text');
      expect(results[2]).toBe(DENIED);
      expect(agent.directories).toEqual([extra]);
      await agent.addDirectory(elsewhere);
      model.script = [{ tool: { name: 'read_file', args: { path: join(elsewhere, 'private.txt') } } }, { text: 'ok' }];
      await agent.send('again', never());
      expect(toolResults().at(-1)).toBe('1\tprivate');
      expect(model.requests.at(-2)!.body.messages.at(-1)!.content).toContain(`The folder ${elsewhere} now counts as part of the project`);
    } finally {
      await removeDir(extra);
      await removeDir(elsewhere);
    }
  });

  it('extraContext goes with every message of the user', async () => {
    let selection = 'In the editor the user has the file src/app.ts open.';
    const { agent } = makeAgent({ extraContext: () => (selection ? [selection] : []) });
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await agent.send('one', never());
    expect(model.lastUserMessage).toContain('Note: In the editor the user has the file src/app.ts open.');
    expect(model.lastUserMessage.indexOf('</context>')).toBeGreaterThan(model.lastUserMessage.indexOf('src/app.ts'));
    selection = '';
    await agent.send('two', never());
    expect(model.lastUserMessage).not.toContain('src/app.ts');
  });

  it('onlyTools and withoutTools narrow the tools; MCP tools can be named by their beginning', async () => {
    const extraTools: ToolSet = {
      mcp__github__search: tool({ description: 'search', inputSchema: z.object({}), execute: async () => 'found' }),
      mcp__slack__post: tool({ description: 'post', inputSchema: z.object({}), execute: async () => 'posted' }),
    };
    const only = makeAgent({ onlyTools: ['read_file', 'mcp__github'], extraTools });
    model.script = [{ text: 'ok' }];
    await only.agent.send('x', never());
    expect(toolNamesOf(model.requests[0]!.body).sort()).toEqual(['mcp__github__search', 'read_file']);

    const without = makeAgent({ withoutTools: ['shell', 'mcp__slack__post', 'task'], extraTools });
    model.script = [{ text: 'ok' }];
    await without.agent.send('x', never());
    const names = toolNamesOf(model.requests[1]!.body);
    expect(names).not.toContain('shell');
    expect(names).not.toContain('task');
    expect(names).not.toContain('mcp__slack__post');
    expect(names).toContain('mcp__github__search');
    expect(names).toContain('shell_output');
  });

  it('fallbackModel: a model that is not there gives way to the fallback, for the rest of the session', async () => {
    const { agent, text } = makeAgent({ fallbackModel: 'backup' }, { profile: { model: 'primary' } });
    model.script = [
      { status: 404, error: 'The model primary does not exist', when: (body) => body.model === 'primary' },
      { text: 'hello from backup', when: (body) => body.model === 'backup' },
      { text: 'still backup', when: (body) => body.model === 'backup' },
    ];
    expect(await agent.send('x', never())).toBe('ok');
    expect(text()).toContain('The model primary is not available');
    expect(text()).toContain('Switching to backup for the rest of the session.');
    expect(agent.profile.model).toBe('backup');
    expect(agent.lastAnswer()).toBe('hello from backup');
    await agent.send('y', never());
    expect(model.requests.map((request) => request.body.model)).toEqual(['primary', 'backup', 'backup']);
  });

  it('fallbackModel: an overloaded model (503) gives way after the retries', async () => {
    const { agent } = makeAgent({ fallbackModel: 'backup' }, { profile: { model: 'primary' } });
    model.script = [
      ...Array.from({ length: 5 }, () => ({ status: 503, error: 'overloaded', when: (body: ChatRequestBody) => body.model === 'primary' })),
      { text: 'hello from backup', when: (body: ChatRequestBody) => body.model === 'backup' },
    ];
    expect(await agent.send('x', never())).toBe('ok');
    expect(agent.lastAnswer()).toBe('hello from backup');
  }, 60_000);

  it('fallbackModel: other errors do not switch', async () => {
    const { agent } = makeAgent({ fallbackModel: 'backup' }, { profile: { model: 'primary' } });
    model.script = [{ status: 401 }];
    expect(await agent.send('x', never())).toBe('error');
    expect(agent.profile.model).toBe('primary');
    expect(model.requests).toHaveLength(1);
  });

  it('autoCompact: false keeps a full conversation as it is; by default it is summarized', async () => {
    const run = async (autoCompact: boolean | undefined) => {
      const { agent } = makeAgent(autoCompact === undefined ? {} : { autoCompact }, { profile: { contextWindow: 1000 } });
      model.requests.length = 0;
      model.script = [
        { text: 'first', usage: { input: 950, output: 10 } },
        { text: 'SUMMARY', when: (body) => !body.stream },
        { text: 'second', when: (body) => body.stream === true },
      ];
      await agent.send('one', never());
      expect(agent.contextShare()).toBeGreaterThan(0.85);
      await agent.send('two', never());
      return { agent, requests: model.requests.length };
    };
    const off = await run(false);
    expect(off.requests).toBe(2);
    expect(off.agent.autoCompact).toBe(false);
    expect(off.agent.messages).toHaveLength(4);
    const on = await run(undefined);
    expect(on.requests).toBe(3);
    expect(String(on.agent.messages[0]!.content)).toContain('SUMMARY');
  });

  it('persist: false saves neither the conversation nor the checkpoints', async () => {
    const { agent } = makeAgent({ persist: false });
    model.script = [{ tool: { name: 'write_file', args: { path: 'a.txt', content: 'x' } } }, { text: 'ok' }];
    await agent.send('one', never());
    agent.rename('named');
    agent.branch();
    expect(existsSync(join(configDir(), 'sessions'))).toBe(false);
    expect(existsSync(join(configDir(), 'checkpoints'))).toBe(false);
    // In memory they are there: the change can still be undone.
    expect(agent.checkpoints).toHaveLength(1);
    expect(agent.undo()).toEqual(['a.txt']);
  });

  it('onEvent is told the messages as they are completed and the text as it arrives', async () => {
    const events: AgentEvent[] = [];
    writeFileSync(join(workDir, 'a.txt'), 'x');
    const { agent } = makeAgent({ onEvent: (event) => events.push(event) });
    model.script = [{ text: 'Let me look. ', tool: { name: 'read_file', args: { path: 'a.txt' } } }, { text: 'It says x.' }];
    await agent.send('look', never());
    const kinds = events.map((event) => (event.type === 'partial' ? `partial:${event.text}` : event.type === 'compact' ? `compact:${event.trigger}` : `${event.type}:${event.message.role}`));
    expect(kinds.filter((kind) => !kind.startsWith('partial'))).toEqual(['assistant:assistant', 'user:tool', 'assistant:assistant']);
    expect(events.filter((event) => event.type === 'partial').map((event) => (event as { text: string }).text).join('')).toBe('Let me look. It says x.');
  });

  it('onEvent: the messages of a sub-agent say which tool call they belong to', async () => {
    const events: AgentEvent[] = [];
    const { agent } = makeAgent({ onEvent: (event) => events.push(event) });
    delegate('explore', []);
    await agent.send('go', never());
    const isMessage = (event: AgentEvent): event is Extract<AgentEvent, { type: 'assistant' | 'user' }> => event.type === 'assistant' || event.type === 'user';
    const nested = events.filter(isMessage).filter((event) => event.parentToolUseId);
    expect(nested.map((event) => event.type)).toEqual(['user', 'assistant']);
    const { message } = events.filter(isMessage).find((event) => event.type === 'assistant' && !event.parentToolUseId)!;
    if (message.role !== 'assistant' || typeof message.content === 'string') throw new Error(`Expected an assistant message with parts, got ${JSON.stringify(message)}`);
    const call = message.content.find((part): part is ToolCallPart => part.type === 'tool-call');
    expect(itemAt(nested, 0).parentToolUseId).toBe(call!.toolCallId);
  });

  // BUG: AgentEvent has `{ type: 'compact' }` and headless.ts line 129 turns it into a
  // "compact_boundary" message of --output-format stream-json, but Agent.compact() never emits it
  // (no `onEvent` call in agent.ts line 2208-2248). Fix: `this.opts.onEvent?.({ type: 'compact', trigger })`
  // after the summary replaced the messages.
  it('onEvent is told when the conversation was summarized', async () => {
    const events: AgentEvent[] = [];
    const { agent } = makeAgent({ onEvent: (event) => events.push(event) });
    model.script = [{ text: 'answer' }, { text: 'SUMMARY' }];
    await agent.send('one', never());
    expect(await agent.compact(never())).toBe(true);
    expect(events).toContainEqual({ type: 'compact', trigger: 'manual' });
  });
});

// ---------------------------------------------------------------------------------------------

describe('mentions with a line range', () => {
  it('@file#L2-3 attaches only those lines, with their numbers', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'line one\nline two\nline three\nline four\n');
    const { agent, text } = makeAgent();
    model.script = [{ text: 'ok' }, { text: 'ok' }];
    await agent.send('look at @notes.txt#L2-3 please', never());
    const message = model.lastUserMessage;
    expect(message).toContain('<file path="notes.txt" lines="2-3">\n2\tline two\n3\tline three\n</file>');
    expect(message).not.toContain('line one');
    expect(message).not.toContain('line four');
    expect(text()).toContain('attached notes.txt#L2-3 (2 lines)');
    await agent.send('and @notes.txt#L4', never());
    expect(model.lastUserMessage).toContain('<file path="notes.txt" lines="4-4">\n4\tline four\n</file>');
    expect(text()).toContain('attached notes.txt#L4 (1 line)');
  });

  it('a part of a file does not count as having read it', async () => {
    writeFileSync(join(workDir, 'notes.txt'), 'line one\nline two\n');
    const { agent } = makeAgent();
    model.script = [{ tool: { name: 'edit_file', args: { path: 'notes.txt', old_string: 'line one', new_string: 'line 1' } } }, { text: 'ok' }];
    await agent.send('fix @notes.txt#L1', never());
    expect(toolResults()[0]).toContain('Read notes.txt with read_file before changing it.');
    // The whole file mentioned does count.
    model.script = [{ tool: { name: 'edit_file', args: { path: 'notes.txt', old_string: 'line one', new_string: 'line 1' } } }, { text: 'ok' }];
    await agent.send('fix @notes.txt', never());
    expect(toolResults().at(-1)).toBe('Edited notes.txt.');
  });

  it('a range of a file that does not exist is left alone', async () => {
    const { agent, text } = makeAgent();
    model.script = [{ text: 'ok' }];
    await agent.send('see @missing.txt#L1-2', never());
    expect(model.lastUserMessage).not.toContain('<file');
    expect(text()).not.toContain('attached');
  });
});

// ---------------------------------------------------------------------------------------------

describe('the built CLI', () => {
  // BUG: `--bare` promises "no … instruction files" (cli.ts line 104), and cli.ts line 718 leaves
  // `standing` undefined then. But Agent.standingParts() returns undefined without `standing`, and
  // buildSystemPrompt then reads AGENTS.md / CLAUDE.md of the folder itself (agent.ts line 385,
  // `instructions ?? readInstructionFiles(cwd)`). So a bare session still gets the project's
  // instruction file. Fix: pass `instructions: () => []` (or an empty StandingInstructions) with
  // --bare, so that standingParts() returns [].
  it('--bare gives the model no instruction files of the project', async () => {
    writeFileSync(join(workDir, 'AGENTS.md'), 'PROJECT RULE XYZ');
    model.script = [{ text: 'ok' }];
    const result = await runBrain(workDir, ['--bare', '-p', 'hi', '--base-url', model.baseURL, '--model', 'm']);
    expect(result.code).toBe(0);
    expect(systemOf(model.requests[0]!.body)).not.toContain('PROJECT RULE XYZ');
  });

  it('without --bare the instruction file is given', async () => {
    writeFileSync(join(workDir, 'AGENTS.md'), 'PROJECT RULE XYZ');
    model.script = [{ text: 'ok' }];
    const result = await runBrain(workDir, ['-p', 'hi', '--base-url', model.baseURL, '--model', 'm']);
    expect(result.code).toBe(0);
    expect(systemOf(model.requests[0]!.body)).toContain('PROJECT RULE XYZ');
  });

  it('--system-prompt replaces brain\'s instructions in the built CLI as well', async () => {
    model.script = [{ text: 'ok' }];
    const result = await runBrain(workDir, ['--system-prompt', 'You are a pirate.', '-p', 'hi', '--base-url', model.baseURL, '--model', 'm']);
    expect(result.code).toBe(0);
    const system = systemOf(model.requests[0]!.body);
    expect(system.startsWith('You are a pirate.')).toBe(true);
    expect(system).not.toContain('You are brain');
  });
});
