import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathKey, workspaceFolder } from '../src/lsp-connection.js';
import { field, hoverText, isRecord, toDiagnostics, toLocations, toSymbols, uriToPath, zeroBased } from '../src/lsp-convert.js';
import { encodeMessage, MAX_HEADER_BYTES, MessageReader } from '../src/lsp-framing.js';
import { batchFile, batchLine, killProcess, launchServer } from '../src/lsp-process.js';
import { reason } from '../src/lsp-types.js';
import { FakeProcess, fakeSpawn } from './support/int-ide-fake-process.js';

/** The parts of the language server support that need no server: reading answers, framing messages, starting programs. */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-lsp-units-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const range = (line: number, character: number, endLine = line, endCharacter = character) => ({ start: { line, character }, end: { line: endLine, character: endCharacter } });

describe('reading the answers of a server', () => {
  it('says what failed, whatever was thrown', () => {
    expect(reason(new Error('broken'))).toBe('broken');
    expect(reason('plain words')).toBe('plain words');
    expect(reason(42)).toBe('42');
  });

  it('reads fields only of JSON objects', () => {
    expect(isRecord({})).toBe(true);
    expect([null, [], 'x', 1, undefined].map(isRecord)).toEqual([false, false, false, false, false]);
    expect(field({ a: 1 }, 'a')).toBe(1);
    expect(field([1], '0')).toBeUndefined();
    expect(field(null, 'a')).toBeUndefined();
  });

  it('turns file URIs into paths and keeps other URIs as they are', () => {
    const file = join(dir, 'a b.ts');
    expect(uriToPath(pathToFileURL(file).href)).toBe(file);
    expect(uriToPath('untitled:Untitled-1')).toBe('untitled:Untitled-1');
    // An escaped slash cannot be part of a path: the URI is kept rather than guessed at.
    expect(uriToPath('file:///a%2Fb')).toBe('file:///a%2Fb');
  });

  it('counts lines and columns from 0 for the protocol, and never below 0', () => {
    expect([1, 5, 2.7, 0, -3, Number.NaN, Number.POSITIVE_INFINITY].map(zeroBased)).toEqual([0, 4, 1, 0, 0, 0, 0]);
  });

  it('finds places in every shape the protocol allows, and skips what is not one', () => {
    const uri = pathToFileURL(join(dir, 'a.ts')).href;
    const file = join(dir, 'a.ts');
    expect(toLocations(null)).toEqual([]);
    expect(toLocations({ uri, range: range(0, 1, 0, 4) })).toEqual([{ file, line: 1, column: 2, endLine: 1, endColumn: 5 }]);
    expect(
      toLocations([
        { targetUri: uri, targetRange: range(1, 0, 3, 1), targetSelectionRange: range(1, 6, 1, 9) },
        // A link without the range of the name: the whole declaration it is.
        { targetUri: uri, targetRange: range(5, 0, 6, 1) },
        null,
        'nonsense',
        { uri: 7, range: range(0, 0) },
        { uri, range: { start: { line: 0, character: 0 } } },
        { uri, range: { start: { line: 0, character: 'x' }, end: { line: 0, character: 1 } } },
        { uri, range: { start: { line: 0 }, end: { line: 0, character: 1 } } },
        { uri, range: { start: { line: 0, character: 0 }, end: { line: 'x', character: 1 } } },
        { uri, range: { start: { line: 0, character: 0 }, end: { line: 1 } } },
      ]),
    ).toEqual([
      { file, line: 2, column: 7, endLine: 2, endColumn: 10 },
      { file, line: 6, column: 1, endLine: 7, endColumn: 2 },
    ]);
  });

  it('reads symbols without a place as the first line of their file, and skips those without a name', () => {
    const file = join(dir, 'a.ts');
    expect(toSymbols('nothing', file)).toEqual([]);
    expect(
      toSymbols(
        [
          null,
          { kind: 5 },
          { name: 'Bare', kind: 5 },
          { name: 'FromRange', kind: 12, range: range(3, 2) },
          { name: 'Odd', kind: 12, selectionRange: { start: { line: 'x', character: null } } },
          { name: 'Located', kind: 13, location: { range: range(4, 1) }, containerName: '' },
          { name: 'Nowhere', kind: 13, location: null, children: 'none' },
        ],
        file,
      ),
    ).toEqual([
      { name: 'Bare', kind: 'class', file, line: 1, column: 1 },
      { name: 'FromRange', kind: 'function', file, line: 4, column: 3 },
      { name: 'Odd', kind: 'function', file, line: 1, column: 1 },
      { name: 'Located', kind: 'variable', file, line: 5, column: 2 },
      { name: 'Nowhere', kind: 'variable', file, line: 1, column: 1 },
    ]);
  });

  it('reads problems, and takes one without a severity or with an unknown one for an error', () => {
    const file = join(dir, 'a.ts');
    expect(toDiagnostics(file, 'none')).toEqual([]);
    expect(
      toDiagnostics(file, [
        null,
        ['not', 'one'],
        {},
        { range: range(2, 3), severity: 0, message: 12, code: 7, source: '' },
        { range: { start: { line: 1 } }, severity: 9, message: null, code: { value: 'x' } },
        { range: range(0, 0), severity: 3, message: 'note', source: 'lint', code: 'L1' },
      ]),
    ).toEqual([
      { file, line: 1, column: 1, severity: 'error', message: '' },
      { file, line: 3, column: 4, severity: 'error', message: '12', code: '7' },
      { file, line: 2, column: 1, severity: 'error', message: '' },
      { file, line: 1, column: 1, severity: 'info', message: 'note', source: 'lint', code: 'L1' },
    ]);
  });

  it('turns every shape of a hover into plain text', () => {
    expect(hoverText(undefined)).toBe('');
    expect(hoverText({ kind: 'markdown' })).toBe('');
    expect(hoverText({ kind: 'markdown', value: '```ts\nlet a\n```\n~~~\nb\n~~~\n' })).toBe('let a\nb');
    expect(hoverText([{ language: 'ts', value: ' x ' }, '', 'text'])).toBe('x\n\ntext');
  });
});

