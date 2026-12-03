import { attentionSequence, type AttentionChannel } from './attention.js';
import { ERASE_ROW } from './escape-codes.js';
import type { Dock } from './input-area.js';
import { box } from './layout.js';
import { MarkdownStream } from './markdown.js';
import { Transcript } from './pager.js';
import { Spinner, SPINNER_INTERVAL_MS } from './spinner.js';
import { columnsOf, resolveIO, rowsOf, type ResolvedIO, type ScreenStream, type TerminalIO } from './terminal-io.js';
import { printable, showable, truncate, width, wrapPlain } from './text.js';
import { backgroundOf, COLOR, colorOf, contrastOf, GLYPH, pc, theme } from './theme.js';

/**
 * Everything the Terminal class writes: the answer of the model, reasoning, status lines and the
 * spinner. While the input area is on the screen (the dock), output goes above it: every write
 * takes the area off the screen, prints, and puts it back, in one piece.
 *
 * Without a terminal attached, model text goes to stdout and everything else to stderr, so
 * `brain -p "..." > file` captures only the answer. In the interactive session both are the same screen.
 */
export abstract class TerminalScreen {
  /** Chat layout: bullets, a blank line between blocks and a framed input line. */
  chat = false;
  /** How the spinner says an answer can be stopped. */
  stopHint = 'Ctrl+C to stop';
  /** How `attention` reaches the user. */
  attentionChannel: AttentionChannel = 'auto';

  protected readonly io: ResolvedIO;
  /** What was printed, and the detail that was not, for the transcript view. */
  protected transcript = new Transcript();
  /** The input area while it is on the screen. */
  protected dock?: Dock;
  /** The input area is off the screen while a menu, a view or the user's editor has it. */
  protected suspended = false;
  /** While a menu, the transcript view or the user's editor has the screen, other output waits here so it cannot draw into it. */
  protected menu = false;
  protected deferred: Array<() => void> = [];
  /** Nesting depth of `batch`. */
  protected depth = 0;
  /** Something was printed since the last section break. */
  protected dirty = false;
  /** Stream that currently has an unfinished line, if any. */
  protected midLine: ScreenStream | undefined;
  /** Width of the unfinished line on the screen. */
  protected outCol = 0;
  protected spinner?: Spinner;
  /** The spinner is currently drawn on a line of its own (not inside the input area). */
  protected spinInline = false;

  private markdown?: MarkdownStream;
  private answering = false;
  private thinking = false;
  private spinTimer?: NodeJS.Timeout;
  /** Output of the running batch that has to go above the input area. */
  private buffer = '';
  /** The running batch changed something the input area shows. */
  private changed = false;
  private hideSeq = '';

  constructor(io?: TerminalIO) {
    this.io = resolveIO(io);
  }

  /** The screen of the session: where everything but the answer goes. */
  protected get screen(): ScreenStream {
    return this.io.stderr;
  }

  /** The input area while it is on the screen; undefined while there is none, or while it is off the screen. */
  protected get shownDock(): Dock | undefined {
    return this.suspended ? undefined : this.dock;
  }

  /** Keeps text for the transcript view (Ctrl+O) that is not printed, e.g. the full output of a tool. */
  detail(text: string): void {
    if (text.trim()) this.transcript.detail(text);
  }

  /** Writes to a stream; text for the screen waits for the end of the batch when the input area is shown. */
  private put(target: ScreenStream, text: string): void {
    if (target.isTTY) this.transcript.write(text);
    if (this.shownDock && target.isTTY) {
      this.buffer += text;
      this.changed = true;
    } else target.write(text);
  }

  /** Runs output code so that the input area is redrawn once at the end, not for every write. */
  protected batch<T>(run: () => T): T {
    const dock = this.shownDock;
    if (this.depth++ === 0 && dock) this.hideSeq = dock.hide();
    try {
      return run();
    } finally {
      if (--this.depth === 0) this.flush();
    }
  }

  private flush(): void {
    const dock = this.shownDock;
    // Output is only kept back while the area is shown, and a batch never takes the area away: without it there is nothing to draw.
    if (!dock) {
      this.changed = false;
      return;
    }
    if (!this.changed) return;
    this.changed = false;
    const text = this.buffer;
    this.buffer = '';
    this.screen.write(this.hideSeq + text + dock.show());
  }

  /** Redraws the input area, e.g. after the list of queued messages changed. */
  refresh(): void {
    const dock = this.shownDock;
    if (dock && this.depth === 0) this.screen.write(dock.hide() + dock.show());
  }

  /**
   * Changes what the input area shows. The area is taken off the screen first, because erasing it
   * depends on where the cursor stood before the change.
   */
  protected edit(change: () => void): void {
    const dock = this.shownDock;
    if (dock) {
      this.screen.write(dock.hide());
      change();
      this.screen.write(dock.show());
      return;
    }
    change();
    this.changed = true; // the area is drawn with the change when it comes back
  }

