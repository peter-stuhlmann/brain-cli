import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SETTLE_MS } from '../src/lsp-connection.js';
import { systemProcesses, type Spawn } from '../src/lsp-process.js';
import { LSP_INITIALIZE_TIMEOUT_MS, LSP_REQUEST_TIMEOUT_MS, LspError, LspHub, type LspHubOptions, type LspServerConfig } from '../src/lsp.js';

/**
 * A small language server for the tests. It writes down what it sees as one JSON object per
 * line in the file FAKE_LSP_LOG, and its answers are made from the request, so that a test
 * can tell what went over the wire in both directions.
 *
 * FAKE_LSP_MODE changes how it behaves:
 *   silent    answers nothing at all, not even `initialize`
 *   stuck     starts, but answers no request about files
 *   exit      ends right after it has answered `initialize`
 *   stubborn  works, but ignores `shutdown` and `exit`
 *   pull      reports the problems of a file only when asked for them, never by itself
 *
 * After `initialized` it asks the client a few things itself and answers nothing before the
 * client has answered all of them. Hovering in line 99 makes it crash, hovering in line 98
 * makes it answer with an error. Files with "quiet" in their name get no problems reported,
 * for files with "steps" in their name they are reported in two steps, and for files with
 * "slow" in their name the answer about problems takes a while.
 */
