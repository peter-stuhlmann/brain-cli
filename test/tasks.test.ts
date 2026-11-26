import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { toolNames } from '../src/compat.js';
import { describeCall } from '../src/display.js';
import { sharedListId, TaskList, TaskListError, taskListDir } from '../src/tasks.js';
import { READ_ONLY_TOOLS } from '../src/tools/index.js';
import { nodeCommand, removeDir } from './helpers.js';
import { bySubAgent, contentText, CoreModel } from './support/core-model.js';
import { runPiped, workspace, type Workspace } from './support/app-kit.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** The task list and its tools (Claude Code's TaskCreate, TaskGet, TaskList, TaskUpdate). */

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-tasks-')));
});
afterEach(async () => {
  await removeDir(dir);
});

describe('the list', () => {
  it('makes tasks with ids in order, keeps one file each, and reads them again', () => {
    const list = new TaskList(() => join(dir, 'list'));
    expect(list.list()).toEqual([]);
    const first = list.create({ subject: 'Read the code', description: '', activeForm: 'Reading the code' });
    expect(first).toEqual({ id: '1', subject: 'Read the code', activeForm: 'Reading the code', status: 'pending', blocks: [], blockedBy: [] });
    list.create({ subject: 'Write the tests', metadata: { size: 'big' } });
    expect(JSON.parse(readFileSync(join(dir, 'list', '2.json'), 'utf8'))).toMatchObject({ id: '2', metadata: { size: 'big' } });
    // Another session's list in the same folder sees them.
    expect(new TaskList(() => join(dir, 'list')).list().map((task) => task.id)).toEqual(['1', '2']);
    expect(list.get('2')?.subject).toBe('Write the tests');
    expect(list.get('9')).toBeUndefined();
  });

  it('leaves out files that are no tasks, or cannot be read', () => {
    const folder = join(dir, 'list');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '1.json'), JSON.stringify({ id: '1', subject: 'ok', status: 'completed', blocks: 'nonsense', blockedBy: ['2', 3] }));
    writeFileSync(join(folder, '2.json'), '{ half');
    writeFileSync(join(folder, '3.json'), JSON.stringify({ id: '3', subject: 'odd', status: 'unknown' }));
    writeFileSync(join(folder, 'notes.txt'), 'x');
    expect(new TaskList(() => folder).list()).toEqual([{ id: '1', subject: 'ok', status: 'completed', blocks: [], blockedBy: ['2'] }]);
  });

  it('changes a task, keeps what tasks wait for on both sides, and removes one from everywhere', () => {
    const list = new TaskList(() => join(dir, 'list'));
    for (const subject of ['plan', 'build', 'test']) list.create({ subject });
    expect(list.update('2', { addBlockedBy: ['1'], addBlocks: ['3'], owner: 'helper', status: 'in_progress', subject: '' })).toMatchObject({ subject: 'build', owner: 'helper', status: 'in_progress', blockedBy: ['1'], blocks: ['3'] });
    expect(list.get('1')?.blocks).toEqual(['2']);
    expect(list.get('3')?.blockedBy).toEqual(['2']);
    // Asked twice, a link is kept once.
    list.update('2', { addBlockedBy: ['1'] });
    expect(list.get('1')?.blocks).toEqual(['2']);
    expect(list.waiting(list.get('2')!)).toEqual(['1']);
    list.update('1', { status: 'completed' });
    expect(list.waiting(list.get('2')!)).toEqual([]);
    expect(list.update('2', { status: 'deleted' })).toBeUndefined();
    expect(existsSync(join(dir, 'list', '2.json'))).toBe(false);
    expect([list.get('1')?.blocks, list.get('3')?.blockedBy]).toEqual([[], []]);
  });

  it('refuses a task that is not there, or a link to itself or to nothing', () => {
    const list = new TaskList(() => join(dir, 'list'));
    list.create({ subject: 'one' });
    expect(() => list.update('7', { status: 'completed' })).toThrow(new TaskListError('There is no task 7. task_list shows the tasks there are.'));
    expect(() => list.update('1', { addBlocks: ['1'] })).toThrow('Task 1 cannot wait for itself.');
    expect(() => list.update('1', { addBlockedBy: ['5'] })).toThrow('There is no task 5 to wait for or to block.');
  });

  it('keeps each list in a folder of its own, by a name that stays inside the folder of the lists', () => {
    expect(taskListDir('20261125-1')).toMatch(/[\\/]tasks[\\/]20261125-1$/);
    expect(taskListDir('../away')).toMatch(/[\\/]tasks[\\/]\.\._away$/);
    expect(taskListDir('///')).toMatch(/[\\/]tasks[\\/]___$/);
    expect(taskListDir('')).toMatch(/[\\/]tasks[\\/]default$/);
    // "." and ".." would be the folder of the lists, or the one above it.
    expect(taskListDir('..')).toMatch(/[\\/]tasks[\\/]__$/);
    expect(taskListDir('.')).toMatch(/[\\/]tasks[\\/]_$/);
    expect([sharedListId({}), sharedListId({ BRAIN_TASK_LIST_ID: ' mine ' }), sharedListId({ CLAUDE_CODE_TASK_LIST_ID: 'theirs' }), sharedListId({ BRAIN_TASK_LIST_ID: ' ' })]).toEqual([undefined, 'mine', 'theirs', undefined]);
  });
});

