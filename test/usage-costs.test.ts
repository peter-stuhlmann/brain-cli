import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import type { ResolvedProfile } from '../src/config.js';
import { Prices } from '../src/prices.js';
import { statusLine, usageReport } from '../src/session-reports.js';
import { loadSession } from '../src/session.js';
import { emptyUsage, isPeriod, loadUsageStore, localDay, periodStart, recordUsage, usageIn, usagePath, usageTable, type Usage } from '../src/usage.js';
import { removeDir } from './helpers.js';
import { CoreModel } from './support/core-model.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** Usage per day with what it cost: the store, the spans of time, the report, and the session's own cost. */

let dir: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.BRAIN_CONFIG_DIR;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-usage-')));
  process.env.BRAIN_CONFIG_DIR = dir;
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = before;
  await removeDir(dir);
});

const used = (requests: number, input: number, output: number, cached = 0, cacheWrite = 0): Usage => ({ requests, input, cached, cacheWrite, output });
const plain = (text: string) => stripVTControlCharacters(text);
/** Wednesday, 25 November 2026, at noon local time. */
const WEDNESDAY = new Date(2026, 10, 25, 12);

describe('the days', () => {
  it('are local dates, and the spans start today, on Monday, on the first, or never', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(periodStart('today', WEDNESDAY)).toBe('2026-11-25');
    expect(periodStart('week', WEDNESDAY)).toBe('2026-11-23');
    expect(periodStart('week', new Date(2026, 10, 29))).toBe('2026-11-23'); // a Sunday belongs to the week before
    expect(periodStart('week', new Date(2026, 10, 23))).toBe('2026-11-23');
    expect(periodStart('month', WEDNESDAY)).toBe('2026-11-01');
    expect(periodStart('all', WEDNESDAY)).toBeUndefined();
    expect(['today', 'week', 'month', 'all', 'year', ''].map(isPeriod)).toEqual([true, true, true, true, false, false]);
  });

  it('are kept per model with their cost; a day whose price was not known once stays without one', () => {
    recordUsage('a (openai)', used(1, 1000, 100), 0.5, WEDNESDAY);
    recordUsage('a (openai)', used(2, 2000, 200), 0.25, WEDNESDAY);
    recordUsage('b (x)', used(1, 10, 1), undefined, WEDNESDAY);
    recordUsage('b (x)', used(1, 10, 1), 1, WEDNESDAY);
    recordUsage('a (openai)', used(0, 0, 0), 9, WEDNESDAY); // nothing used: nothing kept
    const store = loadUsageStore();
    expect(store.days['2026-11-25']).toEqual({ 'a (openai)': { ...used(3, 3000, 300), cost: 0.75 }, 'b (x)': used(2, 20, 2) });
    expect(store.total).toEqual(used(5, 3020, 302));
  });

  it('reads what an older version kept, and leaves out what is no object', () => {
    writeFileSync(usagePath(), JSON.stringify({ total: used(4, 40, 4), models: { old: { requests: 4 } }, days: { '2026-11-24': { a: { requests: 1, cost: 'x' }, b: 'nothing', c: { requests: 2, cost: 0.1 } }, '2026-11-23': 'nothing' } }));
    const store = loadUsageStore();
    expect(store.models.old).toEqual(used(4, 0, 0));
    expect(store.days['2026-11-24']).toEqual({ a: used(1, 0, 0), b: emptyUsage(), c: { ...used(2, 0, 0), cost: 0.1 } });
    expect(store.days['2026-11-23']).toEqual({});
    writeFileSync(usagePath(), JSON.stringify({ since: '2026-01-01T00:00:00Z' }));
    expect(loadUsageStore()).toMatchObject({ since: '2026-01-01T00:00:00Z', total: emptyUsage(), models: {}, days: {} });
  });

  it('add up for today, the week, the month and all time; days after now do not count', () => {
    const at = (day: number) => new Date(2026, 10, day, 9);
    recordUsage('a', used(1, 100, 10), 1, at(25));
    recordUsage('a', used(1, 100, 10), 2, at(23));
    recordUsage('b', used(1, 100, 10), undefined, at(22));
    recordUsage('a', used(1, 100, 10), 4, new Date(2026, 9, 31));
    recordUsage('a', used(1, 100, 10), 8, at(26));
    const store = loadUsageStore();
    expect(usageIn(store, 'today', WEDNESDAY).total).toEqual({ usage: used(1, 100, 10), cost: 1, unpriced: false });
    expect(usageIn(store, 'week', WEDNESDAY).total).toEqual({ usage: used(2, 200, 20), cost: 3, unpriced: false });
    const month = usageIn(store, 'month', WEDNESDAY);
    expect(month.total).toEqual({ usage: used(3, 300, 30), cost: 3, unpriced: true });
    expect(month.models.b).toEqual({ usage: used(1, 100, 10), cost: 0, unpriced: true });
    expect(usageIn(store, 'all', WEDNESDAY).total.cost).toBe(7);
  });
});