const FAKE_SERVER = String.raw`
import { appendFileSync } from 'node:fs';

const mode = process.env.FAKE_LSP_MODE || '';
const name = process.env.FAKE_LSP_NAME || '';
const record = (entry) => appendFileSync(process.env.FAKE_LSP_LOG, JSON.stringify(entry) + '\n');

record({ event: 'start', pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), inherited: process.env.BRAIN_CONFIG_DIR });
// Never outlive a test run that broke off.
setTimeout(() => process.exit(9), 60000);

let input = Buffer.alloc(0);
let root = '';
let lastId = 0;
let writes = Promise.resolve();
const asked = new Map(); // what the client has not answered yet
const held = []; // requests of the client that wait for those answers
const texts = new Map();

const frame = (message) => {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii'), body]);
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// Writes the pieces one after the other with a pause between them, behind everything written before.
const write = (pieces) => {
  writes = writes.then(async () => {
    for (let index = 0; index < pieces.length; index++) {
      if (index) await pause(15);
      await new Promise((done) => process.stdout.write(pieces[index], done));
    }
  });
  return writes;
};
// Sends all the messages as one chunk.
const send = (...messages) => write([Buffer.concat(messages.map(frame))]);
// Sends a message in three pieces, cut inside the header and inside a character of several bytes.
const sendInPieces = (message) => {
  const bytes = frame(message);
  const wide = bytes.findIndex((byte) => byte >= 0x80);
  const cut = wide < 0 ? bytes.length - 3 : wide + 1;
  return write([bytes.subarray(0, 7), bytes.subarray(7, cut), bytes.subarray(cut)]);
};
const range = (line, from, to, endLine) => ({ start: { line, character: from }, end: { line: endLine === undefined ? line : endLine, character: to } });
// The same file as some servers spell it on Windows: with a small drive letter and an escaped colon.
const respelled = (uri) => uri.replace(/^file:\/\/\/([A-Za-z]):/, (all, drive) => 'file:///' + drive.toLowerCase() + '%3A');

const RULES = [['BUG', 1, 1001, 'fake'], ['WARN', 2, 'W-1', 'fake'], ['NOTE', 3], ['HINT', 4], ['PLAIN']];
function problems(text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    for (const [word, severity, code, source] of RULES) {
      const at = line.indexOf(word);
      if (at >= 0) found.push({ range: range(index, at, at + word.length), severity, code, source, message: word + ' in line ' + (index + 1) });
    }
  });
  return found;
}
function publish(uri, version, text) {
  if (mode === 'pull' || uri.includes('quiet')) return;
  const report = (diagnostics) =>
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: respelled(uri), version, diagnostics } }).then(() => record({ event: 'published', uri, version }));
  if (!uri.includes('steps')) return report(problems(text));
  // As some servers do: first what the syntax says (nothing), a moment later what the types say.
  report([]);
  setTimeout(() => report(problems(text)), 40);
}

function answered(message) {
  const method = asked.get(message.id);
  if (!method) return;
  asked.delete(message.id);
  record('error' in message ? { event: 'reply', to: method, error: message.error.code } : { event: 'reply', to: method, result: message.result });
  if (!asked.size) for (const request of held.splice(0)) serve(request);
}

function notified(message) {
  const params = message.params || {};
  switch (message.method) {
    case 'initialized': {
      record({ event: 'initialized' });
      const requests = [
        ['workspace/configuration', { items: [{ section: 'fake' }, { section: 'other' }] }],
        ['client/registerCapability', { registrations: [] }],
        ['client/unregisterCapability', { unregisterations: [] }],
        ['window/workDoneProgress/create', { token: 'loading' }],
        ['workspace/workspaceFolders'],
        ['fake/unknown', {}],
      ].map(([method, params]) => {
        const id = 'fake-' + ++lastId;
        asked.set(id, method);
        return { jsonrpc: '2.0', id, method, params };
      });
      // Everything in one chunk, between two notifications the client does not know.
      send({ jsonrpc: '2.0', method: 'window/logMessage', params: { type: 3, message: 'hello' } }, ...requests, { jsonrpc: '2.0', method: 'fake/news' });
      return;
    }
    case 'textDocument/didOpen': {
      const { uri, languageId, version, text } = params.textDocument;
      record({ event: 'didOpen', uri, languageId, version, text });
      texts.set(uri, text);
      publish(uri, version, text);
      return;
    }
    case 'textDocument/didChange': {
      const { uri, version } = params.textDocument;
      const text = params.contentChanges[0].text;
      record({ event: 'didChange', uri, version, text });
      // First the problems of the old text once more, as a slow server may send them.
      publish(uri, version - 1, texts.get(uri) || '');
      texts.set(uri, text);
      setTimeout(() => publish(uri, version, text), 30);
      return;
    }
    case 'textDocument/didClose':
      record({ event: 'didClose', uri: params.textDocument.uri });
      texts.delete(params.textDocument.uri);
      return;
    case 'exit':
      if (mode === 'stubborn') return;
      record({ event: 'exit' });
      process.exit(0);
  }
}

function serve(message) {
  const params = message.params || {};
  record({ event: 'request', method: message.method, params });
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  const uri = params.textDocument && params.textDocument.uri;
  const at = params.position || { line: 0, character: 0 };
  switch (message.method) {
    case 'textDocument/definition': {
      const target = range(at.line + 10, at.character + 20, at.character + 25);
      const whole = range(at.line + 9, 0, 1, at.line + 14);
      return reply([
        { uri, range: target },
        [{ uri, range: target }, { uri: root + '/other.ts', range: range(0, 0, 0) }],
        [{ originSelectionRange: range(at.line, 0, 3), targetUri: uri, targetRange: whole, targetSelectionRange: target }],
        null,
      ][at.line % 4]);
    }
    case 'textDocument/references':
      return reply([0, 1, 2].map((offset) => ({ uri: offset === 2 ? respelled(uri) : uri, range: range(at.line + offset, at.character, at.character + 3) })));
    case 'textDocument/diagnostic': {
      const report = { kind: 'full', items: problems(texts.get(uri) || '') };
      if (uri.includes('slow')) return setTimeout(() => reply(report), 1500);
      return reply(report);
    }
    case 'textDocument/hover': {
      if (at.line === 98) process.exit(7);
      if (at.line === 97) return send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'boom' } });
      const line = (texts.get(uri) || '').split('\n')[at.line] || '';
      const fence = String.fromCharCode(96, 96, 96);
      return sendInPieces({ jsonrpc: '2.0', id: message.id, result: [
        { contents: { kind: 'markdown', value: fence + 'typescript\n' + line + '\n' + fence + '\nword at ' + at.line + ':' + at.character }, range: range(at.line, 0, 3) },
        { contents: 'plain **marked** string' },
        { contents: { language: 'typescript', value: 'let y: number' } },
        { contents: [{ language: 'typescript', value: 'function f(): void' }, 'Does f.', ''] },
        null,
        { contents: { kind: 'plaintext', value: '  just text  ' } },
      ][at.line % 6] });
    }
    case 'textDocument/documentSymbol':
      if (uri.includes('flat')) return reply([
        { name: 'helper', kind: 12, location: { uri, range: range(0, 9, 15) }, containerName: 'utils' },
        { name: 'LIMIT', kind: 14, location: { uri, range: range(4, 6, 11) } },
        { name: 'odd', kind: 99, location: { uri, range: range(5, 0, 3) } },
      ]);
      return reply([
        { name: 'Shape', kind: 5, range: range(0, 0, 1, 6), selectionRange: range(0, 6, 11), children: [
          { name: 'area', kind: 6, range: range(1, 2, 3, 3), selectionRange: range(1, 2, 6), children: [
            { name: 'total', kind: 13, range: range(2, 4, 20), selectionRange: range(2, 10, 15) },
          ] },
          { name: 'name', kind: 7, range: range(4, 2, 15), selectionRange: range(4, 2, 6) },
        ] },
        { name: 'main', kind: 12, range: range(7, 0, 1, 9), selectionRange: range(7, 9, 13) },
      ]);
    case 'workspace/symbol':
      return reply([
        { name: params.query + 'One', kind: 5, location: { uri: root + '/found.ts', range: range(2, 4, 9) }, containerName: name },
        { name: params.query + 'Two', kind: 11, location: { uri: root + '/found.ts' } },
      ]);
    default:
      return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown' } });
  }
}

function handle(message) {
  if (mode === 'silent') return;
  if (message.method === undefined) return answered(message);
  if (message.id === undefined) return notified(message);
  if (message.method === 'initialize') {
    root = message.params.rootUri;
    record({ event: 'initialize', params: message.params });
    const capabilities = mode === 'pull' ? { textDocumentSync: 1, diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } } : { textDocumentSync: 1 };
    const sent = send({ jsonrpc: '2.0', id: message.id, result: { capabilities } });
    if (mode === 'exit') sent.then(() => process.exit(3));
    return;
  }
  if (message.method === 'shutdown') {
    if (mode === 'stubborn') return;
    record({ event: 'shutdown' });
    return send({ jsonrpc: '2.0', id: message.id, result: null });
  }
  if (mode === 'stuck') return;
  if (asked.size) return held.push(message);
  serve(message);
}

process.stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const end = input.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/.exec(input.toString('ascii', 0, end))[1]);
    if (input.length < end + 4 + length) return;
    const message = JSON.parse(input.toString('utf8', end + 4, end + 4 + length));
    input = input.subarray(end + 4 + length);
    handle(message);
  }
});
process.stdin.on('end', () => {
  if (mode !== 'stubborn') process.exit(0);
});
`;

