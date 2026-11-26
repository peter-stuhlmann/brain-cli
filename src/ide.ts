import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { configDir } from './config.js';

/**
 * The link to the editor. With the brain extension installed (`vscode-extension/`),
 * VS Code and the editors built on it tell brain which file and selection the user is
 * looking at and which problems they found, and show a proposed change as a diff that
 * the user accepts or rejects there. The plugin for JetBrains IDEs (`jetbrains-plugin/`,
 * PhpStorm, IntelliJ IDEA, WebStorm and the others) speaks the same protocol.
 *
 * Every editor window runs a small server that only this machine can reach, and writes
 * a lock file `ide/<port>.json` into brain's folder: the port, a token that every
 * request must carry, and the folders that are open in the window. `findIdes` reads
 * those files, and an `IdeLink` talks to one window.
 */

export class IdeError extends Error {}

export interface IdeInfo {
  port: number;
  pid: number;
  token: string;
  ideName: string;
  workspaceFolders: string[];
  /** the lock file */
  file: string;
}

export interface IdeSelection {
  /** The file in front in the editor; missing when none is, or when it is not a file on disk. */
  file?: string;
  /** What is selected in it. Missing, like the two lines, when nothing is selected. */
  text?: string;
  /** The first and the last selected line, counted from 1. */
  startLine?: number;
  endLine?: number;
  /** The files that are open in tabs. */
  openFiles: string[];
}

export interface IdeDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
  /** The number or name of the rule that was broken, e.g. "2322" or "no-unused-vars". */
  code?: string;
}

/** The version of the protocol this client speaks; the extension names its own in `/status`. */
const PROTOCOL_VERSION = 1;
/** Longer than Windows takes to say that nothing listens on a port, which is about two seconds. */
const CONNECT_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the editor holds a question about the selection before it answers "nothing changed". */
const SELECTION_WAIT_MS = 25_000;
/** The pause before the selection is asked for again after a failure; it doubles up to the second value. */
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 10_000;
const SEVERITIES = ['error', 'warning', 'info', 'hint'] as const;

type Json = Record<string, unknown>;

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The folder the editors write their lock files into. */
export function ideLockDir(): string {
  return join(configDir(), 'ide');
}

/** A path in the form two paths are compared in: in full, with links followed, and without regard to case where the system has none. */
function canonical(path: string, platform: NodeJS.Platform): string {
  let full = resolve(path);
  try {
    full = realpathSync.native(full);
  } catch {
    // a folder that is gone is compared by its name
  }
  return platform === 'win32' ? full.toLowerCase() : full;
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/**
 * How well the folders of an editor fit the working directory; smaller is better, and
 * undefined means not at all. A folder the working directory is in counts before one
 * that is inside the working directory. Of the first kind the deepest wins, of the
 * second the one nearest to the working directory.
 */
function distance(cwd: string, folders: string[], platform: NodeJS.Platform): number | undefined {
  let best: number | undefined;
  for (const folder of folders.map((one) => canonical(one, platform))) {
    const found = isInside(cwd, folder) ? -folder.length : isInside(folder, cwd) ? folder.length : undefined;
    if (found !== undefined && (best === undefined || found < best)) best = found;
  }
  return best;
}

/** What a lock file says, when it says all that is needed. */
function asInfo(value: unknown, file: string): IdeInfo | undefined {
  if (!isObject(value)) return undefined;
  const { port, pid, token, ideName, workspaceFolders } = value;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return undefined;
  if (typeof token !== 'string' || !token) return undefined;
  const folders = Array.isArray(workspaceFolders) ? workspaceFolders.filter((folder): folder is string => typeof folder === 'string') : [];
  return { port, pid, token, ideName: typeof ideName === 'string' && ideName ? ideName : 'Editor', workspaceFolders: folders, file };
}

/** The lock files that can be read. One that cannot, because it is being written or is something else, is left alone. */
function readLockFiles(): IdeInfo[] {
  const folder = ideLockDir();
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const found: IdeInfo[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(folder, name);
    try {
      const info = asInfo(JSON.parse(readFileSync(file, 'utf8')), file);
      if (info) found.push(info);
    } catch {
      // not a lock file that can be used
    }
  }
  return found;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // No permission to signal it means it is there, only someone else's.
    return isObject(err) && err.code === 'EPERM';
  }
}

function removeLockFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // it is skipped again the next time
  }
}

/**
 * The editors that are running and have `cwd` inside one of their workspace folders (or
 * the other way round), best match first; with `BRAIN_IDE_PORT` set, that one first.
 * Lock files whose process is gone are removed.
 *
 * `BRAIN_IDE_PORT` is set in a terminal that the editor opened for brain, so that
 * window is listed whatever its folders are. `platform` decides whether the case of
 * folder names counts.
 */
export function findIdes(cwd: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): IdeInfo[] {
  const preferred = Number(env.BRAIN_IDE_PORT);
  const here = canonical(cwd, platform);
  const ranked: Array<{ info: IdeInfo; score: number }> = [];
  for (const info of readLockFiles()) {
    if (!isRunning(info.pid)) {
      removeLockFile(info.file);
      continue;
    }
    const score = info.port === preferred ? -Infinity : distance(here, info.workspaceFolders, platform);
    if (score !== undefined) ranked.push({ info, score });
  }
  // Two windows that fit equally well (the difference is then 0, or not a number) are listed by port.
  return ranked.sort((a, b) => a.score - b.score || a.info.port - b.info.port).map((entry) => entry.info);
}

/** A path as the editor is told it. It may be in another folder than brain, so only full paths are safe. */
function absolute(file: string): string {
  if (!isAbsolute(file)) throw new IdeError(`The editor needs the full path of a file, and "${file}" is a relative one.`);
  return file;
}

function asSelection(value: unknown): IdeSelection {
  const data = isObject(value) ? value : {};
  const selection: IdeSelection = { openFiles: Array.isArray(data.openFiles) ? data.openFiles.filter((file): file is string => typeof file === 'string') : [] };
  if (typeof data.file === 'string') selection.file = data.file;
  if (typeof data.text === 'string') selection.text = data.text;
  if (typeof data.startLine === 'number') selection.startLine = data.startLine;
  if (typeof data.endLine === 'number') selection.endLine = data.endLine;
  return selection;
}

/** One problem as the editor reported it, as a list of one; an entry that is not a problem gives an empty list. */
function asDiagnostics(value: unknown): IdeDiagnostic[] {
  if (!isObject(value) || typeof value.file !== 'string' || typeof value.message !== 'string') return [];
  const severity = SEVERITIES.find((known) => known === value.severity) ?? 'error';
  const diagnostic: IdeDiagnostic = {
    file: value.file,
    line: typeof value.line === 'number' ? value.line : 1,
    column: typeof value.column === 'number' ? value.column : 1,
    severity,
    message: value.message,
  };
  if (typeof value.source === 'string' && value.source) diagnostic.source = value.source;
  if (typeof value.code === 'string' && value.code) diagnostic.code = value.code;
  return [diagnostic];
}

/** Waits `ms` milliseconds, or less when `stopped` fires. */
function pause(ms: number, stopped: AbortSignal): Promise<void> {
  if (stopped.aborted) return Promise.resolve();
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      stopped.removeEventListener('abort', finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    timer.unref();
    stopped.addEventListener('abort', finish, { once: true });
  });
}

/** The connection to one editor window. */
export class IdeLink {
  /** Fires when the link is closed; everything that is still waiting for the editor gives up then. */
  private readonly closed = new AbortController();

  private constructor(readonly info: IdeInfo) {}

  /** Connects to an editor: checks that its server answers, accepts the token and speaks this protocol. */
  static async connect(info: IdeInfo, timeoutMs: number = CONNECT_TIMEOUT_MS): Promise<IdeLink> {
    const link = new IdeLink(info);
    const status = await link.request('GET', '/status', undefined, { timeoutMs });
    if (status.protocol !== PROTOCOL_VERSION) {
      throw new IdeError(`The brain extension in ${info.ideName} speaks version ${String(status.protocol)} of the protocol and this brain version ${PROTOCOL_VERSION}. Update the older of the two.`);
    }
    return link;
  }

  /** The file in front in the editor, what is selected in it, and the open files, as they are right now. */
  async selection(): Promise<IdeSelection> {
    return asSelection((await this.request('GET', '/selection')).selection);
  }

