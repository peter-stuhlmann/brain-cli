import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { findIdes, ideLockDir, IdeLink, renderDiagnostics, type IdeDiagnostic, type IdeSelection } from '../src/ide.js';
import { EXTENSION_DIR, expectIdeError, extension, json, raw, Range, sleep, TabInputTextDiff, textEditor, until, Uri, useIdeSandbox, type Tab } from './support/int-ide-fake-editor.js';

/**
 * The link to the editor end to end: the real extension (`vscode-extension/src/`)
 * runs against a stand-in for VS Code, and `IdeLink` talks to its server as brain does.
 */

const sandbox = useIdeSandbox();
const { start, connect, write, readLock, writeLock, stub } = sandbox;
let home: string;
let work: string;

beforeEach(() => {
  ({ home, work } = sandbox);
});

/** The id of a process that has ended. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

// ------------------------------------------------------------------ tests

describe('the lock file of the extension', () => {
  it('is written on activation with port, pid, token, editor name and folders', async () => {
    const { bridge, info } = await start();

    expect(ideLockDir()).toBe(join(home, 'ide'));
    expect(bridge.lockFile).toBe(join(home, 'ide', `${bridge.port}.json`));
    expect(JSON.parse(readFileSync(bridge.lockFile!, 'utf8'))).toEqual({ port: bridge.port, pid: process.pid, token: bridge.token, ideName: 'Fake Code', workspaceFolders: [work] });
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    expect(info.port).toBeGreaterThan(0);
    if (process.platform !== 'win32') expect(statSync(bridge.lockFile!).mode & 0o777).toBe(0o600);
  });

  it('gets a new token for every window', async () => {
    const first = await start();
    const second = await start();

    expect(second.info.token).not.toBe(first.info.token);
    expect(second.info.port).not.toBe(first.info.port);
    expect(readdirSync(ideLockDir()).sort()).toEqual([`${first.info.port}.json`, `${second.info.port}.json`].sort());
  });

  it('is rewritten when the workspace folders change', async () => {
    const { fake, bridge } = await start();
    const other = join(work, 'other');

    fake.api.workspace.workspaceFolders = [...(fake.api.workspace.workspaceFolders ?? []), { uri: Uri.file(other), name: 'other', index: 1 }];
    fake.foldersChanged.fire({});

    expect(readLock(bridge.lockFile!).workspaceFolders).toEqual([work, other]);
  });

  it('is removed on deactivation, and the server stops', async () => {
    const { fake, bridge, info } = await start();

    await bridge.deactivate();

    expect(existsSync(info.file)).toBe(false);
    expect(fake.commands.size).toBe(0);
    expect(fake.selectionChanged.listening).toBe(0);
    await expectIdeError(IdeLink.connect(info), /does not answer any more: nothing listens on port \d+\. Was Fake Code closed\?/);
  });
});

describe('who the server answers', () => {
  it('refuses a request without a token or with a wrong one (401)', async () => {
    const { info } = await start();

    const none = await raw(info.port, { path: '/status' });
    const wrong = await raw(info.port, { path: '/status', token: 'a'.repeat(64) });
    const almost = await raw(info.port, { path: '/status', token: info.token.slice(0, -1) });
    const right = await raw(info.port, { path: '/status', token: info.token });

    expect([none.status, wrong.status, almost.status, right.status]).toEqual([401, 401, 401, 200]);
    expect(JSON.parse(none.body)).toEqual({ error: 'The token is missing or wrong.' });
    expect(none.body).not.toContain(info.token);
    expect(JSON.parse(right.body)).toEqual({ protocol: 1, ideName: 'Fake Code', pid: process.pid, workspaceFolders: [work] });
  });

  it('refuses a request that is addressed to another host name (403)', async () => {
    const { info } = await start();
    const ask = (host: string) => raw(info.port, { path: '/status', token: info.token, host });

    expect((await ask(`evil.example:${info.port}`)).status).toBe(403);
    expect((await ask('127.0.0.1')).status).toBe(403);
    expect((await ask(`127.0.0.1:${info.port + 1}`)).status).toBe(403);
    expect((await ask(`localhost:${info.port}`)).status).toBe(200);
    expect((await ask(`127.0.0.1:${info.port}`)).status).toBe(200);
    // The host is checked before the token: a page that got in by a name of its own learns nothing.
    expect((await raw(info.port, { path: '/status', host: 'evil.example' })).status).toBe(403);
  });

  it('answers 404 for what it does not know, 400 for broken JSON and 413 for more than 5 MB', async () => {
    const { info } = await start();
    const token = info.token;

    expect((await raw(info.port, { path: '/nothing', token })).status).toBe(404);
    expect((await raw(info.port, { path: '/selection', method: 'DELETE', token })).status).toBe(404);
    const broken = await raw(info.port, { path: '/open', token, body: '{"file":' });
    expect(broken.status).toBe(400);
    expect(JSON.parse(broken.body).error).toMatch(/not valid JSON/);
    expect((await raw(info.port, { path: '/open', token, body: '[1]' })).status).toBe(400);
    const large = await raw(info.port, { path: '/open', token, body: JSON.stringify({ file: 'x'.repeat(5 * 1024 * 1024) }) });
    expect(large.status).toBe(413);
    expect(JSON.parse(large.body)).toEqual({ error: 'The request is larger than 5 MB.' });
  });
});

describe('selection', () => {
  it('tells the file in front, the selected text with lines counted from 1, and the open files', async () => {
    const { fake, info } = await start();
    const file = write('src/app.ts', 'zero\none\ntwo\nthree\nfour\n');
    const other = write('src/other.ts', '');
    fake.openTab(other);
    fake.openTab(file);
    fake.front(textEditor(Uri.file(file), 'zero\none\ntwo\nthree\nfour\n', new Range(1, 1, 3, 2)));
    const link = await connect(info);

    expect(await link.selection()).toEqual({ file, text: 'ne\ntwo\nth', startLine: 2, endLine: 4, openFiles: [other, file] });
  });

  it('leaves text and lines out when nothing is selected, and the file when none is in front', async () => {
    const { fake, info } = await start();
    const file = write('a.ts', 'one\ntwo\n');
    const link = await connect(info);

    expect(await link.selection()).toEqual({ openFiles: [] });

    fake.front(textEditor(Uri.file(file), 'one\ntwo\n', new Range(1, 2, 1, 2)));
    expect(await link.selection()).toEqual({ file, openFiles: [file] });

    // The settings, an output panel or a diff of brain are not files the user is working on.
    fake.front(textEditor(Uri.other('output', 'tasks'), 'log', new Range(0, 0, 0, 3)));
    expect(await link.selection()).toEqual({ openFiles: [] });
  });

  it('does not count a line that the selection only touches at its start', async () => {
    const { fake, info } = await start();
    const file = write('a.ts', 'one\ntwo\nthree\n');
    const editor = textEditor(Uri.file(file), 'one\ntwo\nthree\n', new Range(0, 0, 2, 0));
    fake.front(editor);
    const link = await connect(info);

    expect(await link.selection()).toMatchObject({ text: 'one\ntwo\n', startLine: 1, endLine: 2 });

    fake.select(new Range(1, 1, 1, 3));
    expect(await link.selection()).toMatchObject({ text: 'wo', startLine: 2, endLine: 2 });
  });
});

describe('diagnostics', () => {
  const problem = (severity: number, line: number, character: number, message: string, more: object = {}) => ({ severity, range: new Range(line, character, line, character + 3), message, ...more });

  it('maps severity, positions counted from 1, source and code, for all files on disk', async () => {
    const { fake, info } = await start();
    const first = join(work, 'a.ts');
    const second = join(work, 'b.ts');
    fake.problems = [
      [Uri.file(first), [problem(0, 2, 4, 'Type mismatch', { source: 'ts', code: 2322 }), problem(1, 0, 0, 'Unused', { source: 'eslint', code: { value: 'no-unused-vars', target: 'https://example.invalid' } })]],
      [Uri.file(second), [problem(2, 9, 1, 'Note'), problem(3, 10, 0, 'Could be shorter', { source: 'ts' })]],
      [Uri.other('untitled', 'Untitled-1'), [problem(0, 0, 0, 'Not a file')]],
    ];
    const link = await connect(info);

    expect(await link.diagnostics()).toEqual([
      { file: first, line: 3, column: 5, severity: 'error', message: 'Type mismatch', source: 'ts', code: '2322' },
      { file: first, line: 1, column: 1, severity: 'warning', message: 'Unused', source: 'eslint', code: 'no-unused-vars' },
      { file: second, line: 10, column: 2, severity: 'info', message: 'Note' },
      { file: second, line: 11, column: 1, severity: 'hint', message: 'Could be shorter', source: 'ts' },
    ] satisfies IdeDiagnostic[]);
  });

  it('tells the problems of one file, and none for a file without any', async () => {
    const { fake, info } = await start();
    const first = join(work, 'a b.ts');
    const second = join(work, 'b.ts');
    fake.problems = [
      [Uri.file(first), [problem(0, 0, 0, 'In the first')]],
      [Uri.file(second), [problem(1, 4, 2, 'In the second')]],
    ];
    const link = await connect(info);

    expect(await link.diagnostics(first)).toEqual([{ file: first, line: 1, column: 1, severity: 'error', message: 'In the first' }]);
    expect(await link.diagnostics(second)).toEqual([{ file: second, line: 5, column: 3, severity: 'warning', message: 'In the second' }]);
    expect(await link.diagnostics(join(work, 'clean.ts'))).toEqual([]);
  });
});

describe('opening a file', () => {
  it('brings the file to the front, at a line when one is given', async () => {
    const { fake, info } = await start();
    const file = write('src/app.ts', 'one\ntwo\nthree\n');
    const link = await connect(info);

    await link.openFile(file);
    await link.openFile(file, 3);

    expect(fake.shown.map((entry) => entry.file)).toEqual([file, file]);
    expect(fake.shown[0]!.options.selection).toBeUndefined();
    expect(fake.shown[1]!.options.selection).toEqual(new Range(2, 0, 2, 0));
  });

  it('says so when the file does not exist or the line is none', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    await expectIdeError(link.openFile(join(work, 'missing.ts')), /The editor refused the request: There is no file .*missing\.ts\./);
    await expectIdeError(link.openFile(write('a.ts', ''), 0), /"line" must be a line number, counted from 1/);
    expect(fake.shown).toEqual([]);
  });
});

describe('a diff', () => {
  it('shows the file on disk against the proposed content, and reports an accepted change without writing it', async () => {
    const { fake, info } = await start();
    const file = write('src/app.ts', 'old\n');
    const link = await connect(info);

    const decision = link.showDiff(file, 'new\n', { title: 'Edit app.ts' });
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    const tab = fake.diffTabs[0]!;
    const input = tab.input as TabInputTextDiff;

    expect(tab.label).toBe('Edit app.ts');
    expect(input.original.toString()).toBe(Uri.file(file).toString());
    expect(input.modified.scheme).toBe('brain-diff');
    expect(input.modified.fsPath).toBe(file);
    expect([tab.left, tab.right]).toEqual(['old\n', 'new\n']);
    expect(tab.options).toEqual({ preview: false });
    expect(fake.context['brain.diffActive']).toBe(true);

    // The button in the title of the diff hands the command the address of the document.
    await fake.run('brain.acceptDiff', input.modified);

    // The right side comes from a content provider and cannot be edited: what was proposed is what is accepted.
    expect(await decision).toEqual({ outcome: 'accepted', content: 'new\n' });
    expect(fake.diffTabs).toEqual([]);
    expect(fake.context['brain.diffActive']).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('old\n');
  });

  it('reports a rejected change, decided by the command for the diff in front', async () => {
    const { fake, info } = await start();
    const file = write('a.ts', 'old\n');
    const link = await connect(info);

    const decision = link.showDiff(file, 'new\n');
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    expect(fake.diffTabs[0]!.label).toBe('a.ts (brain)');
    await fake.run('brain.rejectDiff');

    expect(await decision).toEqual({ outcome: 'rejected' });
    expect(fake.diffTabs).toEqual([]);
    expect(fake.context['brain.diffActive']).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('old\n');
  });

  it('counts as closed when the user closes the tab', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    const decision = link.showDiff(write('a.ts', 'old\n'), 'new\n');
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    fake.closeTabs(fake.diffTabs);

    expect(await decision).toEqual({ outcome: 'closed' });
    expect(fake.context['brain.diffActive']).toBe(false);
  });

  it('shows a new file against an empty left side', async () => {
    const { fake, info } = await start();
    const file = join(work, 'new', 'file.ts');
    const link = await connect(info);

    const decision = link.showDiff(file, 'export {};\n');
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    const tab = fake.diffTabs[0]!;
    const input = tab.input as TabInputTextDiff;

    expect(input.original.scheme).toBe('brain-diff');
    expect(input.original.toString()).not.toBe(input.modified.toString());
    expect([tab.left, tab.right]).toEqual(['', 'export {};\n']);

    await fake.run('brain.acceptDiff');
    expect(await decision).toEqual({ outcome: 'accepted', content: 'export {};\n' });
    expect(existsSync(file)).toBe(false);
  });

  it('is closed in the editor when brain cancels by signal', async () => {
    const { fake, info } = await start();
    const link = await connect(info);
    const cancel = new AbortController();

    const decision = link.showDiff(write('a.ts', 'old\n'), 'new\n', { signal: cancel.signal });
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    cancel.abort();

    expect(await decision).toEqual({ outcome: 'closed' });
    await until(() => fake.diffTabs.length === 0, 'the diff to close');
    expect(fake.context['brain.diffActive']).toBe(false);
    // The link is still good for the next question.
    expect(await link.selection()).toEqual({ openFiles: [] });
  });

  it('is not opened at all when the signal has fired already', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    expect(await link.showDiff(write('a.ts', 'old\n'), 'new\n', { signal: AbortSignal.abort() })).toEqual({ outcome: 'closed' });
    expect(fake.diffRequests).toBe(0);
  });

  it('is closed again when brain cancels while the editor is still opening it', async () => {
    const { fake, info } = await start();
    let open = (): void => undefined;
    fake.diffGate = new Promise<void>((done) => (open = done));
    const link = await connect(info);
    const cancel = new AbortController();

    const decision = link.showDiff(write('a.ts', 'old\n'), 'new\n', { signal: cancel.signal });
    await until(() => fake.diffRequests === 1, 'the editor to be asked for the diff');
    expect(fake.context['brain.diffActive']).toBe(true);
    cancel.abort();
    expect(await decision).toEqual({ outcome: 'closed' });
    await until(() => fake.context['brain.diffActive'] === false, 'the extension to notice that brain has gone');
    expect(fake.diffsOpened).toBe(0);

    // The tab comes up after brain has gone, and is taken away again.
    open();
    await until(() => fake.diffsOpened === 1, 'the diff to open after all');
    await until(() => fake.diffTabs.length === 0, 'the late diff to close');
  });

  it('is closed in the editor when the link is closed', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    const decision = link.showDiff(write('a.ts', 'old\n'), 'new\n');
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    link.close();

    expect(await decision).toEqual({ outcome: 'closed' });
    await until(() => fake.diffTabs.length === 0, 'the diff to close');
  });

  it('is closed in the editor when the connection of brain breaks, without a word from brain', async () => {
    const { fake, info } = await start();
    const headers = { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' };
    const request = httpRequest({ host: '127.0.0.1', port: info.port, method: 'POST', path: '/diff', headers });
    request.on('error', () => undefined);
    // No id either: the extension gives the diff one itself.
    request.end(JSON.stringify({ file: write('a.ts', 'old\n'), proposed: 'new\n' }));
    await until(() => fake.diffTabs.length === 1, 'the diff to open');

    request.destroy();

    await until(() => fake.diffTabs.length === 0, 'the diff to close');
    expect(fake.context['brain.diffActive']).toBe(false);
  });

  it('counts as closed when the extension is switched off', async () => {
    const { fake, bridge, info } = await start();
    const link = await connect(info);

    const decision = link.showDiff(write('a.ts', 'old\n'), 'new\n');
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    await bridge.deactivate();

    expect(await decision).toEqual({ outcome: 'closed' });
    expect(fake.diffTabs).toEqual([]);
  });

  it('can be taken back by its id, and keeps the waiting request alive with blanks', async () => {
    const { fake, info } = await start();
    const file = write('a.ts', 'old\n');
    const token = info.token;

    let blanks = 0;
    const waiting = raw(info.port, { path: '/diff', token, body: JSON.stringify({ id: 'first', file, proposed: 'new\n' }) }, (chunk) => (blanks += chunk.trim() ? 0 : chunk.length));
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    const twice = await raw(info.port, { path: '/diff', token, body: JSON.stringify({ id: 'first', file, proposed: 'other\n' }) });
    await until(() => blanks >= 3, 'three signs of life');
    const closed = await raw(info.port, { path: '/diff/close', token, body: JSON.stringify({ id: 'first' }) });
    const again = await raw(info.port, { path: '/diff/close', token, body: JSON.stringify({ id: 'first' }) });
    const answer = await waiting;

    expect(twice.status).toBe(409);
    expect(JSON.parse(closed.body)).toEqual({ closed: true });
    expect(JSON.parse(again.body)).toEqual({ closed: false });
    expect(answer.status).toBe(200);
    // A sign of life every 20 ms in this test: several blanks before the one JSON object.
    expect(answer.body).toMatch(/^ {3,}\{/);
    expect(JSON.parse(answer.body)).toEqual({ id: 'first', outcome: 'closed' });
    expect(fake.diffTabs).toEqual([]);
  });

  it('refuses a diff without content, with a relative path or with an id that is no plain name', async () => {
    const { fake, info } = await start();
    const file = write('a.ts', 'old\n');
    const ask = (body: object) => raw(info.port, { path: '/diff', token: info.token, body: JSON.stringify(body) });

    expect((await ask({ file })).status).toBe(400);
    expect((await ask({ file: 'a.ts', proposed: 'new' })).status).toBe(400);
    expect((await ask({ id: '../x', file, proposed: 'new' })).status).toBe(400);
    expect(fake.diffRequests).toBe(0);
    expect(fake.context['brain.diffActive']).toBe(false);
  });

  it('decides the diff the command is called on when there are several, and none when it is unclear which', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    const first = link.showDiff(write('a.ts', 'old a\n'), 'new a\n');
    await until(() => fake.diffTabs.length === 1, 'the first diff to open');
    const second = link.showDiff(write('b.ts', 'old b\n'), 'new b\n');
    await until(() => fake.diffTabs.length === 2, 'the second diff to open');
    const [tabA] = fake.diffTabs;

    // Another editor is in front: accepting from the palette would be a guess.
    fake.group.activeTab = fake.openTab(join(work, 'c.ts'));
    await fake.run('brain.acceptDiff');
    expect(fake.messages).toEqual(['brain is showing more than one diff: bring the one you mean to the front first.']);
    expect(fake.diffTabs).toHaveLength(2);

    await fake.run('brain.rejectDiff', (tabA!.input as TabInputTextDiff).modified);
    expect(await first).toEqual({ outcome: 'rejected' });
    expect(fake.context['brain.diffActive']).toBe(true);

    // One is left, so it is clear which one is meant.
    await fake.run('brain.acceptDiff');
    expect(await second).toEqual({ outcome: 'accepted', content: 'new b\n' });
    expect(fake.context['brain.diffActive']).toBe(false);

    await fake.run('brain.acceptDiff');
    expect(fake.messages.at(-1)).toBe('brain is not showing a diff at the moment.');
  });

  it('stays open while a second tab still shows it', async () => {
    const { fake, info } = await start();
    const link = await connect(info);
    let settled = false;

    const decision = link.showDiff(write('a.ts', 'old\n'), 'new\n').finally(() => (settled = true));
    await until(() => fake.diffTabs.length === 1, 'the diff to open');
    const copy: Tab = { ...fake.diffTabs[0]! };
    fake.group.tabs.push(copy);

    // The extension decides at once when a tab closes; the key it sets says whether a diff still waits.
    fake.closeTabs([copy]);
    expect(fake.context['brain.diffActive']).toBe(true);
    expect(await link.selection()).toEqual({ openFiles: [] });
    expect(settled).toBe(false);

    fake.closeTabs(fake.diffTabs);
    expect(await decision).toEqual({ outcome: 'closed' });
  });

  it('says so when the editor cannot show it', async () => {
    const { fake, info } = await start();
    fake.diffFailure = 'no editor group';
    const link = await connect(info);

    await expectIdeError(link.showDiff(write('a.ts', 'old\n'), 'new\n'), /The editor ran into a problem: The diff could not be shown: no editor group/);
    expect(fake.context['brain.diffActive']).toBe(false);
  });

  it('says so when the proposed content is larger than 5 MB', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    await expectIdeError(link.showDiff(write('a.ts', 'old\n'), 'x'.repeat(5 * 1024 * 1024 + 1)), /The editor refused the request: The request is larger than 5 MB\./);
    expect(fake.diffRequests).toBe(0);
  });
});

describe('watching the selection', () => {
  it('tells the selection as it is, then every change, and stops when asked to', async () => {
    const { fake, bridge, info } = await start();
    const file = write('app.ts', 'zero\none\ntwo\nthree\n');
    fake.front(textEditor(Uri.file(file), 'zero\none\ntwo\nthree\n'));
    const link = await connect(info);
    const seen: IdeSelection[] = [];

    const stop = link.watchSelection((selection) => seen.push(selection));
    await until(() => seen.length === 1, 'the selection as it is');
    expect(seen[0]).toEqual({ file, openFiles: [file] });

    fake.select(new Range(1, 0, 3, 0));
    await until(() => seen.length === 2, 'the change of the selection');
    expect(seen[1]).toEqual({ file, text: 'one\ntwo\n', startLine: 2, endLine: 3, openFiles: [file] });

    const other = write('other.ts', '');
    fake.front(textEditor(Uri.file(other), ''));
    await until(() => seen.length === 3, 'the change of the file in front');
    expect(seen[2]).toEqual({ file: other, openFiles: [other] });

    await until(() => bridge.waiters.size === 1, 'the next question to be held');
    stop();
    // The question that was held is given up, and no new one comes.
    await until(() => bridge.waiters.size === 0, 'the held question to be given up');
    const revision = bridge.revision;
    fake.front(textEditor(Uri.file(file), 'zero\n', new Range(0, 0, 0, 4)));
    await until(() => bridge.revision === revision + 1, 'the extension to see the change');
    // Nothing is to happen: a short grace for a question that should not come.
    await sleep(50);
    expect(seen).toHaveLength(3);
    expect(bridge.waiters.size).toBe(0);
  });

  it('is not told about a cursor that moves without selecting anything', async () => {
    const { fake, bridge, info } = await start();
    const file = write('app.ts', 'zero\none\n');
    fake.front(textEditor(Uri.file(file), 'zero\none\n'));
    const link = await connect(info);
    const seen: IdeSelection[] = [];
    link.watchSelection((selection) => seen.push(selection));
    await until(() => seen.length === 1, 'the selection as it is');
    const revision = bridge.revision;
    await until(() => bridge.waiters.size === 1, 'the next question to be held');

    fake.select(new Range(1, 2, 1, 2));
    fake.select(new Range(0, 1, 0, 1));
    // The extension looks once the cursor has settled, and finds nothing new: the held question stays held.
    await until(() => bridge.settleTimer === undefined, 'the extension to look at the selection');

    expect(bridge.revision).toBe(revision);
    expect(bridge.waiters.size).toBe(1);
    expect(seen).toHaveLength(1);
  });

  it('stops when the link is closed, and goes on when a listener fails', async () => {
    const { fake, bridge, info } = await start();
    const file = write('app.ts', 'zero\none\n');
    fake.front(textEditor(Uri.file(file), 'zero\none\n'));
    const link = await connect(info);
    let calls = 0;
    link.watchSelection(() => {
      calls += 1;
      throw new Error('the footer could not be drawn');
    });
    await until(() => calls === 1, 'the selection as it is');

    fake.select(new Range(0, 0, 0, 2));
    await until(() => calls === 2, 'the change after the failure');

    await until(() => bridge.waiters.size === 1, 'the next question to be held');
    link.close();
    await until(() => bridge.waiters.size === 0, 'the held question to be given up');
    fake.select(new Range(0, 0, 1, 2));
    // Nothing is to happen: a short grace for a question that should not come.
    await sleep(50);
    expect(calls).toBe(2);
    expect(bridge.waiters.size).toBe(0);
  });

  it('holds a question until the selection changes or the time is up', async () => {
    const { fake, bridge, info } = await start();
    const file = write('app.ts', 'zero\none\n');
    fake.front(textEditor(Uri.file(file), 'zero\none\n'));
    const ask = async (query: string) => JSON.parse((await raw(info.port, { path: `/selection/wait${query}`, token: info.token })).body);

    // Without `since` the client knows nothing yet: answered at once.
    const first = await ask('');
    expect(first).toEqual({ selection: { file, openFiles: [file] }, revision: first.revision, changed: true });

    const began = Date.now();
    const unchanged = await ask(`?since=${first.revision}&timeout=120`);
    expect(unchanged).toEqual({ ...first, changed: false });
    expect(Date.now() - began).toBeGreaterThanOrEqual(100);

    const held = ask(`?since=${first.revision}&timeout=5000`);
    await until(() => bridge.waiters.size === 1, 'the question to be held');
    fake.select(new Range(0, 0, 0, 4));
    expect(await held).toEqual({ selection: { file, text: 'zero', startLine: 1, endLine: 1, openFiles: [file] }, revision: first.revision + 1, changed: true });

    // A client that is behind is answered at once.
    expect((await ask(`?since=${first.revision}&timeout=5000`)).revision).toBe(first.revision + 1);
    // Asking without waiting tells the same, and which revision it is.
    const now = JSON.parse((await raw(info.port, { path: '/selection', token: info.token })).body);
    expect(now).toEqual({ selection: { file, text: 'zero', startLine: 1, endLine: 1, openFiles: [file] }, revision: first.revision + 1 });
  });

  it('asks again quietly when the editor does not answer for a while', async () => {
    const asked: string[] = [];
    const info = await stub((request, response) => {
      const url = request.url ?? '';
      if (url === '/status') return void json(response, { protocol: 1 });
      asked.push(url);
      if (asked.length === 1) return void request.socket.destroy();
      if (asked.length === 2) return void json(response, { selection: { file: '/project/app.ts', openFiles: ['/project/app.ts'] }, revision: 7, changed: true });
      // every further question is held
    });
    const link = await connect(info);
    const seen: IdeSelection[] = [];

    link.watchSelection((selection) => seen.push(selection));
    await until(() => asked.length === 3, 'the question after the answer');

    expect(seen).toEqual([{ file: '/project/app.ts', openFiles: ['/project/app.ts'] }]);
    expect(asked[0]).toBe('/selection/wait?timeout=25000');
    expect(asked[1]).toBe('/selection/wait?timeout=25000');
    expect(asked[2]).toBe('/selection/wait?timeout=25000&since=7');
  });
});

describe('findIdes', () => {
  it('finds the editors that have the working directory in a folder of theirs, or a folder of theirs in it', async () => {
    const cwd = join(work, 'packages', 'app');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    const around = writeLock(4001, [join(work, 'elsewhere'), work]);
    const within = writeLock(4002, [join(cwd, 'src')]);
    const same = writeLock(4003, [cwd]);
    writeLock(4004, [join(work, 'packages', 'application')]);
    writeLock(4005, []);

    const found = findIdes(cwd, {});

    expect(found.map((info) => info.port)).toEqual([4003, 4001, 4002]);
    expect(found[0]).toEqual({ port: 4003, pid: process.pid, token: 'token-4003', ideName: 'Editor 4003', workspaceFolders: [cwd], file: same });
    expect(found.map((info) => info.file)).toEqual([same, around, within]);
  });

  it('lists the deepest folder around the working directory first, and the nearest one inside it', async () => {
    const deep = join(work, 'a', 'b', 'c');
    mkdirSync(deep, { recursive: true });
    writeLock(4001, [work]);
    writeLock(4002, [join(work, 'a', 'b')]);
    writeLock(4003, [join(work, 'a')]);

    expect(findIdes(deep, {}).map((info) => info.port)).toEqual([4002, 4003, 4001]);
    expect(findIdes(work, {}).map((info) => info.port)).toEqual([4001, 4003, 4002]);
    // Two windows on the same folder are listed by port.
    writeLock(3999, [join(work, 'a', 'b')]);
    expect(findIdes(deep, {}).map((info) => info.port)).toEqual([3999, 4002, 4003, 4001]);
  });

  it('puts the editor named by BRAIN_IDE_PORT first, whatever its folders are', async () => {
    writeLock(4001, [work]);
    writeLock(4002, [join(tmpdir(), 'somewhere-else')]);
    writeLock(4003, [work]);

    expect(findIdes(work, { BRAIN_IDE_PORT: '4003' }).map((info) => info.port)).toEqual([4003, 4001]);
    expect(findIdes(work, { BRAIN_IDE_PORT: '4002' }).map((info) => info.port)).toEqual([4002, 4001, 4003]);
    expect(findIdes(work, { BRAIN_IDE_PORT: '9' }).map((info) => info.port)).toEqual([4001, 4003]);
    expect(findIdes(work, { BRAIN_IDE_PORT: 'nonsense' }).map((info) => info.port)).toEqual([4001, 4003]);
  });

  it('removes the lock files of editors that are gone', async () => {
    const gone = writeLock(4001, [work], deadPid());
    const goneElsewhere = writeLock(4002, [join(tmpdir(), 'somewhere-else')], deadPid());
    const alive = writeLock(4003, [work]);

    expect(findIdes(work, { BRAIN_IDE_PORT: '4001' }).map((info) => info.file)).toEqual([alive]);
    expect([existsSync(gone), existsSync(goneElsewhere), existsSync(alive)]).toEqual([false, false, true]);
  });

  it('leaves alone what is not a lock file, and finds nothing where there is no folder', async () => {
    expect(findIdes(work, {})).toEqual([]);

    mkdirSync(ideLockDir(), { recursive: true });
    const broken = join(ideLockDir(), '4001.json');
    const incomplete = join(ideLockDir(), '4002.json');
    const other = join(ideLockDir(), 'notes.txt');
    writeFileSync(broken, '{"port": 40');
    writeFileSync(incomplete, JSON.stringify({ port: 4002, pid: process.pid, workspaceFolders: [work] }));
    writeFileSync(other, 'not json');

    expect(findIdes(work, {})).toEqual([]);
    expect([existsSync(broken), existsSync(incomplete), existsSync(other)]).toEqual([true, true, true]);
  });

  it.runIf(process.platform === 'win32')('compares folders without regard to case on Windows', async () => {
    writeLock(4001, [work.toUpperCase()]);

    expect(findIdes(work.toLowerCase(), {}).map((info) => info.port)).toEqual([4001]);
  });

  it('finds a window of the real extension, and brain can connect to it', async () => {
    const inside = join(work, 'src');
    mkdirSync(inside);
    const { bridge, info } = await start();
    writeLock(4001, [inside]);

    const found = findIdes(inside, { BRAIN_IDE_PORT: String(bridge.port) });

    expect(found.map((entry) => entry.port)).toEqual([bridge.port, 4001]);
    expect(found[0]).toEqual(info);
    const link = await connect(found[0]!);
    expect(link.info).toBe(found[0]);
    expect(await link.selection()).toEqual({ openFiles: [] });
  });
});

describe('renderDiagnostics', () => {
  const at = (file: string, line: number, column: number, severity: IdeDiagnostic['severity'], message: string, more: Partial<IdeDiagnostic> = {}): IdeDiagnostic => ({ file, line, column, severity, message, ...more });

  it('groups by file, with files that have errors and the errors of a file first', () => {
    const cwd = join(work, 'project');
    const text = renderDiagnostics(
      [
        at(join(cwd, 'src', 'b.ts'), 9, 1, 'warning', 'Unused variable', { source: 'eslint', code: 'no-unused-vars' }),
        at(join(cwd, 'src', 'a.ts'), 20, 3, 'hint', 'Could be const'),
        at(join(cwd, 'src', 'z.ts'), 7, 2, 'warning', 'Late warning', { source: 'ts' }),
        at(join(cwd, 'src', 'z.ts'), 5, 1, 'error', 'Second error', { code: '1005' }),
        at(join(cwd, 'src', 'z.ts'), 3, 9, 'error', 'First error', { source: 'ts', code: '2322' }),
        at(join(cwd, 'src', 'z.ts'), 3, 4, 'error', 'Same line, earlier column'),
        at(join(cwd, 'src', 'a.ts'), 2, 1, 'info', 'For your information'),
      ],
      cwd,
    );

    expect(text.split('\n')).toEqual([
      'src/z.ts:3:4 error Same line, earlier column',
      'src/z.ts:3:9 error First error [ts(2322)]',
      'src/z.ts:5:1 error Second error [1005]',
      'src/z.ts:7:2 warning Late warning [ts]',
      'src/b.ts:9:1 warning Unused variable [eslint(no-unused-vars)]',
      'src/a.ts:2:1 info For your information',
      'src/a.ts:20:3 hint Could be const',
    ]);
  });

  it('names files outside the working directory in full, and sets in the further lines of a message', () => {
    const cwd = join(work, 'project');
    const outside = join(work, 'other', 'lib.ts');

    expect(renderDiagnostics([at(outside, 1, 1, 'error', 'Type A is not assignable to type B.\n  Property x is missing.\r\n', { source: 'ts' })], cwd)).toBe(
      `${outside}:1:1 error Type A is not assignable to type B.\n      Property x is missing. [ts]`,
    );
  });

  it('is empty when there are none, and leaves its input as it was', () => {
    const list = [at(join(work, 'b.ts'), 1, 1, 'hint', 'later'), at(join(work, 'b.ts'), 1, 1, 'error', 'sooner')];

    expect(renderDiagnostics([], work)).toBe('');
    expect(renderDiagnostics(list, work)).toBe('b.ts:1:1 error sooner\nb.ts:1:1 hint later');
    expect(list.map((item) => item.message)).toEqual(['later', 'sooner']);
  });
});

describe('failures are IdeErrors a user can read', () => {
  it('when nothing listens where the lock file says', async () => {
    const info = await stub(() => undefined);
    await sandbox.stopStub(info);

    await expectIdeError(IdeLink.connect(info), /^The editor does not answer any more: nothing listens on port \d+\. Was Stub Code closed\?$/);
  });

  it('when the editor does not accept the token', async () => {
    const { info } = await start();

    await expectIdeError(IdeLink.connect({ ...info, token: 'f'.repeat(64) }), /^The editor does not accept the token from .*\.json\. It may have been restarted: connect again\.$/);
  });

  it('when the editor does not answer in time', async () => {
    const info = await stub(() => undefined);

    await expectIdeError(IdeLink.connect(info, 100), /^The editor does not answer any more: no answer within 0\.1 seconds\.$/);
  });

  it('when what answers is not the brain extension, or another version of it', async () => {
    const page = await stub((_request, response) => void response.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>hello</html>'));
    const list = await stub((_request, response) => void json(response, [1, 2]));
    const newer = await stub((_request, response) => void json(response, { protocol: 2 }));
    const failing = await stub((_request, response) => void response.writeHead(503).end('busy'));

    await expectIdeError(IdeLink.connect(page), /gave an answer that cannot be understood/);
    await expectIdeError(IdeLink.connect(list), /gave an answer that cannot be understood/);
    await expectIdeError(IdeLink.connect(newer), /The brain extension in Stub Code speaks version 2 of the protocol and this brain version 1/);
    await expectIdeError(IdeLink.connect(failing), /^The editor ran into a problem: status 503$/);
  });

  it('when a path is not a full one', async () => {
    const { fake, info } = await start();
    const link = await connect(info);

    await expectIdeError(link.openFile('src/app.ts'), /needs the full path of a file, and "src\/app\.ts" is a relative one/);
    await expectIdeError(link.diagnostics('src/app.ts'), /needs the full path/);
    await expectIdeError(link.showDiff('src/app.ts', 'new'), /needs the full path/);
    expect(fake.diffRequests).toBe(0);
  });

  it('when the link was closed', async () => {
    const { info } = await start();
    const link = await connect(info);
    const file = write('a.ts', '');

    link.close();
    link.close();

    await expectIdeError(link.selection(), /^The connection to the editor is closed\.$/);
    await expectIdeError(link.diagnostics(), /connection to the editor is closed/);
    await expectIdeError(link.openFile(file), /connection to the editor is closed/);
    await expectIdeError(link.showDiff(file, 'new'), /connection to the editor is closed/);
    expect(link.watchSelection(() => undefined)).toBeTypeOf('function');
  });

  it('when the editor is closed while brain is connected', async () => {
    const { bridge, info } = await start();
    const link = await connect(info);

    await bridge.deactivate();

    await expectIdeError(link.selection(), /^The editor does not answer any more: /);
    await expectIdeError(link.showDiff(write('a.ts', ''), 'new'), /^The editor does not answer any more: /);
  });

  it('when the connection breaks while a diff is waiting', async () => {
    const info = await stub((request, response) => {
      if (request.url === '/status') return void json(response, { protocol: 1 });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write(' ');
      setTimeout(() => request.socket.destroy(), 30);
    });
    const link = await connect(info);

    await expectIdeError(link.showDiff(join(work, 'a.ts'), 'new'), /^The editor does not answer any more: /);
  });

  it('when the editor answers a diff with something else than a decision', async () => {
    const info = await stub((request, response) => void json(response, request.url === '/status' ? { protocol: 1 } : { outcome: 'maybe' }));
    const link = await connect(info);

    await expectIdeError(link.showDiff(join(work, 'a.ts'), 'new'), /gave an answer to the diff that cannot be understood/);
  });
});

describe('the commands of the extension', () => {
  it('"Start in terminal" runs brain in a terminal that knows the port of this window', async () => {
    const { fake, bridge } = await start();

    await fake.run('brain.start');

    expect(fake.terminals).toHaveLength(1);
    const terminal = fake.terminals[0]!;
    expect(terminal.name).toBe('brain');
    expect(terminal.env).toEqual({ BRAIN_IDE_PORT: String(bridge.port) });
    expect(terminal.sent).toEqual([{ text: 'brain', enter: true }]);
    expect(terminal.shown).toBe(1);

    // A second call brings the same terminal to the front.
    await fake.run('brain.start');
    expect(fake.terminals).toHaveLength(1);
    expect(terminal.shown).toBe(2);
    expect(terminal.sent).toHaveLength(1);

    // Once it was closed a new one is opened, with the command from the settings.
    fake.closeTerminal(terminal);
    fake.settings['brain.command'] = ' node /opt/brain/dist/cli.js ';
    await fake.run('brain.start');
    expect(fake.terminals).toHaveLength(1);
    expect(fake.terminals[0]).not.toBe(terminal);
    expect(fake.terminals[0]!.sent).toEqual([{ text: 'node /opt/brain/dist/cli.js', enter: true }]);
  });

  it('"Insert file reference" types the file and the selected lines into the terminal', async () => {
    const { fake } = await start();
    const file = write('src/app.ts', 'zero\none\ntwo\nthree\n');
    const editor = textEditor(Uri.file(file), 'zero\none\ntwo\nthree\n', new Range(9, 2, 19, 5));
    fake.front(editor);
    await fake.run('brain.start');
    const terminal = fake.terminals[0]!;
    const typed = () => terminal.sent.at(-1);

    await fake.run('brain.insertReference');
    expect(typed()).toEqual({ text: '@src/app.ts#L10-20 ', enter: false });

    fake.select(new Range(1, 0, 2, 0));
    await fake.run('brain.insertReference');
    expect(typed()!.text).toBe('@src/app.ts#L2 ');

    fake.select(new Range(3, 1, 3, 1));
    await fake.run('brain.insertReference');
    expect(typed()!.text).toBe('@src/app.ts ');

    fake.front(textEditor(Uri.file(write('my docs/read me.md', '')), '', new Range(0, 0, 4, 1)));
    await fake.run('brain.insertReference');
    expect(typed()!.text).toBe('@"my docs/read me.md#L1-5" ');

    const outside = join(home, 'notes.txt');
    fake.front(textEditor(Uri.file(outside), ''));
    await fake.run('brain.insertReference');
    // A file outside the folders of the window is named in full (in quotes when the path has blanks).
    expect(typed()!.text).toBe(/\s/.test(outside) ? `@"${outside}" ` : `@${outside} `);
    expect(fake.messages).toEqual([]);
  });

  it('"Insert file reference" says what is missing when there is no file or no terminal', async () => {
    const { fake } = await start();

    await fake.run('brain.insertReference');
    fake.front(textEditor(Uri.file(write('a.ts', '')), ''));
    await fake.run('brain.insertReference');

    expect(fake.messages).toEqual(['Open a file first: there is nothing to refer to.', 'There is no terminal to type the reference into. Start brain first.']);
  });
});

describe('the manifest of the extension', () => {
  const manifest = JSON.parse(readFileSync(join(EXTENSION_DIR, 'package.json'), 'utf8'));

  it('has what VS Code needs to load the extension', () => {
    expect(manifest.name).toBe('brain-vscode');
    expect(manifest.displayName).toBe('brain');
    expect(manifest.publisher).toBe('brain-cli');
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.description).toBeTruthy();
    expect(manifest.engines.vscode).toMatch(/^\^1\.\d+\.0$/);
    expect(manifest.activationEvents).toEqual(['onStartupFinished']);
    // What `npm run build` makes of src/extension.ts.
    expect(manifest.main).toBe('./out/extension.js');
    expect(existsSync(join(EXTENSION_DIR, manifest.main))).toBe(true);
    expect(existsSync(join(EXTENSION_DIR, 'src', 'extension.ts'))).toBe(true);
    // Nothing to install: the extension needs only Node and the editor. CommonJS, as VS Code loads it.
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.type).toBeUndefined();
    for (const name of ['README.md', '.vscodeignore']) expect(existsSync(join(EXTENSION_DIR, name))).toBe(true);
  });

  it('is checked against the API of the oldest VS Code it claims to run in', () => {
    const own = JSON.parse(readFileSync(join(EXTENSION_DIR, '..', 'package.json'), 'utf8'));
    expect(`^${own.devDependencies['@types/vscode']}`).toBe(manifest.engines.vscode);
  });

  it('ships the license of brain, and only what the editor runs', () => {
    expect(readFileSync(join(EXTENSION_DIR, 'LICENSE'), 'utf8')).toBe(readFileSync(join(EXTENSION_DIR, '..', 'LICENSE'), 'utf8'));
    const ignored = readFileSync(join(EXTENSION_DIR, '.vscodeignore'), 'utf8').split(/\r?\n/);
    expect(ignored).toEqual(expect.arrayContaining(['src/**', 'tsconfig.json', '**/*.map']));
  });

  it('exports what VS Code calls, and the factory the tests use', () => {
    expect(extension.activate).toBeTypeOf('function');
    expect(extension.deactivate).toBeTypeOf('function');
    expect(extension.create).toBeTypeOf('function');
  });

  it('contributes exactly the commands the extension registers', async () => {
    const { fake } = await start();
    const contributed: string[] = manifest.contributes.commands.map((entry: { command: string }) => entry.command);

    expect([...contributed].sort()).toEqual([...fake.commands.keys()].sort());
    expect(contributed).toEqual(['brain.start', 'brain.openChat', 'brain.insertReference', 'brain.acceptDiff', 'brain.rejectDiff']);
    for (const entry of manifest.contributes.commands) {
      expect(entry.title).toBeTruthy();
      expect(entry.category).toBe('brain');
    }
    expect(manifest.contributes.commands.map((entry: { title: string }) => entry.title).slice(0, 3)).toEqual(['Start in terminal', 'Open chat in new tab', 'Insert file reference']);
  });

  it('puts an icon of its own into the activity bar and the secondary side bar, as Claude Code does, each a chat window', async () => {
    const containers = [manifest.contributes.viewsContainers.activitybar[0], manifest.contributes.viewsContainers.secondarySidebar[0]];
    const views = containers.map((container) => manifest.contributes.views[container.id][0]);
    expect(views).toEqual([
      { type: 'webview', id: 'brain.chat', name: 'Chat', icon: 'media/brain.svg' },
      { type: 'webview', id: 'brain.chatSecondary', name: 'Chat', icon: 'media/brain.svg' },
    ]);
    for (const container of containers) {
      expect(container.title).toBe('brain');
      // VS Code draws the icon as a mask in the colour of the bar: an SVG of 24 by 24.
      expect(readFileSync(join(EXTENSION_DIR, container.icon), 'utf8')).toMatch(/^<svg [^>]*width="24" height="24"/);
    }
    // The extension fills both views, and their title bar opens the chat in a tab; so does the brain above each editor.
    const { fake } = await start();
    expect([...fake.viewProviders.keys()]).toEqual(views.map((view) => view.id));
    expect(manifest.contributes.menus['view/title']).toEqual([{ command: 'brain.openChat', when: 'view == brain.chat || view == brain.chatSecondary', group: 'navigation' }]);
    expect(manifest.contributes.menus['editor/title']).toContainEqual({ command: 'brain.openChat', group: 'navigation@9' });
    expect(manifest.contributes.commands[1]).toMatchObject({ command: 'brain.openChat', icon: 'media/brain.svg' });
    // The styles and the icon go into the package, and so does the page's script (out/).
    const ignored = readFileSync(join(EXTENSION_DIR, '.vscodeignore'), 'utf8');
    expect(ignored).not.toMatch(/^(media|out)/m);
    for (const file of ['media/chat.css', 'media/brain.svg']) expect(existsSync(join(EXTENSION_DIR, file))).toBe(true);
  });

  it('shows accept and reject only while a brain diff is open, on the diff and in the palette', async () => {
    const { fake } = await start();
    const { menus, commands } = manifest.contributes;
    const decisions = ['brain.acceptDiff', 'brain.rejectDiff'];

    // Beside them the title of every editor has the brain that opens a chat tab.
    expect(menus['editor/title'].map((entry: { command: string }) => entry.command)).toEqual([...decisions, 'brain.openChat']);
    expect(menus.commandPalette.map((entry: { command: string }) => entry.command)).toEqual(decisions);
    for (const entry of menus['editor/title'].filter((item: { command: string }) => decisions.includes(item.command))) {
      expect(entry.when).toBe("brain.diffActive && isInDiffEditor && resourceScheme == 'brain-diff'");
      expect(entry.group).toMatch(/^navigation/);
    }
    for (const entry of menus.commandPalette) expect(entry.when).toBe('brain.diffActive');
    // A button in the title of an editor needs an icon.
    for (const entry of commands.filter((command: { command: string }) => decisions.includes(command.command))) expect(entry.icon).toMatch(/^\$\(\w+\)$/);
    // The context key and the scheme the manifest names are the ones the extension uses.
    expect(fake.context).toEqual({ 'brain.diffActive': false });
    expect([...fake.providers.keys()]).toEqual(['brain-diff']);
  });

  it('suggests a key for starting brain, and lets the command be set for the machine only', () => {
    const { keybindings, configuration } = manifest.contributes;

    expect(keybindings).toEqual([{ command: 'brain.start', key: 'ctrl+alt+shift+b', mac: 'cmd+alt+shift+b' }]);
    expect(configuration.properties['brain.command']).toMatchObject({ type: 'string', default: 'brain', scope: 'machine' });
  });
});