const SCRIPT = 'fake-server.mjs';

interface Entry {
  event: string;
  [key: string]: unknown;
}

let dir: string;
let hubs: LspHub[] = [];
/** The programs the hubs of the test started, in order. */
let spawned: string[] = [];

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits until `condition` holds, checking every few milliseconds, but no longer than `ms`; tells whether it came to hold. */
async function waitFor(condition: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) return false;
    await pause(20);
  }
  return true;
}

/** Writes a file into the project folder of the test and returns its full path. */
function write(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const logFile = (name: string) => join(dir, `${name}.log`);

/** What the fake server of that name has written down, in order. */
function log(name: string): Entry[] {
  if (!existsSync(logFile(name))) return [];
  return readFileSync(logFile(name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Entry);
}

const events = (name: string, event: string) => log(name).filter((entry) => entry.event === event);
const pids = (name: string) => events(name, 'start').map((entry) => Number(entry.pid));

/** The process id of the one fake server of that name. */
function pidOf(name: string): number {
  const all = pids(name);
  if (all.length !== 1 || all[0] === undefined) throw new Error(`Expected one server "${name}", but ${all.length} started.`);
  return all[0];
}
/** The parameters of the requests of one kind the fake server got. */
const requests = (name: string, method: string) => log(name).filter((entry) => entry.event === 'request' && entry.method === method).map((entry) => entry.params);

/** The configuration of a fake server. */
function server(name: string, mode = '', extensionToLanguage: Record<string, string> = { '.ts': 'typescript', '.tsx': 'typescriptreact' }): LspServerConfig {
  return {
    command: process.execPath,
    args: [join(dir, SCRIPT)],
    env: { FAKE_LSP_MODE: mode, FAKE_LSP_LOG: logFile(name), FAKE_LSP_NAME: name },
    extensionToLanguage,
  };
}

function hub(servers: Record<string, LspServerConfig>, options?: LspHubOptions): LspHub {
  const spawn: Spawn = (command, args, spawnOptions) => {
    spawned.push(command);
    return systemProcesses.spawn(command, args, spawnOptions);
  };
  const made = new LspHub(dir, servers, { spawn, ...options });
  hubs.push(made);
  return made;
}

/** Writes a program that starts the fake server, the way an installed server is started: a .cmd file on Windows, a shell script elsewhere. */
function launcher(path: string): void {
  if (process.platform === 'win32') writeFileSync(`${path}.cmd`, `@echo off\r\n"${process.execPath}" "${join(dir, SCRIPT)}" %*\r\n`);
  else writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, SCRIPT)}" "$@"\n`, { mode: 0o755 });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-lsp-'));
  writeFileSync(join(dir, SCRIPT), FAKE_SERVER);
  hubs = [];
  spawned = [];
});

afterEach(async () => {
  await Promise.all(hubs.map((made) => made.close()));
  // Every fake server the test started must be gone. This is checked right after the test, and
  // given a moment under load: the id of a process that has ended soon belongs to another one.
  const started = readdirSync(dir).flatMap((file) => (file.endsWith('.log') ? pids(file.slice(0, -4)) : []));
  await waitFor(() => !started.some(alive));
  const left = started.filter(alive);
  for (const pid of left) process.kill(pid);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  expect(left).toEqual([]);
});

