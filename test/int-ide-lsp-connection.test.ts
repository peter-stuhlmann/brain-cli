import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Connection, workspaceFolder } from '../src/lsp-connection.js';
import type { WireMessage } from '../src/lsp-framing.js';
import { field } from '../src/lsp-convert.js';
import { LspError, LspHub, type LspHubOptions, type LspServerConfig } from '../src/lsp.js';
import { FakeProcess, FakeServer, fakeSpawn, standardHandler, until, type Handler, type SpawnCall } from './support/int-ide-fake-process.js';

/**
 * The client side of the protocol against servers that live in the test process: what brain
 * does when a server shapes its messages oddly, reports problems in an unlucky order, or
 * goes away at an awkward moment.
 */

let dir: string;
let hubs: LspHub[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-lsp-fake-'));
  hubs = [];
});

afterEach(async () => {
  await Promise.all(hubs.map((hub) => hub.close()));
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const TS: LspServerConfig = { command: 'fake', args: ['--stdio'], extensionToLanguage: { '.ts': 'typescript' } };
const PULLS = { textDocumentSync: 1, diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } };

interface Started {
  lsp: LspHub;
  /** The fake servers, in the order they were started. */
  servers: FakeServer[];
  calls: SpawnCall[];
}

/**
 * A hub whose servers are fake ones that `handler` scripts. Its processes get the ids
 * 1001, 1002 and so on; on Windows, taskkill ends the one it is told to.
 */
function fakeHub(handler: Handler, options: LspHubOptions & { servers?: Record<string, LspServerConfig> } = {}): Started {
  const servers: FakeServer[] = [];
  const { spawn, calls } = fakeSpawn((call) => {
    if (call.command === 'taskkill') {
      const taskkill = new FakeProcess(1);
      setImmediate(() => {
        servers.find((server) => String(server.process.pid) === call.args[1])?.process.end(1);
        taskkill.end(0);
      });
      return taskkill;
    }
    const server = new FakeServer(new FakeProcess(1001 + servers.length), handler);
    servers.push(server);
    return server.process;
  });
  const { servers: configs = { ts: TS }, ...rest } = options;
  const lsp = new LspHub(dir, configs, { platform: 'linux', spawn, ...rest });
  hubs.push(lsp);
  return { lsp, servers, calls };
}

const first = (started: Started): FakeServer => {
  const server = started.servers[0];
  if (!server) throw new Error('No server was started.');
  return server;
};

/** A problem as the fake servers report it. */
const problem = (message: string) => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 1, message });

describe('starting a server', () => {
  it('uses a server that answers initialize with nothing, and does not ask it for problems', async () => {
    write('a.ts', 'a\n');
    const rest = standardHandler((message, server) => {
      if (message.method === 'textDocument/hover') server.reply(message, null);
    });
    const started = fakeHub((message, server) => (message.method === 'initialize' ? server.reply(message, null) : rest(message, server)));
    expect(await started.lsp.hover('a.ts', 1, 1)).toBe('');
    expect(await started.lsp.diagnostics('a.ts', 20)).toEqual([]);
    expect(first(started).sent('textDocument/diagnostic')).toEqual([]);
    expect(first(started).sent('initialized')).toHaveLength(1);
  });

  it('names the program when it cannot be started at all', async () => {
    write('a.ts', 'a\n');
    const broken = new LspHub(dir, { ts: TS, bare: { command: 'bare', extensionToLanguage: { '.py': 'python' } } }, {
      platform: 'linux',
      spawn: (command) => {
        // What is thrown need not be an Error: brain must cope with anything.
        throw command === 'fake' ? new Error('invalid arguments') : 'out of handles';
      },
    });
    hubs.push(broken);
    write('b.py', 'b\n');
    await expect(broken.hover('a.ts', 1, 1)).rejects.toThrow('The language server "ts" (fake --stdio) could not be started: invalid arguments');
    await expect(broken.hover('b.py', 1, 1)).rejects.toThrow('The language server "bare" (bare) could not be started: out of handles');
  });

  it('says only for a missing program that it may not be installed', async () => {
    write('a.ts', 'a\n');
    const codes = ['EACCES', 'ENOENT'];
    const lsp = new LspHub(dir, { ts: TS }, {
      platform: 'linux',
      spawn: () => {
        const child = new FakeProcess(null);
        const code = codes.shift();
        setImmediate(() => child.emit('error', Object.assign(new Error(`spawn fake ${code}`), { code })));
        return child;
      },
    });
    hubs.push(lsp);
    await expect(lsp.hover('a.ts', 1, 1)).rejects.toThrow(/^The language server "ts" \(fake --stdio\) could not be started: spawn fake EACCES\.$/);
    await expect(lsp.hover('a.ts', 1, 1)).rejects.toThrow(/could not be started: spawn fake ENOENT\. Is it installed and on the PATH\?$/);
  });
});

