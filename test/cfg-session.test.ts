import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ago,
  findSession,
  listSessions,
  loadCheckpoints,
  loadSession,
  MAX_CHECKPOINTS,
  newSessionId,
  removeOldSessions,
  saveCheckpoints,
  saveSession,
  sessionFile,
  sessionsDir,
  type Checkpoint,
  type Session,
} from '../src/session.js';
import { emptyUsage } from '../src/usage.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-session-');

function session(id: string, more: Partial<Session> = {}): Session {
  return {
    id,
    cwd: '/work',
    created: '2026-11-24T10:00:00.000Z',
    updated: '2026-11-24T10:00:00.000Z',
    title: `title ${id}`,
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    usage: emptyUsage(),
    ...more,
  };
}

/** Saves a session and dates its file back by `minutes`. */
function saveAged(value: Session, minutes: number, now = Date.now()): void {
  saveSession(value);
  const time = new Date(now - minutes * 60_000);
  utimesSync(sessionFile(value.id), time, time);
}

/** A link to a folder that does not exist: listed in its folder, but it cannot be looked at. */
function danglingEntry(path: string): void {
  symlinkSync(scratch.at('gone-target'), path, 'junction');
}

describe('newSessionId', () => {
  it('sorts by time and ends with a random part', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
    expect(newSessionId(new Date(2026, 0, 2, 3, 4, 5))).toBe(`20260102-030405-${(0.123456789).toString(36).slice(2, 6)}`);
    vi.restoreAllMocks();
    expect(newSessionId()).toMatch(/^\d{8}-\d{6}-[a-z0-9]{0,4}$/);
  });
});

describe('saving and loading sessions', () => {
  it('writes a session where sessionFile says and reads it back', () => {
    saveSession(session('a'));
    expect(sessionFile('a')).toBe(join(scratch.config, 'sessions', 'a.json'));
    expect(sessionsDir()).toBe(join(scratch.config, 'sessions'));
    expect(loadSession('a')).toEqual(session('a'));
    expect(readdirSync(sessionsDir())).toEqual(['a.json']);
    if (process.platform !== 'win32') expect(statSync(sessionFile('a')).mode & 0o777).toBe(0o600);
  });

  it('fills in token counts that older files do not have', () => {
    scratch.write('config/sessions/old.json', JSON.stringify({ ...session('old'), usage: { input: 5 } }));
    expect(loadSession('old')?.usage).toEqual({ ...emptyUsage(), input: 5 });
  });

  it('gives nothing for a session that is missing or cannot be used', () => {
    expect(loadSession('none')).toBeUndefined();
    scratch.write('config/sessions/broken.json', '{');
    scratch.write('config/sessions/null.json', 'null');
    scratch.write('config/sessions/nomessages.json', '{"id":"x"}');
    for (const id of ['broken', 'null', 'nomessages']) expect(loadSession(id)).toBeUndefined();
  });

  it('carries on without saving when the folder cannot be made', () => {
    scratch.write('blocker', 'a file');
    vi.stubEnv('BRAIN_CONFIG_DIR', scratch.at('blocker', 'config'));
    expect(() => saveSession(session('a'))).not.toThrow();
    expect(() => saveCheckpoints('a', [])).not.toThrow();
    expect(loadSession('a')).toBeUndefined();
  });
});

describe('checkpoints', () => {
  const checkpoint = (at: number): Checkpoint => ({ at, prompt: `p${at}`, text: `text ${at}`, time: 't', files: { 'a.txt': null } });

  it('keeps the newest ones and reads them back', () => {
    const many = Array.from({ length: MAX_CHECKPOINTS + 5 }, (_, i) => checkpoint(i));
    saveCheckpoints('s', many);
    expect(loadCheckpoints('s')).toEqual(many.slice(5));
    expect(existsSync(join(scratch.config, 'checkpoints', 's.json'))).toBe(true);
  });

  it('leaves out what cannot be used', () => {
    expect(loadCheckpoints('none')).toEqual([]);
    scratch.write('config/checkpoints/obj.json', '{"at":1}');
    expect(loadCheckpoints('obj')).toEqual([]);
    scratch.write('config/checkpoints/mixed.json', JSON.stringify([null, 'x', { at: 'one', files: {} }, { at: 2 }, { at: 3, files: null }, checkpoint(4)]));
    expect(loadCheckpoints('mixed')).toEqual([checkpoint(4)]);
  });
});

