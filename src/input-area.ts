import { ERASE_DOWN } from './escape-codes.js';
import type { HistorySearch } from './input.js';
import type { KeyAction } from './keybindings.js';
import { endPosition, type LineEditor, type Position } from './line-editor.js';
import { columnsOf, rowsOf, type ScreenStream } from './terminal-io.js';
import { cutStyled, printable, showable, truncate, width } from './text.js';
import { GLYPH, pc, PROMPT_COLORS, promptPaint, theme } from './theme.js';
import type { VimInput } from './vim-input.js';

/**
 * The input area of the chat: the input line framed by two rules, the lines of the message typed so
 * far above it, and below it the suggestions, the queued messages, the status line and further lines.
 * It is drawn as escape codes; the Terminal class writes them, and keeps the area at the bottom while
 * output is printed above it.
 */

/** A completion offered while typing, e.g. a slash command or a file path. */
export interface Suggestion {
  /** The whole input line once this suggestion is taken. */
  value: string;
  label: string;
  hint?: string;
}

export interface PromptOptions {
  /** The line under the input; read again on every redraw, so it can change while typing. Line breaks give several lines. */
  status: () => string;
  /** A further line of the same message. */
  continuation?: boolean;
  /** The lines of the message entered so far, shown above the input. */
  preface?: string[];
  /** Completions for the line typed so far. They are listed under the input, and Tab takes them. */
  suggest?: (line: string) => Suggestion[];
  /** Messages that were entered but have not been handled yet. They are listed under the input. */
  queued?: () => string[];
  onShiftTab?: () => void;
  /** A guess at the next message. It is shown while the input is empty, and Tab takes it. */
  guess?: () => string | undefined;
  /** Further lines under the status line, e.g. what a status line command printed, or the task list. Read on every redraw. */
  extra?: () => string[];
}

/**
 * Something that stays at the bottom of the screen while output is printed: every write takes it
 * off the screen, prints, and puts it back.
 */
export interface Dock {
  /** Escape codes that erase it and leave the cursor where the output continues. */
  hide(): string;
  /** Draws it below the output and leaves the cursor in the input line. */
  show(): string;
  /** Redraws only the row of the spinner, which now shows `spinner`. */
  tick(spinner: string): string;
}

/** What the input area needs to know of the rest of the screen. */
export interface InputAreaHost {
  readonly screen: ScreenStream;
  /** Output stands right above the area: a blank row goes between them. */
  outputAbove(): boolean;
  /** Width of the unfinished line of output, 0 when the last line is finished. */
  outputColumn(): number;
  /** The codes that move the cursor from the start of a fresh row back to the end of the unfinished line of output. */
  toUnfinishedLine(): string;
  /** The spinner's row, one turn further; undefined while no spinner runs. */
  spinnerText(): string | undefined;
  /** The colour of the prompt of this session, by name; undefined for the usual one. */
  promptColor(): string | undefined;
  /** A note that stands in place of the status line for the moment. */
  note(): string | undefined;
  /** What the status line says about a draft that was put aside; empty when there is none. */
  stashNote(): string;
  /** The key an action is bound to, as a hint names it ("Ctrl+R"). */
  keyFor(action: KeyAction): string;
  readonly vim: VimInput;
  /** Draws the whole area again. */
  refresh(): void;
}

/** How many suggestions are listed under the input. */
const MAX_SUGGESTIONS = 6;
/** How many queued messages are listed under the input. */
const MAX_QUEUED_SHOWN = 3;
const SHELL_MODE_NOTE = 'shell mode: the command runs on your computer, its output goes to the model';

/** The input area of one prompt. The keys of the Terminal class work on it while the prompt is open. */
export class InputArea implements Dock {
  /** The lines of the message that were finished with the newline key. The line editor holds the one being typed. */
  lines: string[] = [];
  /** The search through earlier input (Ctrl+R) while it is open. The input line shows it in place of the draft. */
  search?: HistorySearch;
  /** False once the prompt is answered: nothing is drawn any more. */
  private active = true;
  /** A redraw is due once the line editor has done its work. */
  private scheduled = false;
  /** Keys were typed since the area was last drawn. */
  private stale = false;
  /** Rows of the area above the first row of the input, as drawn last. */
  private above = 0;
  /** Which of those rows the spinner has. */
  private spinnerRow = 0;

  constructor(
    readonly options: PromptOptions,
    readonly editor: LineEditor,
    private host: InputAreaHost,
  ) {}

  private get columns(): number {
    return Math.max(20, columnsOf(this.host.screen));
  }

