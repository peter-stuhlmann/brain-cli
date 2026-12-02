import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { ChatViews } from './chat-view.js';
import { startBrain, type StartBrain } from './chat-session.js';
import type { Disposable, DocumentLike, EditorApi, ExtensionContextLike, RangeLike, TabChangeLike, TabLike, TerminalLike, UriLike } from './editor-api.js';
import { fileReference, lineRange } from './references.js';
import {
  absoluteFile,
  bearerToken,
  diffIdFrom,
  diffIdOf,
  hostAllowed,
  JSON_HEADERS,
  parseJson,
  readBody,
  reason,
  RequestProblem,
  sameToken,
  sendJson,
  toDiagnostic,
  type Diagnostic,
  type RequestBody,
} from './requests.js';

/**
 * brain for VS Code: lets the terminal agent `brain` see what the user sees in the editor.
 *
 * When a window opens, this extension starts a small web server that only this machine
 * can reach, and writes down where it is, and the secret needed to talk to it, in the
 * lock file `<brain's folder>/ide/<port>.json`. brain reads that file and can then ask
 * for the file and selection in front, for the problems the editor found, to open a
 * file, and to show a proposed change as a diff that the user accepts or rejects.
 *
 * The extension never changes a file itself: it only reports what the user decided.
 *
 * The bridge is handed the editor's API, so that it can run without an editor (the tests
 * of brain do that); `extension.ts` hands it the real one.
 */

/** The scheme of the documents made up for a diff: the proposed content, and the empty left side of a new file. */
const DIFF_SCHEME = 'brain-diff';
/** True while a diff waits for a decision; the accept and reject commands show only then. */
const DIFF_CONTEXT_KEY = 'brain.diffActive';
/** Raised when requests or answers change in a way an older brain would not understand. */
const PROTOCOL_VERSION = 1;
/** How long a question about a change of the selection is held when the client names no time. */
const DEFAULT_WAIT_MS = 25_000;
const MAX_WAIT_MS = 60_000;
/** Changes of the selection are collected for this long, so that dragging the mouse is one change and not fifty. */
const SELECTION_SETTLE_MS = 100;
/** A waiting diff sends a blank this often, so that the client knows the editor is still there. */
const HEARTBEAT_MS = 15_000;

/** What can be set instead of the real thing, for tests. */
export interface BridgeOptions {
  /** Instead of SELECTION_SETTLE_MS. */
  selectionSettleMs?: number;
  /** Instead of HEARTBEAT_MS. */
  heartbeatMs?: number;
  /** Instead of `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Instead of the user's home folder. */
  homeDir?: string;
  /** Instead of `process.platform`. */
  platform?: NodeJS.Platform;
  /** Instead of starting brain as a process for the chat window. */
  startBrain?: StartBrain;
}

/** The file in front, what is selected in it, and the open files. */
interface Selection {
  openFiles: string[];
  file?: string;
  text?: string;
  startLine?: number;
  endLine?: number;
}

type Outcome = 'accepted' | 'rejected' | 'closed';

/** A proposed change that waits for the user. */
interface PendingDiff {
  readonly id: string;
  readonly proposed: string;
  /** The file as the editor has it, or an empty document for a file that does not exist yet. */
  readonly left: UriLike;
  readonly right: UriLike;
  readonly decided: Promise<Outcome>;
  /** Settles the diff once, whoever is first, and takes its tab out of the editor. */
  decide(outcome: Outcome): Promise<void>;
}

/** What a route gets of its request. */
interface Call {
  query: URLSearchParams;
  body: RequestBody;
  response: ServerResponse;
}

/** A route answers with what is sent as JSON, or with undefined when it wrote its answer itself. */
type Route = (call: Call) => unknown;

/** The folder brain keeps its files in: the same rule as in brain itself. */
export function configDir(env: NodeJS.ProcessEnv, home: string): string {
  return env.BRAIN_CONFIG_DIR || join(home, '.brain');
}