describe('language servers: which one, and when it starts', () => {
  it('knows which files a server handles, whatever the case of the extension', () => {
    const lsp = hub({ ts: server('ts'), py: server('py', '', { '.py': 'python' }) });
    expect(lsp.names).toEqual(['ts', 'py']);
    expect(lsp.handles('src/a.ts')).toBe(true);
    expect(lsp.handles(join(dir, 'deep', 'View.TSX'))).toBe(true);
    expect(lsp.handles('tool.PY')).toBe(true);
    expect(lsp.handles('types.d.ts')).toBe(true);
    expect(lsp.handles('main.rs')).toBe(false);
    expect(lsp.handles('ts')).toBe(false);
    expect(lsp.handles('Makefile')).toBe(false);
  });

  it('refuses a file no server handles', async () => {
    write('notes.txt', 'hello\n');
    const lsp = hub({ ts: server('ts') });
    const failure = await lsp.hover(join(dir, 'notes.txt'), 1, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toBe('No language server handles notes.txt.');
    await expect(lsp.diagnostics('notes.txt')).rejects.toThrow('No language server handles notes.txt.');
    expect(existsSync(logFile('ts'))).toBe(false);
  });

  it('starts a server only when a file it handles is asked about, and only once', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts'), py: server('py', '', { '.py': 'python' }) });
    expect(lsp.handles('a.ts')).toBe(true);
    expect(spawned).toEqual([]);

    await Promise.all([lsp.documentSymbols('a.ts'), lsp.hover('a.ts', 2, 1)]);
    await lsp.hover('a.ts', 2, 1);
    expect(spawned).toEqual([process.execPath]);
    expect(pids('ts')).toHaveLength(1);
    expect(existsSync(logFile('py'))).toBe(false);
  });

  it('starts the server in the project folder, with the environment and options of its configuration', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: { ...server('ts'), initializationOptions: { speed: 'fast' } } });
    await lsp.documentSymbols('a.ts');

    const entries = log('ts');
    expect(entries.slice(0, 3).map((entry) => entry.event)).toEqual(['start', 'initialize', 'initialized']);
    const [start, initialize] = entries;
    expect(realpathSync(String(start?.cwd))).toBe(realpathSync(dir));
    expect(start?.inherited).toBe(process.env.BRAIN_CONFIG_DIR);
    expect(start?.inherited).toBeTruthy();
    const root = pathToFileURL(dir).href;
    expect(initialize?.params).toMatchObject({
      processId: process.pid,
      rootUri: root,
      workspaceFolders: [{ uri: root, name: basename(dir) }],
      initializationOptions: { speed: 'fast' },
      capabilities: {
        workspace: { symbol: {} },
        textDocument: {
          definition: {},
          references: {},
          hover: { contentFormat: ['markdown', 'plaintext'] },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          publishDiagnostics: {},
          diagnostic: {},
        },
      },
    });
  });

  it('answers what the server asks, and ignores notifications it does not know', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts') });
    // The fake server answers nothing before it got all these replies.
    expect(await lsp.hover('a.ts', 2, 1)).toBe('plain **marked** string');
    expect(events('ts', 'reply')).toEqual([
      { event: 'reply', to: 'workspace/configuration', result: [null, null] },
      { event: 'reply', to: 'client/registerCapability', result: null },
      { event: 'reply', to: 'client/unregisterCapability', result: null },
      { event: 'reply', to: 'window/workDoneProgress/create', result: null },
      { event: 'reply', to: 'workspace/workspaceFolders', result: [{ uri: pathToFileURL(dir).href, name: basename(dir) }] },
      { event: 'reply', to: 'fake/unknown', error: -32601 },
    ]);
  });
});

