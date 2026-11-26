import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { findIdes, IdeLink, renderDiagnostics, type IdeSelection } from '../src/ide.js';
import { expectIdeError, until, useIdeSandbox } from './support/int-ide-fake-editor.js';

/**
 * brain's real client against the JetBrains plugin (`jetbrains-plugin/`): its bridge runs
 * as a program of its own on a stand-in for the IDE (`brain.jetbrains.e2e.E2eMain`), and
 * `IdeLink` talks to its server as brain talks to PhpStorm. The test plays the user
 * through the program's standard input.
 *
 * Skipped unless that program is built (`cd jetbrains-plugin && gradlew e2eJar`, which
 * `npm run package:jetbrains` does) and Java is there to run it.
 */

const JAR = fileURLToPath(new URL('../jetbrains-plugin/build/e2e/brain-jetbrains-e2e.jar', import.meta.url));
const available = existsSync(JAR) && spawnSync('java', ['-version']).status === 0;

const sandbox = useIdeSandbox();

interface PluginEvent {
  event: string;
  [field: string]: unknown;
}

/** The plugin's bridge in a process of its own, and what it reports. */
class Plugin {
  readonly events: PluginEvent[] = [];

  constructor(private readonly child: ChildProcessByStdio<Writable, Readable, null>) {
    createInterface({ input: child.stdout }).on('line', (line) => this.events.push(JSON.parse(line) as PluginEvent));
  }

  of(kind: string): PluginEvent[] {
    return this.events.filter((event) => event.event === kind);
  }

  /** Sends a command and waits until it is done. */
  async send(command: object): Promise<PluginEvent> {
    const before = this.of('done').length;
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
    await until(() => this.of('done').length > before, `the plugin to do ${JSON.stringify(command)}`);
    return this.of('done').at(-1)!;
  }

  kill(): void {
    if (this.child.exitCode === null) this.child.kill();
  }
}

const running: Plugin[] = [];

afterEach(() => {
  for (const plugin of running.splice(0)) plugin.kill();
});

/** Starts the plugin for the project folder of the test, with the test's folder in place of ~/.brain. */
async function start(): Promise<Plugin> {
  const child = spawn('java', ['-jar', JAR, sandbox.work], { env: { ...process.env, BRAIN_CONFIG_DIR: sandbox.home }, stdio: ['pipe', 'pipe', 'inherit'] });
  const plugin = new Plugin(child);
  running.push(plugin);
  // A Java program takes a moment to start.
  await until(() => plugin.of('ready').length === 1, 'the plugin to start', 20_000);
  return plugin;
}

async function connected(): Promise<{ plugin: Plugin; link: IdeLink }> {
  const plugin = await start();
  const [info] = findIdes(sandbox.work, {});
  return { plugin, link: await sandbox.connect(info!) };
}

