/**
 * An in-process terminal for tests: a `Terminal` of src/terminal.ts on fake TTY streams, whose output
 * is drawn by a headless terminal emulator (@xterm/headless), so a test can type, press keys and read
 * the screen like a user, without a pseudo-terminal or a child process. Coverage counts.
 *
 *   const tty = openTty({ cols: 80, rows: 24 });   // createTty(...) does the same without term.open()
 *   tty.term.chat = true;
 *   const answer = tty.term.prompt({ status: () => 'ready' });
 *   await tty.waitFor('ready');
 *   await tty.type('hello');
 *   await tty.press('enter');
 *   expect(await answer).toBe('hello');
 *   tty.close();
 *
 * Options (all optional): `cols`, `rows` (default 80 × 24); `env` (default `{ TERM: 'xterm-256color' }`,
 * never the real environment); `platform` (default 'linux'); `historyFile` (openTty only);
 * `keybindingsFile` (default: a file that does not exist, so the usual keys apply); `reportsKeys`
 * (answer the question for the kitty keyboard protocol, as such a terminal does); `stdoutIsTTY`
 * (default true; false makes stdout a pipe, whose text `stdoutPiped()` gives); `runEditor` (default:
 * the real one, which runs $VISUAL or $EDITOR of `env`); `suspend` (what Ctrl+Z does to the
 * "process"; default: counts in `suspends`).
 *
 * The Tty:
 * - `term`: the Terminal. `stdin`, `stdout`, `stderr`: the fake streams. `events`: the fake process
 *   (`events.emit('SIGCONT')` continues after Ctrl+Z, `emit('exit')` ends it). `suspends`: Ctrl+Z count.
 * - `type(text)`: types key by key. After a line break it pauses for the paste filter (a line break
 *   followed at once by more is taken for a paste), as a person does.
 * - `press(...keys)`: keys by name ("enter", "escape", "up", "tab", "shift+tab", "backspace", "delete",
 *   "home", "end", "pageup", "pagedown", "space", "ctrl+r", "alt+p", "alt+enter", "shift+enter" as
 *   kitty reports it, "f5") or raw sequences. After Esc it waits until the key is taken for a lone Esc.
 * - `paste(text)`: a bracketed paste. `send(raw)`: raw bytes in one piece, as a fast terminal sends them.
 * - `screen()`: everything on the screen and in the scrollback, rows trimmed, as text. `view()`: only
 *   the visible rows. `row(y)`: one visible row. `cursor()`: where the cursor is in the visible rows.
 * - `waitFor(condition, ms = 5000, read = screen)`: waits until the screen holds a string, matches a
 *   RegExp or makes a predicate (which may be async) true; it looks again on every write and every
 *   20 ms. Resolves with the screen; on timeout it throws with the screen in the message. Pass
 *   `() => tty.view()` as `read` to look at the visible rows only. `waitGone(pattern, ms)`: until the
 *   view no longer holds it.
 * - `resize(cols, rows)`: the terminal changes its size and says so ('resize' on stdout and stderr).
 * - `output()`: every code written so far, raw. `bells()`, `notifications()` (OSC 9 and 99),
 *   `keyReports()` (how often the terminal was asked about, for and off reporting keys),
 *   `alternate()` (the alternate screen is shown), `style(needle)` (colours of a text on the view).
 * - `close()`: closes the Terminal and the emulator.
 *
 * Good to know: colours are off in a test process; `setColor(true)` of src/theme.ts switches them on
 * (and `setColor(COLOR)` back). The symbols (`GLYPH`) depend on the environment of the test process:
 * compare with `GLYPH.prompt` and so on, not with "❯". test/support/ui-screen.ts reads the input
 * area off a screen (`inputRows`, `footerRows`, `outputRows`). A Terminal on another kind of stream
 * (a pipe) is `new Terminal({ stdin, stdout, stderr, env })` with streams of one's own.
 */
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import xtermPackage from '@xterm/headless';
import { ESCAPE_GAP_MS, PASTE_GAP_MS } from '../../src/input.js';
import type { KeyboardStream, ProcessEvents, ScreenStream, TerminalIO } from '../../src/terminal-io.js';
import { Terminal } from '../../src/terminal.js';

