import { canHighlight, highlightLine, type HighlightState } from './highlight.js';
import { charWidth, showable, width as textWidth } from './text.js';
import { COLOR, colorOf, GLYPH, pc, theme } from './theme.js';

/**
 * Renders Markdown for the terminal while it is still streaming in.
 *
 * Text is written word by word, so nothing already on screen has to be redrawn:
 * a line is held back only until its kind is clear (heading, list item, table
 * row), and a word only until the next space arrives. Code blocks are written
 * line by line, which is what their syntax highlighting needs.
 */

/** Switches every style off; nothing while colours are off. Read when it is written, like the colour below. */
const reset = () => (COLOR ? '\x1b[0m' : '');
/** Switches to the colour of code. Read when it is written, so it follows a change of the theme. */
const codeOpen = () => (COLOR ? `\x1b[${colorOf('code')}m` : '');

interface Style {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
  faint: boolean;
  heading: boolean;
  quote: boolean;
}

const plainStyle = (): Style => ({
  bold: false,
  italic: false,
  strike: false,
  code: false,
  link: false,
  faint: false,
  heading: false,
  quote: false,
});

function sgrOf(s: Style): string {
  if (!COLOR) return '';
  const codes: string[] = [];
  if (s.bold || s.heading) codes.push('1');
  if (s.faint || s.quote) codes.push('2');
  if (s.italic || s.quote) codes.push('3');
  if (s.link) codes.push('4');
  if (s.strike) codes.push('9');
  if (s.code) codes.push(colorOf('code'));
  else if (s.link) codes.push(colorOf('link'));
  else if (s.heading) codes.push(colorOf('accent'));
  return codes.length ? `\x1b[${codes.join(';')}m` : '';
}

const MARKERS = new Set(['\\', '`', '*', '_', '~', '[', '!']);
const ESCAPABLE = '\\`*_{}[]()#+-.!|~>';
const isWordChar = (ch: string) => /[\p{L}\p{N}]/u.test(ch);
const isSpace = (ch: string) => /\s/.test(ch);

function runLength(text: string, ch: string): number {
  let n = 0;
  while (text[n] === ch) n++;
  return n;
}

/** Inline markup (bold, italic, code, links) plus word wrapping for one source line. */
class Inline {
  private pending = '';
  private style = plainStyle();
  private codeRun = 0;
  private boldMark = '';
  private italicMark = '';
  private prev = '';
  private word: Array<{ sgr: string; text: string }> = [];
  private wordWidth = 0;
  private spaces = 0;
  private col = 0;
  private lineStart = 0;
  private hang = '';
  private hangWidth = 0;

  constructor(
    private write: (text: string) => void,
    private max: () => number,
  ) {}

  /** Starts a line at column `col`; wrapped rows begin with `hang`. */
  begin(col: number, hang: string, base: Partial<Style> = {}): void {
    this.pending = '';
    this.style = { ...plainStyle(), ...base };
    this.codeRun = 0;
    this.prev = '';
    this.word = [];
    this.wordWidth = 0;
    this.spaces = 0;
    this.col = col;
    this.lineStart = col;
    this.hang = hang;
    this.hangWidth = textWidth(hang);
  }

  push(text: string): void {
    this.pending = this.run(this.pending + text, false);
  }

  /** The source line is complete: resolve what was waiting for more input. */
  finish(): void {
    this.pending = this.run(this.pending, true);
    this.flushWord();
    this.spaces = 0;
  }