describe('messages from the server', () => {
  it('answers what the server asks, whatever its id, and takes in what it only tells', async () => {
    write('a.ts', 'a\n');
    const started = fakeHub(
      standardHandler((message, server) => {
        if (message.method === 'initialized') {
          server.send(
            { jsonrpc: '2.0', id: 'text-id', method: 'workspace/configuration', params: null },
            { jsonrpc: '2.0', id: 7, method: 'workspace/workspaceFolders' },
            { jsonrpc: '2.0', id: 8, method: 'client/registerCapability', params: { registrations: 'none' } },
            { jsonrpc: '2.0', id: 9, method: 'client/registerCapability', params: { registrations: [null, { method: 'textDocument/hover' }] } },
            { jsonrpc: '2.0', id: null, method: 'textDocument/publishDiagnostics', params: null },
            { jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 5 } },
            // Answers to nothing brain asked: one with an id of another kind, one with an unknown number.
            { jsonrpc: '2.0', id: 'zzz', result: 1 },
            { jsonrpc: '2.0', id: 999, result: 1 },
          );
        }
        if (message.method === 'textDocument/hover') server.reply(message, { contents: 'fine' });
      }),
    );
    expect(await started.lsp.hover('a.ts', 1, 1)).toBe('fine');
    const server = first(started);
    const answer = (id: unknown) => server.received.find((message) => message.id === id && message.method === undefined);
    await until(() => answer(9) !== undefined, 'the answers of brain');
    expect([answer('text-id'), answer(7), answer(8), answer(9)].map((message) => message?.result)).toEqual([[], [workspaceFolder(dir)], null, null]);
    // None of the registrations was for problems on request.
    expect(await started.lsp.diagnostics('a.ts', 20)).toEqual([]);
    expect(server.sent('textDocument/diagnostic')).toEqual([]);
  });

  it('reports an error answer without a message as one', async () => {
    write('a.ts', 'a\n');
    const errors: unknown[] = [{ code: 1 }, 'text'];
    const started = fakeHub(standardHandler((message, server) => {
      if (message.method === 'textDocument/hover') server.send({ jsonrpc: '2.0', id: message.id, error: errors.shift() });
    }));
    await expect(started.lsp.hover('a.ts', 1, 1)).rejects.toThrow('The language server "ts" answered textDocument/hover with an error: no message');
    await expect(started.lsp.hover('a.ts', 1, 1)).rejects.toThrow('answered textDocument/hover with an error: no message');
  });

  it('ignores an error of the running process and of its pipes, and reports how it ended', async () => {
    write('a.ts', 'a\n');
    const held: WireMessage[] = [];
    const started = fakeHub(standardHandler((message, server) => {
      if (message.method !== 'textDocument/hover') return;
      if (held.length) server.reply(message, { contents: 'still here' });
      held.push(message);
    }));
    const pending = started.lsp.hover('a.ts', 1, 1).catch((err: unknown) => err);
    await until(() => held.length === 1, 'the first question');
    const server = first(started);
    // A failed kill or a broken pipe of a process that runs is no end of it.
    server.process.emit('error', new Error('kill EPERM'));
    server.process.stdin.emit('error', new Error('write EPIPE'));
    expect(await started.lsp.hover('a.ts', 1, 1)).toBe('still here');

    server.process.stderr.write('giving up\n');
    await new Promise<void>((done) => setImmediate(done));
    server.process.end(null, 'SIGTERM');
    const failure = await pending;
    expect(failure).toBeInstanceOf(LspError);
    expect(failure).toMatchObject({ message: 'The language server "ts" (fake --stdio) ended unexpectedly (signal SIGTERM). Its last output:\ngiving up' });
  });

  it('lets a wait for problems fail when the server ends meanwhile', async () => {
    write('a.ts', 'a\n');
    const started = fakeHub(standardHandler());
    const waiting = started.lsp.diagnostics('a.ts', 20_000);
    await until(() => started.servers.length === 1 && first(started).sent('textDocument/didOpen').length === 1, 'the file to be opened');
    first(started).process.end(5);
    await expect(waiting).rejects.toThrow('ended unexpectedly (exit code 5)');
  });
});