export class Bridge<Tab extends TabLike = TabLike, Doc extends DocumentLike = DocumentLike, Range extends RangeLike = RangeLike> {
  private readonly settleMs: number;
  private readonly heartbeatMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly startBrain: StartBrain;
  /** The chat windows; there once the extension is active. */
  chat: ChatViews | undefined;
  /** The secret every request must carry. It is new for every window and every start. */
  readonly token = randomBytes(32).toString('hex');
  port = 0;
  lockFile: string | undefined;
  private server: Server | undefined;
  private stopped = false;
  private readonly disposables: Disposable[] = [];
  /** The diffs that wait for a decision, by id. */
  private readonly diffs = new Map<string, PendingDiff>();
  /** Counts the changes of the selection, so that a client can ask for "anything after the one I know". */
  revision = 1;
  /** The selection that `revision` stands for. */
  private published: Selection = { openFiles: [] };
  /** Set while the extension waits for the cursor to settle before it looks at the selection. */
  settleTimer: NodeJS.Timeout | undefined;
  /** The requests that wait for the selection to change. */
  readonly waiters = new Set<(changed: boolean) => void>();
  /** The terminal "Start in terminal" opened, while it is open. */
  private terminal: TerminalLike | undefined;
  private readonly routes: Record<string, Route> = {
    'GET /status': () => this.status(),
    'GET /selection': () => this.selectionNow(),
    'GET /selection/wait': (call) => this.waitForSelection(call),
    'GET /diagnostics': (call) => ({ diagnostics: this.diagnostics(call.query.get('file')) }),
    'POST /open': (call) => this.openFile(call.body),
    'POST /diff': (call) => this.showDiff(call),
    'POST /diff/close': (call) => this.closeDiff(call.body),
  };

  /** `vscode` is the editor's API: the module `vscode`, or a stand-in for it. */
  constructor(
    private readonly vscode: EditorApi<Tab, Doc, Range>,
    options: BridgeOptions = {},
  ) {
    this.settleMs = options.selectionSettleMs ?? SELECTION_SETTLE_MS;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? homedir();
    this.platform = options.platform ?? process.platform;
    this.startBrain = options.startBrain ?? startBrain;
  }

  // ---------------------------------------------------------------- start and stop

  /** Registers the commands, starts the server and writes the lock file. */
  async activate(context: ExtensionContextLike): Promise<void> {
    const { commands, window, workspace } = this.vscode;
    const chat = new ChatViews(this.vscode, context.extensionUri, {
      port: () => this.port,
      command: () => this.brainCommand(),
      selectionLabel: () => this.selectionLabel(),
      startTerminal: () => this.startInTerminal(),
      configDir: configDir(this.env, this.homeDir),
      env: this.env,
      platform: this.platform,
      start: this.startBrain,
    });
    this.chat = chat;
    this.disposables.push(
      chat.register(),
      { dispose: () => chat.dispose() },
      commands.registerCommand('brain.openChat', () => void chat.openInTab()),
      commands.registerCommand('brain.start', () => this.startInTerminal()),
      commands.registerCommand('brain.insertReference', () => this.insertFileReference()),
      commands.registerCommand('brain.acceptDiff', (uri) => this.decideByCommand('accepted', uri)),
      commands.registerCommand('brain.rejectDiff', (uri) => this.decideByCommand('rejected', uri)),
      workspace.registerTextDocumentContentProvider(DIFF_SCHEME, { provideTextDocumentContent: (uri) => this.diffContent(uri) }),
      window.onDidChangeTextEditorSelection(() => this.selectionMayHaveChanged()),
      window.onDidChangeActiveTextEditor(() => this.selectionMayHaveChanged()),
      window.tabGroups.onDidChangeTabs((event) => this.tabsChanged(event)),
      window.onDidCloseTerminal((terminal) => this.terminalClosed(terminal)),
      workspace.onDidChangeWorkspaceFolders(() => this.writeLockFile()),
    );
    context.subscriptions.push({ dispose: () => this.deactivate() });
    this.showWhetherDiffActive();
    this.published = this.currentSelection();
    await this.listen();
    // Switched off while the server was starting: it must not stay behind.
    if (this.stopped) return this.stopListening();
    this.writeLockFile();
  }

