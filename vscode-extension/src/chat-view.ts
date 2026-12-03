import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { ChatSession, isSessionId, type StartBrain } from './chat-session.js';
import type { Disposable, EditorApi, UriLike, WebviewLike } from './editor-api.js';
import type { ControlSubtype, FromView, ImageData, PickedFile, SessionSummary, ToView } from './protocol.js';
import { isRecord } from './values.js';

/**
 * The chat window: brain in a webview of the side bar, or of an editor tab. Each window runs
 * a brain of its own (`ChatSession`) and shows what it writes; the page itself is
 * `src/webview/`, which this file loads and talks to.
 */

/** What the chat windows need of the rest of the extension. */
export interface ChatHost {
  /** The port of this window's bridge, which brain connects to; 0 while it has none. */
  port(): number;
  /** The command that starts brain. */
  command(): string;
  /** The file in front and the lines selected in it, as the window shows it. */
  selectionLabel(): string | undefined;
  /** "Open in terminal": the classic way. */
  startTerminal(): void;
  /** brain's folder, where its sessions are kept. */
  configDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  start: StartBrain;
}

/** The id of the view in the side bar, as the manifest names it; also the kind of the chat tabs. */
export const CHAT_VIEW = 'brain.chat';
/**
 * The views that show a chat window, as in Claude Code's extension: one under the icon of the
 * activity bar on the left, and one in the secondary side bar on the right (a VS Code too old to
 * know that place leaves it out).
 */
export const CHAT_VIEWS = [CHAT_VIEW, 'brain.chatSecondary'];
/** At most this many earlier conversations are offered. */
const HISTORY_SIZE = 30;
/** At most this many files are offered for "@": the shortest paths of at most `FILES_SEARCHED` found. */
const FILES_OFFERED = 30;
const FILES_SEARCHED = 1000;
/** The kinds of image the model is sent, by the ending of the file; as brain takes them. */
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
/** Larger images go as "@path": brain says then that they are too large. */
const MAX_IMAGE_BYTES = 5_000_000;

/** A JSON file; undefined when it cannot be read or is no JSON. */
async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** An image file as the model is sent it; undefined when it cannot be read or is too large. */
async function readImage(file: string, mediaType: string): Promise<ImageData | undefined> {
  try {
    if ((await stat(file)).size > MAX_IMAGE_BYTES) return undefined;
    return { data: (await readFile(file)).toString('base64'), mediaType };
  } catch {
    return undefined;
  }
}

