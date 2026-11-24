import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScratch } from './support/cfg-files.js';

/** The log keeps its state in the module: every test gets a fresh copy of it. */
async function freshDebug() {
  vi.resetModules();
  return import('../src/debug.js');
}

const scratch = useScratch('brain-cfg-debug-');
let stderr: string[];

beforeEach(() => {
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => (stderr.push(String(chunk)), true));
  vi.useFakeTimers({ now: new Date('2026-11-24T10:00:00.000Z') });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('debug log', () => {
  it('is off until it is switched on', async () => {
    const { debug, debugging } = await freshDebug();
    expect(debugging('hooks')).toBe(false);
    debug('hooks', 'not written');
    expect(stderr).toEqual([]);
  });

  it('writes every category to stderr when no filter is given', async () => {
    const { debug, debugging, enableDebug } = await freshDebug();
    enableDebug(undefined);
    expect(debugging('anything')).toBe(true);
    debug('mcp', 'started');
    expect(stderr).toEqual(['[2026-11-24T10:00:00.000Z] [mcp] started\n']);
  });

  it('writes only the categories asked for, and never those with "!" in front', async () => {
    const { debugging, enableDebug } = await freshDebug();
    enableDebug(' Hooks , mcp ,, !mcp');
    expect([debugging('hooks'), debugging('mcp'), debugging('settings')]).toEqual([true, false, false]);
    enableDebug('!statusline');
    expect([debugging('hooks'), debugging('statusline')]).toEqual([true, false]);
  });

  it('writes to a file when one is given, making its folder', async () => {
    const { debug, enableDebug } = await freshDebug();
    const file = scratch.at('logs', 'deep', 'debug.log');
    enableDebug('', file);
    debug('hooks', 'one');
    debug('hooks', 'two');
    expect(readFileSync(file, 'utf8')).toBe('[2026-11-24T10:00:00.000Z] [hooks] one\n[2026-11-24T10:00:00.000Z] [hooks] two\n');
    expect(stderr).toEqual([]);
  });

  it('falls back to stderr when the file cannot be written', async () => {
    const { debug, enableDebug } = await freshDebug();
    // A folder cannot be made below a file, and so the log file cannot be written either.
    const blocker = scratch.write('blocker', 'a file');
    enableDebug('hooks', `${blocker}/sub/debug.log`);
    debug('hooks', 'still seen');
    expect(stderr).toEqual(['[2026-11-24T10:00:00.000Z] [hooks] still seen\n']);
  });
});