  /** Closes every waiting diff, removes the lock file and stops the server. */
  async deactivate(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.settleTimer);
    for (const diff of [...this.diffs.values()]) void diff.decide('closed');
    for (const wake of [...this.waiters]) wake(false);
    for (const item of this.disposables.splice(0)) item.dispose();
    this.removeLockFile();
    // The answers above are written in the next turn of the event loop; only then are the connections cut.
    await new Promise((resolve) => setImmediate(resolve));
    await this.stopListening();
  }

  private listen(): Promise<void> {
    const server = createServer((request, response) => this.serve(request, response));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        // A server on a TCP port has an address with a port: Node gives a text only for a pipe or socket file.
        this.port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  private stopListening(): Promise<void> {
    const server = this.server;
    if (!server?.listening) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  // ---------------------------------------------------------------- lock file

  private workspaceFolders(): string[] {
    return (this.vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
  }

  private ideName(): string {
    return this.vscode.env.appName || 'VS Code';
  }

  /** Writes down where this window's server is and its token, readable for the user alone. Written again when the folders change. */
  private writeLockFile(): void {
    // The folders may change before the server listens: the file is written once it does.
    if (!this.port) return;
    const folder = join(configDir(this.env, this.homeDir), 'ide');
    const file = join(folder, `${this.port}.json`);
    const content = { port: this.port, pid: process.pid, token: this.token, ideName: this.ideName(), workspaceFolders: this.workspaceFolders() };
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
      // An existing file keeps its mode when it is written again; Windows has no such modes.
      if (this.platform !== 'win32') chmodSync(file, 0o600);
      this.lockFile = file;
    } catch (error) {
      this.tell('showWarningMessage', `brain will not find this window: ${file} could not be written (${reason(error)}).`);
    }
  }

  private removeLockFile(): void {
    if (!this.lockFile) return;
    try {
      rmSync(this.lockFile, { force: true });
    } catch {
      // brain removes lock files whose process is gone
    }
    this.lockFile = undefined;
  }

  // ---------------------------------------------------------------- requests

  private serve(request: IncomingMessage, response: ServerResponse): void {
    this.answer(request, response).catch((error: unknown) => this.refuse(response, error));
  }

  /** Checks where a request is addressed to and its token, then hands it to its route. */
  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!hostAllowed(request.headers.host, this.port)) throw new RequestProblem(403, 'Only requests addressed to 127.0.0.1 are answered.');
    if (!sameToken(bearerToken(request.headers.authorization), this.token)) throw new RequestProblem(401, 'The token is missing or wrong.');
    const url = this.requestUrl(request);
    const route = this.routes[`${request.method} ${url.pathname}`];
    if (!route) throw new RequestProblem(404, `There is nothing at ${request.method} ${url.pathname}.`);
    const body = request.method === 'POST' ? parseJson(await readBody(request)) : {};
    const result = await route({ query: url.searchParams, body, response });
    // A route that returns nothing has written its answer itself.
    if (result !== undefined) sendJson(response, 200, result);
  }

  /** The address of a request. One like "//" names no path, as a URL reads it. */
  private requestUrl(request: IncomingMessage): URL {
    try {
      // Only the answers a client receives lack a url; a request a server receives always has one.
      return new URL(request.url!, `http://127.0.0.1:${this.port}`);
    } catch {
      throw new RequestProblem(400, 'The address of the request cannot be read.');
    }
  }

  /** Answers a request that failed with its error. Every route fails before its answer begins. */
  private refuse(response: ServerResponse, error: unknown): void {
    const status = error instanceof RequestProblem ? error.status : 500;
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    sendJson(response, status, { error: reason(error) });
  }

  private status() {
    return { protocol: PROTOCOL_VERSION, ideName: this.ideName(), pid: process.pid, workspaceFolders: this.workspaceFolders() };
  }

  // ---------------------------------------------------------------- selection

  /** The files that are open in tabs, in the order of the tabs. */
  private openFiles(): string[] {
    const files: string[] = [];
    const add = (uri: UriLike) => {
      if (uri.scheme === 'file' && !files.includes(uri.fsPath)) files.push(uri.fsPath);
    };
    for (const group of this.vscode.window.tabGroups.all) {
      for (const tab of group.tabs) if (tab.input instanceof this.vscode.TabInputText) add(tab.input.uri);
    }
    for (const editor of this.vscode.window.visibleTextEditors) add(editor.document.uri);
    return files;
  }

  /**
   * The file in front, what is selected in it, and the open files. `text`, `startLine`
   * and `endLine` are only there when something is selected. Documents that are not
   * files on disk (settings, output, a diff of brain) do not count as the file in front.
   */
  private currentSelection(): Selection {
    const editor = this.vscode.window.activeTextEditor;
    const selection: Selection = { openFiles: this.openFiles() };
    if (editor?.document.uri.scheme !== 'file') return selection;
    selection.file = editor.document.uri.fsPath;
    if (!editor.selection.isEmpty) {
      selection.text = editor.document.getText(editor.selection);
      Object.assign(selection, lineRange(editor.selection));
    }
    return selection;
  }

  /** Called on every move of the cursor: looks at most once per `settleMs` whether something really changed. */
  private selectionMayHaveChanged(): void {
    if (this.settleTimer || this.stopped) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      this.publishSelection();
    }, this.settleMs);
  }

  /** Looks at the selection; when it is another one than the last time, it gets the next revision and those waiting are told. */
  private publishSelection(): void {
    const selection = this.currentSelection();
    if (JSON.stringify(selection) === JSON.stringify(this.published)) return;
    this.published = selection;
    this.revision += 1;
    for (const wake of [...this.waiters]) wake(true);
    this.chat?.selectionChanged();
  }

  /** The file in front and its selected lines, as the chat window shows them: "app.ts:10-20". */
  private selectionLabel(): string | undefined {
    const { file, startLine, endLine } = this.published;
    if (!file) return undefined;
    if (startLine === undefined) return basename(file);
    return `${basename(file)}:${startLine === endLine ? startLine : `${startLine}-${endLine}`}`;
  }

  /** The selection as it is right now, with its revision. */
  private selectionNow(): { selection: Selection; revision: number } {
    this.publishSelection();
    return { selection: this.published, revision: this.revision };
  }

  /**
   * Answers at once when the client does not know the current selection (`since` is not
   * the current revision), otherwise when it changes, or after `timeout` milliseconds
   * with `changed: false`.
   */
  private waitForSelection({ query, response }: Call): unknown {
    if (!query.has('since') || Number(query.get('since')) !== this.revision) return { ...this.selectionNow(), changed: true };
    const asked = Number(query.get('timeout'));
    const limit = query.has('timeout') && Number.isFinite(asked) ? Math.min(Math.max(asked, 0), MAX_WAIT_MS) : DEFAULT_WAIT_MS;
    return new Promise((resolve) => {
      const wake = (changed: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve({ selection: this.published, revision: this.revision, changed });
      };
      const timer = setTimeout(() => wake(false), limit);
      this.waiters.add(wake);
      response.on('close', () => wake(false));
    });
  }

  // ---------------------------------------------------------------- diagnostics and files

  /** The problems the editor knows of: those of one file, or of all files on disk. */
  private diagnostics(file: string | null): Diagnostic[] {
    const { languages, Uri } = this.vscode;
    if (file !== null) {
      const uri = Uri.file(absoluteFile(file));
      return languages.getDiagnostics(uri).map((item) => toDiagnostic(uri, item));
    }
    const found: Diagnostic[] = [];
    for (const [uri, items] of languages.getDiagnostics()) {
      if (uri.scheme === 'file') for (const item of items) found.push(toDiagnostic(uri, item));
    }
    return found;
  }

  /** Brings a file to the front, with the cursor at the start of `line` (counted from 1) when one is named. */
  private async openFile(body: RequestBody): Promise<{ opened: true }> {
    const { window, workspace, Uri, Range } = this.vscode;
    const file = absoluteFile(body.file);
    const line = lineNumber(body.line);
    if (!existsSync(file)) throw new RequestProblem(404, `There is no file ${file}.`);
    const document = await workspace.openTextDocument(Uri.file(file));
    await window.showTextDocument(document, line === undefined ? {} : { selection: new Range(line - 1, 0, line - 1, 0) });
    return { opened: true };
  }

  // ---------------------------------------------------------------- diff

  /** The address of a made-up document: the path of the file, so that the editor colours it as that language, and which diff and side it is. */
  private diffUri(file: string, id: string, side: 'original' | 'proposed'): UriLike {
    return this.vscode.Uri.file(file).with({ scheme: DIFF_SCHEME, query: `id=${id}&side=${side}` });
  }

  /** What the editor shows for a made-up document: the proposed content on the right, nothing on the left of a new file. */
  private diffContent(uri: UriLike): string {
    const diff = this.diffs.get(diffIdOf(uri));
    return diff && new URLSearchParams(uri.query).get('side') === 'proposed' ? diff.proposed : '';
  }

  /** Sets the context key the accept and reject commands depend on. Nothing waits for it, and while the window closes it may fail. */
  private showWhetherDiffActive(): void {
    Promise.resolve(this.vscode.commands.executeCommand('setContext', DIFF_CONTEXT_KEY, this.diffs.size > 0)).catch(() => undefined);
  }

  /** Tells the user something, without waiting until the message is put away. */
  private tell(kind: 'showWarningMessage' | 'showInformationMessage', message: string): void {
    Promise.resolve(this.vscode.window[kind](message)).catch(() => undefined);
  }

  /** The address of the proposed side, when the tab is a diff of brain. */
  private proposedSideOf(tab: TabLike | undefined): UriLike | undefined {
    const input = tab?.input;
    return input instanceof this.vscode.TabInputTextDiff && input.modified.scheme === DIFF_SCHEME ? input.modified : undefined;
  }

  private diffOfTab(tab: TabLike | undefined): PendingDiff | undefined {
    const proposed = this.proposedSideOf(tab);
    return proposed && this.diffs.get(diffIdOf(proposed));
  }

  private tabsOf(diff: PendingDiff): Tab[] {
    return this.vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => {
        const proposed = this.proposedSideOf(tab);
        return proposed !== undefined && diffIdOf(proposed) === diff.id;
      });
  }

  private async closeTabsOf(diff: PendingDiff): Promise<void> {
    const tabs = this.tabsOf(diff);
    if (!tabs.length) return;
    try {
      await this.vscode.window.tabGroups.close(tabs, true);
    } catch {
      // the tab went away in the meantime
    }
  }

  /** Takes a diff in. It is settled once, whoever is first: a command, the tab being closed, or brain going away. */
  private registerDiff(id: string, file: string, proposed: string): PendingDiff {
    let settle!: (outcome: Outcome) => void;
    const decided = new Promise<Outcome>((resolve) => {
      settle = resolve;
    });
    const diff: PendingDiff = {
      id,
      proposed,
      left: existsSync(file) ? this.vscode.Uri.file(file) : this.diffUri(file, id, 'original'),
      right: this.diffUri(file, id, 'proposed'),
      decided,
      decide: (outcome) => {
        if (!this.diffs.delete(id)) return Promise.resolve();
        this.showWhetherDiffActive();
        settle(outcome);
        return this.closeTabsOf(diff);
      },
    };
    this.diffs.set(id, diff);
    this.showWhetherDiffActive();
    return diff;
  }

  /**
   * Shows a proposed change and answers when the user decided. The answer begins at
   * once and is kept alive with blanks, which JSON allows before a value; the client
   * reads one JSON object. The right side comes from a content provider and such
   * documents cannot be edited, so an accepted diff reports the content as proposed.
   */
  private async showDiff({ body, response }: Call): Promise<undefined> {
    const file = absoluteFile(body.file);
    if (typeof body.proposed !== 'string') throw new RequestProblem(400, '"proposed" must be the new content of the file.');
    const id = diffIdFrom(body.id);
    if (this.diffs.has(id)) throw new RequestProblem(409, `A diff with the id "${id}" is open already.`);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title : `${basename(file)} (brain)`;
    // The connection is still open here: had brain gone away while its request was read, reading would have failed.
    const diff = this.registerDiff(id, file, body.proposed);
    // brain going away later (the connection closes before the answer is complete) takes the diff back.
    response.on('close', () => void diff.decide('closed'));
    try {
      await this.vscode.commands.executeCommand('vscode.diff', diff.left, diff.right, title, { preview: false });
    } catch (error) {
      await diff.decide('closed');
      throw new RequestProblem(500, `The diff could not be shown: ${reason(error)}`);
    }
    // When brain went away while the editor was still opening the diff, the tab appeared after the attempt to close it.
    if (!this.diffs.has(id)) await this.closeTabsOf(diff);

    const outcome = await this.keepAlive(response, diff.decided);
    if (!response.destroyed) response.end(JSON.stringify(outcome === 'accepted' ? { id, outcome, content: diff.proposed } : { id, outcome }));
    return undefined;
  }

  private async keepAlive(response: ServerResponse, decided: Promise<Outcome>): Promise<Outcome> {
    const blank = () => {
      if (!response.destroyed) response.write(' ');
    };
    if (!response.destroyed) response.writeHead(200, JSON_HEADERS);
    blank();
    const heartbeat = setInterval(blank, this.heartbeatMs);
    try {
      return await decided;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** brain takes a diff back, for instance because the user answered in the terminal. */
  private async closeDiff(body: RequestBody): Promise<{ closed: boolean }> {
    const diff = typeof body.id === 'string' ? this.diffs.get(body.id) : undefined;
    if (diff) await diff.decide('closed');
    return { closed: diff !== undefined };
  }

  private tabsChanged(event: TabChangeLike): void {
    for (const tab of event.closed) {
      const diff = this.diffOfTab(tab);
      // The same diff may be open in a second tab (a split editor); only the last one closing counts.
      if (diff && !this.tabsOf(diff).length) void diff.decide('closed');
    }
    this.selectionMayHaveChanged();
  }

  /** The diff a command is meant for: the one of the editor it was called on, else the one in front, else the only one. */
  private diffFor(uri: unknown): PendingDiff | undefined {
    const named = isDiffUri(uri) ? this.diffs.get(diffIdOf(uri)) : undefined;
    const chosen = named ?? this.diffOfTab(this.vscode.window.tabGroups.activeTabGroup.activeTab);
    if (chosen) return chosen;
    return this.diffs.size === 1 ? [...this.diffs.values()][0] : undefined;
  }

  private decideByCommand(outcome: Outcome, uri: unknown): Promise<void> | undefined {
    const diff = this.diffFor(uri);
    if (!diff) {
      this.tell('showInformationMessage', this.diffs.size ? 'brain is showing more than one diff: bring the one you mean to the front first.' : 'brain is not showing a diff at the moment.');
      return undefined;
    }
    return diff.decide(outcome);
  }

  // ---------------------------------------------------------------- commands

  /** The command that starts brain; a setting, for those who do not have it on the PATH. */
  private brainCommand(): string {
    const configured = this.vscode.workspace.getConfiguration('brain').get('command');
    return typeof configured === 'string' && configured.trim() ? configured.trim() : 'brain';
  }

  /**
   * "brain: Start in terminal". The terminal is told this window's port, so that brain
   * connects to this window and not to another one with the same folder. A terminal
   * opened before is brought to the front instead of opening a second one.
   */
  private startInTerminal(): void {
    if (!this.terminal) {
      const env: Record<string, string> = this.port ? { BRAIN_IDE_PORT: String(this.port) } : {};
      this.terminal = this.vscode.window.createTerminal({ name: 'brain', env });
      this.terminal.sendText(this.brainCommand());
    }
    this.terminal.show();
  }

  private terminalClosed(terminal: TerminalLike): void {
    if (terminal === this.terminal) this.terminal = undefined;
  }

  /** "brain: Insert file reference": types "@path#L10-20" for the file in front and its selection into the terminal, without sending it. */
  private insertFileReference(): void {
    const { window } = this.vscode;
    const editor = window.activeTextEditor;
    const terminal = window.activeTerminal ?? this.terminal;
    if (editor?.document.uri.scheme !== 'file') return this.tell('showWarningMessage', 'Open a file first: there is nothing to refer to.');
    if (!terminal) return this.tell('showWarningMessage', 'There is no terminal to type the reference into. Start brain first.');
    terminal.sendText(`${fileReference(editor.document.uri.fsPath, this.workspaceFolders(), editor.selection)} `, false);
    terminal.show();
  }
}

/** A line named in a request, counted from 1; undefined when none is named. */
function lineNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new RequestProblem(400, '"line" must be a line number, counted from 1.');
  return value;
}

/** True for the address of a document made up for a diff, as a command on a diff editor is handed. */
function isDiffUri(value: unknown): value is UriLike {
  return typeof value === 'object' && value !== null && (value as { scheme?: unknown }).scheme === DIFF_SCHEME;
}

/** Everything the extension does, on the editor API it is given. */
export function create<Tab extends TabLike, Doc extends DocumentLike, Range extends RangeLike>(vscode: EditorApi<Tab, Doc, Range>, options?: BridgeOptions): Bridge<Tab, Doc, Range> {
  return new Bridge(vscode, options);
}
