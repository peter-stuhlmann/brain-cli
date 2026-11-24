import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { field, SYMBOL_KINDS, toDiagnostics, uriToPath } from './lsp-convert.js';
import { encodeMessage, MessageReader, type WireMessage } from './lsp-framing.js';
import { killProcess, launchServer, type ProcessOptions, type ServerProcess } from './lsp-process.js';
import { LspError, reason, type LspDiagnostic, type LspServerConfig } from './lsp-types.js';

/**
 * One started language server: its process, the requests it has not answered yet, what it
 * was told about files, and the problems it reported for them.
 */

/** How long a server may take, in milliseconds: to answer a request, and to answer `initialize`. */
interface ConnectionLimits {
  request: number;
  initialize: number;
}

export interface ConnectionOptions extends ProcessOptions {
  limits: ConnectionLimits;
}

/** How long a server gets to answer `shutdown`, to end after `exit`, and to be gone after it was killed. */
const SHUTDOWN_WAIT_MS = 2000;
const EXIT_WAIT_MS = 1000;
const KILL_WAIT_MS = 3000;
/** How long the last output of a server that has ended is waited for. */
const LAST_OUTPUT_MS = 200;
/**
 * How long a server must have been quiet about a file before its problems are taken as told.
 * Some report in steps, mistakes in the syntax first and those in the types a moment later.
 */
export const SETTLE_MS = 150;

interface Pending {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: LspError) => void;
  timer: NodeJS.Timeout;
}

/** A file the server was told the text of. */
interface OpenDocument {
  path: string;
  uri: string;
  version: number;
  text: string;
  /** When the file was written and how long it was when its text was read, to see cheaply that it has not changed. */
  stamp?: string | undefined;
  /** The server has reported its problems with the file since it was last told of a change. */
  checked: boolean;
  /** When it did so last (as `Date.now()`); 0 for an answer to a question, which is complete at once. */
  reportedAt: number;
  /** The state of the open files (the count of their changes) for which the server was asked for the problems of this one. */
  asked?: number | undefined;
}

/** Someone waiting for the server's problems with a file. */
interface Waiter {
  key: string;
  /** The server has reported on the file. */
  heard: () => void;
  /** The wait is over: with what is known, or with the failure of the server. */
  settle: (failure?: LspError) => void;
}

/** One spelling for every way to write the same path, to look files up by: Windows does not tell upper from lower case. */
export function pathKey(path: string, platform: NodeJS.Platform): string {
  const full = resolve(path);
  return platform === 'win32' ? full.toLowerCase() : full;
}

/** The project folder as the protocol names a workspace folder. The root of a drive has no name of its own: it goes by its path. */
export function workspaceFolder(cwd: string): { uri: string; name: string } {
  return { uri: pathToFileURL(cwd).href, name: basename(cwd) || cwd };
}

/** When a file was written last and how long it is: a cheap sign of a change. Undefined when the file is not there. */
function stampOf(path: string): string | undefined {
  try {
    const stats = statSync(path);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return undefined;
  }
}

/** The text of a file as an editor would hand it to a server. */
function readText(path: string): string {
  const text = readFileSync(path, 'utf8');
  // A byte order mark is not part of the text: with it, the columns of the first line would be off by one.
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The text of a file, or undefined when it cannot be read (any more). */
function textIfReadable(path: string): string | undefined {
  try {
    return readText(path);
  } catch {
    return undefined;
  }
}

/** Waits until the promise is settled, but no longer than `ms`. */
function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    void promise.then(() => {
      clearTimeout(timer);
      done();
    });
  });
}

export class Connection {
  /** Set once the server is of no use any more: it could not be started, it ended, or it was stopped. */
  failure?: LspError;
  /** Settled when the server has answered `initialize`. */
  readonly ready: Promise<void>;
  /** Settled when the process is no more, or never came to be. */
  readonly gone: Promise<void>;
  /** Settles `gone`. Set by the executor of that promise, which runs at once in the constructor. */
  private left!: () => void;
  private child?: ServerProcess;
  private initialized = false;
  /** The server reports the problems of a file when asked (`textDocument/diagnostic`); some do so only then. */
  private pulls = false;
  /** Settled when the process was killed; undefined while it was not. */
  private killed?: Promise<void>;
  /** How often the server was told of a change to an open file. */
  private edits = 0;
  private readonly reader = new MessageReader();
  private lastId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly documents = new Map<string, OpenDocument>();
  private readonly problems = new Map<string, LspDiagnostic[]>();
  private readonly waiting = new Set<Waiter>();
  private complaints = '';
  private lastOutput?: NodeJS.Timeout;
  private stopping?: Promise<void>;

