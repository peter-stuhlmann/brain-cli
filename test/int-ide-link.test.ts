import { mkdirSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findIdes, ideLockDir, IdeLink, renderDiagnostics, type IdeInfo, type IdeSelection } from '../src/ide.js';
import { expectIdeError, json, until, useIdeSandbox } from './support/int-ide-fake-editor.js';

/** What brain makes of lock files and answers that are not as they should be, and of a connection that breaks in odd ways. */

const sandbox = useIdeSandbox();

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Writes a lock file with exactly this content. */
function lockFile(name: string, content: unknown): string {
  mkdirSync(ideLockDir(), { recursive: true });
  const file = join(ideLockDir(), name);
  writeFileSync(file, JSON.stringify(content));
  return file;
}

describe('lock files', () => {
  it('compares folder names without regard to case on Windows only', () => {
    // A folder that does not exist is compared by its name, as it was written.
    const cwd = join(sandbox.work, 'Project');
    sandbox.writeLock(4001, [join(sandbox.work, 'project')]);
    expect(findIdes(cwd, {}, 'win32').map((info) => info.port)).toEqual([4001]);
    expect(findIdes(cwd, {}, 'linux')).toEqual([]);
  });

  it('finds an editor that has the root of the drive open, and ranks its best folder', () => {
    const root = parse(sandbox.work).root;
    sandbox.writeLock(4001, [root]);
    sandbox.writeLock(4002, [sandbox.work, join(sandbox.work, '..')]);
    expect(findIdes(sandbox.work, {}).map((info) => info.port)).toEqual([4002, 4001]);
  });

  it('skips lock files that lack what is needed, and fills in what can be left out', () => {
    const pid = process.pid;
    const good = { port: 4001, pid, token: 'secret', workspaceFolders: [sandbox.work] };
    lockFile('a.json', null);
    lockFile('b.json', [good]);
    lockFile('c.json', { ...good, port: 0 });
    lockFile('d.json', { ...good, port: 70_000 });
    lockFile('e.json', { ...good, port: 1.5 });
    lockFile('f.json', { ...good, port: '4001' });
    lockFile('g.json', { ...good, pid: 0 });
    lockFile('h.json', { ...good, pid: 'me' });
    lockFile('i.json', { ...good, token: '' });
    const plain = lockFile('j.json', { port: 4002, pid, token: 'secret', ideName: '', workspaceFolders: 'everything' });
    const named = lockFile('k.json', { ...good, ideName: 'Named', workspaceFolders: [sandbox.work, 7] });

    expect(findIdes(sandbox.work, { BRAIN_IDE_PORT: '4002' })).toEqual([
      { port: 4002, pid, token: 'secret', ideName: 'Editor', workspaceFolders: [], file: plain },
      { port: 4001, pid, token: 'secret', ideName: 'Named', workspaceFolders: [sandbox.work], file: named },
    ]);
  });
});

