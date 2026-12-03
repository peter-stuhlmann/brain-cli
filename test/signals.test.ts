import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ENDING_SIGNALS, exitOnSignals, type EndingSignal, type SignalTarget } from '../src/signals.js';
import { removeDir } from './helpers.js';
import { until } from './support/int-ide-fake-process.js';

/** A process stand-in that records what is listened for and what it exits with. */
function fakeProcess() {
  const listeners = new Map<EndingSignal, Array<() => void>>();
  const exits: number[] = [];
  const target: SignalTarget = {
    on: (signal, listener) => listeners.set(signal, [...(listeners.get(signal) ?? []), listener]),
    listenerCount: (signal) => listeners.get(signal)?.length ?? 0,
    exit: (code) => exits.push(code),
  };
  const send = (signal: EndingSignal) => listeners.get(signal)?.forEach((listener) => listener());
  return { target, listeners, exits, send };
}

/** True once no process of this id runs; one that has ended but was not reaped yet (Linux) counts as gone. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  const stat = `/proc/${pid}/stat`;
  return existsSync(stat) && / Z /.test(readFileSync(stat, 'utf8'));
}

describe('exitOnSignals', () => {
  it('listens once for each signal that asks brain to end', () => {
    const { target, listeners } = fakeProcess();
    exitOnSignals(target);
    expect([...listeners.keys()]).toEqual([...ENDING_SIGNALS]);
    expect([...listeners.values()].map((each) => each.length)).toEqual([1, 1, 1]);
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGINT', 130],
  ] as const)('ends brain on %s with the exit code a shell gives for it, so its exit handlers run', (signal, code) => {
    const { target, exits, send } = fakeProcess();
    exitOnSignals(target);
    send(signal);
    expect(exits).toEqual([code]);
  });

  it('leaves a signal that something else listens for to it, as Node does', () => {
    const { target, listeners, exits, send } = fakeProcess();
    let stopped = 0;
    // The one-shot mode stops its answer on SIGINT; the editor's Ctrl+C guard does the same while it runs.
    listeners.set('SIGINT', [() => (stopped += 1)]);
    exitOnSignals(target);
    send('SIGINT');
    expect(stopped).toBe(1);
    expect(exits).toEqual([]);
    send('SIGTERM');
    expect(exits).toEqual([143]);
  });

  it('listens on the process itself by default', () => {
    const before = ENDING_SIGNALS.map((signal) => process.listenerCount(signal));
    exitOnSignals();
    try {
      expect(ENDING_SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(before.map((count) => count + 1));
    } finally {
      for (const signal of ENDING_SIGNALS) {
        const added = process.listeners(signal).at(-1);
        if (added) process.off(signal, added);
      }
    }
  });

  // Windows has no signal to send that a process could answer: there it is ended without being asked.
  it.runIf(process.platform !== 'win32').each(ENDING_SIGNALS)('stops the commands running in the background when brain gets %s', async (signal) => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-signals-'));
    onTestFinished(() => removeDir(dir));
    const pidFile = join(dir, 'sleep.pid');
    const url = (file: string) => pathToFileURL(resolve('dist', file)).href;
    // As brain does: the signals are answered, and a command runs in the background.
    const program = [
      `const { exitOnSignals } = await import('${url('signals.js')}');`,
      `const { BackgroundShells } = await import('${url('tools/shell.js')}');`,
      'exitOnSignals();',
      `new BackgroundShells().start('sleep 60 & echo $! > ${pidFile}; wait', process.cwd());`,
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const brain = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: 'ignore' });
    const ended = new Promise<number | null>((done) => brain.once('exit', done));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'), 'the background command to start', 10_000);
    const sleeping = Number(readFileSync(pidFile, 'utf8'));
    onTestFinished(() => {
      if (!gone(sleeping)) process.kill(sleeping);
    });
    expect(gone(sleeping)).toBe(false);
    brain.kill(signal);
    expect(await ended).toBe({ SIGTERM: 143, SIGHUP: 129, SIGINT: 130 }[signal]);
    await until(() => gone(sleeping), 'the background command to end', 5000);
  });
});