  constructor(
    private readonly name: string,
    private readonly config: LspServerConfig,
    private readonly cwd: string,
    private readonly options: ConnectionOptions,
  ) {
    this.gone = new Promise((done) => (this.left = done));
    this.ready = this.start();
    // Whoever uses the server waits for this and hears of a failure there.
    this.ready.catch(() => undefined);
  }

  private get title(): string {
    return `The language server "${this.name}"`;
  }

  /** The server by name and command, for messages about starting and ending it. */
  private get label(): string {
    return `${this.title} (${[this.config.command, ...(this.config.args ?? [])].join(' ')})`;
  }

  private get running(): boolean {
    const child = this.child;
    return child !== undefined && child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  }

  private async start(): Promise<void> {
    try {
      this.launch();
      const folder = workspaceFolder(this.cwd);
      const kinds = SYMBOL_KINDS.map((_, index) => index + 1);
      const result = await this.request(
        'initialize',
        {
          processId: process.pid,
          clientInfo: { name: 'brain' },
          rootPath: this.cwd,
          rootUri: folder.uri,
          workspaceFolders: [folder],
          initializationOptions: this.config.initializationOptions,
          capabilities: {
            general: { positionEncodings: ['utf-16'] },
            workspace: { configuration: true, workspaceFolders: true, symbol: { symbolKind: { valueSet: kinds } } },
            textDocument: {
              synchronization: { didSave: false },
              definition: { linkSupport: true },
              references: {},
              hover: { contentFormat: ['markdown', 'plaintext'] },
              documentSymbol: { hierarchicalDocumentSymbolSupport: true, symbolKind: { valueSet: kinds } },
              publishDiagnostics: { versionSupport: true },
              diagnostic: { relatedDocumentSupport: false },
            },
          },
        },
        this.options.limits.initialize,
      );
      this.pulls = Boolean(field(field(result, 'capabilities'), 'diagnosticProvider'));
      this.notify('initialized', {});
      this.initialized = true;
    } catch (err) {
      // A server that did not come up is of no use: end it, so that the next use starts a new one.
      const failure = this.failure ?? (err instanceof LspError ? err : new LspError(`${this.label} could not be started: ${reason(err)}`));
      this.fail(failure);
      void this.kill();
      if (!this.running) this.left();
      throw failure;
    }
  }

