'use strict';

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
 * `create(vscode)` holds all of it and is handed the editor's API, so that it can run
 * without an editor (the tests of brain do that); `activate` hands it the real one.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

/** The scheme of the documents made up for a diff: the proposed content, and the empty left side of a new file. */
const DIFF_SCHEME = 'brain-diff';
/** True while a diff waits for a decision; the accept and reject commands show only then. */
const DIFF_CONTEXT_KEY = 'brain.diffActive';
/** Raised when requests or answers change in a way an older brain would not understand. */
const PROTOCOL_VERSION = 1;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** How long a question about a change of the selection is held when the client names no time. */
const DEFAULT_WAIT_MS = 25_000;
const MAX_WAIT_MS = 60_000;
/** Changes of the selection are collected for this long, so that dragging the mouse is one change and not fifty. */
const SELECTION_SETTLE_MS = 100;
/** A waiting diff sends a blank this often, so that the client knows the editor is still there. */
const HEARTBEAT_MS = 15_000;
/** In the order of `vscode.DiagnosticSeverity`. */
const SEVERITIES = ['error', 'warning', 'info', 'hint'];
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

/** A request that is not served, with the HTTP status that says why. */
class RequestProblem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const reason = (error) => (error instanceof Error ? error.message : String(error));

/**
 * The folder brain keeps its files in: the same rule as in brain itself.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} home the user's home folder
 */
function configDir(env, home) {
  return env.BRAIN_CONFIG_DIR || path.join(home, '.brain');
}

/** The token of an `Authorization: Bearer …` header; empty when there is none. */
function bearerToken(header) {
  const match = /^Bearer\s+(\S+)$/i.exec(typeof header === 'string' ? header.trim() : '');
  return match ? match[1] : '';
}

/** True when `given` is the token. Both are hashed first, so the comparison takes the same time whatever was sent. */
function sameToken(given, token) {
  const digest = (text) => crypto.createHash('sha256').update(text).digest();
  return crypto.timingSafeEqual(digest(given), digest(token));
}

/**
 * Only requests addressed to this machine by its own name are served. A web page that
 * points a domain of its own at 127.0.0.1 (DNS rebinding) sends that domain here.
 */
