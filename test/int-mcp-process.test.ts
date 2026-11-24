import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { endProgram, ignore, isRunning, startedProgram, withTimeout } from '../src/mcp-process.js';
import { processRuns } from './support/int-mcp-stdio.js';

/** A node program that runs until it is ended. */
async function longRunning(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  return child;
}

describe('the programs of MCP servers', () => {
  it('knows whether a program still runs', async () => {
    const missing = spawn('this-program-does-not-exist-anywhere', [], { stdio: 'ignore' });
    missing.on('error', ignore);
    expect(isRunning(missing)).toBe(false); // it never got a process id

    const quick = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(quick, 'exit');
    expect(isRunning(quick)).toBe(false);

    const killed = await longRunning();
    expect(isRunning(killed)).toBe(true);
    killed.kill();
    await once(killed, 'exit');
    expect(killed.signalCode).not.toBeNull();
    expect(isRunning(killed)).toBe(false);
  });

  it('ends a program and waits for it, on Windows with its whole tree', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      if (platform === 'win32' && process.platform !== 'win32') continue; // taskkill only exists there
      const child = await longRunning();
      await endProgram(child, platform);
      expect(processRuns(child.pid!)).toBe(false);
      expect(isRunning(child)).toBe(false);
    }
  });

  it('does nothing for a program that has ended, and does not wait forever for one that does not', async () => {
    const quick = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(quick, 'exit');
    await endProgram(quick, 'linux');

    // A program that ignores the request to end: on Windows taskkill cannot fail that way, so a
    // platform without taskkill is told, and the program ignores SIGTERM where signals exist.
    const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    await once(stubborn, 'spawn');
    const kill = stubborn.kill.bind(stubborn);
    stubborn.kill = () => true; // the request goes nowhere
    const started = Date.now();
    await endProgram(stubborn, 'linux', 200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(isRunning(stubborn)).toBe(true);
    kill('SIGKILL');
    await once(stubborn, 'exit');
  });

  it('on Windows asks taskkill, and a taskkill that cannot be started leaves the program running', async () => {
    // On a PATH without programs there is no taskkill, whatever the machine has.
    const child = await longRunning();
    const empty = mkdtempSync(join(tmpdir(), 'brain-no-programs-'));
    vi.stubEnv('PATH', empty);
    try {
      await endProgram(child, 'win32', 200);
      expect(isRunning(child)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      child.kill('SIGKILL');
      await once(child, 'exit');
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('finds the program a transport started', async () => {
    const child = await longRunning();
    try {
      expect(startedProgram({ process: child })).toBe(child);
      expect(startedProgram({ process: { pid: 1 } })).toBeUndefined();
      expect(startedProgram({})).toBeUndefined();
    } finally {
      child.kill();
    }
  });

  it('rejects what takes too long, and passes on what does not', async () => {
    await expect(withTimeout(new Promise(() => undefined), 20, 'too slow')).rejects.toThrow('too slow');
    expect(await withTimeout(Promise.resolve(7), 1000, 'too slow')).toBe(7);
    expect(ignore()).toBeUndefined();
  });
});