  private launch(): void {
    const child = launchServer(this.config, this.cwd, this.options);
    this.child = child;

    child.on('error', (err) => {
      // A process that runs reports its end itself; this is about one that never started.
      if (child.pid !== undefined) return;
      const missing = field(err, 'code') === 'ENOENT';
      this.fail(new LspError(`${this.label} could not be started: ${err.message}.${missing ? ' Is it installed and on the PATH?' : ''}`));
      this.left();
    });
    let how = '';
    const ended = (): void => {
      clearTimeout(this.lastOutput);
      this.fail(new LspError(`${this.label} ended unexpectedly (${how}).${this.lastWords()}`));
    };
    child.once('exit', (code, signal) => {
      how = signal ? `signal ${signal}` : `exit code ${code}`;
      this.left();
      // What it wrote just before it ended may still be on its way: wait for its output to close, but not for long.
      this.lastOutput = setTimeout(ended, LAST_OUTPUT_MS);
    });
    child.once('close', ended);
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const message of this.reader.push(chunk)) this.dispatch(message);
    });
    // What the server logs is read, so that it never waits for a reader, and its end is kept for the message about a crash.
    child.stderr?.on('data', (chunk: Buffer) => {
      this.complaints = (this.complaints + chunk.toString('utf8')).slice(-2000);
    });
    // A pipe to a process that has ended reports an error. The end itself is reported by the process.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on('error', () => undefined);
  }

  /** The last lines the server wrote to its error output, for the message about its end. */
  private lastWords(): string {
    const lines = this.complaints.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean).slice(-10).join('\n');
    return lines ? ` Its last output:\n${lines.slice(-1000)}` : '';
  }

  /** Marks the server as of no use and lets everything that waits for it fail. */
  private fail(error: LspError): void {
    if (this.failure) return;
    this.failure = error;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    for (const waiter of [...this.waiting]) waiter.settle(error);
    // A server started later knows nothing of what this one was told.
    this.documents.clear();
    this.problems.clear();
  }

  /** Kills the process, once. Settled when the kill has been carried out. */
  private kill(): Promise<void> {
    const child = this.child;
    if (!this.killed && child && this.running) this.killed = killProcess(child, this.options);
    return this.killed ?? Promise.resolve();
  }

  /** Ends the server: asks it to shut down, and kills it when it does not go. Waits until the process is gone. */
  stop(): Promise<void> {
    return (this.stopping ??= this.end());
  }

  private async end(): Promise<void> {
    let agreed = false;
    if (this.running && this.initialized && !this.failure) {
      agreed = await this.request('shutdown', undefined, Math.min(SHUTDOWN_WAIT_MS, this.options.limits.request)).then(
        () => true,
        () => false,
      );
      this.notify('exit');
    }
    this.fail(new LspError(`${this.title} was stopped.`));
    if (agreed) await within(this.gone, EXIT_WAIT_MS);
    // A server started through a wrapper may still be there when the wrapper is gone: the kill makes sure of the whole tree.
    await within(Promise.all([this.kill(), this.gone]), KILL_WAIT_MS);
    clearTimeout(this.lastOutput);
    for (const stream of [this.child?.stdin, this.child?.stdout, this.child?.stderr]) stream?.destroy();
  }

  /** Asks the server and waits for its answer, but no longer than the time limit. */
  request(method: string, params?: unknown, limitMs = this.options.limits.request): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method !== 'initialize') this.notify('$/cancelRequest', { id });
        reject(new LspError(`${method === 'initialize' ? this.label : this.title} did not answer ${method} within ${limitMs / 1000} seconds.`));
      }, limitMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: WireMessage): void {
    const stdin = this.child?.stdin;
    if (stdin?.writable) stdin.write(encodeMessage(message));
  }

  private dispatch(message: WireMessage): void {
    const { id, method } = message;
    if (typeof method === 'string') {
      if (typeof id === 'number' || typeof id === 'string') this.answer(id, method, message.params);
      else this.notified(method, message.params);
      return;
    }
    // brain numbers its requests: an answer with another id, or one that came after its time limit, answers nothing that waits.
    const request = typeof id === 'number' ? this.pending.get(id) : undefined;
    if (typeof id !== 'number' || !request) return;
    this.pending.delete(id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new LspError(`${this.title} answered ${request.method} with an error: ${String(field(message.error, 'message') ?? 'no message')}`));
    else request.resolve(message.result);
  }

  /** Answers what the server asks of the client, so that it does not wait forever. */
  private answer(id: number | string, method: string, params: unknown): void {
    switch (method) {
      case 'workspace/configuration': {
        // No settings are kept for servers: each one asked for is "not set".
        const items = field(params, 'items');
        this.write({ jsonrpc: '2.0', id, result: Array.isArray(items) ? items.map(() => null) : [] });
        return;
      }
      case 'workspace/workspaceFolders':
        this.write({ jsonrpc: '2.0', id, result: [workspaceFolder(this.cwd)] });
        return;
      case 'client/registerCapability': {
        // A server may say only now that it reports the problems of a file on request.
        const registrations = field(params, 'registrations');
        if (Array.isArray(registrations) && registrations.some((one) => field(one, 'method') === 'textDocument/diagnostic')) this.pulls = true;
        this.write({ jsonrpc: '2.0', id, result: null });
        return;
      }
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
        this.write({ jsonrpc: '2.0', id, result: null });
        return;
      default:
        this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  /** Takes note of the problems the server reports for a file. Other notifications are of no interest. */
  private notified(method: string, params: unknown): void {
    if (method !== 'textDocument/publishDiagnostics') return;
    const uri = field(params, 'uri');
    if (typeof uri !== 'string') return;
    const file = uriToPath(uri);
    const key = pathKey(file, this.options.platform);
    this.problems.set(key, toDiagnostics(file, field(params, 'diagnostics')));
    const document = this.documents.get(key);
    if (!document) return;
    // A report on an older text is kept, but the one on the current text is still to come.
    const version = field(params, 'version');
    if (typeof version === 'number' && version < document.version) return;
    this.reported(key, document, Date.now());
  }

  /** The server has said what it thinks of the current text of a file: whoever waits for that hears of it. */
  private reported(key: string, document: OpenDocument, at: number): void {
    document.checked = true;
    document.reportedAt = at;
    for (const waiter of [...this.waiting]) if (waiter.key === key) waiter.heard();
  }

  /** Asks a server that reports problems on request for those of a file. Its answer counts like a report it sent by itself. */
  private pull(key: string, document: OpenDocument): void {
    const state = this.edits;
    document.asked = state;
    this.request('textDocument/diagnostic', { textDocument: { uri: document.uri } }).then(
      (report) => {
        if (document.asked !== state || this.documents.get(key) !== document) return;
        if (this.edits !== state) {
          // An answer from before a change says nothing about the files as they are now: ask again while someone waits.
          if ([...this.waiting].some((waiter) => waiter.key === key)) this.pull(key, document);
          return;
        }
        const items = field(report, 'items');
        if (Array.isArray(items)) this.problems.set(key, toDiagnostics(document.path, items));
        this.reported(key, document, 0);
      },
      () => {
        // No answer this time: ask again on the next occasion.
        if (document.asked === state) document.asked = undefined;
      },
    );
  }

  /** The server was told of a change: what it said about any open file before may no longer hold. */
  private outdated(): void {
    this.edits += 1;
    for (const document of this.documents.values()) document.checked = false;
  }

  /** Sends the server the whole text of an open file again when it differs from what was sent last. */
  private change(document: OpenDocument, text: string): void {
    if (document.text === text) return;
    document.version += 1;
    document.text = text;
    this.notify('textDocument/didChange', { textDocument: { uri: document.uri, version: document.version }, contentChanges: [{ text }] });
    this.outdated();
  }

  /**
   * Tells the server of every open file that has changed on disk. A server takes the text of
   * an open file from the client and no longer reads it itself, so without this an edit to
   * one file would be missing from what it says about another. `except` is a file the
   * caller looks after itself.
   */
  refresh(except?: string): void {
    for (const [key, document] of this.documents) {
      if (key === except) continue;
      const stamp = stampOf(document.path);
      if (stamp === document.stamp) continue;
      const text = stamp === undefined ? undefined : textIfReadable(document.path);
      if (text === undefined) {
        // The file is gone: the server need not keep it open.
        this.documents.delete(key);
        this.problems.delete(key);
        this.notify('textDocument/didClose', { textDocument: { uri: document.uri } });
        this.outdated();
        continue;
      }
      document.stamp = stamp;
      this.change(document, text);
    }
  }

  /**
   * Makes sure the server knows the text of a file as it is on disk now: opens it the first
   * time, and sends the whole text again when it differs from what was sent last.
   */
  sync(path: string, language: string): OpenDocument {
    if (this.failure) throw this.failure;
    const key = pathKey(path, this.options.platform);
    this.refresh(key);
    const stamp = stampOf(path);
    let text: string;
    try {
      text = readText(path);
    } catch (err) {
      throw new LspError(field(err, 'code') === 'ENOENT' ?`The file ${path} does not exist.` : `Cannot read ${path}: ${reason(err)}`);
    }
    const known = this.documents.get(key);
    if (known) {
      known.stamp = stamp;
      this.change(known, text);
      return known;
    }
    const document: OpenDocument = { path, uri: pathToFileURL(path).href, version: 1, text, stamp, checked: false, reportedAt: 0 };
    this.documents.set(key, document);
    this.notify('textDocument/didOpen', { textDocument: { uri: document.uri, languageId: language, version: 1, text } });
    return document;
  }

  /**
   * The problems the server has reported for a file. When its report since the last change it
   * was told of is still to come, or has only just come and more may follow, waits for it,
   * but no longer than `waitMs`.
   */
  problemsOf(path: string, waitMs: number): Promise<LspDiagnostic[]> {
    if (this.failure) return Promise.reject(this.failure);
    const key = pathKey(path, this.options.platform);
    const known = (): LspDiagnostic[] => (this.problems.get(key) ?? []).map((problem) => ({ ...problem, file: path }));
    const document = this.documents.get(key);
    if (document && this.pulls && document.asked !== this.edits) {
      document.checked = false;
      this.pull(key, document);
    }
    if (!document || !(waitMs > 0)) return Promise.resolve(known());
    // How much longer the server must stay quiet about the file before its report counts as complete.
    const unsettled = (): number => SETTLE_MS - (Date.now() - document.reportedAt);
    if (document.checked && unsettled() <= 0) return Promise.resolve(known());
    return new Promise((resolve, reject) => {
      let quiet: NodeJS.Timeout | undefined;
      const waiter: Waiter = {
        key,
        heard: () => {
          clearTimeout(quiet);
          const rest = unsettled();
          if (rest <= 0) waiter.settle();
          else quiet = setTimeout(() => waiter.settle(), rest);
        },
        settle: (failure) => {
          clearTimeout(limit);
          clearTimeout(quiet);
          this.waiting.delete(waiter);
          if (failure) reject(failure);
          else resolve(known());
        },
      };
      const limit = setTimeout(() => waiter.settle(), waitMs);
      this.waiting.add(waiter);
      if (document.checked) waiter.heard();
    });
  }
}