describe('problems that a server reports by itself', () => {
  /** A server that reports problems for every file it is told of, with the version it was told. */
  const reporting: Handler = standardHandler((message, server) => {
    if (message.method !== 'textDocument/didOpen' && message.method !== 'textDocument/didChange') return;
    const textDocument = field(message.params, 'textDocument');
    const uri = String(field(textDocument, 'uri'));
    const version = Number(field(textDocument, 'version'));
    // Also about a file that is not open, and once more about an older text.
    server.send(
      { jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: pathToFileURL(join(dir, 'closed.ts')).href, diagnostics: [problem('closed')] } },
      { jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, version: version - 1, diagnostics: [problem('old')] } },
    );
    setTimeout(() => server.send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [problem(`v${version} of ${uri.slice(-4)}`)] } }), 20);
  });

  it('tells each one waiting the problems of their own file', async () => {
    const a = write('a.ts', 'a\n');
    const b = write('b.ts', 'b\n');
    const started = fakeHub(reporting);
    const [forA, forB] = await Promise.all([started.lsp.diagnostics('a.ts', 20_000), started.lsp.diagnostics('b.ts', 20_000)]);
    expect(forA).toEqual([{ file: a, line: 1, column: 1, severity: 'error', message: 'v1 of a.ts' }]);
    expect(forB).toEqual([{ file: b, line: 1, column: 1, severity: 'error', message: 'v1 of b.ts' }]);
  });

  it('closes a file for the server that is replaced by a folder', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const started = fakeHub(reporting);
    await started.lsp.diagnostics('a.ts', 20_000);
    rmSync(join(dir, 'a.ts'));
    mkdirSync(join(dir, 'a.ts'));
    await started.lsp.diagnostics('b.ts', 20_000);
    expect(first(started).sent('textDocument/didClose')).toEqual([{ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: pathToFileURL(join(dir, 'a.ts')).href } } }]);
  });
});