/** The HTML of the page; `nonce` lets its own script run and nothing else. */
export function chatPage(webview: WebviewLike, root: UriLike, joinPath: (base: UriLike, ...parts: string[]) => UriLike, nonce: string): string {
  const asset = (...parts: string[]) => String(webview.asWebviewUri(joinPath(root, ...parts)));
  const policy = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    // The script's own modules come from the extension's folder, which the nonce does not cover.
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
  ].join('; ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('media', 'chat.css')}">
<title>brain</title>
</head>
<body data-logo="${asset('media', 'brain.svg')}">
<script type="module" nonce="${nonce}" src="${asset('out', 'web', 'webview', 'index.js')}"></script>
</body>
</html>`;
}

/** One chat window and the brain that runs for it. */
export class ChatWindow {
  readonly session: ChatSession;
  /** The conversation brain works on, as its "init" line names it: a restart goes on with it. */
  private sessionId: string | undefined;
  /** Set when brain went on with the conversation the page still shows: its history is not shown again. */
  private skipHistory = false;
  /** True while the dialog of "Upload from computer" is open. */
  private picking = false;
  /** How often brain was started: an answer of a brain that was ended since is not passed on. */
  private started = 0;
  /**
   * What a page that loads again is shown of the brain that runs, besides the turns it finished: its
   * "init" line, the questions it waits for, the messages sent that have no result yet, and the lines
   * of the turn that runs.
   */
  private init: Record<string, unknown> | undefined;
  private readonly asking = new Map<string, Record<string, unknown>>();
  private sent: string[] = [];
  private turn: Array<Record<string, unknown>> = [];
  /** How often the page loaded while brain ran; while it waits for what brain holds, brain's lines are not passed on. */
  private reloads = 0;
  private reloading = false;
  private readonly listening: Disposable;

  /** `elsewhere` tells whether another chat window has a conversation open: two brains on one would overwrite each other's turns. */
  constructor(
    private readonly vscode: EditorApi,
    private readonly webview: WebviewLike,
    private readonly host: ChatHost,
    private readonly elsewhere: (id: string) => boolean,
  ) {
    this.session = new ChatSession(host.start, {
      line: (line) => {
        this.remember(line);
        // The conversation the page waits for holds what came meanwhile.
        if (this.reloading) return;
        if (line.type === 'system' && line.subtype === 'history' && this.skipHistory) return void (this.skipHistory = false);
        this.post({ type: 'line', line });
      },
      exited: (code, problem) => this.post({ type: 'exited', code, problem }),
    });
    // What the editor could not do for the page, such as a search that failed, changes nothing.
    this.listening = webview.onDidReceiveMessage((message) => void this.received(message).catch(() => undefined));
  }

  /** The conversation of the brain that runs for this window. */
  get conversation(): string | undefined {
    return this.session.running ? this.sessionId : undefined;
  }

  /** Keeps what a page that loads again is shown (see `reload`). */
  private remember(line: Record<string, unknown>): void {
    const id = typeof line.request_id === 'string' ? line.request_id : '';
    switch (line.type) {
      case 'control_request':
        return void this.asking.set(id, line);
      case 'control_cancel_request':
        return void this.asking.delete(id);
      case 'result':
        // The turn is done: brain holds it now, and says so when asked.
        this.sent.shift();
        this.turn = [];
        return;
      case 'assistant':
        // A whole message holds what streamed of it: the pieces are not kept beside it.
        this.turn = this.turn.filter((kept) => kept.type !== 'stream_event');
        break;
      case 'system':
        if (line.subtype === 'init') {
          this.init = line;
          if (isSessionId(line.session_id)) this.sessionId = line.session_id;
        }
        // What brain held when it started is part of what it holds.
        if (line.subtype === 'init' || line.subtype === 'history') return;
    }
    this.turn.push(line);
  }

  /** The conversation brain worked on, where it can be gone on with: one that was never saved, as without a message, cannot. */
  private resumable(): string | undefined {
    const id = this.sessionId;
    return id && existsSync(join(this.host.configDir, 'sessions', `${id}.json`)) ? id : undefined;
  }

  /**
   * A page that loads again while brain runs, as after "Reload Webviews" or moving the tab to
   * another window, knows nothing of the conversation. brain goes on, untouched, also in the middle
   * of its work: the page is shown the turns brain finished, the messages it still works on with
   * what came of them so far, and the questions it waits for. All of it as at the point in the
   * stream where brain answered: what came before is in it, what comes after is passed on as usual.
   * A brain older than the window cannot say what it holds: it starts again with the conversation.
   */
  private reload(): void {
    const reload = ++this.reloads;
    const started = this.started;
    this.reloading = true;
    this.session.ask('brain_history', {}, (answer) => {
      // The page loaded once more meanwhile, or another brain was started: what came later shows it.
      if (reload !== this.reloads || started !== this.started) return;
      this.reloading = false;
      // brain ended meanwhile, which the page is told next.
      if (!answer) return;
      const finished = answer.subtype === 'success' && isRecord(answer.response) ? answer.response.messages : undefined;
      if (!Array.isArray(finished)) return this.open(this.resumable());
      const messages = [...finished, ...this.sent.filter(Boolean).map((text) => ({ role: 'user', content: [{ type: 'text', text }] }))];
      this.post({ type: 'started', resumed: true, keep: false });
      if (this.init) this.post({ type: 'line', line: this.init });
      if (messages.length) this.post({ type: 'line', line: { type: 'system', subtype: 'history', messages } });
      for (const line of [...this.turn, ...this.asking.values()]) this.post({ type: 'line', line });
      this.post({ type: 'busy', count: this.sent.length });
    });
  }

  /** Tells the page something; a page that is gone is not told. */
  post(message: ToView): void {
    Promise.resolve(this.webview.postMessage(message)).catch(() => undefined);
  }

  dispose(): void {
    this.listening.dispose();
    this.session.close();
  }

  /** The folder brain works in: the first folder of the window, or the home folder. */
  private cwd(): string {
    return this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
  }

  /** Starts brain; `keep` when the page goes on showing the conversation it has (see `ToView`). */
  private open(resume?: string, keep = false): void {
    const port = this.host.port();
    const env = { ...this.host.env, ...(port ? { BRAIN_IDE_PORT: String(port) } : {}) };
    this.sessionId = resume;
    this.skipHistory = keep;
    this.started += 1;
    this.init = undefined;
    this.asking.clear();
    this.sent = [];
    this.turn = [];
    this.reloading = false;
    this.session.open(this.host.command(), this.cwd(), env, resume);
    this.post({ type: 'started', resumed: resume !== undefined, keep });
  }

  /** Does what the page asks for. */
  async received(message: FromView): Promise<void> {
    switch (message.type) {
      case 'ready':
        this.post({ type: 'selection', label: this.host.selectionLabel() });
        return this.session.running ? this.reload() : this.open();
      case 'send':
        // brain had ended: it goes on with the conversation, which the page still shows.
        if (!this.session.running) this.open(this.resumable(), true);
        this.sent.push(message.text);
        this.session.send(message.text, message.images);
        return;
      case 'answer':
        this.asking.delete(message.id);
        return this.session.answer(message.id, message.response);
      case 'interrupt':
        await this.session.request('interrupt');
        return;
      case 'setMode':
        return this.control('set_permission_mode', { mode: message.mode });
      case 'setModel':
        return this.control('set_model', { model: message.model });
      case 'listModels':
        return this.control('brain_models', {});
      case 'setEffort':
        return this.control('set_effort', { effort: message.effort });
      case 'setWeb':
        return this.control('set_web', { enabled: message.on });
      case 'status':
        return this.control('brain_status', {});
      case 'record':
        return this.control('brain_record', { action: message.action });
      case 'pickFiles':
        return this.pickFiles();
      case 'newChat':
        return this.open();
      case 'restart':
        // "Start again" of a brain that ended; one that runs, as started again since, goes on.
        if (!this.session.running) this.open(this.resumable());
        return;
      case 'resume':
        // An id is a file name in brain's folder and goes on the command line: nothing else is taken.
        if (isSessionId(message.id) && !this.elsewhere(message.id)) this.open(message.id);
        return;
      case 'history':
        return this.post({ type: 'history', sessions: await this.history() });
      case 'openFile':
        return this.openFile(message.path);
      case 'openLink':
        // A web page opens in the browser; nothing else is opened from a link.
        if (/^https?:\/\//i.test(message.url)) await this.vscode.commands.executeCommand('vscode.open', this.vscode.Uri.parse(message.url));
        return;
      case 'findFiles':
        return this.post({ type: 'files', query: message.query, files: await this.findFiles(message.query) });
      case 'openTerminal':
        return this.host.startTerminal();
    }
  }

  private async control(subtype: ControlSubtype, fields: Record<string, unknown>): Promise<void> {
    const started = this.started;
    const answer = await this.session.request(subtype, fields);
    // Another brain runs now, for another conversation, which the answer is not about.
    if (started !== this.started) return;
    const value = isRecord(answer?.response) ? answer.response : {};
    const ok = answer?.subtype === 'success';
    this.post({ type: 'control', subtype, ok, value, ...(ok ? {} : { error: typeof answer?.error === 'string' ? answer.error : 'brain did not answer.' }) });
  }

  /** The earlier conversations of this window's folders, the newest first. */
  async history(): Promise<SessionSummary[]> {
    const folder = join(this.host.configDir, 'sessions');
    const same = (a: string, b: string) => (this.host.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
    const folders = (this.vscode.workspace.workspaceFolders ?? []).map((item) => item.uri.fsPath);
    const summary = async (name: string): Promise<SessionSummary[]> => {
      const id = name.slice(0, -'.json'.length);
      // Only what brain can go on with: its sessions, not the lists of files kept next to them, nor one another window has open.
      if (!name.endsWith('.json') || name.endsWith('.files.json') || !isSessionId(id) || this.elsewhere(id)) return [];
      const saved = await readJson(join(folder, name));
      if (!isRecord(saved) || typeof saved.cwd !== 'string' || !Array.isArray(saved.messages) || !saved.messages.length) return [];
      if (folders.length && !folders.some((item) => same(item, String(saved.cwd)))) return [];
      const title = typeof saved.name === 'string' && saved.name ? saved.name : String(saved.title ?? '');
      return [{ id, title: title || '(untitled)', updated: String(saved.updated ?? '') }];
    };
    const found = (await Promise.all((await readdir(folder).catch(() => [])).map(summary))).flat();
    return found.sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, HISTORY_SIZE);
  }

  /** "Upload from computer": the files picked in the editor's dialog, for the page to attach. */
  private async pickFiles(): Promise<void> {
    // One dialog at a time: asked again while it is open, the window does nothing.
    if (this.picking) return;
    this.picking = true;
    // A dialog that fails counts as cancelled.
    const picked = await Promise.resolve(this.vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Attach' })).catch(() => undefined);
    this.picking = false;
    if (!picked?.length) return;
    const files: PickedFile[] = [];
    for (const uri of picked) {
      const file = uri.fsPath;
      const inside = relative(this.cwd(), file);
      const path = (inside.startsWith('..') || isAbsolute(inside) ? file : inside).split('\\').join('/');
      const mention = /\s/.test(path) ? `@"${path}"` : `@${path}`;
      const mediaType = IMAGE_TYPES[extname(file).toLowerCase()];
      const image = mediaType ? await readImage(file, mediaType) : undefined;
      files.push(image ? { mention, image } : { mention });
    }
    this.post({ type: 'picked', files });
  }

  /** Opens a file the conversation names, relative to the project; "path:12" opens it at that line. */
  private async openFile(named: string): Promise<void> {
    const lineAt = /:(\d+)$/.exec(named);
    const path = lineAt ? named.slice(0, lineAt.index) : named;
    const line = lineAt?.[1];
    const file = isAbsolute(path) ? path : join(this.cwd(), path);
    try {
      const document = await this.vscode.workspace.openTextDocument(this.vscode.Uri.file(file));
      const at = line ? Math.max(0, Number(line) - 1) : 0;
      await this.vscode.window.showTextDocument(document, line ? { selection: new this.vscode.Range(at, 0, at, 0) } : {});
    } catch {
      await this.vscode.window.showWarningMessage(`brain: ${path} cannot be opened.`);
    }
  }

  /** Files of the project whose path holds `query`, relative to the project, for "@". */
  private async findFiles(query: string): Promise<string[]> {
    // Characters that mean something in a glob pattern are left out of what was typed.
    const typed = query.replace(/[*?[\]{}!\\]/g, '');
    const found = await this.vscode.workspace.findFiles(`**/*${typed}*`, '**/{node_modules,.git,dist,out}/**', FILES_SEARCHED);
    const paths = found.map((uri) => relative(this.cwd(), uri.fsPath).split('\\').join('/'));
    return paths.sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, FILES_OFFERED);
  }
}

/** The chat windows of the editor window: the one in the side bar and those in tabs. */
export class ChatViews {
  private readonly windows = new Set<ChatWindow>();

  constructor(
    private readonly vscode: EditorApi,
    private readonly root: UriLike,
    private readonly host: ChatHost,
  ) {}

  /** Makes a page a chat window. */
  private attach(webview: WebviewLike, onDispose: (listener: () => void) => unknown): ChatWindow {
    webview.options = { enableScripts: true, localResourceRoots: [this.vscode.Uri.joinPath(this.root, 'media'), this.vscode.Uri.joinPath(this.root, 'out')] };
    webview.html = chatPage(webview, this.root, this.vscode.Uri.joinPath, randomBytes(16).toString('base64'));
    const window: ChatWindow = new ChatWindow(this.vscode, webview, this.host, (id) => [...this.windows].some((other) => other !== window && other.conversation === id));
    this.windows.add(window);
    onDispose(() => {
      this.windows.delete(window);
      window.dispose();
    });
    return window;
  }

  /** Registers the views of the side bars; each that is opened is a chat window of its own. */
  register(): Disposable {
    const registered = CHAT_VIEWS.map((id) =>
      this.vscode.window.registerWebviewViewProvider(
        id,
        { resolveWebviewView: (view) => void this.attach(view.webview, view.onDidDispose) },
        // The conversation stays when the side bar shows something else for a while.
        { webviewOptions: { retainContextWhenHidden: true } },
      ),
    );
    return { dispose: () => registered.forEach((item) => item.dispose()) };
  }

  /** "brain: Open in new tab": a chat window of its own in the editor. */
  openInTab(): ChatWindow {
    const panel = this.vscode.window.createWebviewPanel(CHAT_VIEW, 'brain', this.vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    panel.iconPath = this.vscode.Uri.joinPath(this.root, 'media', 'brain.svg');
    panel.reveal();
    return this.attach(panel.webview, panel.onDidDispose);
  }

  /** The selection changed: every window shows it. */
  selectionChanged(): void {
    const label = this.host.selectionLabel();
    for (const window of this.windows) window.post({ type: 'selection', label });
  }

  dispose(): void {
    for (const window of this.windows) window.dispose();
    this.windows.clear();
  }
}
