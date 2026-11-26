import { stripVTControlCharacters } from 'node:util';
import { holds } from './input.js';
import type { KeyStroke } from './keybindings.js';
import { cutStyled, markStyled, showable, wrapStyled } from './text.js';
import { pc } from './theme.js';

/**
 * What the transcript view (Ctrl+O) shows, and the view itself: lines that can be scrolled and
 * searched. Both only work on text; the Terminal class does the drawing and reads the keys.
 */

/** How many lines of the session are kept for the transcript view. */
export const TRANSCRIPT_LINES = 5000;
/** How many lines one piece of detail, e.g. the output of one tool call, may add. */
export const DETAIL_LINES = 1000;

/** Keeps what was printed during the session, and the detail that was not printed. */
export class Transcript {
  /** The finished lines. `printed` is false for detail, which only the transcript view shows. */
  private finished: Array<{ text: string; printed: boolean }> = [];
  /** The line that is still being written. */
  private open = '';

  /** Adds text as it is printed; a line counts once its line break has arrived. */
  write(text: string): void {
    const parts = (this.open + text.replace(/\r/g, '')).split('\n');
    this.open = parts.pop()!;
    this.finished.push(...parts.map((line) => ({ text: line, printed: true })));
    this.trim();
  }

  /**
   * Adds text that is not printed, e.g. the full output of a tool. It follows the last line that
   * was printed completely, and is shown dimmed. Its escape codes are taken out, and the control
   * characters that are left (a lone carriage return or Esc, a mark that turns the text around) are shown.
   */
  detail(text: string): void {
    const lines = showable(stripVTControlCharacters(text.replace(/\s+$/, ''))).split('\n');
    const shown = lines.length > DETAIL_LINES ? [...lines.slice(0, DETAIL_LINES), `… +${lines.length - DETAIL_LINES} lines`] : lines;
    this.finished.push(...shown.map((line) => ({ text: pc.dim(`    ${line}`), printed: false })));
    this.trim();
  }

  /** Everything kept, oldest line first, with the line that is being written at the end. */
  lines(): string[] {
    const all = this.finished.map((line) => line.text);
    return this.open ? [...all, this.open] : all;
  }

  /** The last `count` finished lines of what was printed, to draw the screen again. */
  tail(count: number): string[] {
    const printed = this.finished.filter((line) => line.printed).map((line) => line.text);
    return count > 0 ? printed.slice(-count) : [];
  }

  /** The line that is being written and has no line break yet. */
  get unfinished(): string {
    return this.open;
  }

  private trim(): void {
    if (this.finished.length > TRANSCRIPT_LINES) this.finished.splice(0, this.finished.length - TRANSCRIPT_LINES);
  }
}

/** A place a search found: the row, and the characters in it (counted without escape codes). */
interface Hit {
  row: number;
  start: number;
  end: number;
}

/** Every place where `plain` holds `query`, as [start, end) pairs. */
function occurrences(plain: string, query: string): Array<[number, number]> {
  if (!query || !holds(plain, query)) return [];
  const exact = /\p{Lu}/u.test(query);
  const text = exact ? plain : plain.toLowerCase();
  const wanted = exact ? query : query.toLowerCase();
  const found: Array<[number, number]> = [];
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) found.push([at, at + wanted.length]);
  return found;
}

/**
 * A view of lines on a screen of its own: it knows what is visible, moves on keys, and searches.
 * Lines longer than the screen is wide continue on the next row. The last row of the screen
 * shows where one is and which keys there are.
 */
export class PagerView {
  /** The lines, broken into rows of the current width. */
  private rows: string[] = [];
  /** For each row, the line it is part of. */
  private lineOfRow: number[] = [];
  private columns = 80;
  /** Rows of text on the screen; one more row below shows the status. */
  private height = 23;
  /** The first row shown. */
  private top = 0;
  /** The search term while it is being typed, after "/"; undefined otherwise. */
  private typing: string | undefined;
  /** The term of the search that was run last. */
  private query = '';
  private hits: Hit[] = [];
  /** Which of `hits` was gone to last, -1 when none. */
  private current = -1;
  /** A note for the status row, e.g. that nothing was found. */
  private note = '';

  constructor(
    private title: string,
    private lines: string[],
    columns: number,
    screenRows: number,
    start: 'top' | 'end' = 'top',
  ) {
    this.resize(columns, screenRows);
    if (start === 'end') this.top = this.lastTop;
  }

  /** The first row that can be at the top: with it the last row of text is at the bottom. */
  private get lastTop(): number {
    return Math.max(0, this.rows.length - this.height);
  }

  /** The number of the first row shown, counted from 0. */
  get position(): number {
    return this.top;
  }

  /** Lays the lines out for a screen of another size. The line at the top stays at the top. */
  resize(columns: number, screenRows: number): void {
    const atEnd = this.rows.length > 0 && this.top >= this.lastTop && this.top > 0;
    const topLine = this.lineOfRow[this.top] ?? 0;
    this.columns = Math.max(10, columns);
    this.height = Math.max(1, screenRows - 1);
    this.rows = [];
    this.lineOfRow = [];
    this.lines.forEach((line, index) => {
      for (const row of wrapStyled(line, this.columns - 1)) {
        this.rows.push(row);
        this.lineOfRow.push(index);
      }
    });
    const sameLine = this.lineOfRow.indexOf(topLine);
    this.top = atEnd ? this.lastTop : Math.min(this.lastTop, Math.max(0, sameLine));
    if (this.query) this.search(this.query, false);
  }