  /**
   * A row of the area, shortened to the width. It may hold text from outside (a file name in the
   * editor's selection, what a status line command printed): only brain's colours of it take effect.
   */
  private cut(text: string): string {
    return cutStyled(printable(text), this.columns - 1);
  }

  /** Draws the area again after the line editor handled a key: the editor wipes what stands below the line. */
  touched = (): void => {
    if (!this.active) return;
    this.stale = true;
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.active) this.host.refresh();
    });
  };

  /** Tab: completes the line as far as all suggestions agree, or takes the first one. */
  complete(): void {
    const editor = this.editor;
    if (editor.cursor !== editor.line.length) return;
    const guess = this.shownGuess();
    if (guess) return void editor.write(guess);
    const values = (this.options.suggest?.(editor.line) ?? []).map((suggestion) => suggestion.value);
    const [first] = values;
    if (first === undefined) return;
    let common = first;
    for (const value of values) while (!value.startsWith(common)) common = common.slice(0, -1);
    if (common.startsWith(editor.line) && common.length > editor.line.length) {
      editor.write(common.slice(editor.line.length));
    } else if (!first.startsWith(editor.line)) {
      // The suggestions match in the middle (a file found by part of its name): take the best one.
      editor.write(null, { ctrl: true, name: 'u' });
      editor.write(first);
    }
  }

  /** The guess at the next message, while nothing is typed. */
  private shownGuess(): string | undefined {
    return this.editor.line || this.lines.length || this.options.continuation ? undefined : this.options.guess?.() || undefined;
  }

  /** A message that starts with "!" is a command for the shell. */
  private get shell(): boolean {
    return (this.options.preface?.[0] ?? this.lines[0] ?? this.editor.line).startsWith('!');
  }

  /** The rule above and below the input: dimmed, or in the colour of the session when it has one. */
  private frame(): string {
    const line = GLYPH.line.repeat(this.columns - 1);
    const color = this.host.promptColor();
    return (PROMPT_COLORS as readonly string[]).includes(color ?? '') ? promptPaint(color)(line) : pc.dim(line);
  }

  /** What stands in front of the input. It always takes two columns, whatever it shows. */
  promptText(): string {
    if (this.shell) return `${pc.yellow('!')} `;
    const more = this.options.continuation || this.lines.length > 0;
    return `${promptPaint(this.host.promptColor())(more ? GLYPH.more : GLYPH.prompt)} `;
  }

  /** The search, as the input line shows it. */
  private searchText(search: HistorySearch): string {
    return cutStyled(search.describe(), this.columns - 2);
  }

  /** Where the cursor stands, counted from the first row of the input as it is on the screen. */
  private cursorAt(): Position {
    return this.search ? { rows: 0, cols: width(this.searchText(this.search)) } : this.editor.getCursorPos();
  }

  /** The lines of the message entered so far, as shown above the input: only the last ones when the screen is too small for all. */
  private earlier(): string[] {
    const all = [...(this.options.preface ?? []).flatMap((line) => line.split('\n')), ...this.lines];
    const room = Math.max(2, rowsOf(this.host.screen) - 10);
    return all.length > room ? [`… ${all.length - room + 1} lines above`, ...all.slice(all.length - room + 1)] : all;
  }

  /**
   * The status line, or what stands in its place for the moment. The vim mode and the note about
   * a stashed draft go in front of it, or on a row of their own where the terminal is too narrow for both.
   */
  private statusRows(): string[] {
    const note = this.host.note();
    const lines = note !== undefined ? [note] : this.shell ? [SHELL_MODE_NOTE] : this.options.status().split('\n');
    const notes = [this.host.vim.status(), this.host.stashNote()].filter(Boolean).join(' · ');
    const together = [notes, lines[0]].filter(Boolean).join(' · ');
    if (width(together) <= this.columns - 3) lines[0] = together;
    else lines.unshift(notes);
    return lines.map((line) => pc.dim(this.cut(`  ${line}`)));
  }

  /**
   * The suggestions for what is being typed, as rows under the input. Their labels and hints come
   * from outside (file names, what an MCP server says of its prompts): they are shown, not obeyed.
   */
  private suggestionRows(found: Suggestion[]): string[] {
    const shown = found.slice(0, MAX_SUGGESTIONS).map((suggestion) => ({ label: showable(suggestion.label), hint: showable(suggestion.hint ?? '') }));
    const labelWidth = Math.max(...shown.map((suggestion) => width(suggestion.label)));
    const rows = shown.map((suggestion, i) => {
      const label = `${suggestion.label}${' '.repeat(labelWidth - width(suggestion.label))}`;
      const hint = truncate(suggestion.hint, Math.max(0, this.columns - labelWidth - 6));
      return `  ${i === 0 ? theme.accent(label) : label}  ${pc.dim(hint)}`;
    });
    if (found.length > shown.length) rows.push(pc.dim(`  … ${found.length - shown.length} more`));
    return rows;
  }

  /** Below the input: the suggestions for what is being typed, or else what is queued, the status line and the extra lines. */
  private footer(): string[] {
    if (this.search) {
      return [pc.dim(this.cut(`  Enter sends it · Tab puts it into the line · ${this.host.keyFor('history:search')} looks further back · Esc gives up`))];
    }
    const found = this.options.suggest?.(this.editor.line) ?? [];
    if (found.length) return this.suggestionRows(found);
    const waiting = this.options.queued?.() ?? [];
    const rows = waiting
      .slice(0, MAX_QUEUED_SHOWN)
      // A scheduled prompt waits here too, which the model wrote.
      .map((text) => pc.dim(`  ${GLYPH.corner} queued: ${truncate(showable(text).replace(/\s+/g, ' '), this.columns - 16)}`));
    if (waiting.length > MAX_QUEUED_SHOWN) rows.push(pc.dim(`    … ${waiting.length - MAX_QUEUED_SHOWN} more`));
    const guess = this.shownGuess();
    if (guess) rows.push(pc.dim(this.cut(`  ${GLYPH.corner} Tab takes the suggestion: ${guess}`)));
    rows.push(...this.statusRows());
    for (const line of (this.options.extra?.() ?? []).flatMap((text) => text.split('\n'))) rows.push(this.cut(line));
    return rows;
  }

  hide(): string {
    return `\x1b[${this.above + this.cursorAt().rows}A${ERASE_DOWN}${this.host.toUnfinishedLine()}`;
  }

  show(): string {
    let seq = this.host.outputColumn() > 0 ? '\r\n' : ''; // step off the unfinished line; it continues there later
    this.above = 0;
    const row = (text: string) => {
      seq += `${text}\r\n`;
      this.above++;
    };
    if (this.host.outputAbove()) row(''); // a blank row between the output and the area
    this.spinnerRow = this.above;
    const spinner = this.host.spinnerText();
    if (spinner !== undefined) row(spinner);
    row(this.frame());
    for (const line of this.earlier()) row(pc.dim(`${GLYPH.more} ${truncate(line, this.columns - 4)}`));

    // The line editor draws its own prompt on some keys: it gets the one that is shown.
    const glyph = this.promptText();
    this.editor.setPrompt(glyph);
    let end: Position;
    if (this.search) {
      seq += this.searchText(this.search);
      end = this.cursorAt();
    } else {
      end = endPosition(this.editor, glyph + this.editor.line, this.columns);
      // Like the line editor: a line that ends exactly at the edge gets a space, so the cursor wraps.
      seq += glyph + this.host.vim.shownLine(this.editor.line) + (end.cols === 0 ? ' ' : '');
    }
    const cursor = this.cursorAt();
    // What stands below must fit on the screen with the rest of the area, or the area could not be erased again.
    const room = Math.max(2, rowsOf(this.host.screen) - this.above - end.rows - 2);
    const below = [this.frame(), ...this.footer()].slice(0, room);
    seq += below.map((text) => `\r\n${text}`).join('');
    seq += `\x1b[${below.length + end.rows - cursor.rows}A\x1b[${cursor.cols + 1}G`;
    // The line editor redraws relative to the row it believes the cursor is on.
    this.editor.prevRows = cursor.rows;
    this.stale = false;
    return seq + this.host.vim.cursorShape();
  }

  tick(spinner: string): string {
    // The spinner is the row above the rule (and above the lines of the message so far).
    const cursor = this.cursorAt();
    const up = cursor.rows + this.above - this.spinnerRow;
    return `\x1b[${up}A\r\x1b[2K${spinner}\x1b[${up}B\x1b[${cursor.cols + 1}G`;
  }

  /**
   * Ends the area: the codes that erase it once the prompt is answered. `entered` is the line the
   * line editor has just ended, null when the prompt was closed (Ctrl+D) and the cursor is still in the input.
   */
  close(entered: string | null): string {
    this.active = false;
    let up: number;
    if (entered === null) up = this.above + this.cursorAt().rows;
    else {
      // Entered or cancelled: the line editor moved the cursor to the row below the input.
      const end = endPosition(this.editor, this.promptText() + entered, this.columns);
      // After a paste that exactly fills a row the cursor may be one row higher; never erase too much.
      up = this.above + end.rows + 1 - (this.stale && end.cols === 0 && end.rows > 0 ? 1 : 0);
    }
    return `\x1b[${up}A${ERASE_DOWN}${this.host.toUnfinishedLine()}${this.host.vim.usualCursor()}`;
  }
}