describe('language servers: questions about code', () => {
  it('counts lines and columns from 1, while the protocol counts from 0', async () => {
    const path = write('a.ts', 'one\ntwo\nthree\n');
    const lsp = hub({ ts: server('ts') });
    expect(await lsp.definition('a.ts', 1, 5)).toEqual([{ file: path, line: 11, column: 25, endLine: 11, endColumn: 30 }]);
    expect(requests('ts', 'textDocument/definition')).toEqual([{ textDocument: { uri: pathToFileURL(path).href }, position: { line: 0, character: 4 } }]);
  });

  it('finds definitions, however the server shapes its answer', async () => {
    const path = write('a.ts', 'one\ntwo\nthree\nfour\n');
    const lsp = hub({ ts: server('ts') });
    // One Location.
    expect(await lsp.definition(path, 1, 1)).toEqual([{ file: path, line: 11, column: 21, endLine: 11, endColumn: 26 }]);
    // A list of Locations.
    expect(await lsp.definition('a.ts', 2, 3)).toEqual([
      { file: path, line: 12, column: 23, endLine: 12, endColumn: 28 },
      { file: join(dir, 'other.ts'), line: 1, column: 1, endLine: 1, endColumn: 1 },
    ]);
    // A list of LocationLinks: the name of the target counts, not its whole declaration.
    expect(await lsp.definition('a.ts', 3, 1)).toEqual([{ file: path, line: 13, column: 21, endLine: 13, endColumn: 26 }]);
    // Nothing.
    expect(await lsp.definition('a.ts', 4, 1)).toEqual([]);
  });

  it('finds references, the declaration included', async () => {
    const path = write('a.ts', 'one\ntwo\nthree\n');
    const lsp = hub({ ts: server('ts') });
    // The fake server spells the file of the last one its own way (on Windows): it is the same file, under the same name.
    expect(await lsp.references('a.ts', 2, 3)).toEqual([
      { file: path, line: 2, column: 3, endLine: 2, endColumn: 6 },
      { file: path, line: 3, column: 3, endLine: 3, endColumn: 6 },
      { file: path, line: 4, column: 3, endLine: 4, endColumn: 6 },
    ]);
    expect(requests('ts', 'textDocument/references')).toEqual([
      { textDocument: { uri: pathToFileURL(path).href }, position: { line: 1, character: 2 }, context: { includeDeclaration: true } },
    ]);
  });

  it('returns a hover as plain text, however the server shapes it', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts') });
    // MarkupContent in Markdown: the fences around the code go.
    expect(await lsp.hover('a.ts', 1, 7)).toBe('const a = 1;\nword at 0:6');
    // A MarkedString that is a string, one that is a piece of code, and a list of them.
    expect(await lsp.hover('a.ts', 2, 1)).toBe('plain **marked** string');
    expect(await lsp.hover('a.ts', 3, 1)).toBe('let y: number');
    expect(await lsp.hover('a.ts', 4, 1)).toBe('function f(): void\n\nDoes f.');
    // Nothing to show.
    expect(await lsp.hover('a.ts', 5, 1)).toBe('');
    // MarkupContent in plain text.
    expect(await lsp.hover('a.ts', 6, 1)).toBe('just text');
  });

  it('lists the symbols of a file: a tree is flattened, and children name their parent', async () => {
    const path = write('shape.ts', 'class Shape {}\n');
    const lsp = hub({ ts: server('ts') });
    expect(await lsp.documentSymbols('shape.ts')).toEqual([
      { name: 'Shape', kind: 'class', file: path, line: 1, column: 7 },
      { name: 'area', kind: 'method', file: path, line: 2, column: 3, container: 'Shape' },
      { name: 'total', kind: 'variable', file: path, line: 3, column: 11, container: 'area' },
      { name: 'name', kind: 'property', file: path, line: 5, column: 3, container: 'Shape' },
      { name: 'main', kind: 'function', file: path, line: 8, column: 10 },
    ]);
    expect(requests('ts', 'textDocument/documentSymbol')).toEqual([{ textDocument: { uri: pathToFileURL(path).href } }]);
  });

  it('lists the symbols of a file that come as a flat list', async () => {
    const path = write('flat.ts', 'export function helper() {}\n');
    const lsp = hub({ ts: server('ts') });
    const symbols = await lsp.documentSymbols(path);
    expect(symbols).toEqual([
      { name: 'helper', kind: 'function', file: path, line: 1, column: 10, container: 'utils' },
      { name: 'LIMIT', kind: 'constant', file: path, line: 5, column: 7 },
      { name: 'odd', kind: 'unknown', file: path, line: 6, column: 1 },
    ]);
    expect(symbols[1]).not.toHaveProperty('container');
  });

  it('asks every running server for the symbols of the project, and starts none for it', async () => {
    write('a.ts', 'const a = 1;\n');
    write('b.py', 'b = 1\n');
    const lsp = hub({ ts: server('ts'), py: server('py', '', { '.py': 'python' }) });
    expect(await lsp.workspaceSymbols('Sha')).toEqual([]);
    expect(spawned).toEqual([]);

    await lsp.documentSymbols('a.ts');
    const found = join(dir, 'found.ts');
    expect(await lsp.workspaceSymbols('Sha')).toEqual([
      { name: 'ShaOne', kind: 'class', file: found, line: 3, column: 5, container: 'ts' },
      { name: 'ShaTwo', kind: 'interface', file: found, line: 1, column: 1 },
    ]);
    expect(requests('ts', 'workspace/symbol')).toEqual([{ query: 'Sha' }]);
    expect(existsSync(logFile('py'))).toBe(false);

    await lsp.documentSymbols('b.py');
    expect((await lsp.workspaceSymbols('x')).map((symbol) => `${symbol.name} ${symbol.container ?? '-'}`)).toEqual(['xOne ts', 'xTwo -', 'xOne py', 'xTwo -']);
  });

  it('reports the error a server answers with', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts') });
    const failure = await lsp.hover('a.ts', 98, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toBe('The language server "ts" answered textDocument/hover with an error: boom');
    expect(await lsp.hover('a.ts', 3, 1)).toBe('let y: number');
  });
});

