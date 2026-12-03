import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { descendantsIn, endProgram, ignore, isRunning, processTable, startedProgram, withTimeout } from '../src/mcp-process.js';
import { processRuns } from './support/int-mcp-stdio.js';

/** A node program that runs until it is ended; `stubborn`, it ignores SIGTERM. */
async function longRunning(stubborn = false): Promise<ChildProcess> {
  const code = `${stubborn ? "process.on('SIGTERM', () => {}); " : ''}setInterval(() => {}, 1000)`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  await once(child, 'spawn');
  return child;
}

/** The process id of a program, which a program that was started always has. */
function pidOf(program: ChildProcess): number {
  if (program.pid === undefined) throw new Error('not started');
  return program.pid;
}

/** Waits until `pid` has ended, at most two seconds: what was killed is gone a moment later. */
async function gone(pid: number): Promise<boolean> {
  for (const started = Date.now(); Date.now() - started < 2000; ) {
    if (!processRuns(pid)) return true;
    await new Promise((done) => setTimeout(done, 20));
  }
  return false;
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

    // A program that no signal reaches: brain waits for it twice (after SIGTERM, then after
    // SIGKILL), and then goes on without it.
    const stubborn = await longRunning(true);
    const kill = stubborn.kill.bind(stubborn);
    stubborn.kill = () => true; // the signals go nowhere
    const started = Date.now();
    await endProgram(stubborn, 'linux', 200, async () => '');
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(isRunning(stubborn)).toBe(true);
    kill('SIGKILL');
    await once(stubborn, 'exit');
  });

  it('ends a program that ignores SIGTERM with SIGKILL once the wait is over', async () => {
    const stubborn = await longRunning(true);
    await endProgram(stubborn, 'linux', 200, async () => '');
    expect(isRunning(stubborn)).toBe(false);
  });

  it('ends what a program started, too: with SIGTERM, and with SIGKILL what is still there when the wait is over', async () => {
    const program = await longRunning();
    const polite = await longRunning();
    const stubborn = await longRunning();
    // A process table where the program started `polite`, and `polite` started `stubborn`.
    const table = async () => `  PID  PPID\n${pidOf(polite)} ${pidOf(program)}\n\n${pidOf(stubborn)}   ${pidOf(polite)}\n`;
    // Where signals exist, a program can ignore SIGTERM; on Windows every kill ends it, so here `stubborn` ignores it by being passed over.
    const kill = process.kill.bind(process);
    const sent: string[] = [];
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid: number, name?: string | number) => {
      if (name !== 0) sent.push(`${pid === pidOf(stubborn) ? 'stubborn' : 'polite'} ${String(name)}`);
      return pid === pidOf(stubborn) && name === 'SIGTERM' ? true : kill(pid, name);
    });
    try {
      const started = Date.now();
      await endProgram(program, 'linux', 300, table);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    } finally {
      spy.mockRestore();
    }
    expect(sent).toEqual(['polite SIGTERM', 'stubborn SIGTERM', 'polite SIGKILL', 'stubborn SIGKILL']);
    expect(isRunning(program)).toBe(false);
    expect(await gone(pidOf(polite))).toBe(true);
    expect(await gone(pidOf(stubborn))).toBe(true);
  });

  it('does not keep the program waiting for what it started once that has ended', async () => {
    const program = await longRunning();
    const child = await longRunning();
    const started = Date.now();
    await endProgram(program, 'linux', 2000, async () => `${pidOf(child)} ${pidOf(program)}`);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await gone(pidOf(child))).toBe(true);
  });

  it('reads which processes a process started from the process table', async () => {
    expect(descendantsIn('  PID  PPID\n 10 1\n 11 10\n 12 11\n 13 10\n 20 1\nnot a line\n', 10)).toEqual([11, 13, 12]);
    expect(descendantsIn('', 10)).toEqual([]);
    // Without ps the table is empty; with it, it lists this process under its parent.
    const empty = mkdtempSync(join(tmpdir(), 'brain-no-programs-'));
    vi.stubEnv('PATH', empty);
    try {
      expect(await processTable()).toBe('');
    } finally {
      vi.unstubAllEnvs();
      rmSync(empty, { recursive: true, force: true });
    }
    if (process.platform !== 'win32') expect(await processTable()).toMatch(new RegExp(`^\\s*${process.pid}\\s+${process.ppid}\\s*$`, 'm'));
  });

  it.runIf(process.platform !== 'win32')('ends a real tree: a program that started one that ignores SIGTERM', async () => {
    const script = "const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' }); console.log(child.pid); setInterval(() => {}, 1000);";
    const program = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const [line] = (await once(program.stdout, 'data')) as [Buffer];
    const child = Number(String(line).trim());
    await endProgram(program, 'linux', 300);
    expect(isRunning(program)).toBe(false);
    expect(await gone(child)).toBe(true);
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