describe('the table and the report', () => {
  it('has a cost column when a row has a cost: "*" when part of it is not known, "?" when none is', () => {
    const rows = usageTable([
      ['known', used(1, 10, 1), { cost: 0.5, unpriced: false }],
      ['partly', used(2, 10, 1), { cost: 0.5, unpriced: true }],
      ['unknown', used(1, 10, 1), { cost: 0, unpriced: true }],
      ['nothing yet', emptyUsage(), { cost: 0, unpriced: true }],
      ['no cost given', used(1, 10, 1)],
    ]);
    expect(rows[0]).toMatch(/Output\s+Cost$/);
    expect(rows.slice(1).map((row) => row.trim().split(/\s{2,}/).at(-1))).toEqual(['$0.50', '$0.50*', '?', '$0*', '1']);
    expect(usageTable([['x', emptyUsage()]])[0]).not.toContain('Cost');
  });

  it('shows the spans of time, with the session; for one span each model', () => {
    const now = new Date();
    recordUsage('cheap (openai)', used(1, 1000, 100), 0.002, now);
    recordUsage('free (openai-compatible)', used(2, 500, 50), 0, now);
    recordUsage('mystery (openai-compatible)', used(1, 10, 1), undefined, now);
    const all = plain(usageReport());
    expect(all).toMatch(/Today\s+4\s+1,510\s+0 \(0%\)\s+151\s+\$0\.0020\*/);
    expect(all).toMatch(/All time\s+4/);
    expect(all).toContain('no price is known for mystery (openai-compatible)');
    expect(all).toContain('/usage today|week|month|all shows each model.');
    const month = plain(usageReport(undefined, 'month'));
    expect(month).toContain('Usage: this month');
    expect(month.indexOf('cheap (openai)')).toBeLessThan(month.indexOf('free (openai-compatible)'));
    expect(month).toMatch(/mystery \(openai-compatible\)\s+1\s+10\s+0 \(0%\)\s+1\s+\?/);
    expect(month).not.toContain('shows each model');
    // Of all time, what was counted before the days were kept has no known cost.
    writeFileSync(usagePath(), JSON.stringify({ ...loadUsageStore(), total: used(10, 9999, 99) }));
    expect(plain(usageReport(undefined, 'all'))).toMatch(/All time\s+10\s+9,999\s+0 \(0%\)\s+99\s+\$0\.0020\*/);
  });

  it('with a session, names its models whose price is not known', () => {
    const term = new ScriptedTerminal();
    const agent = new Agent({ provider: 'openai-compatible', model: 'm', baseURL: 'http://127.0.0.1:9/v1' }, { term: term.term, approver: new Approver(term.term, { yes: true }), cwd: dir, maxSteps: 1, tools: false });
    agent.unpriced.add('secret (openai-compatible)');
    const report = plain(usageReport(agent));
    expect(report).toMatch(/This session\s+0/);
    expect(report).toContain('no price is known for secret (openai-compatible)');
    expect(report).toContain('Context in use:');
  });

  it('without anything used, says since when it counts', () => {
    const report = plain(usageReport());
    expect(report).toContain(`costs per day since ${localDay(new Date())}`);
    expect(report).not.toContain('no price is known');
  });
});