function hostAllowed(header, port) {
  const host = String(header || '').toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** The body of a request as text. One that is too large is read to its end and then refused, so that the client gets the answer. */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on('end', () => {
      if (size > MAX_BODY_BYTES) reject(new RequestProblem(413, 'The request is larger than 5 MB.'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', reject);
  });
}

/** The JSON object a request carries; none at all counts as an empty one. */
function parseJson(text) {
  if (!text.trim()) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RequestProblem(400, `The request is not valid JSON: ${reason(error)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestProblem(400, 'The request must be a JSON object.');
  return value;
}

function sendJson(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  const text = JSON.stringify(value);
  response.writeHead(status, { ...JSON_HEADERS, 'Content-Length': Buffer.byteLength(text) });
  response.end(text);
}

/** A path named in a request. Relative ones are refused: the editor and brain may be in different folders. */
function absoluteFile(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new RequestProblem(400, '"file" must be an absolute path.');
  return value;
}

/** The name brain gave a diff, or a new one. It becomes part of an address, so only plain characters are allowed. */
function diffIdFrom(value) {
  if (value === undefined) return crypto.randomUUID();
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new RequestProblem(400, '"id" may only contain letters, digits, "-" and "_".');
  return value;
}

/** Which diff a made-up document belongs to. */
function diffIdOf(uri) {
  return new URLSearchParams(uri.query).get('id') || '';
}

/**
 * The lines a selection covers, counted from 1. A selection that ends at the very start
 * of a line does not take that line in: whole lines selected with the mouse end there.
 */
function lineRange(selection) {
  const endsBeforeLine = selection.end.character === 0 && selection.end.line > selection.start.line;
  return { startLine: selection.start.line + 1, endLine: selection.end.line + (endsBeforeLine ? 0 : 1) };
}

/** A file as it is named in a reference: relative to its workspace folder with forward slashes, or in full when it is in none. */
function referencePath(file, folders) {
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    const inside = path.relative(folder, file);
    if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) return inside.split(path.sep).join('/');
  }
  return file;
}

/** What "Insert file reference" types: "@src/app.ts#L10-20", with quotes when the path has blanks. */
function fileReference(file, folders, selection) {
  let lines = '';
  if (selection && !selection.isEmpty) {
    const { startLine, endLine } = lineRange(selection);
    lines = startLine === endLine ? `#L${startLine}` : `#L${startLine}-${endLine}`;
  }
  const reference = `${referencePath(file, folders)}${lines}`;
  return /\s/.test(reference) ? `@"${reference}"` : `@${reference}`;
}

/** A problem as brain is told it, with line and column counted from 1. */
function toDiagnostic(uri, item) {
  const code = item.code && typeof item.code === 'object' ? item.code.value : item.code;
  const diagnostic = {
    file: uri.fsPath,
    line: item.range.start.line + 1,
    column: item.range.start.character + 1,
    severity: SEVERITIES[item.severity] || 'error',
    message: String(item.message),
  };
  if (item.source) diagnostic.source = String(item.source);
  if (code !== undefined && code !== null && code !== '') diagnostic.code = String(code);
  return diagnostic;
}

/**
 * What can be set instead of the real thing, for tests.
 * @typedef {object} BridgeOptions
 * @property {number} [selectionSettleMs] instead of SELECTION_SETTLE_MS
 * @property {number} [heartbeatMs] instead of HEARTBEAT_MS
 * @property {NodeJS.ProcessEnv} [env] instead of `process.env`
 * @property {string} [homeDir] instead of the user's home folder
 * @property {NodeJS.Platform} [platform] instead of `process.platform`
 */

class Bridge {
  /**
   * @param vscode the editor's API: the module `vscode`, or a stand-in for it
   * @param {BridgeOptions} [options]
   */
  constructor(vscode, options = {}) {
    this.vscode = vscode;
    this.settleMs = options.selectionSettleMs ?? SELECTION_SETTLE_MS;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? os.homedir();
    this.platform = options.platform ?? process.platform;
    /** The secret every request must carry. It is new for every window and every start. */
    this.token = crypto.randomBytes(32).toString('hex');
    this.port = 0;
    this.lockFile = undefined;
    this.server = undefined;
    this.stopped = false;
    this.disposables = [];
    /** The diffs that wait for a decision, by id. */
    this.diffs = new Map();
    /** Counts the changes of the selection, so that a client can ask for "anything after the one I know". */
    this.revision = 1;
    /** The selection that `revision` stands for. */
    this.published = { openFiles: [] };
    this.settleTimer = undefined;
    /** The requests that wait for the selection to change. */
    this.waiters = new Set();
    /** The terminal "Start in terminal" opened, while it is open. */
    this.terminal = undefined;
    this.routes = {
      'GET /status': () => this.status(),
      'GET /selection': () => this.selectionNow(),
      'GET /selection/wait': (call) => this.waitForSelection(call),
      'GET /diagnostics': (call) => ({ diagnostics: this.diagnostics(call.query.get('file')) }),
      'POST /open': (call) => this.openFile(call.body),
      'POST /diff': (call) => this.showDiff(call),
      'POST /diff/close': (call) => this.closeDiff(call.body),
    };
  }

  // ---------------------------------------------------------------- start and stop

  /** Registers the commands, starts the server and writes the lock file. */
  async activate(context) {
    const { commands, window, workspace } = this.vscode;
    this.disposables.push(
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
    return undefined;
  }

  /** Closes every waiting diff, removes the lock file and stops the server. */
  async deactivate() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.settleTimer);
    for (const diff of [...this.diffs.values()]) diff.decide('closed');
    for (const wake of [...this.waiters]) wake(false);
    for (const item of this.disposables.splice(0)) item.dispose();
    this.removeLockFile();
    // The answers above are written in the next turn of the event loop; only then are the connections cut.
    await new Promise((resolve) => setImmediate(resolve));
    await this.stopListening();
  }

  listen() {
    this.server = http.createServer((request, response) => this.serve(request, response));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve();
      });
    });
  }

  stopListening() {
    const server = this.server;
    if (!server || !server.listening) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  // ---------------------------------------------------------------- lock file

  workspaceFolders() {
    return (this.vscode.workspace.workspaceFolders || []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
  }

  ideName() {
    return (this.vscode.env && this.vscode.env.appName) || 'VS Code';
  }

  /** Writes down where this window's server is and its token, readable for the user alone. Written again when the folders change. */
  writeLockFile() {
    // The folders may change before the server listens: the file is written once it does.
    if (!this.port) return;
    const folder = path.join(configDir(this.env, this.homeDir), 'ide');
    const file = path.join(folder, `${this.port}.json`);
    const content = { port: this.port, pid: process.pid, token: this.token, ideName: this.ideName(), workspaceFolders: this.workspaceFolders() };
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
      // An existing file keeps its mode when it is written again; Windows has no such modes.
      if (this.platform !== 'win32') fs.chmodSync(file, 0o600);
      this.lockFile = file;
    } catch (error) {
      this.tell('showWarningMessage', `brain will not find this window: ${file} could not be written (${reason(error)}).`);
    }
  }

  removeLockFile() {
    if (!this.lockFile) return;
    try {
      fs.rmSync(this.lockFile, { force: true });
    } catch {
      // brain removes lock files whose process is gone
    }
    this.lockFile = undefined;
  }

  // ---------------------------------------------------------------- requests

  serve(request, response) {
    this.answer(request, response).catch((error) => this.refuse(response, error));
  }

  /** Checks where a request is addressed to and its token, then hands it to its route. */
  async answer(request, response) {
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
  requestUrl(request) {
    try {
      return new URL(request.url, `http://127.0.0.1:${this.port}`);
    } catch {
      throw new RequestProblem(400, 'The address of the request cannot be read.');
    }
  }

  /** Answers a request that failed with its error. Every route fails before its answer begins. */
  refuse(response, error) {
    const status = error instanceof RequestProblem ? error.status : 500;
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    sendJson(response, status, { error: reason(error) });
  }

  status() {
    return { protocol: PROTOCOL_VERSION, ideName: this.ideName(), pid: process.pid, workspaceFolders: this.workspaceFolders() };
  }

  // ---------------------------------------------------------------- selection

  /** The files that are open in tabs, in the order of the tabs. */
  openFiles() {
    const files = [];
    const add = (uri) => {
      if (uri && uri.scheme === 'file' && !files.includes(uri.fsPath)) files.push(uri.fsPath);
    };
    for (const group of this.vscode.window.tabGroups.all) {
      for (const tab of group.tabs) if (tab.input instanceof this.vscode.TabInputText) add(tab.input.uri);
    }
    for (const editor of this.vscode.window.visibleTextEditors || []) add(editor.document.uri);
    return files;
  }

  /**
   * The file in front, what is selected in it, and the open files. `text`, `startLine`
   * and `endLine` are only there when something is selected. Documents that are not
   * files on disk (settings, output, a diff of brain) do not count as the file in front.
   */
  currentSelection() {
    const editor = this.vscode.window.activeTextEditor;
    const selection = { openFiles: this.openFiles() };
    if (!editor || editor.document.uri.scheme !== 'file') return selection;
    selection.file = editor.document.uri.fsPath;
    if (!editor.selection.isEmpty) {
      selection.text = editor.document.getText(editor.selection);
      Object.assign(selection, lineRange(editor.selection));
    }
    return selection;
  }

  /** Called on every move of the cursor: looks at most once per `settleMs` whether something really changed. */
  selectionMayHaveChanged() {
    if (this.settleTimer || this.stopped) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      this.publishSelection();
    }, this.settleMs);
  }

  /** Looks at the selection; when it is another one than the last time, it gets the next revision and those waiting are told. */
  publishSelection() {
    const selection = this.currentSelection();
    if (JSON.stringify(selection) === JSON.stringify(this.published)) return;
    this.published = selection;
    this.revision += 1;
    for (const wake of [...this.waiters]) wake(true);
  }

  /** The selection as it is right now, with its revision. */
  selectionNow() {
    this.publishSelection();
    return { selection: this.published, revision: this.revision };
  }

  /**
   * Answers at once when the client does not know the current selection (`since` is not
   * the current revision), otherwise when it changes, or after `timeout` milliseconds
   * with `changed: false`.
   */
  waitForSelection({ query, response }) {
    if (!query.has('since') || Number(query.get('since')) !== this.revision) return { ...this.selectionNow(), changed: true };
    const asked = Number(query.get('timeout'));
    const limit = query.has('timeout') && Number.isFinite(asked) ? Math.min(Math.max(asked, 0), MAX_WAIT_MS) : DEFAULT_WAIT_MS;
    return new Promise((resolve) => {
      const wake = (changed) => {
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
  diagnostics(file) {
    const { languages, Uri } = this.vscode;
    if (file !== null && file !== undefined) {
      const uri = Uri.file(absoluteFile(file));
      return languages.getDiagnostics(uri).map((item) => toDiagnostic(uri, item));
    }
    const found = [];
    for (const [uri, items] of languages.getDiagnostics()) {
      if (uri.scheme === 'file') for (const item of items) found.push(toDiagnostic(uri, item));
    }
    return found;
  }

  /** Brings a file to the front, with the cursor at the start of `line` (counted from 1) when one is named. */
  async openFile(body) {
    const { window, workspace, Uri, Range } = this.vscode;
    const file = absoluteFile(body.file);
    const hasLine = body.line !== undefined && body.line !== null;
    if (hasLine && !(Number.isInteger(body.line) && body.line >= 1)) throw new RequestProblem(400, '"line" must be a line number, counted from 1.');
    if (!fs.existsSync(file)) throw new RequestProblem(404, `There is no file ${file}.`);
    const document = await workspace.openTextDocument(Uri.file(file));
    await window.showTextDocument(document, hasLine ? { selection: new Range(body.line - 1, 0, body.line - 1, 0) } : {});
    return { opened: true };
  }

  // ---------------------------------------------------------------- diff

  /** The address of a made-up document: the path of the file, so that the editor colours it as that language, and which diff and side it is. */
  diffUri(file, id, side) {
    return this.vscode.Uri.file(file).with({ scheme: DIFF_SCHEME, query: `id=${id}&side=${side}` });
  }

  /** What the editor shows for a made-up document: the proposed content on the right, nothing on the left of a new file. */
  diffContent(uri) {
    const diff = this.diffs.get(diffIdOf(uri));
    return diff && new URLSearchParams(uri.query).get('side') === 'proposed' ? diff.proposed : '';
  }

  /** Sets the context key the accept and reject commands depend on. Nothing waits for it, and while the window closes it may fail. */
  showWhetherDiffActive() {
    Promise.resolve(this.vscode.commands.executeCommand('setContext', DIFF_CONTEXT_KEY, this.diffs.size > 0)).catch(() => undefined);
  }

  /** Tells the user something, without waiting until the message is put away. */
  tell(kind, message) {
    Promise.resolve(this.vscode.window[kind](message)).catch(() => undefined);
  }

  isDiffTab(tab) {
    return Boolean(tab && tab.input instanceof this.vscode.TabInputTextDiff && tab.input.modified && tab.input.modified.scheme === DIFF_SCHEME);
  }

  diffOfTab(tab) {
    return this.isDiffTab(tab) ? this.diffs.get(diffIdOf(tab.input.modified)) : undefined;
  }

  tabsOf(diff) {
    return this.vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => this.isDiffTab(tab) && diffIdOf(tab.input.modified) === diff.id);
  }

  async closeTabsOf(diff) {
    const tabs = this.tabsOf(diff);
    if (!tabs.length) return;
    try {
      await this.vscode.window.tabGroups.close(tabs, true);
    } catch {
      // the tab went away in the meantime
    }
  }

  /**
   * Takes a diff in. `decide` settles it once, whoever is first: a command, the tab
   * being closed, or brain going away; it takes the tab out of the editor.
   */
  registerDiff(id, file, proposed) {
    let settle;
    const diff = {
      id,
      file,
      proposed,
      // The left side is the file as the editor has it, or an empty document for a file that does not exist yet.
      left: fs.existsSync(file) ? this.vscode.Uri.file(file) : this.diffUri(file, id, 'original'),
      right: this.diffUri(file, id, 'proposed'),
      decided: new Promise((resolve) => {
        settle = resolve;
      }),
    };
    diff.decide = (outcome) => {
      if (!this.diffs.delete(id)) return Promise.resolve();
      this.showWhetherDiffActive();
      settle(outcome);
      return this.closeTabsOf(diff);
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
  async showDiff({ body, response }) {
    const file = absoluteFile(body.file);
    if (typeof body.proposed !== 'string') throw new RequestProblem(400, '"proposed" must be the new content of the file.');
    const id = diffIdFrom(body.id);
    if (this.diffs.has(id)) throw new RequestProblem(409, `A diff with the id "${id}" is open already.`);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title : `${path.basename(file)} (brain)`;
    // brain may have gone away while its request was still being read: then there is nobody to show a diff for.
    if (response.destroyed) return;

    const diff = this.registerDiff(id, file, body.proposed);
    // brain going away later (the connection closes before the answer is complete) takes the diff back.
    response.on('close', () => diff.decide('closed'));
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
  }

  async keepAlive(response, decided) {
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
  async closeDiff(body) {
    const diff = typeof body.id === 'string' ? this.diffs.get(body.id) : undefined;
    if (diff) await diff.decide('closed');
    return { closed: Boolean(diff) };
  }

  tabsChanged(event) {
    for (const tab of event.closed || []) {
      const diff = this.diffOfTab(tab);
      // The same diff may be open in a second tab (a split editor); only the last one closing counts.
      if (diff && !this.tabsOf(diff).length) diff.decide('closed');
    }
    this.selectionMayHaveChanged();
  }

  /** The diff a command is meant for: the one of the editor it was called on, else the one in front, else the only one. */
  diffFor(uri) {
    const named = uri && uri.scheme === DIFF_SCHEME ? this.diffs.get(diffIdOf(uri)) : undefined;
    const group = this.vscode.window.tabGroups.activeTabGroup;
    const chosen = named || this.diffOfTab(group && group.activeTab);
    if (chosen) return chosen;
    return this.diffs.size === 1 ? [...this.diffs.values()][0] : undefined;
  }

  decideByCommand(outcome, uri) {
    const diff = this.diffFor(uri);
    if (!diff) {
      this.tell('showInformationMessage', this.diffs.size ? 'brain is showing more than one diff: bring the one you mean to the front first.' : 'brain is not showing a diff at the moment.');
      return undefined;
    }
    return diff.decide(outcome);
  }

  // ---------------------------------------------------------------- commands

  /** The command that starts brain; a setting, for those who do not have it on the PATH. */
  brainCommand() {
    const configured = this.vscode.workspace.getConfiguration('brain').get('command');
    return typeof configured === 'string' && configured.trim() ? configured.trim() : 'brain';
  }

  /**
   * "brain: Start in terminal". The terminal is told this window's port, so that brain
   * connects to this window and not to another one with the same folder. A terminal
   * opened before is brought to the front instead of opening a second one.
   */
  startInTerminal() {
    if (!this.terminal) {
      const env = this.port ? { BRAIN_IDE_PORT: String(this.port) } : {};
      this.terminal = this.vscode.window.createTerminal({ name: 'brain', env });
      this.terminal.sendText(this.brainCommand());
    }
    this.terminal.show();
  }

  terminalClosed(terminal) {
    if (terminal === this.terminal) this.terminal = undefined;
  }

  /** "brain: Insert file reference": types "@path#L10-20" for the file in front and its selection into the terminal, without sending it. */
  insertFileReference() {
    const { window } = this.vscode;
    const editor = window.activeTextEditor;
    const terminal = window.activeTerminal || this.terminal;
    if (!editor || editor.document.uri.scheme !== 'file') return this.tell('showWarningMessage', 'Open a file first: there is nothing to refer to.');
    if (!terminal) return this.tell('showWarningMessage', 'There is no terminal to type the reference into. Start brain first.');
    terminal.sendText(`${fileReference(editor.document.uri.fsPath, this.workspaceFolders(), editor.selection)} `, false);
    terminal.show();
    return undefined;
  }
}

/** Everything the extension does, on the editor API it is given. */
function create(vscode, options) {
  return new Bridge(vscode, options);
}

let running;

/**
 * Called by VS Code when the window has started. VS Code hands in only the context; the
 * editor's API is then the module `vscode`, which only exists inside the editor.
 */
async function activate(context, vscode = require('vscode')) {
  running = create(vscode);
  await running.activate(context);
}

/** Called by VS Code when the window closes or the extension is switched off. */
async function deactivate() {
  const bridge = running;
  running = undefined;
  await bridge?.deactivate();
}

module.exports = { activate, deactivate, create };