describe('the tools', () => {
  const model = new CoreModel();
  beforeEach(async () => {
    model.script = [];
    model.requests.length = 0;
    await model.start();
  });
  afterEach(async () => {
    await model.stop();
  });
  const never = () => new AbortController().signal;
  const makeAgent = (options: Partial<AgentOptions> = {}) => {
    const term = new ScriptedTerminal();
    const approver = new Approver(term.term, { yes: true });
    const taskList = new TaskList(() => join(dir, 'tasks'));
    const agent = new Agent({ provider: 'openai-compatible', name: 'test', model: 'm', baseURL: model.baseURL }, { term: term.term, approver, cwd: dir, maxSteps: 20, tools: true, taskList, ...options });
    return { agent, taskList, term };
  };
  const results = () => model.toolResults();

  it('take the place of todo_write; the model is told to keep its steps with them', () => {
    const { agent } = makeAgent();
    expect(agent.toolNames).toEqual(expect.arrayContaining(['task_create', 'task_update', 'task_get', 'task_list']));
    expect(agent.toolNames).not.toContain('todo_write');
    expect(agent.systemPrompt()).toContain('one task per step with task_create');
    const plain = makeAgent({ taskList: undefined }).agent;
    expect(plain.toolNames).toContain('todo_write');
    expect(plain.systemPrompt()).toContain('todo_write');
  });

  it('add, change, show and remove tasks; the input line shows them as the list of the model', async () => {
    const { agent, taskList } = makeAgent();
    model.script = [
      { tools: [{ name: 'task_create', args: { subject: 'Read the code', activeForm: 'Reading the code' } }, { name: 'task_create', args: { subject: 'Write the tests' } }] },
      { tools: [{ name: 'task_update', args: { taskId: '1', status: 'in_progress', owner: 'me' } }, { name: 'task_update', args: { taskId: '2', addBlockedBy: ['1'] } }] },
      { tools: [{ name: 'task_list', args: {} }, { name: 'task_get', args: { taskId: '2' } }] },
      { tools: [{ name: 'task_update', args: { taskId: '9', status: 'completed' } }, { name: 'task_get', args: { taskId: '9' } }, { name: 'task_update', args: { taskId: '2', addBlocks: ['2'] } }] },
      { tools: [{ name: 'task_update', args: { taskId: '2', status: 'deleted' } }] },
      { text: 'Done.' },
    ];
    await agent.send('work', never());
    const said = [...new Set(model.requests.flatMap((body) => model.toolResults(body)))];
    expect(said).toContain('Added task #1: Read the code\n\n#1 [pending] Read the code');
    expect(said.some((text) => text.startsWith('Updated task #1.') && text.includes('#1 [in_progress] Read the code (owner: me)'))).toBe(true);
    expect(said.some((text) => text.includes('#2 [pending] Write the tests (waits for #1)'))).toBe(true);
    const got = said.find((text) => text.startsWith('{'));
    expect(JSON.parse(got!)).toMatchObject({ id: '2', blockedBy: ['1'], waitsFor: ['1'] });
    // task_update and task_get say the same of a task that is not there.
    expect(said.some((text) => text.includes('There is no task 9. task_list shows the tasks there are.'))).toBe(true);
    expect(said.some((text) => text.includes('Task 2 cannot wait for itself.'))).toBe(true);
    expect(results().at(-1)).toBe('Removed task #2.\n\n#1 [in_progress] Read the code (owner: me)');
    // The input line shows a task at work by what is done, the others by their subject.
    const shown = () => agent.todos.map((todo) => `${todo.status} ${todo.content}`);
    expect(shown()).toEqual(['in_progress Reading the code']);
    const later = taskList.create({ subject: 'Later', activeForm: 'Doing it later' });
    expect(shown()).toEqual(['in_progress Reading the code', 'pending Later']);
    taskList.update(later.id, { status: 'deleted' });
    model.script = [
      { tools: [{ name: 'task_update', args: { taskId: '1', status: 'completed' } }] },
      { tools: [{ name: 'task_update', args: { taskId: '1', status: 'deleted' } }] },
      { tools: [{ name: 'task_list', args: {} }] },
      { text: 'Empty.' },
    ];
    await agent.send('clean up', never());
    expect(results().at(-1)).toBe('There are no tasks.');
    expect(agent.todos).toEqual([]);
  });

  it('a hook of the user can refuse a new task or the end of one', async () => {
    const script = (code: number) => ({ command: nodeCommand(`process.stderr.write('not like this'); process.exit(${code})`) });
    const { agent } = makeAgent({ hooks: { TaskCreated: [script(2)] } });
    model.script = [{ tools: [{ name: 'task_create', args: { subject: 'x' } }] }, { text: 'ok' }];
    await agent.send('go', never());
    expect(results().at(-1)).toContain('A hook of the user did not let the task be added: not like this');
    const finishing = makeAgent({ hooks: { TaskCompleted: [script(2)] } });
    finishing.taskList.create({ subject: 'done?', description: 'all of it' });
    model.script = [{ tools: [{ name: 'task_update', args: { taskId: '1', status: 'completed' } }] }, { tools: [{ name: 'task_update', args: { taskId: '1', subject: 'renamed' } }] }, { text: 'ok' }];
    await finishing.agent.send('finish', never());
    expect(model.requests.flatMap((body) => model.toolResults(body)).some((text) => text.includes('A hook of the user does not count the task as done yet: not like this'))).toBe(true);
    expect(finishing.taskList.get('1')).toMatchObject({ status: 'pending', subject: 'renamed' });
  });

  it('a hook that blocks without a reason still refuses', async () => {
    const { agent, taskList } = makeAgent({ hooks: { TaskCompleted: [{ command: nodeCommand('process.exit(2)') }] } });
    taskList.create({ subject: 'x' });
    taskList.update('1', { status: 'completed' });
    expect(await agent.taskHook('TaskCompleted', taskList.get('1')!)).toBe('no reason given');
  });

  it('sub-agents use the same list', async () => {
    const { agent, taskList } = makeAgent();
    model.script = [
      { tools: [{ name: 'task', args: { description: 'help', prompt: 'Add a task.', type: 'general' } }] },
      { tools: [{ name: 'task_create', args: { subject: 'From the sub-agent' } }], when: bySubAgent },
      { text: 'added', when: bySubAgent },
      { text: 'Done.' },
    ];
    await agent.send('go', never());
    expect(taskList.list().map((task) => task.subject)).toEqual(['From the sub-agent']);
    expect(contentText(model.requests[1]!.messages[0]?.content)).toContain('sub-agent');
  });

  it('are named as Claude Code names them, change nothing in the project, and show what they work on', () => {
    expect(toolNames(['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList'])).toEqual(['task_create', 'task_update', 'task_get', 'task_list']);
    expect(READ_ONLY_TOOLS).toEqual(expect.arrayContaining(['task_create', 'task_update', 'task_get', 'task_list']));
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain(describeCall('task_create', { subject: 'Write the tests' }))).toContain('Add task Write the tests');
    expect(plain(describeCall('task_update', { taskId: '2', status: 'completed' }))).toContain('Update task #2 completed');
    expect(plain(describeCall('task_get', {}))).toContain('Look at task #?');
    expect(plain(describeCall('task_create', {}))).toContain('Add task');
    expect(plain(describeCall('task_list', {}))).toContain('Tasks');
  });
});

