import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { describeNow, describeSystem, snapshotEnvironment } from '../src/context.js';
import { clipboardImage, ImageError, inlineImage, loadImage, MAX_IMAGE_BYTES, runProgram, type ProgramRunner } from '../src/images.js';
import { BackgroundShells, killLeftovers, killTree, killWindowsTree, runShell, shellInvocation, shellName, startShell, STOP_GRACE_MS, type ShellOptions } from '../src/tools/shell.js';
import { removeDir } from './helpers.js';
import { until } from './support/int-ide-fake-process.js';

/** What depends on the operating system: the clipboard, the description of the machine, and running commands. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-core-platform-'));
});
afterEach(async () => {
  await removeDir(dir);
});

const node = process.execPath;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe('images', () => {
  it('refuses data that is no image a model can be shown', () => {
    expect(() => inlineImage({ mediaType: '', data: '' }, 'shot')).toThrow(new ImageError('shot is not an image that can be shown (unknown type; png, jpg, gif and webp can).'));
    expect(() => inlineImage({ mediaType: 'image/bmp', data: '' }, 'shot')).toThrow('(image/bmp;');
    expect(() => inlineImage({ mediaType: 'image/png', data: 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8) }, 'big')).toThrow(/^big is too large to attach \(5\.0 MB, the limit is 5\.0 MB\)\.$/);
    expect(inlineImage({ mediaType: 'image/png', data: PNG.toString('base64') }, 'ok')).toEqual({ path: 'ok', mediaType: 'image/png', data: PNG.toString('base64'), bytes: PNG.length });
  });

  it('refuses an image file that is too large', async () => {
    const file = join(dir, 'big.png');
    writeFileSync(file, Buffer.alloc(MAX_IMAGE_BYTES + 1));
    await expect(loadImage(file, 'big.png')).rejects.toThrow('big.png is too large to attach');
  });

  /** A runner that stands in for the programs of the operating system and records how it was called. */
  const recorder = (act: (command: string, args: string[]) => Buffer | undefined | 'fail') => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const run: ProgramRunner = async (command, args) => {
      calls.push({ command, args });
      const result = act(command, args);
      return result === 'fail' ? { ok: false, stdout: Buffer.alloc(0) } : { ok: true, stdout: result ?? Buffer.alloc(0) };
    };
    return { calls, run };
  };

  it('saves the clipboard image with PowerShell on Windows, with quotes in the path escaped', async () => {
    const folder = join(dir, "it's here");
    const { calls, run } = recorder((_command, args) => {
      const script = args.at(-1)!;
      const target = /Save\('(.+?)', \[System/.exec(script)![1]!.replace(/''/g, "'");
      writeFileSync(target, PNG);
      return undefined;
    });
    const file = await clipboardImage(folder, { platform: 'win32', run });
    expect(file).toBeDefined();
    expect(readFileSync(file!)).toEqual(PNG);
    expect(calls[0]!.command).toBe('powershell.exe');
    expect(calls[0]!.args.slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-STA', '-Command']);
    expect(calls[0]!.args[4]).toContain("it''s here");
  });

  it('asks osascript on macOS', async () => {
    let target = '';
    const { calls, run } = recorder((_command, args) => {
      target = /POSIX file "(.+)" with write/.exec(args.join('\n'))![1]!;
      writeFileSync(target, PNG);
      return undefined;
    });
    const file = await clipboardImage(dir, { platform: 'darwin', run });
    expect(file).toBe(target);
    expect(calls[0]!.command).toBe('osascript');
    expect(calls[0]!.args.filter((arg) => arg === '-e')).toHaveLength(6);
  });

  it('tries Wayland, then X11 on Linux, and takes only what looks like an image', async () => {
    const both = recorder((command) => (command === 'wl-paste' ? 'fail' : PNG));
    const file = await clipboardImage(dir, { platform: 'linux', run: both.run });
    expect(both.calls.map((call) => call.command)).toEqual(['wl-paste', 'xclip']);
    expect(readFileSync(file!)).toEqual(PNG);

    // A folder of its own for each: the files are named by the millisecond, and a fast machine pastes twice in one.
    const tiny = recorder(() => Buffer.from('12345678'));
    expect(await clipboardImage(join(dir, 'tiny'), { platform: 'linux', run: tiny.run })).toBeUndefined();
    expect(tiny.calls).toHaveLength(2);

    const first = recorder(() => PNG);
    expect(await clipboardImage(join(dir, 'first'), { platform: 'freebsd', run: first.run })).toBeDefined();
    expect(first.calls).toHaveLength(1);
  });

  it('says there is no image when the program saved nothing, or an empty file', async () => {
    expect(await clipboardImage(dir, { platform: 'win32', run: recorder(() => undefined).run })).toBeUndefined();
    const empty = recorder((_command, args) => {
      writeFileSync(/POSIX file "(.+)" with write/.exec(args.join('\n'))![1]!, '');
      return undefined;
    });
    expect(await clipboardImage(dir, { platform: 'darwin', run: empty.run })).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]); // the empty file is removed
  });

  it('runs programs of the operating system and reports whether they worked', async () => {
    expect(await runProgram(node, ['-e', "process.stdout.write('png!')"])).toEqual({ ok: true, stdout: Buffer.from('png!') });
    expect((await runProgram('no-such-program-brain-test', [])).ok).toBe(false);
    // On a PATH without programs neither wl-paste nor xclip are there, whatever the machine has.
    vi.stubEnv('PATH', dir);
    try {
      expect(await clipboardImage(join(dir, 'default-runner'), { platform: 'linux' })).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the machine as the model is told it', () => {
  it('writes the time zone offset with its sign', () => {
    const west = Object.assign(new Date(2026, 0, 2, 3, 4), { getTimezoneOffset: () => 330 });
    expect(describeNow(west)).toMatch(/UTC-05:30\)$/);
    const east = Object.assign(new Date(2026, 0, 2, 3, 4), { getTimezoneOffset: () => -60 });
    expect(describeNow(east)).toMatch(/UTC\+01:00\)$/);
  });

  it('names the operating system on every platform', () => {
    expect(describeSystem({ platform: 'win32' })).toMatch(/^.+ \(.+\), \w+$/);
    expect(describeSystem({ platform: 'darwin' })).toMatch(/^macOS \(Darwin .+\), \w+$/);
    const release = join(dir, 'os-release');
    writeFileSync(release, 'NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04 LTS"\n');
    expect(describeSystem({ platform: 'linux', osRelease: release })).toMatch(/^Ubuntu 24\.04 LTS \(kernel .+\), \w+$/);
    writeFileSync(release, 'NAME=Alpine\n');
    expect(describeSystem({ platform: 'linux', osRelease: release })).toMatch(/^Linux \(kernel /);
    expect(describeSystem({ platform: 'linux', osRelease: join(dir, 'missing') })).toMatch(/^Linux \(kernel /);
    expect(describeSystem()).toBe(describeSystem({ platform: process.platform }));
  });

  it('names the shell of the platform', () => {
    expect(new Map(snapshotEnvironment(dir, { platform: 'linux', osRelease: join(dir, 'missing') })).get('Shell for commands')).toBe('sh');
    expect(new Map(snapshotEnvironment(dir, { platform: 'win32' })).get('Shell for commands')).toBe('PowerShell');
  });

  it('describes a Git repository: its branch and how many changes are not committed', () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, windowsHide: true });
    git('init', '-q', '-b', 'main');
    const facts = () => new Map(snapshotEnvironment(dir)).get('Git');
    expect(facts()).toBe('repository on branch main, no uncommitted changes');
    writeFileSync(join(dir, 'a.txt'), 'a');
    expect(facts()).toBe('repository on branch main, 1 uncommitted change');
    writeFileSync(join(dir, 'b.txt'), 'b');
    expect(facts()).toBe('repository on branch main, 2 uncommitted changes');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    expect(facts()).toBe('repository on branch main, no uncommitted changes');
  });

  it('lists at most 40 names of the working directory, and none for home or a drive root', () => {
    const files = () => new Map(snapshotEnvironment(dir)).get('Files in the working directory');
    expect(files()).toBe('none, the directory is empty');
    for (let i = 0; i < 45; i++) writeFileSync(join(dir, `f${String(i).padStart(2, '0')}.txt`), '');
    expect(files()).toMatch(/^f00\.txt, .*f39\.txt, … \(5 more\)$/);
    expect(new Map(snapshotEnvironment(homedir())).has('Files in the working directory')).toBe(false);
    expect(new Map(snapshotEnvironment(parse(dir).root)).has('Files in the working directory')).toBe(false);
    expect(new Map(snapshotEnvironment(join(dir, 'missing'))).has('Files in the working directory')).toBe(false);
  });

  it('describes a package without name or scripts, and skips one that cannot be read', () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    expect(new Map(snapshotEnvironment(dir)).get('Project')).toBe('Node.js package');
    writeFileSync(join(dir, 'package.json'), '{ not json');
    expect(new Map(snapshotEnvironment(dir)).has('Project')).toBe(false);
  });
});