const { Terminal: Emulator } = xtermPackage;
type EmulatorTerminal = InstanceType<typeof Emulator>;

/** How long the line editor waits after a lone Esc before it takes it for the Esc key (readline's escapeCodeTimeout). */
const EDITOR_ESCAPE_MS = 50;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** The keyboard of the fake terminal: what a test writes to it, the Terminal reads. */
export class FakeKeyboard extends PassThrough implements KeyboardStream {
  isTTY = true;
  /** Whether the Terminal has switched the keyboard to raw mode. */
  rawMode = false;
  /** Every change of raw mode, in order. */
  rawModes: boolean[] = [];

  setRawMode(on: boolean): this {
    this.rawMode = on;
    this.rawModes.push(on);
    return this;
  }
}

/** One output stream of the fake terminal: what is written to it goes to `sink`. */
export class FakeScreen extends Writable implements ScreenStream {
  constructor(
    private sink: (text: string) => void,
    public isTTY: boolean,
    public columns: number,
    public rows: number,
  ) {
    super({ decodeStrings: false });
  }

  override _write(chunk: string | Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.sink(String(chunk));
    done();
  }
}

export interface TtyOptions {
  cols?: number;
  rows?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  keybindingsFile?: string;
  reportsKeys?: boolean;
  stdoutIsTTY?: boolean;
  runEditor?: TerminalIO['runEditor'];
  suspend?: () => void;
}

/** Keys by name, as a classic terminal sends them. */
const NAMED_KEYS: Record<string, string> = {
  enter: '\r',
  return: '\r',
  escape: '\x1b',
  esc: '\x1b',
  tab: '\t',
  'shift+tab': '\x1b[Z',
  backspace: '\x7f',
  delete: '\x1b[3~',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  space: ' ',
  'alt+enter': '\x1b\r',
  'shift+enter': '\x1b[13;2u',
  f5: '\x1b[15~',
};

/** What a key sends: a name of `NAMED_KEYS`, "ctrl+<letter>", "alt+<character>", or the sequence itself. */
export function keySequence(key: string): string {
  const named = NAMED_KEYS[key];
  if (named !== undefined) return named;
  const ctrl = /^ctrl\+([a-z])$/.exec(key);
  if (ctrl) return String.fromCharCode(ctrl[1]!.charCodeAt(0) - 96);
  const alt = /^alt\+(.)$/u.exec(key);
  if (alt) return `\x1b${alt[1]}`;
  return key;
}

export class Tty {
  readonly term: Terminal;
  readonly stdin = new FakeKeyboard();
  readonly stdout: FakeScreen;
  readonly stderr: FakeScreen;
  /** The process as the Terminal sees it: `emit('SIGCONT')`, `emit('exit')`. */
  readonly events = new EventEmitter();
  /** How often Ctrl+Z asked the process to stop. */
  suspends = 0;

  private emulator: EmulatorTerminal;
  private written = '';
  /** Text written to stdout while it is a pipe. */
  private piped = '';
  private bellCount = 0;
  private notes: string[] = [];
  private reports = { asked: 0, on: 0, off: 0 };
  /** Called on the next write to the screen, to look at it again. */
  private changed: Array<() => void> = [];