describe('problems that a server reports on request', () => {
  /** A server that holds every question about problems until the test answers it. */
  interface Holding {
    started: Started;
    /** The questions about problems, in the order they were asked. */
    held: WireMessage[];
    /** Answers a question with a full report of these problems, or with an error. */
    answer: (index: number, items: unknown, error?: boolean) => void;
    /** Answers a question with any result. */
    reply: (index: number, result: unknown) => void;
  }

  /** A server that holds every question about problems until the test answers it. With `registers`, it says only after its start that it takes them. */
  function holding(registers = false): Holding {
    const held: WireMessage[] = [];
    const started = fakeHub(
      standardHandler(
        (message, server) => {
          if (message.method === 'textDocument/diagnostic') held.push(message);
          if (message.method === 'textDocument/hover') server.reply(message, null);
          if (message.method === 'initialized' && registers) {
            server.send({ jsonrpc: '2.0', id: 1, method: 'client/registerCapability', params: { registrations: [{ id: 'd', method: 'textDocument/diagnostic' }] } });
          }
        },
        registers ? { textDocumentSync: 1 } : PULLS,
      ),
    );
    const question = (index: number): WireMessage => {
      const found = held[index];
      if (!found) throw new Error(`There is no question ${index}.`);
      return found;
    };
    const reply = (index: number, result: unknown) => first(started).reply(question(index), result);
    const answer = (index: number, items: unknown, error = false) => {
      if (!error) return reply(index, { kind: 'full', items });
      first(started).send({ jsonrpc: '2.0', id: question(index).id, error: { code: -32803, message: 'busy' } });
    };
    return { started, held, answer, reply };
  }

  /** Changes b.ts, which is open, so that what the server said about any file may no longer hold. */
  async function changeOtherFile(lsp: LspHub, text: string): Promise<void> {
    write('b.ts', text);
    await lsp.hover('b.ts', 1, 1);
  }

  it('asks a server that registers for it only after it started', async () => {
    const a = write('a.ts', 'a\n');
    const { started, held, answer } = holding(true);
    const lsp = started.lsp;
    // The registration comes with the first answers of the server: a question that waits for nothing lets it arrive.
    await lsp.hover('a.ts', 1, 1);
    await until(() => first(started).received.some((message) => message.id === 1 && message.method === undefined), 'the registration to be answered');
    const waiting = lsp.diagnostics('a.ts', 20_000);
    await until(() => held.length === 1, 'the question about problems');
    answer(0, [problem('bad')]);
    expect(await waiting).toEqual([{ file: a, line: 1, column: 1, severity: 'error', message: 'bad' }]);
  });

  it('keeps the problems it knows when the server says they are unchanged', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const { started, held, answer, reply } = holding();
    const lsp = started.lsp;
    await lsp.hover('b.ts', 1, 1);
    const waiting = lsp.diagnostics('a.ts', 20_000);
    await until(() => held.length === 1, 'the first question');
    answer(0, [problem('kept')]);
    expect((await waiting).map((item) => item.message)).toEqual(['kept']);

    await changeOtherFile(lsp, 'b changed\n');
    const again = lsp.diagnostics('a.ts', 20_000);
    await until(() => held.length === 2, 'the second question');
    reply(1, { kind: 'unchanged', resultId: '1' });
    expect((await again).map((item) => item.message)).toEqual(['kept']);
  });

  it('asks again while someone waits, when the files changed before the answer came', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const { started, held, answer } = holding();
    await started.lsp.hover('b.ts', 1, 1);
    const waiting = started.lsp.diagnostics('a.ts', 20_000);
    await until(() => held.length === 1, 'the first question');
    await changeOtherFile(started.lsp, 'b changed\n');
    // The answer is about the files as they were: not taken, and asked again.
    answer(0, [problem('stale')]);
    await until(() => held.length === 2, 'the second question');
    answer(1, []);
    expect(await waiting).toEqual([]);
  });

  it('does not ask again for nobody, and asks on the next call instead', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const { started, held, answer } = holding();
    const lsp = started.lsp;
    await lsp.hover('b.ts', 1, 1);
    expect(await lsp.diagnostics('a.ts', 20)).toEqual([]);
    await changeOtherFile(lsp, 'b changed\n');
    answer(0, [problem('stale')]);
    // The answer and the next one travel the same way: once this one is back, the answer was taken in.
    await lsp.hover('b.ts', 1, 1);
    expect(held).toHaveLength(1);

    const waiting = lsp.diagnostics('a.ts', 20_000);
    await until(() => held.length === 2, 'the question of the next call');
    answer(1, [problem('fresh')]);
    expect((await waiting).map((item) => item.message)).toEqual(['fresh']);
  });

  it('drops answers to older questions when a newer one was asked, and asks again after a failed one', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const { started, held, answer } = holding();
    const lsp = started.lsp;
    await lsp.hover('b.ts', 1, 1);
    await lsp.diagnostics('a.ts', 20);
    await changeOtherFile(lsp, 'b changed\n');
    await lsp.diagnostics('a.ts', 20);
    await changeOtherFile(lsp, 'b changed again\n');
    const newest = lsp.diagnostics('a.ts', 20_000);
    await until(() => held.length === 3, 'the newest question');
    // The older questions are answered, or fail, only now: neither counts.
    answer(0, [problem('older')]);
    answer(1, [], true);
    answer(2, [problem('newest')]);
    expect((await newest).map((item) => item.message)).toEqual(['newest']);

    // The current question fails: the next call asks again, and tells what is known meanwhile.
    await changeOtherFile(lsp, 'b changed once more\n');
    expect((await lsp.diagnostics('a.ts', 20)).map((item) => item.message)).toEqual(['newest']);
    answer(3, [], true);
    await lsp.hover('b.ts', 1, 1);
    expect(held).toHaveLength(4);
    expect((await lsp.diagnostics('a.ts', 0)).map((item) => item.message)).toEqual(['newest']);
    expect(held).toHaveLength(5);
  });

  it('forgets the answer about a file that is gone meanwhile', async () => {
    write('a.ts', 'a\n');
    write('b.ts', 'b\n');
    const { started, held, answer } = holding();
    const lsp = started.lsp;
    await lsp.hover('b.ts', 1, 1);
    expect(await lsp.diagnostics('a.ts', 20)).toEqual([]);
    rmSync(join(dir, 'a.ts'));
    await lsp.hover('b.ts', 1, 1);
    answer(0, [problem('gone')]);
    await lsp.hover('b.ts', 1, 1);
    write('a.ts', 'a\n');
    // Asked without waiting: what is known at once, and the old answer is not part of it.
    expect(await lsp.diagnostics('a.ts', 0)).toEqual([]);
    expect(held).toHaveLength(2);
  });
});