describe('framing messages', () => {
  const frame = (body: string) => Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);

  it('writes a header with the length in bytes before the text', () => {
    expect(encodeMessage({ id: 1, text: 'ä' }).toString('utf8')).toBe('Content-Length: 20\r\n\r\n{"id":1,"text":"ä"}');
  });

  it('cuts a stream into messages, however it comes in pieces', () => {
    const reader = new MessageReader();
    const both = Buffer.concat([encodeMessage({ id: 1 }), encodeMessage({ id: 2, text: 'grüße' })]);
    const cut = both.indexOf(0xc3) + 1;
    expect(reader.push(both.subarray(0, 5))).toEqual([]);
    expect(reader.push(both.subarray(5, cut))).toEqual([{ id: 1 }]);
    expect(reader.push(both.subarray(cut))).toEqual([{ id: 2, text: 'grüße' }]);
  });

  it('skips a header without a length, text that is not JSON, and JSON that is no object', () => {
    const reader = new MessageReader();
    const stream = Buffer.concat([Buffer.from('X-Other: 1\r\n\r\n'), frame('{broken'), frame('[1,2]'), frame('5'), frame('null'), encodeMessage({ id: 3 })]);
    expect(reader.push(stream)).toEqual([{ id: 3 }]);
  });

  it('throws away output that has no header at all, once there is too much of it', () => {
    const reader = new MessageReader();
    expect(reader.push(Buffer.alloc(MAX_HEADER_BYTES, 'x'))).toEqual([]);
    expect(reader.push(Buffer.from('x'))).toEqual([]);
    // What came before is gone: the next message is read from its header on.
    expect(reader.push(encodeMessage({ id: 4 }))).toEqual([{ id: 4 }]);
  });
});

describe('the project folder of a server', () => {
  it('is named by its last part, and the root of a drive by its path', () => {
    expect(workspaceFolder(dir)).toEqual({ uri: pathToFileURL(dir).href, name: parse(dir).base });
    const root = parse(dir).root;
    expect(workspaceFolder(root)).toEqual({ uri: pathToFileURL(root).href, name: root });
  });

  it('looks files up without regard to case on Windows only', () => {
    expect(pathKey(join(dir, 'A.ts'), 'win32')).toBe(join(dir, 'a.ts').toLowerCase());
    expect(pathKey(join(dir, 'A.ts'), 'linux')).toBe(join(dir, 'A.ts'));
  });
});