  /** The problems the editor knows of: those of `file` (a full path), or of all files. */
  async diagnostics(file?: string): Promise<IdeDiagnostic[]> {
    const query = file === undefined ? '' : `?file=${encodeURIComponent(absolute(file))}`;
    const found = (await this.request('GET', `/diagnostics${query}`)).diagnostics;
    return Array.isArray(found) ? found.flatMap(asDiagnostics) : [];
  }

  /** Brings `file` (a full path) to the front in the editor, at `line` (counted from 1) when one is given. */
  async openFile(file: string, line?: number): Promise<void> {
    await this.request('POST', '/open', { file: absolute(file), line });
  }

  /**
   * Shows `proposed` as the new content of `file` (a full path) in the editor's diff view.
   * Resolves when the user decided; `signal` cancels and closes the diff, which then
   * counts as `closed`, as it does when the link is closed meanwhile. The editor writes
   * nothing: `content` is what to write when the change was accepted.
   */
  async showDiff(file: string, proposed: string, options: { title?: string; signal?: AbortSignal } = {}): Promise<{ outcome: 'accepted' | 'rejected' | 'closed'; content?: string }> {
    this.mustBeOpen();
    const id = randomUUID();
    const body = { id, file: absolute(file), proposed, title: options.title };
    if (options.signal?.aborted) return { outcome: 'closed' };
    let answer: Json;
    try {
      // The user may take any time to decide; the editor sends a sign of life meanwhile.
      answer = await this.request('POST', '/diff', body, { timeoutMs: 0, signal: options.signal });
    } catch (err) {
      if (!options.signal?.aborted && !this.closed.signal.aborted) throw err;
      await this.takeBack(id);
      return { outcome: 'closed' };
    }
    const { outcome, content } = answer;
    if (outcome === 'accepted') return { outcome, content: typeof content === 'string' ? content : proposed };
    if (outcome === 'rejected' || outcome === 'closed') return { outcome };
    throw new IdeError('The editor gave an answer to the diff that cannot be understood. Is the brain extension up to date?');
  }

  /**
   * Calls the listener whenever the selection changes, until the returned function is
   * called or the link is closed. Reconnects quietly. The first call comes at once, with
   * the selection as it is, so that nothing is missed between asking and watching.
   */
  watchSelection(listener: (selection: IdeSelection) => void): () => void {
    const stop = new AbortController();
    void this.followSelection(listener, AbortSignal.any([stop.signal, this.closed.signal]));
    return () => stop.abort();
  }

  /** Ends the link: diffs that are still open are closed, and nothing is watched any more. */
  close(): void {
    this.closed.abort();
  }

  private mustBeOpen(): void {
    if (this.closed.signal.aborted) throw new IdeError('The connection to the editor is closed.');
  }

  /**
   * Asks the editor again and again what the selection is. The editor holds each
   * question until something changes, so this is one request every 25 seconds while
   * nothing happens.
   */
  private async followSelection(listener: (selection: IdeSelection) => void, stopped: AbortSignal): Promise<void> {
    let revision: number | undefined;
    let wait = RETRY_FIRST_MS;
    while (!stopped.aborted) {
      let answer: Json;
      try {
        const since = revision === undefined ? '' : `&since=${revision}`;
        answer = await this.exchange('GET', `/selection/wait?timeout=${SELECTION_WAIT_MS}${since}`, undefined, SELECTION_WAIT_MS + REQUEST_TIMEOUT_MS, [stopped]);
      } catch {
        // The editor is busy or restarting: asked again after a pause that grows.
        await pause(wait, stopped);
        wait = Math.min(wait * 2, RETRY_MAX_MS);
        continue;
      }
      wait = RETRY_FIRST_MS;
      revision = typeof answer.revision === 'number' ? answer.revision : undefined;
      if (answer.changed !== true || stopped.aborted) continue;
      try {
        listener(asSelection(answer.selection));
      } catch {
        // a listener that fails must not end the watching
      }
    }
  }

  /**
   * Tells the editor to take a diff away. It does so too when the connection breaks; this makes sure.
   * Done when the editor has answered, or could not be reached within the time for connecting.
   */
  private async takeBack(id: string): Promise<void> {
    await this.exchange('POST', '/diff/close', { id }, CONNECT_TIMEOUT_MS, []).catch(() => undefined);
  }