  /**
   * Draws the screen again from nothing (only ever on a terminal): with `withOutput` the end of what was printed, then the
   * line that is being written and the input area.
   */
  protected repaint(withOutput: boolean): void {
    const out = this.screen;
    const lines = withOutput ? this.transcript.tail(Math.max(0, rowsOf(out) - 8)) : [];
    const unfinished = this.unfinishedOnScreen();
    if (!withOutput && !unfinished) this.dirty = false; // nothing stands above the input area any more
    const area = this.shownDock?.show() ?? '';
    out.write(`\x1b[2J\x1b[H${lines.map((line) => `${line}\x1b[0m\r\n`).join('')}${unfinished}${area}`);
  }

  /** The line that is still being written on the screen, to draw it again; empty when there is none. */
  protected unfinishedOnScreen(): string {
    return this.midLine?.isTTY ? this.transcript.unfinished : '';
  }

  /** The codes that move the cursor from the start of a fresh row back to the end of the unfinished line above it. */
  protected toUnfinishedLine(): string {
    const columns = columnsOf(this.screen);
    // A line that exactly fills its row continues at the start of the next one, where the cursor already is.
    return this.outCol > 0 && this.outCol % columns !== 0 ? `\x1b[1A\x1b[${(this.outCol % columns) + 1}G` : '';
  }

  /** Ends the line that is unfinished on `midLine`. */
  private finishMidLine(): void {
    const unfinished = this.midLine;
    if (!unfinished) return;
    this.put(unfinished, '\n');
    if (unfinished.isTTY) this.outCol = 0;
    this.midLine = undefined;
  }

  private stream(target: ScreenStream, text: string, plain = text): void {
    if (!plain) return;
    this.stopSpinner();
    if (this.midLine !== target) this.finishMidLine();
    this.put(target, text);
    if (target.isTTY) {
      const lastBreak = plain.lastIndexOf('\n');
      this.outCol = lastBreak < 0 ? this.outCol + width(plain) : width(plain.slice(lastBreak + 1));
    }
    this.midLine = plain.endsWith('\n') ? undefined : target;
    this.dirty = true;
  }

  /**
   * Breaks raw text from the model so that no row reaches the last column; the terminal then never
   * wraps on its own. Its control characters are shown, not obeyed; a carriage return is dropped,
   * as a "\r\n" may arrive cut in two.
   */
  private wrapRaw(text: string): string {
    const max = Math.max(20, columnsOf(this.screen) - 1);
    let col = this.outCol;
    let out = '';
    for (const ch of showable(text.replace(/\r/g, ''))) {
      if (ch === '\n') {
        out += ch;
        col = 0;
        continue;
      }
      const columns = ch === '\t' ? 2 : width(ch);
      if (col + columns > max) {
        out += '\n';
        col = 0;
        if (ch === ' ') continue;
      }
      out += ch === '\t' ? '  ' : ch;
      col += columns;
    }
    return out;
  }

  /** Model output. Rendered as Markdown on a terminal, passed through unchanged into a pipe. */
  out(text: string): void {
    if (!text || this.later(() => this.out(text))) return;
    const answer = this.io.stdout;
    if (!answer.isTTY) return this.stream(answer, text);
    this.batch(() => {
      if (!this.answering) {
        this.section();
        this.answering = true;
      }
      this.markdown ??= new MarkdownStream({
        write: (part) => this.stream(answer, part),
        width: () => columnsOf(answer),
        indent: this.chat ? '  ' : '',
        first: this.chat ? `${theme.accent(GLYPH.bullet)} ` : '',
      });
      this.markdown.push(text);
    });
  }

  /** Model reasoning: shown dimmed on stderr, only when a human is watching. */
  thought(text: string): void {
    if (!text || !this.screen.isTTY || this.later(() => this.thought(text))) return;
    this.batch(() => {
      if (!this.thinking) {
        this.section();
        this.thinking = true;
      }
      const wrapped = this.wrapRaw(text);
      this.stream(this.screen, pc.dim(pc.italic(wrapped)), wrapped);
    });
  }

  /** Finishes the answer or reasoning that is being streamed, and its last line. */
  endLine(): void {
    if (this.later(() => this.endLine())) return;
    this.batch(() => {
      if (this.answering) {
        this.answering = false;
        this.markdown?.end();
      }
      this.thinking = false;
      this.finishMidLine();
    });
  }

  /** Starts a new block. In the chat layout blocks are separated by one blank line. */
  section(): void {
    if (this.later(() => this.section())) return;
    this.batch(() => {
      this.stopSpinner();
      this.endLine();
      if (this.chat && this.dirty) this.put(this.screen, '\n');
      this.dirty = false;
    });
  }

  /** Status output (tool calls, hints, errors). An empty call prints a blank line. */
  log(text = ''): void {
    if (this.later(() => this.log(text))) return;
    this.batch(() => {
      this.stopSpinner();
      this.endLine();
      this.put(this.screen, `${printable(text)}\n`);
      this.dirty = text !== '';
    });
  }

  error(text: string): void {
    this.log(pc.red(text));
  }

  /** The spinner's row, one turn further; undefined while no spinner runs. */
  protected spinnerText(): string | undefined {
    return this.spinner?.text(columnsOf(this.screen), this.stopHint);
  }

  /** True while a plain question is open: a spinner must not draw into it. The Terminal class knows. */
  protected abstract plainQuestionOpen(): boolean;

  /** Shows activity. With `inBlock` the spinner stays directly under the current block. */
  startSpinner(label = 'Thinking', inBlock = false): void {
    if (this.later(() => this.startSpinner(label, inBlock))) return;
    if (!this.screen.isTTY || this.spinner || this.plainQuestionOpen()) return;
    const spinner = new Spinner(label);
    this.batch(() => {
      if (inBlock) this.endLine();
      else this.section();
      this.spinner = spinner;
      if (this.shownDock) this.changed = true; // the input area shows it
      else {
        this.screen.write(spinner.text(columnsOf(this.screen), this.stopHint));
        this.spinInline = true;
      }
    });
    this.spinTimer = setInterval(() => this.turnSpinner(spinner), SPINNER_INTERVAL_MS);
  }

  /** One turn of the spinner, in the input area or on its own line; not while output or a menu is being drawn. */
  private turnSpinner(spinner: Spinner): void {
    if (this.depth > 0 || this.suspended) return;
    const text = spinner.text(columnsOf(this.screen), this.stopHint);
    if (this.dock) this.screen.write(this.dock.tick(text));
    else {
      this.screen.write(`${ERASE_ROW}${text}`);
      this.spinInline = true;
    }
  }

  stopSpinner(): void {
    if (!this.spinner || this.later(() => this.stopSpinner())) return;
    clearInterval(this.spinTimer);
    this.spinTimer = undefined;
    this.batch(() => {
      this.spinner = undefined;
      if (this.spinInline) this.screen.write(ERASE_ROW);
      this.spinInline = false;
      if (this.shownDock) this.changed = true;
    });
  }

  /** Takes a spinner that is drawn on a line of its own off the screen; its next turn draws it again. */
  protected clearInlineSpinner(): void {
    if (!this.spinner || !this.spinInline) return;
    this.screen.write(ERASE_ROW);
    this.spinInline = false;
  }

  /** The framed header shown when a session starts. */
  banner(title: string, rows: Array<[label: string, value: string]>, footer: string): void {
    const columns = columnsOf(this.screen);
    const labelWidth = Math.max(...rows.map(([label]) => label.length));
    const room = Math.max(10, columns - labelWidth - 10);
    const lines = [title, '', ...rows.map(([label, value]) => `  ${pc.dim(label.padEnd(labelWidth))}  ${truncate(value, room)}`)];
    this.batch(() => {
      for (const line of box(lines, columns, 46)) this.log(line);
      this.log(pc.dim(`  ${truncate(footer, columns - 3)}`));
    });
  }

  /**
   * Prints a message into the transcript, as a full-width bar. Not every message was typed: a
   * scheduled prompt the model wrote, or the last message of a conversation that goes on, is shown, not obeyed.
   */
  userMessage(text: string): void {
    if (this.later(() => this.userMessage(text))) return;
    this.batch(() => {
      this.section();
      const inner = Math.max(10, columnsOf(this.screen) - 5);
      const rows = showable(text)
        .replace(/\t/g, '  ')
        .split('\n')
        .flatMap((line) => wrapPlain(line, inner));
      rows.forEach((row, i) => {
        const mark = i === 0 ? GLYPH.prompt : ' ';
        const body = `${row}${' '.repeat(Math.max(0, inner - width(row)))}`;
        const bar = `\x1b[${backgroundOf('message')}m\x1b[${colorOf('accent')}m ${mark} \x1b[${contrastOf('message')}m${body} \x1b[0m\n`;
        this.put(this.screen, COLOR ? bar : `${mark} ${row}\n`);
      });
      this.dirty = true;
    });
  }

  /**
   * Draws the user's attention when brain waits for them: the terminal bell, and a desktop
   * notification where the terminal can show one. `attentionChannel` chooses between them.
   */
  attention(message: string): void {
    if (!this.screen.isTTY) return;
    const sequence = attentionSequence(message, this.attentionChannel, this.io.env);
    if (sequence) this.screen.write(sequence);
  }

  /** Takes the screen for a menu, a view or the user's editor: the input area goes away, and other output waits. */
  protected enterMenu(): void {
    this.clearInlineSpinner();
    this.menu = true;
    const dock = this.shownDock;
    if (dock) this.screen.write(dock.hide());
    this.suspended = true;
  }

  /** Gives the screen back: the input area returns, and what waited is printed. */
  protected leaveMenu(): void {
    this.menu = false;
    this.suspended = false;
    if (this.dock) this.screen.write(this.dock.show());
    this.runDeferred();
  }

  /** Runs what waited while the screen was taken. */
  protected runDeferred(): void {
    for (const action of this.deferred.splice(0)) action();
  }

  /** Runs `action` after the open menu has closed. Returns false when no menu is open. */
  protected later(action: () => void): boolean {
    if (!this.menu) return false;
    this.deferred.push(action);
    return true;
  }
}