describe('listSessions', () => {
  it('lists the newest first, without empty ones and those of other folders', () => {
    const now = Date.now();
    saveAged(session('old'), 30, now);
    saveAged(session('new'), 1, now);
    saveAged(session('mid', { cwd: '/other' }), 10, now);
    saveAged(session('empty', { messages: [] }), 5, now);
    scratch.write('config/sessions/broken.json', '{');
    scratch.write('config/sessions/legacy.files.json', '{}');
    scratch.write('config/sessions/notes.txt', '');
    danglingEntry(join(sessionsDir(), 'dangling.json'));
    expect(listSessions().map((found) => found.id)).toEqual(['new', 'mid', 'old']);
    expect(listSessions('/work').map((found) => found.id)).toEqual(['new', 'old']);
    expect(listSessions(undefined, 2).map((found) => found.id)).toEqual(['new', 'mid']);
  });

  it('is empty without a folder', () => {
    expect(listSessions()).toEqual([]);
  });

  it('removes all but the newest 200, with their checkpoints', () => {
    const now = Date.now();
    for (let i = 0; i < 203; i++) saveAged(session(`s${String(i).padStart(3, '0')}`), i, now);
    saveCheckpoints('s202', []);
    expect(listSessions(undefined, 500)).toHaveLength(200);
    expect(readdirSync(sessionsDir())).toHaveLength(200);
    expect(loadSession('s202')).toBeUndefined();
    expect(existsSync(join(scratch.config, 'checkpoints', 's202.json'))).toBe(false);
  });
});

describe('findSession', () => {
  it('finds a session by its id, by the start of its id, or by its name', () => {
    const now = Date.now();
    saveAged(session('20261124-100000-aaaa', { name: 'Feature Work' }), 5, now);
    saveAged(session('20261124-110000-bbbb', { name: 'feature work' }), 1, now);
    saveAged(session('20261124-120000-cccc', { cwd: '/other' }), 0, now);
    expect(findSession('20261124-100000-aaaa')?.id).toBe('20261124-100000-aaaa');
    expect(findSession('  FEATURE work ')?.id).toBe('20261124-110000-bbbb');
    expect(findSession('20261124-12')?.id).toBe('20261124-120000-cccc');
    expect(findSession('20261124-12', '/work')).toBeUndefined();
    expect(findSession('nothing')).toBeUndefined();
  });
});

describe('removeOldSessions', () => {
  it('removes the sessions older than the number of days, with their checkpoints', () => {
    const now = Date.now();
    saveAged(session('old'), 3 * 24 * 60, now);
    saveAged(session('fresh'), 60, now);
    saveCheckpoints('old', []);
    danglingEntry(join(sessionsDir(), 'dangling.json'));
    expect(removeOldSessions(2, now)).toBe(1);
    expect(loadSession('old')).toBeUndefined();
    expect(loadSession('fresh')).toBeDefined();
    expect(existsSync(join(scratch.config, 'checkpoints', 'old.json'))).toBe(false);
    expect(readFileSync(sessionFile('fresh'), 'utf8')).toContain('"fresh"');
  });

  it('removes nothing for no days, and without a folder', () => {
    saveAged(session('old'), 10 * 24 * 60);
    expect(removeOldSessions(0)).toBe(0);
    expect(removeOldSessions(Number.NaN)).toBe(0);
    expect(loadSession('old')).toBeDefined();
    vi.stubEnv('BRAIN_CONFIG_DIR', scratch.at('elsewhere'));
    expect(removeOldSessions(1)).toBe(0);
  });
});

describe('ago', () => {
  it('says how long ago in words', () => {
    const now = Date.parse('2026-11-24T12:00:00.000Z');
    const before = (ms: number) => new Date(now - ms).toISOString();
    expect(ago(before(10_000), now)).toBe('just now');
    expect(ago(before(5 * 60_000), now)).toBe('5 min ago');
    expect(ago(before(3 * 3_600_000), now)).toBe('3 h ago');
    expect(ago(before(30 * 3_600_000), now)).toBe('yesterday');
    expect(ago(before(3 * 86_400_000), now)).toBe('3 days ago');
    expect(ago(new Date().toISOString())).toBe('just now');
  });
});