describe('language servers: the text of files and its problems', () => {
  it('tells the server the text of a file once, and again only when it changed on disk', async () => {
    const path = write('View.TSX', 'first\n');
    const lsp = hub({ ts: server('ts') });
    await lsp.hover(path, 2, 1);
    await lsp.documentSymbols('View.TSX');
    write('View.TSX', 'second\n');
    await lsp.hover(path, 2, 1);
    await lsp.definition(path, 1, 1);
    write('View.TSX', 'third\n');
    await lsp.references('View.TSX', 1, 1);

    const uri = pathToFileURL(path).href;
    expect(log('ts').filter((entry) => entry.event === 'didOpen' || entry.event === 'didChange')).toEqual([
      { event: 'didOpen', uri, languageId: 'typescriptreact', version: 1, text: 'first\n' },
      { event: 'didChange', uri, version: 2, text: 'second\n' },
      { event: 'didChange', uri, version: 3, text: 'third\n' },
    ]);
  });

  it('tells the server of changes to the other files it has open, before it asks about one', async () => {
    const a = write('a.ts', 'one\n');
    const b = write('b.ts', 'two\n');
    const lsp = hub({ ts: server('ts') });
    await lsp.hover('a.ts', 2, 1);
    await lsp.hover('b.ts', 2, 1);
    // A server no longer reads an open file from disk: without being told, it would answer about b.ts with the old a.ts in mind.
    write('a.ts', 'one, but different\n');
    await lsp.documentSymbols('b.ts');
    write('b.ts', 'two, but different\n');
    await lsp.workspaceSymbols('x');
    rmSync(a);
    await lsp.hover('b.ts', 2, 1);

    const [uriA, uriB] = [a, b].map((path) => pathToFileURL(path).href);
    const told = log('ts')
      .filter((entry) => !['reply', 'start', 'published'].includes(entry.event) && !entry.event.startsWith('initialize'))
      .map((entry) => (entry.event === 'request' ? String(entry.method) : `${entry.event} ${basename(String(entry.uri))} ${entry.version ?? ''}`.trim()));
    expect(told).toEqual([
      'didOpen a.ts 1',
      'textDocument/hover',
      'didOpen b.ts 1',
      'textDocument/hover',
      'didChange a.ts 2',
      'textDocument/documentSymbol',
      'didChange b.ts 2',
      'workspace/symbol',
      'didClose a.ts',
      'textDocument/hover',
    ]);
    expect(events('ts', 'didChange')).toEqual([
      { event: 'didChange', uri: uriA, version: 2, text: 'one, but different\n' },
      { event: 'didChange', uri: uriB, version: 2, text: 'two, but different\n' },
    ]);
  });

  it('fails clearly for a file that cannot be read', async () => {
    const lsp = hub({ ts: server('ts') });
    const failure = await lsp.hover('missing.ts', 1, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toBe(`The file ${join(dir, 'missing.ts')} does not exist.`);
    mkdirSync(join(dir, 'folder.ts'));
    await expect(lsp.hover('folder.ts', 1, 1)).rejects.toThrow(`Cannot read ${join(dir, 'folder.ts')}: EISDIR`);
  });

  it('returns the problems of a file, and the new ones after the file was edited', async () => {
    const path = write('code.ts', 'let a = 1;\nlet b = BUG;\n  WARN here\n');
    const lsp = hub({ ts: server('ts') });
    expect(await lsp.diagnostics('code.ts')).toEqual([
      { file: path, line: 2, column: 9, severity: 'error', message: 'BUG in line 2', source: 'fake', code: '1001' },
      { file: path, line: 3, column: 3, severity: 'warning', message: 'WARN in line 3', source: 'fake', code: 'W-1' },
    ]);

    // After a change the fake server first repeats the problems of the old text: those must not be taken for the new ones.
    write('code.ts', 'let a = 1;\nlet b = 2;\nNOTE\n  HINT\nPLAIN\n');
    const second = await lsp.diagnostics(path);
    expect(second).toEqual([
      { file: path, line: 3, column: 1, severity: 'info', message: 'NOTE in line 3' },
      { file: path, line: 4, column: 3, severity: 'hint', message: 'HINT in line 4' },
      { file: path, line: 5, column: 1, severity: 'error', message: 'PLAIN in line 5' },
    ]);
    expect(Object.keys(second[0] ?? {}).sort()).toEqual(['column', 'file', 'line', 'message', 'severity']);

    write('code.ts', 'let a = 1;\n');
    expect(await lsp.diagnostics('code.ts')).toEqual([]);
    expect(events('ts', 'didChange').map((entry) => entry.version)).toEqual([2, 3]);
    // This server sends its problems by itself and does not say that it can be asked for them.
    expect(requests('ts', 'textDocument/diagnostic')).toEqual([]);
  });

  it('waits until a server that reports problems in steps has said all', async () => {
    const path = write('steps.ts', 'let b = BUG;\n');
    const lsp = hub({ ts: server('ts') });
    // The first report of the fake server for this file is empty, the second one follows shortly.
    expect(await lsp.diagnostics('steps.ts')).toEqual([{ file: path, line: 1, column: 9, severity: 'error', message: 'BUG in line 1', source: 'fake', code: '1001' }]);
  });

  it('asks a server for the problems of a file when it reports them only on request', async () => {
    const path = write('code.ts', 'let b = BUG;\n');
    const lsp = hub({ ts: server('ts', 'pull') });
    expect(await lsp.diagnostics('code.ts')).toEqual([{ file: path, line: 1, column: 9, severity: 'error', message: 'BUG in line 1', source: 'fake', code: '1001' }]);
    expect(await lsp.diagnostics('code.ts')).toHaveLength(1);

    write('code.ts', 'let b = 2;\n  WARN\n');
    expect(await lsp.diagnostics(path)).toEqual([{ file: path, line: 2, column: 3, severity: 'warning', message: 'WARN in line 2', source: 'fake', code: 'W-1' }]);
    write('code.ts', 'let b = 2;\n');
    expect(await lsp.diagnostics(path)).toEqual([]);
    // Asked once for each text, not once for each call.
    const asked = { textDocument: { uri: pathToFileURL(path).href } };
    expect(requests('ts', 'textDocument/diagnostic')).toEqual([asked, asked, asked]);

    // A change to another open file may change the problems of this one: asked again.
    write('other.ts', 'one\n');
    await lsp.hover('other.ts', 2, 1);
    expect(await lsp.diagnostics(path)).toEqual([]);
    expect(requests('ts', 'textDocument/diagnostic')).toHaveLength(3);
    write('other.ts', 'one, but different\n');
    expect(await lsp.diagnostics(path)).toEqual([]);
    expect(requests('ts', 'textDocument/diagnostic')).toHaveLength(4);
  });

  it('keeps an answer about problems that comes after the wait is over', async () => {
    write('slow.ts', 'BUG\n');
    const lsp = hub({ ts: server('ts', 'pull') });
    await lsp.documentSymbols('slow.ts');
    expect(await lsp.diagnostics('slow.ts', 100)).toEqual([]);
    // The answer is still on its way: the next call waits for it instead of asking again.
    expect(await lsp.diagnostics('slow.ts', 20_000)).toHaveLength(1);
    expect(requests('ts', 'textDocument/diagnostic')).toHaveLength(1);
  });

  it('does not wait again for problems it already has', async () => {
    write('code.ts', 'BUG\n');
    const lsp = hub({ ts: server('ts') });
    const first = await lsp.diagnostics('code.ts');
    expect(first).toHaveLength(1);
    const before = Date.now();
    expect(await lsp.diagnostics('code.ts', 20_000)).toEqual(first);
    expect(Date.now() - before).toBeLessThan(5000);

    // Problems that came in while something else was asked are there at once, too.
    write('code.ts', 'fine\n');
    await lsp.hover('code.ts', 2, 1);
    expect(await waitFor(() => events('ts', 'published').some((entry) => entry.version === 2))).toBe(true);
    // The server has reported on the new text; once it has been quiet for long enough, that report is complete.
    await pause(SETTLE_MS + 50);
    const then = Date.now();
    expect(await lsp.diagnostics('code.ts', 20_000)).toEqual([]);
    expect(Date.now() - then).toBeLessThan(5000);
  });

  it('waits no longer than asked for problems a server never reports', async () => {
    write('quiet.ts', 'BUG\n');
    const lsp = hub({ ts: server('ts') });
    await lsp.documentSymbols('quiet.ts');
    const before = Date.now();
    expect(await lsp.diagnostics('quiet.ts', 300)).toEqual([]);
    const took = Date.now() - before;
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3000);
    expect(await lsp.diagnostics('quiet.ts', 0)).toEqual([]);
  });

  it('keeps text of several bytes per character whole, in both directions', async () => {
    const text = 'const grüße = "日本語"; // ä → 😀\nBUG ä\n';
    const path = write('umlaut.ts', text);
    const lsp = hub({ ts: server('ts') });
    // The fake server sends this answer in pieces, cut inside the header and inside the "ü".
    expect(await lsp.hover('umlaut.ts', 1, 7)).toBe('const grüße = "日本語"; // ä → 😀\nword at 0:6');
    expect(events('ts', 'didOpen')).toEqual([{ event: 'didOpen', uri: pathToFileURL(path).href, languageId: 'typescript', version: 1, text }]);
    expect(await lsp.diagnostics('umlaut.ts')).toEqual([{ file: path, line: 2, column: 1, severity: 'error', message: 'BUG in line 2', source: 'fake', code: '1001' }]);
  });

  it('leaves out a byte order mark, which is not part of the text', async () => {
    write('bom.ts', '\uFEFFconst a = 1;\n');
    const lsp = hub({ ts: server('ts') });
    await lsp.documentSymbols('bom.ts');
    expect(events('ts', 'didOpen')[0]?.text).toBe('const a = 1;\n');
  });
});