describe.skipIf(!available)('brain and the JetBrains plugin', () => {
  it('finds the window by its lock file, also by the port its terminal names, and connects', async () => {
    const plugin = await start();
    const ready = plugin.of('ready')[0]!;
    const found = findIdes(sandbox.work, {});

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ port: ready.port, ideName: 'Fake Storm', workspaceFolders: [sandbox.work], file: ready.lock });
    expect(found[0]!.token).toMatch(/^[0-9a-f]{64}$/);
    expect(findIdes(join(sandbox.home, 'elsewhere'), { BRAIN_IDE_PORT: String(ready.port) }).map((info) => info.port)).toEqual([ready.port]);
    const link = await sandbox.connect(found[0]!);
    expect(await link.selection()).toEqual({ openFiles: [] });
  });

  it('tells the selection as it is, then every change', async () => {
    const { plugin, link } = await connected();
    const file = sandbox.write('src/app.php', 'zero\none\ntwo\nthree\n');
    const other = sandbox.write('src/other.php', '');
    await plugin.send({ do: 'front', file, selection: [1, 1, 3, 2], text: 'ne\ntwo\nth', open: [other, file] });

    expect(await link.selection()).toEqual({ file, text: 'ne\ntwo\nth', startLine: 2, endLine: 4, openFiles: [other, file] });

    const seen: IdeSelection[] = [];
    const stop = link.watchSelection((selection) => seen.push(selection));
    await until(() => seen.length === 1, 'the selection as it is');
    await plugin.send({ do: 'front', file, selection: [0, 0, 2, 0], text: 'zero\none\n', open: [file] });
    await until(() => seen.length === 2, 'the change of the selection');
    stop();

    expect(seen[1]).toEqual({ file, text: 'zero\none\n', startLine: 1, endLine: 2, openFiles: [file] });
  });

  it('tells the problems the IDE found, for all files or one', async () => {
    const { plugin, link } = await connected();
    const file = join(sandbox.work, 'a.php');
    const clean = join(sandbox.work, 'clean.php');
    await plugin.send({
      do: 'problems',
      items: [
        { file, line: 2, column: 4, severity: 'error', message: 'Undefined variable $x', code: 'PhpUndefinedVariableInspection' },
        { file, line: 0, column: 0, severity: 'warning', message: 'Unused import' },
      ],
    });

    const all = await link.diagnostics();
    expect(all).toEqual([
      { file, line: 3, column: 5, severity: 'error', message: 'Undefined variable $x', code: 'PhpUndefinedVariableInspection' },
      { file, line: 1, column: 1, severity: 'warning', message: 'Unused import' },
    ]);
    expect(await link.diagnostics(file)).toEqual(all);
    expect(await link.diagnostics(clean)).toEqual([]);
    expect(renderDiagnostics(all, sandbox.work)).toBe('a.php:3:5 error Undefined variable $x [PhpUndefinedVariableInspection]\na.php:1:1 warning Unused import');
  });

  it('opens a file at a line, and says so when there is none', async () => {
    const { plugin, link } = await connected();
    const file = sandbox.write('index.php', '<?php\n');

    await link.openFile(file, 3);
    await until(() => plugin.of('opened').length === 1, 'the file to be opened');

    expect(plugin.of('opened')[0]).toMatchObject({ file, line: 3 });
    await expectIdeError(link.openFile(join(sandbox.work, 'missing.php')), /The editor refused the request: There is no file .*missing\.php\./);
    await expectIdeError(link.openFile(file, 0), /"line" must be a line number, counted from 1/);
  });

  it('shows a proposed change and reports what the user decided, without writing the file', async () => {
    const { plugin, link } = await connected();
    const file = sandbox.write('a.php', 'old\n');

    const accepted = link.showDiff(file, 'new ü\n', { title: 'brain: a.php' });
    await until(() => plugin.of('diff').length === 1, 'the diff to open');
    expect(plugin.of('diff')[0]).toMatchObject({ file, proposed: 'new ü\n', title: 'brain: a.php', isNew: false });
    await plugin.send({ do: 'decide', outcome: 'accepted' });
    expect(await accepted).toEqual({ outcome: 'accepted', content: 'new ü\n' });

    const rejected = link.showDiff(join(sandbox.work, 'new.php'), 'x\n');
    await until(() => plugin.of('diff').length === 2, 'the second diff to open');
    expect(plugin.of('diff')[1]).toMatchObject({ isNew: true, title: 'new.php (brain)' });
    await plugin.send({ do: 'decide', outcome: 'rejected' });
    expect(await rejected).toEqual({ outcome: 'rejected' });
    expect(existsSync(join(sandbox.work, 'new.php'))).toBe(false);
  });

  it('takes a diff away when brain cancels it or closes the link', async () => {
    const { plugin, link } = await connected();
    const file = sandbox.write('a.php', 'old\n');
    const cancel = new AbortController();

    const cancelled = link.showDiff(file, 'new\n', { signal: cancel.signal });
    await until(() => plugin.of('diff').length === 1, 'the diff to open');
    cancel.abort();
    expect(await cancelled).toEqual({ outcome: 'closed' });
    await until(() => plugin.of('diffClosed').length >= 1, 'the diff to be taken away');
    expect(plugin.of('diffClosed')[0]!.id).toBe(plugin.of('diff')[0]!.id);

    const closing = link.showDiff(file, 'newer\n');
    await until(() => plugin.of('diff').length === 2, 'the second diff to open');
    link.close();
    expect(await closing).toEqual({ outcome: 'closed' });
    await until(() => plugin.of('diffClosed').some((event) => event.id === plugin.of('diff')[1]!.id), 'the second diff to be taken away');
  });

  it('removes its lock file when the window closes, and brain notices that it is gone', async () => {
    const { plugin, link } = await connected();
    const lock = plugin.of('ready')[0]!.lock as string;

    expect((await plugin.send({ do: 'stop' })).lockRemoved).toBe(true);

    expect(existsSync(lock)).toBe(false);
    expect(findIdes(sandbox.work, {})).toEqual([]);
    await expectIdeError(link.selection(), /^The editor does not answer any more: /);
  });
});