describe('stopping a server', () => {
  it('kills a server that refuses to shut down', async () => {
    write('a.ts', 'a\n');
    const started = fakeHub((message, server) => {
      if (message.method === 'shutdown') server.send({ jsonrpc: '2.0', id: message.id, error: { code: 1, message: 'no' } });
      else if (message.id !== undefined) server.reply(message, message.method === 'initialize' ? { capabilities: {} } : null);
    });
    expect(await started.lsp.documentSymbols('a.ts')).toEqual([]);
    await started.lsp.close();
    expect(first(started).process.kills).toEqual(['SIGKILL']);
    expect(first(started).sent('exit')).toHaveLength(1);
  });

  it('kills a server that agrees to shut down but does not end', async () => {
    write('a.ts', 'a\n');
    // It answers everything, and ignores `exit`.
    const started = fakeHub((message, server) => {
      if (message.id !== undefined) server.reply(message, message.method === 'initialize' ? { capabilities: {} } : null);
    });
    expect(await started.lsp.documentSymbols('a.ts')).toEqual([]);
    const before = Date.now();
    await started.lsp.close();
    expect(Date.now() - before).toBeGreaterThanOrEqual(900);
    expect(first(started).process.kills).toEqual(['SIGKILL']);
  });

  it('ends the process tree with taskkill on Windows, and waits for it', async () => {
    write('a.ts', 'a\n');
    const started = fakeHub(
      (message, server) => {
        if (message.method === 'initialize') server.reply(message, { capabilities: {} });
      },
      { platform: 'win32', requestTimeoutMs: 50 },
    );
    await started.lsp.documentSymbols('a.ts').catch(() => undefined);
    await started.lsp.close();
    expect(started.calls.map((call) => [call.command, ...call.args])).toEqual([
      ['fake', '--stdio'],
      ['taskkill', '/pid', '1001', '/T', '/F'],
    ]);
    expect(first(started).process.exitCode).toBe(1);
  });

  it('gives up on questions it cannot send any more', async () => {
    write('a.ts', 'a\n');
    const started = fakeHub(standardHandler(), { requestTimeoutMs: 50 });
    await started.lsp.diagnostics('a.ts', 0);
    first(started).process.stdin.destroy();
    await expect(started.lsp.hover('a.ts', 1, 1)).rejects.toThrow('The language server "ts" did not answer textDocument/hover within 0.05 seconds.');
    await started.lsp.close();
    expect(first(started).process.kills).toEqual(['SIGKILL']);
  });

  it('refuses everything once it was stopped', async () => {
    const path = write('a.ts', 'a\n');
    const server = new FakeServer(new FakeProcess(), standardHandler());
    const connection = new Connection('ts', TS, dir, { limits: { request: 1000, initialize: 1000 }, platform: 'linux', spawn: () => server.process });
    await connection.ready;
    await Promise.all([connection.stop(), connection.stop()]);
    expect(() => connection.sync(path, 'typescript')).toThrow('The language server "ts" was stopped.');
    await expect(connection.problemsOf(path, 100)).rejects.toThrow('was stopped');
    await expect(connection.request('workspace/symbol', { query: '' })).rejects.toThrow('was stopped');
    expect(server.sent('shutdown')).toHaveLength(1);
  });
});

