import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { auditDir, AuditLog, describeEntry, removeOldAudit, shortened } from '../src/audit.js';
import { localDay } from '../src/usage.js';
import { removeDir } from './helpers.js';
import { runPiped, workspace, type Workspace } from './support/app-kit.js';
import { startRepl } from './support/app-repl.js';
import { CoreModel } from './support/core-model.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** The audit record: what it keeps, where, for how long, and how a session fills it. */

let dir: string;
let before: string | undefined;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-audit-')));
  before = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(dir, 'home');
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = before;
  await removeDir(dir);
});

const lines = (day = new Date()) => readFileSync(join(auditDir(), `${localDay(day)}.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

describe('the record', () => {
  it('cuts long texts short, everywhere in a value', () => {
    const long = 'x'.repeat(400);
    expect(shortened({ a: long, b: [long, 1], c: { d: true } })).toEqual({ a: `${'x'.repeat(300)}… (400 characters)`, b: [`${'x'.repeat(300)}… (400 characters)`, 1], c: { d: true } });
    expect(shortened('short')).toBe('short');
  });

  it('adds one JSON line per thing, with the time, the session and its folder', () => {
    const log = new AuditLog(() => ({ id: 's1', cwd: '/work' }), () => new Date(2026, 10, 25, 9, 30));
    log.record({ event: 'tool', tool: 'shell', input: { command: 'npm test' }, ok: true });
    log.record({ event: 'file', path: '/work/a.txt', change: 'created' });
    const kept = lines(new Date(2026, 10, 25));
    expect(kept).toHaveLength(2);
    expect(kept[0]).toMatchObject({ session: 's1', cwd: '/work', event: 'tool', tool: 'shell', input: { command: 'npm test' }, ok: true });
    expect(kept[0]!.time).toBe(new Date(2026, 10, 25, 9, 30).toISOString());
  });

  it('never stops the work when it cannot be written', () => {
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(join(dir, 'home', 'audit'), 'a file where the folder should be');
    expect(() => new AuditLog(() => ({ id: 's', cwd: '/' })).record({ event: 'session_start' })).not.toThrow();
  });

  it('gives the latest lines of a session, of today and the day before', () => {
    const today = new Date(2026, 10, 25, 12);
    const at = (date: Date) => new AuditLog(() => ({ id: 'mine', cwd: '/' }), () => date);
    at(new Date(2026, 10, 24, 23)).record({ event: 'session_start' });
    at(today).record({ event: 'tool', tool: 'a', ok: true });
    new AuditLog(() => ({ id: 'other', cwd: '/' }), () => today).record({ event: 'tool', tool: 'b', ok: true });
    writeFileSync(join(auditDir(), `${localDay(today)}.jsonl`), `${readFileSync(join(auditDir(), `${localDay(today)}.jsonl`), 'utf8')}broken\n[1]\n`);
    const log = at(today);
    expect(log.latest(10).map((line) => line.event)).toEqual(['session_start', 'tool']);
    expect(log.latest(1).map((line) => line.tool)).toEqual(['a']);
    expect(at(new Date(2026, 0, 1)).latest(5)).toEqual([]);
  });

  it('removes the days older than the setting allows; 0 keeps everything', () => {
    removeOldAudit(30);
    mkdirSync(auditDir(), { recursive: true });
    for (const name of ['2026-09-01.jsonl', '2026-11-20.jsonl', 'notes.txt']) writeFileSync(join(auditDir(), name), '');
    removeOldAudit(0, new Date(2026, 10, 25));
    expect(readdirSync(auditDir()).sort()).toEqual(['2026-09-01.jsonl', '2026-11-20.jsonl', 'notes.txt']);
    removeOldAudit(30, new Date(2026, 10, 25));
    expect(readdirSync(auditDir()).sort()).toEqual(['2026-11-20.jsonl', 'notes.txt']);
  });

  it('reads each kind of line for the user', () => {
    const time = '2026-11-25T09:30:05.000Z';
    expect(describeEntry({ time, event: 'tool', tool: 'shell', ok: true })).toBe('09:30:05  shell ok');
    expect(describeEntry({ time, event: 'tool', tool: 'shell', ok: false, error: 'boom', agent: 'explore' })).toBe('09:30:05  shell failed: boom (sub-agent explore)');
    expect(describeEntry({ time, event: 'approval', allowed: true, kind: 'edit', subject: 'a.txt', how: 'the user' })).toBe('09:30:05  allowed edit a.txt (the user)');
    expect(describeEntry({ time, event: 'approval', allowed: false, kind: 'web', how: 'plan mode' })).toBe('09:30:05  denied web (plan mode)');
    expect(describeEntry({ time, event: 'file', change: 'created', path: 'a.txt' })).toBe('09:30:05  created a.txt');
    expect(describeEntry({ time, event: 'user_command', command: 'ls' })).toBe('09:30:05  you ran: ls');
    expect(describeEntry({ event: 'session_end' })).toBe('  session end');
  });
});

describe('a session that keeps the record', () => {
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

  it('records its start and end, each tool call with its outcome, the files it changed, and the approvals', async () => {
    const term = new ScriptedTerminal();
    const approver = new Approver(term.term, { yes: true });
    let agent!: Agent;
    const audit = new AuditLog(() => ({ id: agent.sessionId, cwd: dir }));
    approver.onDecided = (request, denial, how) => audit.record({ event: 'approval', kind: request.kind, subject: request.subject, allowed: denial === null, how });
    agent = new Agent({ provider: 'openai-compatible', name: 't', model: 'm', baseURL: model.baseURL }, { term: term.term, approver, cwd: dir, maxSteps: 10, tools: true, audit });
    expect(agent.auditLog).toBe(audit);
    model.script = [
      { tools: [{ name: 'write_file', args: { path: 'a.txt', content: 'hello' } }, { name: 'read_file', args: { path: 'missing.txt' } }] },
      { tools: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'hello', new_string: 'hi' } }] },
      { tools: [{ name: 'task', args: { description: 'look', prompt: 'Look.', type: 'explore' } }] },
      { tools: [{ name: 'list_dir', args: { path: '.' } }] },
      { text: 'looked' },
      { text: 'Done.' },
    ];
    await agent.send('work', never());
    await agent.endSession('other');
    const kept = lines();
    const events = kept.map((line) => `${line.event}${line.tool ? ` ${line.tool}` : ''}${line.ok === false ? ' failed' : ''}`);
    expect(events).toEqual(expect.arrayContaining(['session_start', 'approval', 'file', 'tool write_file', 'tool read_file failed', 'tool list_dir', 'tool task', 'session_end']));
    expect(kept.filter((line) => line.event === 'file').map((line) => [line.path, line.change])).toEqual([
      [join(dir, 'a.txt'), 'created'],
      [join(dir, 'a.txt'), 'changed'],
    ]);
    expect(kept.find((line) => line.tool === 'list_dir')).toMatchObject({ agent: 'explore', ok: true });
    expect(kept.find((line) => line.event === 'approval')).toMatchObject({ kind: 'edit', allowed: true, how: 'a rule or the mode' });
    expect(kept.every((line) => line.session === agent.sessionId)).toBe(true);
    expect(existsSync(join(dir, 'a.txt'))).toBe(true);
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
  const today = () => join(ws.configDir, 'audit', `${localDay(new Date())}.jsonl`);

  it('is kept by default, with who decided an approval; "auditLog": false keeps none', async () => {
    ws.model.script = [{ tool: { name: 'write_file', args: { path: 'b.txt', content: 'x' } } }, { text: 'Written.' }];
    // The tests switch the record off with BRAIN_AUDIT_LOG=0; here it is on, as by default.
    expect((await runPiped(['-p', 'write it', '--yes', ...ws.endpoint()], { cwd: ws.dir, env: ws.env({ BRAIN_AUDIT_LOG: '' }) })).code).toBe(0);
    const kept = readFileSync(today(), 'utf8');
    expect(kept).toContain('"event":"approval"');
    expect(kept).toContain('"tool":"write_file"');
    ws.writeConfig({ profiles: {}, auditLog: false });
    ws.model.script = [{ text: 'Nothing.' }];
    const size = kept.length;
    await runPiped(['-p', 'hi', ...ws.endpoint()], { cwd: ws.dir, env: ws.env({ BRAIN_AUDIT_LOG: '' }) });
    expect(readFileSync(today(), 'utf8')).toHaveLength(size);
  });

  it('/audit shows what the session did, also the commands run with "!"', async () => {
    const audit = new AuditLog(() => ({ id: s.agent.sessionId, cwd: ws.dir }));
    const s = startRepl(ws, { agent: { audit }, repl: { shell: async () => ({ code: 0, output: 'listed', stdout: 'listed', stderr: '', timedOut: false }) } });
    ws.model.script = [{ text: 'Saw it.' }];
    await s.ready();
    await s.say('/audit');
    await s.tty.waitFor('Nothing of this session is recorded yet.');
    await s.say('!ls');
    await s.tty.waitFor('Saw it.');
    await s.say('/audit');
    await s.tty.waitFor('you ran: ls');
    expect(await s.tty.screen()).toContain('The whole record, one JSON line each:');
    await s.leave();
    s.tty.close();
    const none = startRepl(ws);
    await none.ready();
    await none.say('/audit');
    await none.tty.waitFor('No audit record is kept: the setting "auditLog" is false.');
    await none.leave();
    none.tty.close();
  });
});