  constructor(options: TtyOptions = {}) {
    const cols = options.cols ?? 80;
    const rows = options.rows ?? 24;
    this.emulator = new Emulator({ cols, rows, allowProposedApi: true, scrollback: 5000, convertEol: true });
    const draw = (text: string) => {
      this.written += text;
      this.emulator.write(text);
      for (const look of this.changed.splice(0)) look();
    };
    this.stderr = new FakeScreen(draw, true, cols, rows);
    this.stdout = new FakeScreen(options.stdoutIsTTY === false ? (text) => (this.piped += text) : draw, options.stdoutIsTTY !== false, cols, rows);
    this.emulator.onBell(() => this.bellCount++);
    for (const code of [9, 99]) {
      this.emulator.parser.registerOscHandler(code, (data) => {
        this.notes.push(`${code};${data}`);
        return true;
      });
    }
    this.emulator.parser.registerCsiHandler({ prefix: '?', final: 'u' }, () => {
      this.reports.asked++;
      if (options.reportsKeys) setImmediate(() => this.stdin.write('\x1b[?0u'));
      return true;
    });
    this.emulator.parser.registerCsiHandler({ prefix: '>', final: 'u' }, () => (this.reports.on++, true));
    this.emulator.parser.registerCsiHandler({ prefix: '<', final: 'u' }, () => (this.reports.off++, true));

    const events: ProcessEvents = this.events;
    const keybindingsFile = options.keybindingsFile ?? join(tmpdir(), `brain-ui-tty-none-${process.pid}`, 'keybindings.json');
    this.term = new Terminal({
      stdin: this.stdin,
      stdout: this.stdout,
      stderr: this.stderr,
      env: options.env ?? { TERM: 'xterm-256color' },
      platform: options.platform ?? 'linux',
      events,
      suspend: options.suspend ?? (() => void this.suspends++),
      keybindingsFile: () => keybindingsFile,
      ...(options.runEditor ? { runEditor: options.runEditor } : {}),
    });
  }

  /** Types text key by key. */
  async type(text: string): Promise<void> {
    for (const ch of text) {
      this.stdin.write(ch);
      if (ch === '\r' || ch === '\n') await wait(PASTE_GAP_MS + 8);
    }
    await wait(0);
  }

  /** Presses keys one after the other; see `keySequence` for their names. */
  async press(...keys: string[]): Promise<void> {
    for (const key of keys) {
      const sequence = keySequence(key);
      this.stdin.write(sequence);
      if (sequence === '\x1b') {
        // A lone Esc waits in two timers, one after the other: the key splitter's, then the line editor's.
        // Waiting in the same two steps ends after both, even when a busy machine fires the first one late.
        await wait(ESCAPE_GAP_MS + 5);
        await wait(EDITOR_ESCAPE_MS + 20);
      } else if (sequence === '\r' || sequence === '\n') await wait(PASTE_GAP_MS + 8);
      else await wait(0);
    }
  }

  /** Pastes text the way a terminal with bracketed paste marks it. */
  async paste(text: string): Promise<void> {
    this.stdin.write(`\x1b[200~${text}\x1b[201~`);
    await wait(0);
  }

  /** Sends raw input in one piece. */
  async send(raw: string): Promise<void> {
    this.stdin.write(raw);
    await wait(0);
  }

  /** Resolves once the emulator has drawn everything written so far. */
  private settled(): Promise<void> {
    return new Promise((done) => this.emulator.write('', done));
  }

  private text(from: number, to: number): string {
    const buffer = this.emulator.buffer.active;
    const lines: string[] = [];
    for (let y = from; y < Math.min(to, buffer.length); y++) lines.push(buffer.getLine(y)?.translateToString(true).trimEnd() ?? '');
    return lines.join('\n').replace(/\n+$/, '');
  }

  /** Everything, including what scrolled off the top. */
  async screen(): Promise<string> {
    await this.settled();
    return this.text(0, this.emulator.buffer.active.length);
  }

  /** Only the visible rows. */
  async view(): Promise<string> {
    await this.settled();
    const top = this.emulator.buffer.active.viewportY;
    return this.text(top, top + this.emulator.rows);
  }

  /** One visible row, counted from 0 at the top. */
  async row(y: number): Promise<string> {
    await this.settled();
    const top = this.emulator.buffer.active.viewportY;
    return this.text(top + y, top + y + 1);
  }