  private request(method: 'GET' | 'POST', path: string, body?: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Json> {
    this.mustBeOpen();
    const signals = options.signal ? [this.closed.signal, options.signal] : [this.closed.signal];
    return this.exchange(method, path, body, options.timeoutMs ?? REQUEST_TIMEOUT_MS, signals);
  }

  /** One request and its answer. `timeoutMs` 0 waits as long as it takes; any of `signals` gives up. */
  private async exchange(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number, signals: AbortSignal[]): Promise<Json> {
    const limits = timeoutMs > 0 ? [...signals, AbortSignal.timeout(timeoutMs)] : signals;
    let status: number;
    let text: string;
    try {
      const response = await fetch(`http://127.0.0.1:${this.info.port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.info.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any(limits),
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      throw new IdeError(this.whyNoAnswer(err, timeoutMs));
    }
    return this.understood(status, text);
  }

  private whyNoAnswer(err: unknown, timeoutMs: number): string {
    const name = err instanceof Error ? err.name : '';
    if (this.closed.signal.aborted) return 'The connection to the editor was closed.';
    if (name === 'TimeoutError') return `The editor does not answer any more: no answer within ${timeoutMs / 1000} seconds.`;
    if (name === 'AbortError') return 'The request to the editor was cancelled.';
    // `fetch` only says that it failed; why is in the cause.
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    const code = isObject(cause) && typeof cause.code === 'string' ? cause.code : undefined;
    if (code === 'ECONNREFUSED') return `The editor does not answer any more: nothing listens on port ${this.info.port}. Was ${this.info.ideName} closed?`;
    return `The editor does not answer any more: ${reason(cause) || code || 'the connection broke'}`;
  }

  /** The JSON object of an answer, or the error it stands for. */
  private understood(status: number, text: string): Json {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (status === 401) throw new IdeError(`The editor does not accept the token from ${this.info.file}. It may have been restarted: connect again.`);
    if (status < 200 || status > 299) {
      const said = isObject(data) && typeof data.error === 'string' ? data.error : `status ${status}`;
      throw new IdeError(`${status >= 500 ? 'The editor ran into a problem' : 'The editor refused the request'}: ${said}`);
    }
    if (!isObject(data)) throw new IdeError('The editor gave an answer that cannot be understood. Is the brain extension up to date?');
    return data;
  }
}

/** A file as it is named to the model: relative to the working directory with forward slashes when it is inside, else in full. */
function shownPath(file: string, cwd: string): string {
  const inside = relative(cwd, file);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return file;
  return inside.split(sep).join('/');
}

function renderDiagnostic(path: string, item: IdeDiagnostic): string {
  const origin = item.source && item.code ? `${item.source}(${item.code})` : (item.source ?? item.code);
  // The further lines of a message are set in, so that every problem still starts with its place.
  const message = item.message.trim().replace(/\r?\n/g, '\n    ');
  return `${path}:${item.line}:${item.column} ${item.severity} ${message}${origin ? ` [${origin}]` : ''}`;
}

/**
 * Diagnostics as the model is told them: grouped by file, "path:line:column severity
 * message [source]", errors first; "" when there are none. Files with errors come
 * before files with warnings only, and within a file the worst comes first.
 */
export function renderDiagnostics(diagnostics: IdeDiagnostic[], cwd: string): string {
  const weight = (item: IdeDiagnostic) => SEVERITIES.indexOf(item.severity);
  const byFile = new Map<string, IdeDiagnostic[]>();
  for (const item of diagnostics) {
    const known = byFile.get(item.file);
    if (known) known.push(item);
    else byFile.set(item.file, [item]);
  }
  const groups = [...byFile].map(([file, items]) => ({
    path: shownPath(file, cwd),
    worst: Math.min(...items.map(weight)),
    items: items.sort((a, b) => weight(a) - weight(b) || a.line - b.line || a.column - b.column),
  }));
  groups.sort((a, b) => a.worst - b.worst || a.path.localeCompare(b.path));
  return groups.flatMap((group) => group.items.map((item) => renderDiagnostic(group.path, item))).join('\n');
}