describe('language servers: when things go wrong', () => {
  it('has the time limits an editor would have', () => {
    expect(LSP_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(LSP_INITIALIZE_TIMEOUT_MS).toBe(30_000);
  });

  it('gives up on a request the server does not answer', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts', 'stuck') }, { requestTimeoutMs: 300 });
    const failure = await lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toBe('The language server "ts" did not answer textDocument/hover within 0.3 seconds.');
    // The server itself is kept: it may only be slow.
    await expect(lsp.documentSymbols('a.ts')).rejects.toThrow('did not answer textDocument/documentSymbol within 0.3 seconds');
    expect(pids('ts')).toHaveLength(1);
  });

  it('gives up on a server that does not answer initialize, and ends it', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts', 'silent') }, { initializeTimeoutMs: 1500 });
    const failure = await lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toContain('The language server "ts" (');
    expect((failure as Error).message).toContain(`${SCRIPT}) did not answer initialize within 1.5 seconds.`);
    await lsp.close();
    expect(pids('ts')).toHaveLength(1);
    expect(alive(pidOf('ts'))).toBe(false);
  });

  it('names a server that cannot be started, and tries again on the next use', async () => {
    write('a.ts', 'const a = 1;\n');
    const command = join(dir, 'late-server');
    const lsp = hub({ late: { ...server('late'), command, args: ['--stdio', 'two words', 'a&b'] } });
    const failure = await lsp.hover('a.ts', 2, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toContain(`The language server "late" (${command} --stdio two words a&b) could not be started: `);
    await expect(lsp.documentSymbols('a.ts')).rejects.toThrow(LspError);

    // Now the program is there: on Windows a .cmd file, as npm installs them.
    launcher(command);
    expect(await lsp.hover('a.ts', 2, 1)).toBe('plain **marked** string');
    expect(events('late', 'start')).toMatchObject([{ argv: ['--stdio', 'two words', 'a&b'] }]);
  });

  it.runIf(process.platform === 'win32')('finds a .cmd file on the PATH of the configuration', async () => {
    write('a.ts', 'const a = 1;\n');
    mkdirSync(join(dir, 'bin'));
    launcher(join(dir, 'bin', 'fake-lsp'));
    const config = server('ts');
    const lsp = hub({ ts: { ...config, command: 'fake-lsp', args: ['--stdio'], env: { ...config.env, PATH: `${join(dir, 'bin')};${process.env.PATH ?? ''}` } } });
    expect(await lsp.hover('a.ts', 3, 1)).toBe('let y: number');
    expect(events('ts', 'start')).toMatchObject([{ argv: ['--stdio'] }]);
    const pid = pidOf('ts');
    await lsp.close();
    expect(alive(pid)).toBe(false);
  });

  it('names a server that ends right after it started, and starts it again on the next use', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts', 'exit') });
    const failure = await lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toContain(`The language server "ts" (${process.execPath} ${join(dir, SCRIPT)}) ended unexpectedly (exit code 3).`);
    await expect(lsp.hover('a.ts', 1, 1)).rejects.toThrow('ended unexpectedly (exit code 3)');
    expect(new Set(pids('ts')).size).toBe(2);
  });

  it('fails the requests of a server that dies, and starts a new one on the next use', async () => {
    const path = write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts') });
    expect(await lsp.hover('a.ts', 3, 1)).toBe('let y: number');
    const [died, other] = await Promise.all([lsp.hover('a.ts', 99, 1).catch((err: unknown) => err), lsp.definition('a.ts', 1, 1).catch((err: unknown) => err)]);
    expect(died).toBeInstanceOf(LspError);
    expect((died as Error).message).toContain(`The language server "ts" (${process.execPath} ${join(dir, SCRIPT)}) ended unexpectedly (exit code 7).`);
    // The answer to the request sent after the fatal one never came.
    expect(other).toBeInstanceOf(LspError);

    expect(await lsp.hover('a.ts', 3, 1)).toBe('let y: number');
    expect(new Set(pids('ts')).size).toBe(2);
    // The new server knows nothing: it is told the text of the file again.
    expect(events('ts', 'didOpen')).toMatchObject([{ uri: pathToFileURL(path).href, version: 1 }, { uri: pathToFileURL(path).href, version: 1 }]);
  });

  it('names the last thing a server wrote before it ended', async () => {
    write('a.ts', 'const a = 1;\n');
    const script = write('broken.mjs', "console.error('reading the settings');\nconsole.error('cannot find the settings file');\nprocess.exit(4);\n");
    const lsp = hub({ ts: { ...server('ts'), args: [script] } });
    const failure = await lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toBe(
      `The language server "ts" (${process.execPath} ${script}) ended unexpectedly (exit code 4). Its last output:\nreading the settings\ncannot find the settings file`,
    );
  });
});