describe('answers of an editor that are not as they should be', () => {
  /** A stub editor that answers every request but `/status` with what `answer` gives for its path. */
  async function editor(answer: (path: string) => unknown): Promise<IdeLink> {
    const info = await sandbox.stub((request, response) => {
      const path = request.url ?? '';
      json(response, path === '/status' ? { protocol: 1 } : answer(path));
    });
    return sandbox.connect(info);
  }

  it('reads a selection that is missing or broken as nothing selected', async () => {
    const answers: unknown[] = [{}, { selection: 5 }, { selection: { openFiles: 'all', file: 1, text: null, startLine: '2' } }];
    const link = await editor(() => answers.shift());
    for (let index = 0; index < 3; index++) expect(await link.selection()).toEqual({ openFiles: [] });
  });

  it('keeps of the problems what can be read, and fills in place and severity', async () => {
    const answers: unknown[] = [
      { diagnostics: 'none' },
      {
        diagnostics: [
          null,
          ['x'],
          { file: '/a.ts' },
          { file: 7, message: 'no file' },
          { file: '/a.ts', message: 'bare' },
          { file: '/a.ts', message: 'odd', severity: 'fatal', line: '3', column: null, source: '', code: 5 },
          { file: '/a.ts', message: 'full', severity: 'hint', line: 3, column: 4, source: 'ts', code: '2322' },
        ],
      },
    ];
    const link = await editor(() => answers.shift());
    expect(await link.diagnostics()).toEqual([]);
    expect(await link.diagnostics()).toEqual([
      { file: '/a.ts', line: 1, column: 1, severity: 'error', message: 'bare' },
      { file: '/a.ts', line: 1, column: 1, severity: 'error', message: 'odd' },
      { file: '/a.ts', line: 3, column: 4, severity: 'hint', message: 'full', source: 'ts', code: '2322' },
    ]);
  });

  it('takes an accepted change without its content as the change that was proposed', async () => {
    const link = await editor(() => ({ outcome: 'accepted' }));
    expect(await link.showDiff(join(sandbox.work, 'a.ts'), 'new\n')).toEqual({ outcome: 'accepted', content: 'new\n' });
  });

  it('asks again when the selection has not changed, and when the editor names no revision', async () => {
    const asked: string[] = [];
    const answers: unknown[] = [{ changed: false }, { revision: 'x', changed: true, selection: { openFiles: ['/one.ts'] } }, { revision: 3, changed: false }];
    const link = await editor((path) => {
      asked.push(path);
      return answers.shift() ?? { revision: 3, changed: false };
    });
    const seen: IdeSelection[] = [];
    const stop = link.watchSelection((selection) => seen.push(selection));
    await until(() => asked.length >= 4, 'four questions');
    stop();
    expect(seen).toEqual([{ openFiles: ['/one.ts'] }]);
    expect(asked.slice(0, 4)).toEqual(['/selection/wait?timeout=25000', '/selection/wait?timeout=25000', '/selection/wait?timeout=25000', '/selection/wait?timeout=25000&since=3']);
  });

  it('cancels a diff even when the editor cannot be told to take it back', async () => {
    const asked: string[] = [];
    const info = await sandbox.stub((request, response) => {
      asked.push(request.url ?? '');
      if (request.url === '/status') return void json(response, { protocol: 1 });
      // The diff waits for a decision; the request to take it back breaks the connection.
      if (request.url === '/diff/close') request.socket.destroy();
    });
    const link = await sandbox.connect(info);
    const cancel = new AbortController();
    const decision = link.showDiff(join(sandbox.work, 'a.ts'), 'new\n', { signal: cancel.signal });
    await until(() => asked.includes('/diff'), 'the diff to be asked for');
    cancel.abort();
    expect(await decision).toEqual({ outcome: 'closed' });
    await until(() => asked.includes('/diff/close'), 'the diff to be taken back');
  });
});

describe('why the editor does not answer', () => {
  const info = (): IdeInfo => ({ port: 9, pid: process.pid, token: 't', ideName: 'Gone Code', workspaceFolders: [], file: join(sandbox.home, 'ide', '9.json') });

  /** A link whose requests after the first one fail with `failure`, as `fetch` would throw it. */
  async function failingWith(failure: unknown): Promise<IdeLink> {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ protocol: 1 }));
      throw failure;
    });
    return IdeLink.connect(info());
  }

  it('names the cause that fetch gives, or its code, or at least that the connection broke', async () => {
    const cases: Array<[unknown, RegExp]> = [
      ['the socket is gone', /^The editor does not answer any more: the socket is gone$/],
      [new TypeError('fetch failed', { cause: 'not an error' }), /^The editor does not answer any more: fetch failed$/],
      [new TypeError('fetch failed', { cause: Object.assign(new Error(''), { code: 'ECONNRESET' }) }), /^The editor does not answer any more: ECONNRESET$/],
      [new TypeError('fetch failed', { cause: Object.assign(new Error(''), { code: 5 }) }), /^The editor does not answer any more: the connection broke$/],
      [new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }), /nothing listens on port 9\. Was Gone Code closed\?$/],
    ];
    for (const [failure, message] of cases) await expectIdeError((await failingWith(failure)).selection(), message);
  });
});

describe('the problems as the model is told them', () => {
  it('lists files whose worst problem is as bad by their path', () => {
    const cwd = sandbox.work;
    const text = renderDiagnostics(
      [
        { file: join(cwd, 'b.ts'), line: 1, column: 1, severity: 'warning', message: 'second' },
        { file: join(cwd, 'a.ts'), line: 1, column: 1, severity: 'warning', message: 'first' },
      ],
      cwd,
    );
    expect(text).toBe('a.ts:1:1 warning first\nb.ts:1:1 warning second');
  });
});