  /** Where the cursor is, in the visible rows. */
  async cursor(): Promise<{ x: number; y: number }> {
    await this.settled();
    const buffer = this.emulator.buffer.active;
    return { x: buffer.cursorX, y: buffer.cursorY + buffer.baseY - buffer.viewportY };
  }

  /** Waits until the screen meets `condition`; see the top of the file. */
  async waitFor(
    condition: string | RegExp | ((screen: string) => boolean | Promise<boolean>),
    ms = 5000,
    read: () => Promise<string> = () => this.screen(),
  ): Promise<string> {
    const met = (text: string) => (typeof condition === 'string' ? text.includes(condition) : condition instanceof RegExp ? condition.test(text) : condition(text));
    const deadline = Date.now() + ms;
    for (;;) {
      const text = await read();
      if (await met(text)) return text;
      if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${String(condition)}\n----- screen -----\n${text}\n------------------`);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 20);
        this.changed.push(() => {
          clearTimeout(timer);
          done();
        });
      });
    }
  }

  /** Waits until the visible rows no longer hold `pattern`. */
  async waitGone(pattern: string | RegExp, ms = 5000): Promise<string> {
    const holds = (text: string) => (typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text));
    return this.waitFor((text) => !holds(text), ms, () => this.view());
  }

  /** The terminal gets another size, and says so. */
  resize(cols: number, rows: number): void {
    this.emulator.resize(cols, rows);
    for (const screen of [this.stdout, this.stderr]) {
      screen.columns = cols;
      screen.rows = rows;
      screen.emit('resize');
    }
  }

  /** Every code written to the screen so far. */
  output(): string {
    return this.written;
  }

  /** What was written to stdout while it is a pipe. */
  stdoutPiped(): string {
    return this.piped;
  }

  bells(): number {
    return this.bellCount;
  }

  /** The desktop notifications asked for: "9;text" or "99;;text". */
  notifications(): string[] {
    return [...this.notes];
  }

  async keyReports(): Promise<{ asked: number; on: number; off: number }> {
    await this.settled();
    return { ...this.reports };
  }

  /** True while the alternate screen is shown (the transcript view, say). */
  async alternate(): Promise<boolean> {
    await this.settled();
    return this.emulator.buffer.active.type === 'alternate';
  }

  /** How the first character of `needle` is drawn where it stands last in the visible rows. */
  async style(needle: string): Promise<{ fg: string | number; bg: string | number; inverse: boolean; dim: boolean; bold: boolean; italic: boolean }> {
    await this.settled();
    const buffer = this.emulator.buffer.active;
    for (let y = buffer.viewportY + this.emulator.rows - 1; y >= buffer.viewportY; y--) {
      const line = buffer.getLine(y);
      const x = line ? line.translateToString(false).indexOf(needle) : -1;
      const cell = x >= 0 ? line?.getCell(x) : undefined;
      if (!cell) continue;
      const color = (isRgb: boolean, isPalette: boolean, value: number) => (isRgb ? `#${value.toString(16).padStart(6, '0')}` : isPalette ? value : 'default');
      return {
        fg: color(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor()),
        bg: color(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor()),
        inverse: Boolean(cell.isInverse()),
        dim: Boolean(cell.isDim()),
        bold: Boolean(cell.isBold()),
        italic: Boolean(cell.isItalic()),
      };
    }
    throw new Error(`"${needle}" is not on the screen\n${await this.view()}`);
  }

  /** Closes the Terminal and the emulator. */
  close(): void {
    this.term.close();
    this.emulator.dispose();
  }
}

/** A fake terminal with a Terminal on it that has not started reading the keyboard yet. */
export function createTty(options: TtyOptions = {}): Tty {
  return new Tty(options);
}

/** A fake terminal with a Terminal on it that reads the keyboard (`term.open(historyFile)`). */
export function openTty(options: TtyOptions & { historyFile?: string } = {}): Tty {
  const tty = new Tty(options);
  tty.term.open(options.historyFile);
  return tty;
}