  /** Consumes as much of `input` as can be decided and returns the rest. */
  private run(input: string, final: boolean): string {
    let p = input;
    while (p) {
      const c = p[0]!;

      if (this.style.code) {
        if (c !== '`') {
          const end = p.indexOf('`');
          const chunk = end < 0 ? p : p.slice(0, end);
          this.emit(chunk);
          p = p.slice(chunk.length);
          continue;
        }
        const n = runLength(p, '`');
        if (n === p.length && !final) break;
        if (n === this.codeRun) this.style.code = false;
        else this.emit(p.slice(0, n));
        p = p.slice(n);
        continue;
      }

      if (!MARKERS.has(c)) {
        let i = 1;
        while (i < p.length && !MARKERS.has(p[i]!)) i++;
        this.emit(p.slice(0, i));
        p = p.slice(i);
        continue;
      }

      if (c === '\\') {
        if (p.length === 1 && !final) break;
        const next = p[1] ?? '';
        if (next && ESCAPABLE.includes(next)) {
          this.emit(next);
          p = p.slice(2);
        } else {
          this.emit('\\');
          p = p.slice(1);
        }
        continue;
      }

      if (c === '`') {
        const n = runLength(p, '`');
        if (n === p.length && !final) break;
        this.style.code = true;
        this.codeRun = n;
        p = p.slice(n);
        continue;
      }

      if (c === '*' || c === '_') {
        const n = runLength(p, c);
        if (n === p.length && !final) break;
        const next = p[n] ?? '';
        // "_" only counts at word boundaries, so snake_case stays intact.
        const opens = next !== '' && !isSpace(next) && (c === '*' || !isWordChar(this.prev));
        const closes = this.prev !== '' && !isSpace(this.prev) && (c === '*' || !isWordChar(next));
        if (n >= 2) {
          if (this.style.bold && this.boldMark === c && closes) this.style.bold = false;
          else if (!this.style.bold && opens) {
            this.style.bold = true;
            this.boldMark = c;
          } else this.emit(c + c);
          p = p.slice(2);
          continue;
        }
        if (this.style.italic && this.italicMark === c && closes) this.style.italic = false;
        else if (!this.style.italic && opens && !isWordChar(this.prev)) {
          this.style.italic = true;
          this.italicMark = c;
        } else this.emit(c);
        p = p.slice(1);
        continue;
      }

      if (c === '~') {
        const n = runLength(p, '~');
        if (n === p.length && !final) break;
        if (n >= 2) {
          this.style.strike = !this.style.strike;
          p = p.slice(2);
        } else {
          this.emit('~');
          p = p.slice(1);
        }
        continue;
      }

      if (c === '!') {
        if (p.length === 1 && !final) break;
        if (p[1] !== '[') this.emit('!'); // an image is shown like a link
        p = p.slice(1);
        continue;
      }

      // "[": a link, if the rest of it follows
      const link = /^\[([^[\]]*)\]\(([^()\s]*)\)/.exec(p);
      if (link) {
        this.link(link[1]!, link[2]!);
        p = p.slice(link[0].length);
        continue;
      }
      if (!final && p.length < 300 && /^\[[^[\]]*(\](\([^()\s]*)?)?$/.test(p)) break;
      this.emit('[');
      p = p.slice(1);
    }
    return p;
  }

  private link(text: string, url: string): void {
    const saved = { ...this.style };
    this.style.link = true;
    this.run(text || url, true);
    this.style = { ...saved };
    if (text && url && url !== text && !url.startsWith('#')) {
      this.style.faint = true;
      this.emit(` (${url})`);
      this.style.faint = saved.faint;
    }
  }

  private emit(text: string): void {
    for (const ch of text) {
      if (ch === ' ' || ch === '\t') {
        this.flushWord();
        this.spaces++;
        this.prev = ' ';
        continue;
      }
      const sgr = sgrOf(this.style);
      const last = this.word[this.word.length - 1];
      if (last && last.sgr === sgr) last.text += ch;
      else this.word.push({ sgr, text: ch });
      this.wordWidth += charWidth(ch.codePointAt(0)!);
      this.prev = ch;
    }
  }

  private flushWord(): void {
    if (!this.word.length) return;
    const started = this.col > this.lineStart;
    if (started && this.col + this.spaces + this.wordWidth > this.max()) {
      this.write(`\n${this.hang}`);
      this.col = this.hangWidth;
      this.lineStart = this.hangWidth;
    } else if (started && this.spaces) {
      this.write(' '.repeat(this.spaces));
      this.col += this.spaces;
    }
    this.write(this.word.map((part) => (part.sgr ? `${part.sgr}${part.text}${reset()}` : part.text)).join(''));
    this.col += this.wordWidth;
    this.word = [];
    this.wordWidth = 0;
    this.spaces = 0;
  }
}

function renderInline(text: string, base: Partial<Style> = {}): { text: string; width: number } {
  let out = '';
  const inline = new Inline(
    (part) => (out += part),
    () => Infinity,
  );
  inline.begin(0, '', base);
  inline.push(text);
  inline.finish();
  return { text: out, width: textWidth(out) };
}

function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

const isFenceClose = (line: string, fence: string) => {
  const t = line.trim();
  return t.length >= fence.length && [...t].every((ch) => ch === fence[0]);
};

/** A line start that may still turn into a heading, list item, rule or code fence. */
const AMBIGUOUS = /^(?:`{1,2}|~{1,2}|#{1,6}\s*|[-+*_](?:\s*[-*_])*\s*|\d{1,9}[.)]?\s*)$/;

export interface MarkdownOptions {
  write: (text: string) => void;
  /** Columns of the terminal. */
  width: () => number;
  /** Written before every line. */
  indent?: string;
  /** Written before the first line instead of `indent`, e.g. a bullet. */
  first?: string;
}

export class MarkdownStream {
  private buf = '';
  private state: 'undecided' | 'held' | 'text' = 'undecided';
  /** The opening marker while inside a fenced code block. */
  private fence: string | null = null;
  /** Language named after the opening fence, and what its highlighter carries from line to line. */
  private language = '';
  private highlight: HighlightState = {};
  private table: string[] = [];
  private started = false;
  private blankOwed = false;
  private inline: Inline;
  private indent: string;

  constructor(private opts: MarkdownOptions) {
    this.indent = opts.indent ?? '';
    this.inline = new Inline(opts.write, () => this.max());
  }

  private max(): number {
    return Math.max(20, this.opts.width() - 1);
  }

  /**
   * Takes the next piece of the answer. The model's text may hold control characters: they are
   * shown, not obeyed, before any style of brain's own is added. A carriage return is dropped, as a
   * "\r\n" may arrive cut in two.
   */
  push(text: string): void {
    for (const part of showable(text.replace(/\r/g, '')).split(/(\n)/)) {
      if (part === '\n') this.newline();
      else if (part) this.chars(part);
    }
  }

  /** Flushes everything and resets, so that the next push starts a new answer. */
  end(): void {
    if (this.state === 'text') {
      this.inline.finish();
      this.endLine();
    } else if (this.buf) this.completeLine(this.buf);
    this.flushTable();
    this.buf = '';
    this.state = 'undecided';
    this.fence = null;
    this.started = false;
    this.blankOwed = false;
  }

  private chars(part: string): void {
    if (this.state === 'text') return this.inline.push(part);
    this.buf += part;
    if (this.state === 'undecided') this.decide();
  }

  private newline(): void {
    if (this.state === 'text') {
      this.inline.finish();
      this.endLine();
    } else this.completeLine(this.buf);
    this.buf = '';
    this.state = 'undecided';
  }

  /** Decides, if already possible, how the line that is coming in will be rendered. */
  private decide(): void {
    const t = this.buf.trimStart();
    if (!t) return;
    if (this.fence || t[0] === '|' || /^(`{3,}|~{3,})/.test(t)) {
      this.state = 'held'; // code lines, table rows and fence lines are handled when complete
      return;
    }
    if (AMBIGUOUS.test(t)) return;
    this.beginText(this.buf);
    this.state = 'text';
    this.buf = '';
  }

  /** Handles a line that was held back until its newline arrived. */
  private completeLine(line: string): void {
    if (this.fence) {
      if (isFenceClose(line, this.fence)) this.fence = null;
      else {
        this.beginCode(line);
        this.endLine();
      }
      return;
    }
    if (!line.trim()) {
      this.flushTable();
      if (this.started) this.blankOwed = true;
      return;
    }
    const fence = /^\s*(`{3,}|~{3,})\s*([^\s`{]*)/.exec(line);
    if (fence) {
      this.flushTable();
      this.fence = fence[1]!;
      this.language = fence[2]!;
      this.highlight = {};
      return;
    }
    if (/^\s*\|/.test(line)) {
      this.table.push(line);
      return;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      this.flushTable();
      this.lineStart();
      this.opts.write(pc.dim(GLYPH.line.repeat(Math.min(40, this.max() - textWidth(this.indent)))));
      this.endLine();
      return;
    }
    this.beginText(line);
    this.inline.finish();
    this.endLine();
  }

  /** Writes what precedes every output line: an owed blank line and the indent. */
  private lineStart(): void {
    if (this.blankOwed) this.opts.write('\n');
    this.blankOwed = false;
    this.opts.write(this.started ? this.indent : (this.opts.first ?? this.indent));
    this.started = true;
  }

  private endLine(): void {
    this.opts.write(`${reset()}\n`);
  }

  private beginText(raw: string): void {
    this.flushTable();
    const lead = /^\s*/.exec(raw)![0];
    const pad = ' '.repeat(Math.min(textWidth(lead.replace(/\t/g, '  ')), 16));
    let rest = raw.slice(lead.length);
    let marker = '';
    let quote = false;
    let base: Partial<Style> = {};
    let m: RegExpExecArray | null;
    if ((m = /^#{1,6}\s+/.exec(rest))) base = { heading: true };
    else if ((m = /^[-*+]\s+/.exec(rest))) marker = `${theme.accent(GLYPH.dot)} `;
    else if ((m = /^(\d{1,9}[.)])\s+/.exec(rest))) marker = `${pc.dim(m[1]!)} `;
    else if ((m = /^>\s?/.exec(rest))) {
      marker = `${pc.dim(GLYPH.quote)} `;
      quote = true;
      base = { quote: true };
    }
    if (m) rest = rest.slice(m[0].length);

    this.lineStart();
    this.opts.write(pad + marker);
    const column = textWidth(this.indent) + pad.length + textWidth(marker);
    // Wrapped rows line up with the text; a quote keeps its bar.
    const hang = this.indent + pad + (quote ? marker : ' '.repeat(textWidth(marker)));
    this.inline.begin(column, hang, base);
    this.inline.push(rest);
  }

  /** A line of a code block: highlighted when the language is known, in one color otherwise. */
  private beginCode(line: string): void {
    const code = line.replace(/\t/g, '  ');
    const body = canHighlight(this.language) ? highlightLine(code, this.language, this.highlight) : `${codeOpen()}${code}`;
    this.lineStart();
    this.opts.write(`${pc.dim(GLYPH.bar)} ${body}`);
  }

  private flushTable(): void {
    if (!this.table.length) return;
    const lines = this.table;
    this.table = [];
    const asText = () => {
      for (const line of lines) {
        this.beginText(line);
        this.inline.finish();
        this.endLine();
      }
    };

    const rows = lines.map(splitRow);
    const isSeparator = (row: string[]) => row.length > 0 && row.every((cell) => /^:?-+:?$/.test(cell));
    if (rows.length < 2 || !isSeparator(rows[1]!)) return asText();

    const columns = Math.max(...rows.map((row) => row.length));
    const cells = rows
      .filter((_, i) => i !== 1)
      .map((row, r) => Array.from({ length: columns }, (_, c) => renderInline(row[c] ?? '', r === 0 ? { bold: true } : {})));
    const widths = Array.from({ length: columns }, (_, c) => Math.max(...cells.map((row) => row[c]!.width)));
    const total = textWidth(this.indent) + widths.reduce((sum, w) => sum + w + 3, 1);
    if (total > this.max()) return asText();

    const edge = (left: string, mid: string, right: string) =>
      pc.dim(left + widths.map((w) => '─'.repeat(w + 2)).join(mid) + right);
    const line = (text: string) => {
      this.lineStart();
      this.opts.write(`${text}\n`);
    };
    const bar = pc.dim('│');
    line(edge('┌', '┬', '┐'));
    cells.forEach((row, r) => {
      line(bar + row.map((cell, c) => ` ${cell.text}${' '.repeat(widths[c]! - cell.width)} `).join(bar) + bar);
      if (r === 0) line(edge('├', '┼', '┤'));
    });
    line(edge('└', '┴', '┘'));
  }
}