  /**
   * Takes a key: `stroke` is the key, `text` what it typed, if anything. Returns false when the
   * key asks to leave the view.
   */
  key(stroke: KeyStroke | undefined, text = ''): boolean {
    this.note = '';
    if (this.typing !== undefined) {
      this.typeSearch(this.typing, stroke, text);
      return true;
    }
    const name = stroke && !stroke.ctrl && !stroke.alt ? stroke.key : stroke?.ctrl && !stroke.alt ? `ctrl+${stroke.key}` : '';
    const shifted = Boolean(stroke?.shift);
    switch (name) {
      case 'q':
      case 'escape':
      case 'ctrl+c':
        return false;
      case 'up':
      case 'k':
        this.scroll(-1);
        break;
      case 'down':
      case 'j':
      case 'enter':
        this.scroll(1);
        break;
      case 'pageup':
      case 'b':
      case 'ctrl+b':
        this.scroll(-this.height);
        break;
      case 'pagedown':
      case 'space':
      case 'f':
      case 'ctrl+f':
        this.scroll(this.height);
        break;
      case 'ctrl+u':
        this.scroll(-Math.ceil(this.height / 2));
        break;
      case 'ctrl+d':
        this.scroll(Math.ceil(this.height / 2));
        break;
      case 'home':
        this.top = 0;
        break;
      case 'end':
        this.top = this.lastTop;
        break;
      case 'g':
        this.top = shifted ? this.lastTop : 0;
        break;
      case '/':
        this.typing = '';
        break;
      case 'n':
        this.step(shifted ? -1 : 1);
        break;
    }
    return true;
  }

  private scroll(by: number): void {
    this.top = Math.min(this.lastTop, Math.max(0, this.top + by));
  }

  /** A key while the search term is typed: Enter runs the search, Esc gives it up. */
  private typeSearch(typed: string, stroke: KeyStroke | undefined, text: string): void {
    if (stroke?.key === 'escape' || (stroke?.ctrl && (stroke.key === 'c' || stroke.key === 'g'))) this.typing = undefined;
    else if (stroke?.key === 'enter') {
      this.typing = undefined;
      // An empty term repeats the last search, as in less and vim.
      if (typed) this.search(typed, true);
      else this.step(1);
    } else if (stroke?.key === 'backspace') {
      if (typed) this.typing = [...typed].slice(0, -1).join('');
      else this.typing = undefined;
    } else if (text && !stroke?.ctrl && !stroke?.alt) this.typing = typed + text;
  }

  /** Finds every place that holds `query`. With `jump` the view goes to the first one at or below its top. */
  private search(query: string, jump: boolean): void {
    this.query = query;
    this.hits = [];
    this.rows.forEach((row, index) => {
      for (const [start, end] of occurrences(stripVTControlCharacters(row), query)) this.hits.push({ row: index, start, end });
    });
    if (!jump) {
      this.current = -1;
      return;
    }
    if (!this.hits.length) {
      this.current = -1;
      this.note = `Nothing found for "${query}"`;
      return;
    }
    const below = this.hits.findIndex((hit) => hit.row >= this.top);
    this.go(below >= 0 ? below : 0);
  }

  /** Goes to the next place found (or, with -1, the one before), and around at the ends. */
  private step(direction: 1 | -1): void {
    if (!this.query) this.note = 'Nothing was searched for yet: / starts a search';
    else if (!this.hits.length) this.note = `Nothing found for "${this.query}"`;
    else if (this.current < 0) {
      // Nothing was gone to yet (the screen changed its size): start from what is visible.
      const below = this.hits.findIndex((hit) => hit.row >= this.top);
      const next = below < 0 ? 0 : below;
      this.go(direction === 1 ? next : (next - 1 + this.hits.length) % this.hits.length);
    } else this.go((this.current + direction + this.hits.length) % this.hits.length);
  }

  /** Makes a place found the current one and brings it onto the screen. */
  private go(index: number): void {
    this.current = index;
    const row = this.hits[index]!.row;
    if (row < this.top || row >= this.top + this.height) this.top = Math.min(this.lastTop, Math.max(0, row - Math.floor(this.height / 3)));
  }

  /** The screen as it is now: one string for each of its rows, the status row last. */
  render(): string[] {
    const shown: string[] = [];
    for (let row = this.top; row < this.top + this.height; row++) {
      const text = this.rows[row];
      if (text === undefined) {
        shown.push(pc.dim('~'));
        continue;
      }
      const found = this.hits.filter((hit) => hit.row === row).map((hit) => [hit.start, hit.end] as const);
      shown.push(markStyled(text, found));
    }
    shown.push(this.statusRow());
    return shown;
  }

  private statusRow(): string {
    if (this.typing !== undefined) return cutStyled(`/${this.typing}`, this.columns - 1);
    const last = Math.min(this.rows.length, this.top + this.height);
    const where = this.rows.length ? `${this.top + 1}-${last} of ${this.rows.length}` : 'empty';
    const found = this.query && this.hits.length ? ` · "${this.query}": ${this.current >= 0 ? `${this.current + 1} of ` : ''}${this.hits.length} found` : '';
    const keys = this.query ? 'n/N next/previous · / search · q close' : '↑↓ PgUp PgDn g/G move · / search · q close';
    const text = this.note ? `${this.title} · ${this.note}` : `${this.title} · ${where}${found} · ${keys}`;
    return pc.inverse(cutStyled(` ${text} `, this.columns - 1));
  }
}
