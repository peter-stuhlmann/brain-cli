import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusLine, type StatusCommandRunner, type StatusInput } from '../src/statusline.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A state of the session; `n` makes it differ. */
function state(n = 0): StatusInput {
  return {
    session_id: `s${n}`,
    transcript_path: '/t',
    cwd: '/work',
    model: { id: 'm', display_name: 'M' },
    workspace: { current_dir: '/work', project_dir: '/work', added_dirs: [] },
    version: '1',
    output_style: { name: 'default' },
    cost: { total_cost_usd: 0, total_duration_ms: 0, total_api_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0 },
    context_window: { total_input_tokens: 0, total_output_tokens: 0, context_window_size: 1000, used_percentage: 0, remaining_percentage: 100, current_usage: null },
    exceeds_200k_tokens: false,
  };
}

/** A command runner that answers from a list and records what it was given; `hold` keeps each run open until released. */
function runner(answers: string[], hold = false) {
  const runs: Array<{ command: string; cwd: string; input: StatusInput }> = [];
  const waiting: Array<() => void> = [];
  const run: StatusCommandRunner = async (command, cwd, input) => {
    runs.push({ command, cwd, input: JSON.parse(input) as StatusInput });
    const stdout = answers[runs.length - 1] ?? '';
    if (hold) await new Promise<void>((done) => waiting.push(done));
    return { stdout };
  };
  return { run, runs, release: () => waiting.shift()?.() };
}

describe('StatusLine.usable', () => {
  it('is true for a command, of the type "command" or without a type', () => {
    expect(StatusLine.usable(undefined)).toBe(false);
    expect(StatusLine.usable({})).toBe(false);
    expect(StatusLine.usable({ command: '  ' })).toBe(false);
    expect(StatusLine.usable({ command: 'x' })).toBe(true);
    expect(StatusLine.usable({ command: 'x', type: 'command' })).toBe(true);
    expect(StatusLine.usable({ command: 'x', type: 'static' })).toBe(false);
  });
});

describe('StatusLine', () => {
  it('runs the command once for several requests in a short time, with the state on its input', async () => {
    const { run, runs } = runner(['first line\r\n\n  \nsecond line\n']);
    const changed = vi.fn();
    const line = new StatusLine({ command: 'status.sh', padding: 2 }, '/work', () => state(), changed, run);
    line.update();
    await vi.advanceTimersByTimeAsync(100);
    line.update();
    expect(runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toEqual([{ command: 'status.sh', cwd: '/work', input: state() }]);
    expect(line.output).toEqual(['  first line', '  second line']);
    expect(changed).toHaveBeenCalledTimes(1);
    line.stop();
  });

  it('runs again only when the state changed, unless forced, and redraws only when the output changed', async () => {
    let n = 0;
    const { run, runs } = runner(['a', 'a', 'b']);
    const changed = vi.fn();
    const line = new StatusLine({ command: 'x' }, '/w', () => state(n), changed, run);
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toHaveLength(1);
    line.update(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toHaveLength(2);
    expect(changed).toHaveBeenCalledTimes(1);
    n = 1;
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toHaveLength(3);
    expect(line.output).toEqual(['b']);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('keeps at most five lines and shows nothing for a command without output', async () => {
    const { run } = runner(['1\n2\n3\n4\n5\n6\n7', '']);
    const line = new StatusLine({ command: 'x', padding: 30 }, '/w', () => state(), () => undefined, run);
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(line.output).toEqual(['1', '2', '3', '4', '5'].map((text) => ' '.repeat(20) + text));
    line.update(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(line.output).toEqual([]);
  });

  it('takes a padding that is no number, or below nothing, as none', () => {
    for (const padding of [-3, Number.NaN]) expect(new StatusLine({ command: 'x', padding }, '/w', () => state(), () => undefined).output).toEqual([]);
  });

  it('runs once more after a run that was asked for while one was going on', async () => {
    let n = 0;
    const { run, runs, release } = runner(['one', 'two'], true);
    const line = new StatusLine({ command: 'x' }, '/w', () => state(n), () => undefined, run);
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toHaveLength(1);
    n = 1;
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(300);
    expect(runs).toHaveLength(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(line.output).toEqual(['two']);
  });

  it('runs every refreshInterval seconds, also without changes, until stopped', async () => {
    const { run, runs } = runner([]);
    const line = new StatusLine({ command: 'x', refreshInterval: 2 }, '/w', () => state(), () => undefined, run);
    await vi.advanceTimersByTimeAsync(2300);
    expect(runs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(runs).toHaveLength(2);
    line.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toHaveLength(2);
    const seldom = runner([]);
    new StatusLine({ command: 'x', refreshInterval: 0.5 }, '/w', () => state(), () => undefined, seldom.run);
    await vi.advanceTimersByTimeAsync(5000);
    expect(seldom.runs).toHaveLength(0);
  });

  it('runs an empty command when it was given none', async () => {
    const { run, runs } = runner([]);
    const line = new StatusLine({}, '/w', () => state(), () => undefined, run);
    line.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(runs.map((entry) => entry.command)).toEqual(['']);
  });
});

describe('StatusLine in the shell', () => {
  it('runs the command in the shell of the session', async () => {
    vi.useRealTimers();
    const output = await new Promise<string[]>((done) => {
      const line = new StatusLine({ command: 'echo status-line-test' }, process.cwd(), () => state(), () => {
        line.stop();
        done(line.output);
      });
      line.update();
    });
    expect(output).toEqual(['status-line-test']);
  }, 20_000);
});