describe('starting a server on Windows', () => {
  const touch = (path: string) => {
    writeFileSync(path, '');
    return path;
  };

  it('finds the batch file a command stands for on the PATH, never one of the project', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const tool = touch(join(bin, 'tool.cmd'));
    const other = touch(join(bin, 'other.bat'));
    touch(join(dir, 'local.cmd'));
    expect(batchFile('tool', dir, { PATH: `"${bin}";;` })).toBe(tool);
    expect(batchFile('other', dir, { Path: bin })).toBe(other);
    // A plain name is not looked up in the project: a file there could pass for the language server.
    expect(batchFile('local', dir, {})).toBeUndefined();
    expect(batchFile('missing', dir, { PATH: bin })).toBeUndefined();
    // A command named with its extension is looked for in the same places.
    expect(batchFile('tool.cmd', dir, { PATH: bin })).toBe(tool);
  });

  it('leaves programs to the system that it starts itself', () => {
    touch(join(dir, 'exe.exe'));
    touch(join(dir, 'exe.cmd'));
    touch(join(dir, 'com.com'));
    touch(join(dir, 'named.cmd'));
    touch(join(dir, 'script.js'));
    expect(batchFile('exe', dir, { PATH: dir })).toBeUndefined();
    expect(batchFile('com', dir, { PATH: dir })).toBeUndefined();
    // A command with its extension: a batch file is one, another file is not.
    expect(batchFile('named.cmd', dir, { PATH: dir })).toBe(join(dir, 'named.cmd'));
    expect(batchFile('script.js', dir, { PATH: dir })).toBeUndefined();
    // A command with a folder in it is looked up only there.
    expect(batchFile('./named', dir, { PATH: join(dir, 'elsewhere') })).toBe(join(dir, 'named.cmd'));
  });

  it('quotes the arguments for cmd.exe, twice for an npm launcher', () => {
    expect(batchLine('C:\\tools\\srv.cmd', ['--stdio', 'a b', 'say "hi"', 'end\\'])).toBe('C:\\tools\\srv.cmd ^"--stdio^" ^"a^ b^" ^"say^ \\^"hi\\^"^" ^"end\\\\^"');
    expect(batchLine('C:\\p\\node_modules\\.bin\\srv.cmd', ['a&b'])).toBe('C:\\p\\node_modules\\.bin\\srv.cmd ^^^"a^^^&b^^^"');
    expect(batchLine('C:\\my tools\\srv.cmd', [])).toBe('C:\\my^ tools\\srv.cmd');
  });

  it('starts a batch file through cmd.exe, and other programs directly', () => {
    const launcher = touch(join(dir, 'srv.cmd'));
    const { spawn, calls } = fakeSpawn(() => new FakeProcess());
    launchServer({ command: 'srv', args: ['--stdio'], extensionToLanguage: {}, env: { ComSpec: 'C:\\Windows\\cmd.exe', PATH: dir } }, dir, { platform: 'win32', spawn });
    launchServer({ command: 'srv', extensionToLanguage: {}, env: { ComSpec: '', PATH: dir } }, dir, { platform: 'win32', spawn });
    launchServer({ command: 'srv', args: ['--stdio'], extensionToLanguage: {}, env: { EXTRA: '1' } }, dir, { platform: 'linux', spawn });

    expect(calls.map((call) => [call.command, call.args])).toEqual([
      ['C:\\Windows\\cmd.exe', ['/d', '/s', '/c', `"${batchLine(launcher, ['--stdio'])}"`]],
      ['cmd.exe', ['/d', '/s', '/c', `"${batchLine(launcher, [])}"`]],
      ['srv', ['--stdio']],
    ]);
    expect(calls[0]?.options).toMatchObject({ cwd: dir, stdio: 'pipe', windowsHide: true, windowsVerbatimArguments: true });
    expect(calls[2]?.options).toMatchObject({ cwd: dir, stdio: 'pipe', windowsHide: true, env: { EXTRA: '1' } });
    expect(calls[2]?.options.windowsVerbatimArguments).toBeUndefined();
  });
});

describe('killing a server', () => {
  it('kills it with SIGKILL where there is no process tree to end', async () => {
    const child = new FakeProcess();
    const { spawn, calls } = fakeSpawn(() => new FakeProcess());
    await killProcess(child, { platform: 'linux', spawn });
    expect(child.kills).toEqual(['SIGKILL']);
    expect(calls).toEqual([]);
  });

  it('ends the whole tree with taskkill on Windows, and is done when taskkill is', async () => {
    const child = new FakeProcess(77);
    const taskkill = new FakeProcess(78);
    const { spawn, calls } = fakeSpawn(() => taskkill);
    let done = false;
    const killed = killProcess(child, { platform: 'win32', spawn }).then(() => (done = true));
    expect(calls).toEqual([{ command: 'taskkill', args: ['/pid', '77', '/T', '/F'], options: { windowsHide: true, stdio: 'ignore' } }]);
    await Promise.resolve();
    expect(done).toBe(false);
    taskkill.end(0);
    await killed;
    expect(child.kills).toEqual([]);
  });

  it('kills the process itself when taskkill cannot be started', async () => {
    const failing = new FakeProcess(null);
    const child = new FakeProcess();
    const killed = killProcess(child, { platform: 'win32', spawn: fakeSpawn(() => failing).spawn });
    failing.emit('error', new Error('spawn taskkill ENOENT'));
    await killed;
    expect(child.kills).toEqual([undefined]);

    const other = new FakeProcess();
    await killProcess(other, {
      platform: 'win32',
      spawn: () => {
        throw new Error('no processes left');
      },
    });
    expect(other.kills).toEqual([undefined]);
  });
});