describe('in the program', () => {
  let ws: Workspace;
  beforeEach(async () => {
    ws = await workspace();
  });
  afterEach(async () => {
    await ws.close();
  });
  const run = (env: Record<string, string> = {}) => runPiped(['-p', 'plan it', ...ws.endpoint()], { cwd: ws.dir, env: ws.env(env) });
  const offered = (at: number) => ws.model.requests[at]!.body.tools?.map((item) => item.function.name) ?? [];

  it('keeps the list of a conversation by its id, or one that sessions share; BRAIN_ENABLE_TASKS=0 gives todo_write', async () => {
    ws.model.script = [{ tool: { name: 'task_create', args: { subject: 'First step' } } }, { text: 'Planned.' }];
    expect((await run()).code).toBe(0);
    const lists = readdirSync(join(ws.configDir, 'tasks'));
    expect(lists).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(ws.configDir, 'tasks', lists[0]!, '1.json'), 'utf8')).subject).toBe('First step');
    ws.model.script = [{ tool: { name: 'task_create', args: { subject: 'Shared step' } } }, { text: 'Planned.' }];
    await run({ BRAIN_TASK_LIST_ID: 'team' });
    expect(existsSync(join(ws.configDir, 'tasks', 'team', '1.json'))).toBe(true);
    ws.model.script = [{ text: 'Old way.' }, { text: 'Old way.' }];
    await run({ BRAIN_ENABLE_TASKS: '0' });
    await run({ CLAUDE_CODE_ENABLE_TASKS: '0' });
    for (const at of [-2, -1]) {
      const index = ws.model.requests.length + at;
      expect(offered(index)).toContain('todo_write');
      expect(offered(index)).not.toContain('task_create');
    }
  });
});