describe('the cost of a session', () => {
  const model = new CoreModel();
  let workDir: string;
  beforeEach(async () => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-usage-work-')));
    model.script = [];
    model.requests.length = 0;
    await model.start();
  });
  afterEach(async () => {
    await model.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  const makeAgent = (prices?: Pick<Prices, 'of'>, tools = false) => {
    const term = new ScriptedTerminal();
    const approver = new Approver(term.term, { yes: true });
    const profile: ResolvedProfile = { provider: 'openai-compatible', name: 'test', model: 'm', baseURL: model.baseURL };
    const agent = new Agent(profile, { term: term.term, approver, cwd: workDir, maxSteps: 5, tools, prices });
    return { agent, approver };
  };
  const never = () => new AbortController().signal;

  it('adds up what each request cost, saves it with the conversation, and starts again with /clear', async () => {
    // The fake model is on this machine, which would cost nothing: the price is set for it.
    const { agent, approver } = makeAgent(new Prices({ m: { input: 1_000_000, output: 2_000_000 } }));
    model.script = [{ text: 'One.', usage: { input: 3, output: 2 } }, { text: 'Two.', usage: { input: 5, output: 1 } }];
    await agent.send('first', never());
    await agent.send('second', never());
    expect(agent.cost).toBeCloseTo(3 + 4 + 5 + 2);
    expect(agent.unpriced.size).toBe(0);
    expect(loadSession(agent.sessionId)?.cost).toEqual({ usd: agent.cost, unpriced: [] });
    expect(plain(statusLine(agent, approver, 200))).toContain('$14.00');
    expect(usageIn(loadUsageStore(), 'today').models['m (openai-compatible)']?.cost).toBeCloseTo(14);
    agent.clear();
    expect([agent.cost, agent.unpriced.size]).toEqual([0, 0]);
  });

  it('a model without a known price makes the cost unknown; resuming keeps what was saved', async () => {
    const { agent, approver } = makeAgent(new Prices({}, () => undefined));
    model.script = [{ text: 'One.', usage: { input: 3, output: 2 } }];
    await agent.send('first', never());
    expect([agent.cost, [...agent.unpriced]]).toEqual([0, []]); // on this machine: it costs nothing
    // A model whose price is known nowhere.
    const away = makeAgent({ of: () => undefined });
    model.script = [{ text: 'Two.', usage: { input: 3, output: 2 } }];
    await away.agent.send('first', never());
    expect([...away.agent.unpriced]).toEqual(['m (openai-compatible)']);
    expect(plain(statusLine(away.agent, approver, 200))).not.toContain('$');
    const saved = loadSession(away.agent.sessionId)!;
    agent.resume(saved);
    expect([...agent.unpriced]).toEqual(['m (openai-compatible)']);
    // A conversation of an older version kept no cost: what it used has no known price.
    agent.resume({ ...saved, cost: undefined });
    expect([agent.cost, [...agent.unpriced]]).toEqual([0, ['m']]);
    agent.resume({ ...saved, cost: undefined, usage: emptyUsage() });
    expect(agent.unpriced.size).toBe(0);
  });

  it('a part of the cost not known shows "*" in the status line', async () => {
    const { agent, approver } = makeAgent(new Prices({ m: { input: 1_000_000, output: 0 } }));
    model.script = [{ text: 'One.', usage: { input: 1, output: 1 } }];
    await agent.send('first', never());
    agent.unpriced.add('other (x)');
    expect(plain(statusLine(agent, approver, 200))).toContain('$1.00*');
  });

  it('without prices the session counts no cost, and a sub-agent that used nothing marks nothing', async () => {
    const { agent } = makeAgent(undefined, true);
    // The sub-agent's request fails, so it used nothing; the main assistant goes on.
    model.script = [{ tools: [{ name: 'task', args: { description: 'look', prompt: 'Look.' } }] }, { status: 400, error: 'refused' }, { text: 'It failed.' }];
    await agent.send('first', never());
    expect(agent.cost).toBe(0);
    expect([...agent.unpriced]).toEqual(['m (openai-compatible)']);
    expect(agent.usage.requests).toBe(2);
  });
});
