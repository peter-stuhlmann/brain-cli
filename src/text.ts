import { stripVTControlCharacters } from 'node:util';

/** Columns a character occupies in a terminal (0 for combining marks, 2 for CJK and emoji). */
export function charWidth(codePoint: number): number {
  const cp = codePoint;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Control characters but line feed and tab, and the marks that turn the direction of text around. */
const UNSHOWABLE = /\r\n|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/g;

/**
 * Text from outside brain (the model, a tool, a file, a server) as it may reach the terminal: its
 * control characters are shown, not obeyed. An escape sequence could otherwise write the clipboard,
 * change the title, move the cursor or wipe a line, and so make a command that is about to be
 * approved look like another. ESC becomes "^[", a carriage return "^M" (but "\r\n" a line break),
 * and a mark that reverses the direction of text its code, such as "<U+202E>".
 */
export function showable(text: string): string {
  return text.replace(UNSHOWABLE, (ch) => {
    if (ch === '\r\n') return '\n';
    const code = ch.charCodeAt(0);
    if (code < 0x20) return `^${String.fromCharCode(code + 64)}`;
    if (code === 0x7f) return '^?';
    return `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

/** A colour or style of brain's own (SGR): the one escape sequence a line that is printed may hold. */
const STYLE = /(\x1b\[[0-9;:]*m)/;

/**
 * A line that is printed, which may hold brain's colours around text from outside: the colours
 * stay, everything else is `showable`. The last net under what reaches the screen line by line,
 * for text whose source did not make it showable already (a message of a server, a hook's output).
 */
export function printable(text: string): string {
  return text
    .split(STYLE)
    .map((part, i) => (i % 2 ? part : showable(part)))
    .join('');
}

/** Visible width of a string, ignoring escape codes. */
export function width(text: string): number {
  let total = 0;
  for (const ch of stripVTControlCharacters(text)) total += charWidth(ch.codePointAt(0)!);
  return total;
}

/** Shortens plain text (no escape codes) to at most `max` columns. */
export function truncate(text: string, max: number): string {
  if (width(text) <= max) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0)!);
    if (used + w > max - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/** An escape code as terminals understand it: a colour or cursor code, a link or title, or a two-character code. */
const ESCAPE_CODE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\^_]/y;
/** The codes that switch every colour and style off. */
const STYLE_RESET = /^\x1b\[0*m$/;
const STYLE_CODE = /^\x1b\[[0-9;:]*m$/;

/** A piece of styled text: an escape code, or one character with the columns it takes. */
type Piece = { code: string } | { char: string; columns: number };

/** Splits text into its escape codes and its characters. Other control characters are left out; a tab counts as two spaces. */
function* pieces(text: string): Generator<Piece> {
  let at = 0;
  while (at < text.length) {
    if (text[at] === '\x1b') {
      ESCAPE_CODE.lastIndex = at;
      const code = ESCAPE_CODE.exec(text)?.[0] ?? '\x1b';
      at += code.length;
      if (code.length > 1) yield { code };
      continue;
    }
    const codePoint = text.codePointAt(at)!;
    const char = String.fromCodePoint(codePoint);
    at += char.length;
    if (char === '\t') yield { char: '  ', columns: 2 };
    else if (codePoint >= 32 && codePoint !== 0x7f) yield { char, columns: charWidth(codePoint) };
  }
}

/**
 * Shortens text to at most `max` columns. Unlike `truncate` the text may hold escape codes:
 * they stay, and where the text is cut the colours end.
 */
export function cutStyled(text: string, max: number): string {
  if (width(text) <= max) return text;
  let out = '';
  let used = 0;
  let styled = false;
  for (const piece of pieces(text)) {
    if ('code' in piece) {
      out += piece.code;
      styled = true;
      continue;
    }
    if (used + piece.columns > max - 1) break;
    out += piece.char;
    used += piece.columns;
  }
  return `${out}…${styled ? '\x1b[0m' : ''}`;
}

/**
 * Breaks text that may hold escape codes into rows of at most `max` columns, wherever the row
 * is full. Colours that are on at the end of a row are switched off there and on again in the next.
 */
export function wrapStyled(text: string, max: number): string[] {
  const rows: string[] = [];
  /** The colour codes in force, to repeat them at the start of the next row. */
  let styles: string[] = [];
  let row = '';
  let used = 0;
  const push = () => {
    rows.push(styles.length ? `${row}\x1b[0m` : row);
    row = styles.join('');
    used = 0;
  };
  for (const piece of pieces(text)) {
    if ('code' in piece) {
      if (STYLE_RESET.test(piece.code)) styles = [];
      else if (STYLE_CODE.test(piece.code)) styles.push(piece.code);
      row += piece.code;
      continue;
    }
    if (used + piece.columns > max && used > 0) push();
    row += piece.char;
    used += piece.columns;
  }
  rows.push(row);
  return rows;
}

/**
 * Shows parts of a text in inverse colours, e.g. what a search found. A range counts the characters
 * of the text without its escape codes: from `start` up to, not including, `end`.
 */
export function markStyled(text: string, ranges: ReadonlyArray<readonly [start: number, end: number]>): string {
  if (!ranges.length) return text;
  const inside = (index: number) => ranges.some(([start, end]) => index >= start && index < end);
  let out = '';
  let index = 0;
  let marked = false;
  for (const piece of pieces(text)) {
    if ('code' in piece) {
      // A code inside a marked part may switch the inverse colours off: switch them on again after it.
      out += marked ? `${piece.code}\x1b[7m` : piece.code;
      continue;
    }
    const mark = inside(index);
    if (mark !== marked) out += mark ? '\x1b[7m' : '\x1b[27m';
    marked = mark;
    out += piece.char;
    index += piece.char.length;
  }
  return marked ? `${out}\x1b[27m` : out;
}

/** Wraps plain text at word boundaries. Words longer than a row are split. */
export function wrapPlain(text: string, max: number): string[] {
  const rows: string[] = [];
  let row = '';
  let rowWidth = 0;
  const push = () => {
    rows.push(row);
    row = '';
    rowWidth = 0;
  };
  for (const word of text.split(/( +)/)) {
    if (!word) continue;
    const w = width(word);
    if (rowWidth + w <= max) {
      row += word;
      rowWidth += w;
      continue;
    }
    if (word.startsWith(' ')) {
      push(); // a wrap swallows the spaces
      continue;
    }
    if (rowWidth > 0) push();
    for (const ch of word) {
      const cw = charWidth(ch.codePointAt(0)!);
      if (rowWidth + cw > max) push();
      row += ch;
      rowWidth += cw;
    }
  }
  if (row || !rows.length) rows.push(row);
  return rows.map((r) => r.trimEnd());
}

/** The message of an error, for a line that tells the user what went wrong; anything else that was thrown, as text. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