describe('language servers: stopping', () => {
  it('asks the servers to shut down, waits until they are gone, and leaves nothing behind', async () => {
    write('a.ts', 'const a = 1;\n');
    const signals = ['exit', 'beforeExit', 'SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'];
    const listeners = () => signals.map((signal) => process.listenerCount(signal));
    const before = listeners();
    const lsp = hub({ ts: server('ts'), py: server('py', '', { '.py': 'python' }) });
    write('b.py', 'b = 1\n');
    await lsp.documentSymbols('a.ts');
    await lsp.documentSymbols('b.py');
    const running = [...pids('ts'), ...pids('py')];
    expect(running).toHaveLength(2);
    expect(running.map(alive)).toEqual([true, true]);

    await lsp.close();
    expect(running.map(alive)).toEqual([false, false]);
    expect(log('ts').slice(-2).map((entry) => entry.event)).toEqual(['shutdown', 'exit']);
    expect(log('py').slice(-2).map((entry) => entry.event)).toEqual(['shutdown', 'exit']);
    await lsp.close();
    await Promise.all([lsp.close(), lsp.close()]);
    expect(listeners()).toEqual(before);
  });

  it('is safe to close when nothing was started', async () => {
    const lsp = hub({ ts: server('ts') });
    await lsp.close();
    await lsp.close();
    expect(existsSync(logFile('ts'))).toBe(false);
  });

  it('kills a server that ignores the request to shut down', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts', 'stubborn') }, { requestTimeoutMs: 400 });
    expect(await lsp.hover('a.ts', 3, 1)).toBe('let y: number');
    const pid = pidOf('ts');
    expect(alive(pid)).toBe(true);
    await lsp.close();
    expect(alive(pid)).toBe(false);
  });

  it('fails the requests that are still open when it is closed', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts', 'stuck') });
    const open = lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    expect(await waitFor(() => events('ts', 'didOpen').length > 0)).toBe(true);
    expect(events('ts', 'didOpen')).toHaveLength(1);
    await lsp.close();
    const failure = await open;
    expect(failure).toBeInstanceOf(LspError);
    expect((failure as Error).message).toBe('The language server "ts" was stopped.');
    expect(alive(pidOf('ts'))).toBe(false);
  });

  it('closes while a server is still starting', async () => {
    write('a.ts', 'const a = 1;\n');
    const lsp = hub({ ts: server('ts', 'silent') });
    const open = lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    expect(await waitFor(() => pids('ts').length > 0)).toBe(true);
    const pid = pidOf('ts');
    await lsp.close();
    expect(await open).toBeInstanceOf(LspError);
    expect(alive(pid)).toBe(false);
  });
});