describe('which server, and how its answers are spelled', () => {
  it('takes the longest matching file ending, with or without its dot, and ignores a server without endings', () => {
    const lsp = new LspHub(dir, {
      ts: { command: 'ts', extensionToLanguage: { '.d.ts': 'declarations', TS: 'typescript', '.': 'nothing' } },
      // The configuration of the user is not checked against the type.
      none: JSON.parse('{"command":"none"}') as LspServerConfig,
    });
    expect(lsp.names).toEqual(['ts', 'none']);
    expect(['a.D.TS', 'b.ts', 'c', '.'].map((file) => lsp.handles(file))).toEqual([true, true, false, false]);
  });

  it('tells the server the language of the longest ending', async () => {
    write('types.d.ts', 'declare const a: number;\n');
    const started = fakeHub(standardHandler((message, server) => (message.id === undefined ? undefined : server.reply(message, []))), { servers: { ts: { ...TS, extensionToLanguage: { '.ts': 'typescript', '.d.ts': 'declarations' } } } });
    await started.lsp.documentSymbols('types.d.ts');
    expect(first(started).sent('textDocument/didOpen')[0]?.params).toMatchObject({ textDocument: { languageId: 'declarations' } });
  });

  it('spells the files of answers in the project the way brain does on Windows, and as they come elsewhere', async () => {
    write('a.ts', 'a\n');
    const shouted = join(dir.toUpperCase(), 'a.ts');
    const outside = join(parse(dir).root, 'elsewhere', 'b.ts');
    const answer: Handler = standardHandler((message, server) => {
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
      if (message.method === 'textDocument/definition') server.reply(message, [{ uri: pathToFileURL(shouted).href, range }, { uri: pathToFileURL(outside).href, range }]);
    });
    const windows = fakeHub(answer, { platform: 'win32' });
    expect((await windows.lsp.definition('a.ts', 1, 1)).map((location) => location.file)).toEqual([join(dir, 'a.ts'), outside]);
    const linux = fakeHub(answer, { platform: 'linux' });
    expect((await linux.lsp.definition('a.ts', 1, 1)).map((location) => location.file)).toEqual([shouted, outside]);
  });

  it('lists the symbols of the servers that answer, and fails only when none did', async () => {
    write('a.ts', 'a\n');
    write('b.py', 'b\n');
    const symbol = { name: 'Found', kind: 5, location: { uri: pathToFileURL(join(dir, 'a.ts')).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } } };
    let pyAnswers = false;
    const started = fakeHub(
      standardHandler((message, server) => {
        if (message.method === 'textDocument/documentSymbol') return server.reply(message, []);
        if (message.method !== 'workspace/symbol') return;
        // The Python server is the one started first.
        const python = server === started.servers[0];
        if (python && pyAnswers) server.reply(message, []);
        else if (python) server.send({ jsonrpc: '2.0', id: message.id, error: { message: 'no index yet' } });
        else server.reply(message, [symbol]);
      }),
      { servers: { ts: TS, py: { command: 'py', extensionToLanguage: { '.py': 'python' } } } },
    );
    await started.lsp.documentSymbols('b.py');
    await expect(started.lsp.workspaceSymbols('F')).rejects.toThrow('The language server "py" answered workspace/symbol with an error: no index yet');
    await started.lsp.documentSymbols('a.ts');
    expect(await started.lsp.workspaceSymbols('F')).toEqual([{ name: 'Found', kind: 'class', file: join(dir, 'a.ts'), line: 1, column: 1 }]);
    pyAnswers = true;
    expect(await started.lsp.workspaceSymbols('F')).toHaveLength(1);
  });
});