describe('running commands', () => {
  it('runs commands in PowerShell on Windows and in sh elsewhere', () => {
    expect(shellName('win32')).toBe('PowerShell');
    expect(shellName('linux')).toBe('sh');
    expect(shellInvocation('ls -la', 'darwin')).toEqual({ file: 'sh', args: ['-c', 'ls -la'] });
    const windows = shellInvocation('dir', 'win32');
    expect(windows.file).toBe('powershell.exe');
    expect(windows.args.at(-1)).toContain('\ndir\nif ($LASTEXITCODE) { exit $LASTEXITCODE }');
  });

  it('stops a process group on POSIX, also once its shell has ended, and nothing that never started', () => {
    const stopped: number[] = [];
    const stop = (pid: number) => stopped.push(pid);
    const fake = (pid: number | undefined, exitCode: number | null) => ({ pid, exitCode }) as ChildProcess;
    killTree(fake(undefined, null), 'linux', stop);
    // What the shell started may live on in its group after it ended.
    killTree(fake(5, 0), 'linux', stop);
    killTree(fake(7, null), 'linux', stop);
    expect(stopped).toEqual([5, 7]);
    expect(() =>
      killTree(fake(9, null), 'darwin', () => {
        throw new Error('ESRCH');
      }),
    ).not.toThrow();
    // By default the group is signalled; a group that does not exist is no error.
    expect(() => killTree(fake(2_000_000_000, null), 'linux')).not.toThrow();
  });

  it('stops a process tree with taskkill on Windows, and lets a taskkill that is not there change nothing', async () => {
    const stopped: number[] = [];
    const fake = (pid: number, exitCode: number | null = null) => ({ pid, exitCode }) as ChildProcess;
    killTree(fake(11), 'win32', (pid) => stopped.push(pid));
    // The id of a process that has ended may be another's by now.
    killTree(fake(12, 0), 'win32', (pid) => stopped.push(pid));
    expect(stopped).toEqual([11]);
    // By default taskkill is asked, for a process that does not exist; where there is no taskkill, nothing happens either.
    expect(() => killTree(fake(2_000_000_000), 'win32')).not.toThrow();
    vi.stubEnv('PATH', dir);
    try {
      expect(() => killWindowsTree(2_000_000_000)).not.toThrow();
      await new Promise((wait) => setTimeout(wait, 200)); // the error of a program that cannot be started comes later
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform === 'win32')('stops a whole process tree on Windows', async () => {
    const child = spawn(node, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true });
    await new Promise((started) => child.once('spawn', started));
    const ended = new Promise((done) => child.once('exit', done));
    killTree(child, 'win32');
    await ended;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('changes nothing where PowerShell cannot be started to look for what a stopped command left', async () => {
    vi.stubEnv('PATH', dir);
    try {
      expect(() => killLeftovers({ pid: 2_000_000_000 } as ChildProcess, Date.now(), 'win32')).not.toThrow();
      await new Promise((wait) => setTimeout(wait, 200)); // the error of a program that cannot be started comes later
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('looks for what a stopped command left on Windows among the children its shell had before it ended', () => {
    const scripts: string[] = [];
    const run = (script: string) => scripts.push(script);
    killLeftovers({ pid: 21 } as ChildProcess, 1_700_000_000_000, 'linux', run);
    killLeftovers({ pid: undefined } as ChildProcess, 1_700_000_000_000, 'win32', run);
    killLeftovers({ pid: 21 } as ChildProcess, 1_700_000_000_000, 'win32', run);
    expect(scripts).toEqual([
      'Get-CimInstance Win32_Process -Filter "ParentProcessId=21" | Where-Object { $_.CreationDate -le [DateTimeOffset]::FromUnixTimeMilliseconds(1700000000000).LocalDateTime } | ForEach-Object { taskkill /pid $_.ProcessId /T /F }',
    ]);
  });

  const direct = (code: string) => ({ direct: { file: node, args: ['-e', code] } });

  /** True while a process of this id runs. */
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** The program, printing its id, that a command leaves behind holding its output. */
  const LEFT_BEHIND = 'console.log(process.pid); setTimeout(() => {}, 20000)';

  /**
   * Stops `command` after `timeoutMs` and once more `abortMs` later, while the first stop still
   * waits for the output: that second stop changes nothing. Returns the id of what was left behind.
   */
  async function stopLeaving(command: string, options: ShellOptions, timeoutMs: number): Promise<number> {
    const stop = new AbortController();
    const started = Date.now();
    const running = runShell(command, dir, timeoutMs, stop.signal, options);
    setTimeout(() => stop.abort(), timeoutMs + STOP_GRACE_MS / 2);
    const result = await running;
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(timeoutMs + STOP_GRACE_MS + 3000);
    const left = Number(result.stdout.trim());
    expect(left).toBeGreaterThan(0);
    onTestFinished(() => {
      if (alive(left)) process.kill(left);
    });
    return left;
  }

  // PowerShell ends before the stop and leaves a program behind that taskkill can no longer reach
  // through it: found as a child of the ended shell, it is ended all the same.
  // The command has 8 s: on a busy computer PowerShell and Node may take some seconds to start, and
  // what is left behind has to have printed its id by then.
  it.runIf(process.platform === 'win32')('ends what a stopped command left behind on Windows once its shell ended, and stops waiting for its output', { timeout: 45_000 }, async () => {
    const left = await stopLeaving(`Start-Process -NoNewWindow '${node}' -ArgumentList '-e','"${LEFT_BEHIND}"'`, {}, 8000);
    await until(() => !alive(left), 'the program left behind to end', 15_000);
  });

  // Left behind in the command's process group, which is ended with it; or in a group of its own,
  // which is beyond reach and only let go of. The command has 3 s: on a busy computer the second
  // Node may take more than a moment to start and print its id.
  it.skipIf(process.platform === 'win32').each([
    ['in its process group', false],
    ['in a group of its own', true],
  ])('stops waiting for the output of a stopped command once its shell ended, with a program left %s', async (_, ownGroup) => {
    const leaving = `require('child_process').spawn(process.execPath, ['-e', '${LEFT_BEHIND}'], { stdio: 'inherit', detached: ${ownGroup} }).unref()`;
    const left = await stopLeaving('', direct(leaving), 3000);
    if (!ownGroup) await until(() => !alive(left), 'the program left behind to end', 10_000);
  });

  it('keeps at most 200 000 characters of output', async () => {
    const result = await runShell('', dir, 30_000, undefined, direct("for (let i = 0; i < 30; i++) process.stdout.write('x'.repeat(10000))"));
    expect(result.output.length).toBeGreaterThanOrEqual(200_000);
    expect(result.output.length).toBeLessThan(300_000);
    expect(result.code).toBe(0);
  });

  it('stops a command that takes too long, and one whose turn is stopped', async () => {
    const slow = await runShell('', dir, 300, undefined, direct('setTimeout(() => {}, 30000)'));
    expect(slow.timedOut).toBe(true);
    const stop = new AbortController();
    const running = runShell('', dir, 30_000, stop.signal, direct("console.log('started'); setTimeout(() => {}, 30000)"));
    setTimeout(() => stop.abort(), 300);
    const stopped = await running;
    expect(stopped.timedOut).toBe(false);
    expect(stopped.code).not.toBe(0);
    // Stopped before it started: it is not started, so it does not get to write anything.
    const marker = join(dir, 'ran.txt');
    let started = false;
    const late = await runShell('', dir, 30_000, AbortSignal.abort(), { ...direct(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`), onStart: () => (started = true) });
    expect(late).toEqual({ code: null, output: '', stdout: '', stderr: '', timedOut: false });
    expect(started).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(marker)).toBe(false);
  });

  it('says when a program cannot be started', async () => {
    const result = await runShell('', dir, 5000, undefined, { direct: { file: 'no-such-program-brain-test', args: [] } });
    expect(result.code).toBeNull();
    expect(result.stderr).toMatch(/^Failed to start: /);
    expect(result.output).toBe(result.stderr);
  });

  it('passes input and environment variables to the command, also one that does not read its input', async () => {
    const echo = await runShell('', dir, 30_000, undefined, { ...direct("process.stdin.on('data', (d) => process.stdout.write(d.toString().toUpperCase() + process.env.EXTRA))"), input: 'abc', env: { EXTRA: '!' } });
    expect(echo.stdout).toBe('ABC!');
    const deaf = await runShell('', dir, 30_000, undefined, { ...direct('process.exit(0)'), input: 'x'.repeat(4 * 1024 * 1024) });
    expect(deaf.code).toBe(0);
  });

  it('lets go of a running command, and not of one that has ended', async () => {
    let handle: { letGo: () => { child: ChildProcess; output: string } | undefined } | undefined;
    const running = runShell('', dir, 30_000, undefined, { ...direct("console.log('ready'); setTimeout(() => {}, 30000)"), onStart: (h) => (handle = h) });
    await new Promise((wait) => setTimeout(wait, 500));
    const taken = handle!.letGo();
    const result = await running;
    expect(result.letGo).toBe(true);
    expect(taken!.child.pid).toBeGreaterThan(0);
    killTree(taken!.child);

    let after: typeof handle;
    await runShell('', dir, 30_000, undefined, { ...direct('0'), onStart: (h) => (after = h) });
    expect(after!.letGo()).toBeUndefined();
  });

  it('wraps the command, e.g. for a sandbox', async () => {
    const result = await runShell('ignored', dir, 30_000, undefined, { wrap: () => ({ file: node, args: ['-e', "process.stdout.write('wrapped')"] }) });
    expect(result.stdout).toBe('wrapped');
  });

  it('takes down what the wrapper set up once the command ended, also one that could not start', async () => {
    const released: string[] = [];
    const wrapped = (file: string, name: string) => () => ({ file, args: ['-e', ''], release: () => released.push(name) });
    expect((await runShell('ignored', dir, 30_000, undefined, { wrap: wrapped(node, 'ran') })).code).toBe(0);
    expect(released).toEqual(['ran']);
    expect((await runShell('ignored', dir, 30_000, undefined, { wrap: wrapped('no-such-program-brain-test', 'failed') })).code).toBeNull();
    // "close" comes after the error of a start that failed; give it its turn.
    await new Promise((done) => setTimeout(done, 50));
    expect(released).toEqual(['ran', 'failed']);
  });
});

describe('commands in the background', () => {
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((wait) => setTimeout(wait, 50));
  };

  it('collects output, reports the end, and forgets nothing it was not asked', async () => {
    const shells = new BackgroundShells();
    const id = shells.adopt(startShell('', dir, { direct: { file: node, args: ['-e', "console.log('one'); setTimeout(() => process.exit(3), 300)"] } }), 'demo', 'before\n');
    expect(shells.running().map((task) => task.id)).toEqual([id]);
    let output = '';
    await until(() => {
      const state = shells.read(id)!;
      output += state.output;
      return state.status !== 'still running';
    });
    expect(output).toBe('before\none\n');
    expect(shells.read(id)).toEqual({ output: '', status: 'exited with code 3' });
    expect(shells.running()).toEqual([]);
    expect(shells.read('bg99')).toBeUndefined();
    expect(shells.stop('bg99')).toBe(false);
  });

  it('drops old output nobody read, and says when a command could not start', async () => {
    const shells = new BackgroundShells();
    const chatty = shells.start('', dir, { direct: { file: node, args: ['-e', "for (let i = 0; i < 25; i++) process.stdout.write('y'.repeat(10000))"] } });
    const broken = shells.start('', dir, { direct: { file: 'no-such-program-brain-test', args: [] } });
    await until(() => shells.running().length === 0);
    const state = shells.read(chatty)!;
    expect(state.output.startsWith('… [older output dropped]\n')).toBe(true);
    expect(state.output.length).toBeLessThan(200_000);
    const failed = shells.read(broken)!;
    expect(failed.status).toBe('exited with code unknown');
    expect(failed.output).toMatch(/^Failed to start: /);
  });

  it('stops commands one by one, all of one session, and those of every session at exit', async () => {
    const first = new BackgroundShells();
    const second = new BackgroundShells();
    const forever = { direct: { file: node, args: ['-e', 'setTimeout(() => {}, 30000)'] } };
    const a = first.start('', dir, forever);
    first.start('', dir, forever);
    second.start('', dir, forever);
    expect(first.stop(a)).toBe(true);
    first.stopAll();
    BackgroundShells.stopEverything();
    await until(() => first.running().length === 0 && second.running().length === 0);
    expect(first.running()).toEqual([]);
    expect(second.running()).toEqual([]);
  });
});

describe('a folder with a subfolder', () => {
  it('is not mistaken for a file', () => {
    mkdirSync(join(dir, 'sub'));
    expect(new Map(snapshotEnvironment(dir)).get('Files in the working directory')).toBe('sub/');
  });
});
