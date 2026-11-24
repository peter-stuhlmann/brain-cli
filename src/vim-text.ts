import type { VimFind } from './vim.js';

/**
 * Where things are in a line, for the vim keys of vim.ts: characters (also those of two code units),
 * words, character searches, brackets and quotes, and the text objects built on them. Every function
 * here works on plain strings and indexes into them.
 */

/** The quotes a text object can be inside of, and the brackets. */
export const QUOTES = '"\'`';
const BRACKETS = '()[]{}';
/** The characters of a word (besides those, a run of other non-blanks is a word of its own). */
const WORD_CHAR = /[\p{L}\p{N}_]/u;
/** A count can ask for far more text than a prompt holds: `p` and repeated inserts stop multiplying at this line length. */
const MAX_LINE = 100_000;

/** A part of the line, `end` not included. */
export interface Span {
  start: number;
  end: number;
  linewise?: boolean;
}

/** `line` with the part from `start` to `end` replaced by `text`. */
export function splice(line: string, start: number, end: number, text: string): string {
  return line.slice(0, start) + text + line.slice(end);
}

/** `text` written `count` times: at least once, but not so often that a line of `length` characters grows beyond the limit. */
export function repeated(text: string, count: number, length: number): string {
  if (!text) return '';
  const room = Math.floor((MAX_LINE - length) / text.length);
  return text.repeat(Math.max(1, Math.min(count, room)));
}

/** Changes the case of each character. Characters whose other case is longer (ŉ, ﬁ) stay as they are, so that positions keep their meaning. */
export function mapCase(text: string, change: (ch: string) => string): string {
  return Array.from(text, (ch) => {
    const other = change(ch);
    return other.length === ch.length ? other : ch;
  }).join('');
}

/** Upper case of one character. Like vim, ß becomes ẞ and not "SS". */
export function upperCase(ch: string): string {
  return ch === 'ß' ? 'ẞ' : ch.toUpperCase();
}

export function swapCase(ch: string): string {
  const upper = upperCase(ch);
  return ch === upper ? ch.toLowerCase() : upper;
}

/** True when the character at `i` takes two places in the string (a surrogate pair). */
export function isPair(line: string, i: number): boolean {
  return (line.codePointAt(i) ?? 0) > 0xffff;
}

/** Index of the character after the one at `i`, at most the line length. */
export function after(line: string, i: number): number {
  return Math.min(line.length, i + (isPair(line, i) ? 2 : 1));
}

/** Index of the character before `i`, at least 0. */
export function before(line: string, i: number): number {
  return Math.max(0, i - (i >= 2 && isPair(line, i - 2) ? 2 : 1));
}

/** Index of the last character, 0 on an empty line. */
export function lastIndex(line: string): number {
  return before(line, line.length);
}

export function forward(line: string, from: number, count: number): number {
  let at = from;
  for (let n = 0; n < count && at < line.length; n++) at = after(line, at);
  return at;
}

export function backward(line: string, from: number, count: number): number {
  let at = from;
  for (let n = 0; n < count && at > 0; n++) at = before(line, at);
  return at;
}

/** The nearest place the cursor may stand: on a character, in insert mode also after the last one. Never inside a surrogate pair. */
export function clamp(line: string, cursor: number, inserting = false): number {
  const max = inserting ? line.length : lastIndex(line);
  const at = Math.max(0, Math.min(Math.trunc(cursor) || 0, max));
  return at > 0 && isPair(line, at - 1) ? at - 1 : at;
}

/** Runs a motion step `count` times. More steps than the line has characters cannot lead any further. */
export function repeatStep(line: string, from: number, count: number, step: (at: number, first: boolean) => number): number {
  let at = from;
  for (let n = 0; n < Math.min(count, line.length + 1); n++) at = step(at, n === 0);
  return at;
}

/** 0 for a blank (or no character at all), 1 for a word character, 2 for anything else. For `W E B` (`big`) every non-blank is 1. */
export function kind(line: string, i: number, big: boolean): number {
  const ch = line.slice(i, after(line, i));
  if (!ch.trim()) return 0;
  return big || WORD_CHAR.test(ch) ? 1 : 2;
}

/** End (not included) of the run of characters of one kind that `from` is in. */
export function runEnd(line: string, from: number, big: boolean): number {
  const run = kind(line, from, big);
  let at = from;
  while (at < line.length && kind(line, at, big) === run) at = after(line, at);
  return at;
}

/** Start of the run of characters of one kind that `from` is in. */
export function runStart(line: string, from: number, big: boolean): number {
  const run = kind(line, from, big);
  let at = from;
  while (at > 0 && kind(line, before(line, at), big) === run) at = before(line, at);
  return at;
}

export function skipBlanks(line: string, from: number): number {
  return kind(line, from, true) === 0 ? runEnd(line, from, true) : from;
}

/** `w`: start of the next word, or the line length when there is none. */
export function nextWord(line: string, from: number, big: boolean): number {
  return skipBlanks(line, kind(line, from, big) === 0 ? from : runEnd(line, from, big));
}

/** `e`: end of the word at or after `from`. With `stay`, a cursor that is on a word end already does not move on (`cw`). */
export function endOfWord(line: string, from: number, big: boolean, stay: boolean): number {
  const start = kind(line, from, big);
  let at = after(line, from);
  if (start === 0 || kind(line, at, big) !== start) {
    if (stay && start !== 0) return from;
    at = skipBlanks(line, at);
  }
  return before(line, runEnd(line, at, big));
}

/** `b`: start of the word before `from`. */
export function previousWord(line: string, from: number, big: boolean): number {
  let at = before(line, from);
  while (at > 0 && kind(line, at, big) === 0) at = before(line, at);
  return runStart(line, at, big);
}

/** `^`: index of the first non-blank character. On a blank line the last character. */
export function firstNonBlank(line: string): number {
  const at = line.search(/\S/);
  return at < 0 ? lastIndex(line) : at;
}

/** Where a character search lands, or null when the character is not there often enough. `again` is set for `;` and `,`. */
export function findChar(line: string, from: number, find: VimFind, count: number, again: boolean): number | null {
  const ahead = find.kind === 'f' || find.kind === 't';
  const till = find.kind === 't' || find.kind === 'T';
  // A repeated t or T stands right next to its last hit and would find it again, so it starts one further (as vim does).
  let at = till && again && count === 1 ? (ahead ? after(line, from) : before(line, from)) : from;
  for (let n = 0; n < count; n++) {
    at = ahead ? line.indexOf(find.char, after(line, at)) : at > 0 ? line.lastIndexOf(find.char, at - 1) : -1;
    if (at < 0) return null;
  }
  if (!till) return at;
  return ahead ? before(line, at) : after(line, at);
}

/** `%`: index of the bracket that matches the first bracket at or after `from`, or null. */
export function matchingBracket(line: string, from: number): number | null {
  let at = from;
  while (at < line.length && !BRACKETS.includes(line.charAt(at))) at++;
  if (at >= line.length) return null;
  const which = BRACKETS.indexOf(line.charAt(at));
  const step = which % 2 === 0 ? 1 : -1;
  const other = BRACKETS[which + step];
  let depth = 0;
  for (let i = at; i >= 0 && i < line.length; i += step) {
    if (line[i] === line[at]) depth++;
    else if (line[i] === other && --depth === 0) return i;
  }
  return null;
}

/** The part of the line a text object such as "iw" or "a(" covers at the cursor, or null when there is none. */
export function textObject(line: string, cursor: number, name: string, count: number): Span | null {
  const around = name[0] === 'a';
  const what = name.charAt(1);
  if (what === 'w' || what === 'W') return wordObject(line, cursor, around, what === 'W', count);
  if (QUOTES.includes(what)) return quoteObject(line, cursor, what, around, count);
  const pair = '()b'.includes(what) ? '()' : '{}B'.includes(what) ? '{}' : '[]';
  return bracketObject(line, cursor, pair.charAt(0), pair.charAt(1), around, count);
}

/**
 * `iw aw iW aW`. Inside: the run of word characters, punctuation or blanks under the cursor; each further count adds the next run.
 * Around: a word with the blanks after it. If there are none after it, the blanks before it are taken instead, unless they start the line.
 * Null when the line does not hold as many as the count asks for.
 */
export function wordObject(line: string, cursor: number, around: boolean, big: boolean, count: number): Span | null {
  let start = runStart(line, cursor, big);
  let end = around ? start : runEnd(line, cursor, big);
  for (let n = around ? 0 : 1; n < count; n++) {
    if (n > 0 && end >= line.length) return null;
    if (!around) {
      end = runEnd(line, end, big);
    } else if (kind(line, end, big) !== 0) {
      end = skipBlanks(line, runEnd(line, end, big));
    } else {
      // Blanks go with the word after them. At the end of the line there is none.
      const word = runEnd(line, end, big);
      if (word >= line.length) return null;
      end = runEnd(line, word, big);
    }
  }
  if (!around) return { start, end };
  const blanksBehind = end > start && kind(line, before(line, end), big) === 0;
  if (kind(line, cursor, big) !== 0 && !blanksBehind && start > 0 && kind(line, before(line, start), big) === 0) {
    const lead = runStart(line, before(line, start), big);
    if (lead > 0) start = lead;
  }
  return { start, end };
}

/**
 * `i" a" i' a'` and the same with backticks. Like vim: on a quote the pairs are counted from the start of the line;
 * elsewhere the nearest quote before the cursor opens the text, and if there is none, the first one after it.
 */
export function quoteObject(line: string, cursor: number, quote: string, around: boolean, count: number): Span | null {
  let open = -1;
  let close = -1;
  if (line[cursor] === quote) {
    // `from` never passes the cursor, which stands on a quote: an opening quote is always found up to it.
    for (let from = 0; close < cursor; from = close + 1) {
      open = nextQuote(line, from, quote, false);
      close = nextQuote(line, open + 1, quote, true);
      if (close < 0) return null;
    }
  } else {
    open = previousQuote(line, cursor, quote);
    if (open < 0) open = nextQuote(line, cursor, quote, false);
    if (open < 0) return null;
    close = nextQuote(line, open + 1, quote, true);
    if (close < 0) return null;
  }
  // Inside with a count of 2 or more takes the quotes along, but no blanks (`2i"`).
  if (!around) return count > 1 ? { start: open, end: close + 1 } : { start: open + 1, end: close };
  // Around: with the blanks after the closing quote, or else those before the opening one.
  let start = open;
  let end = close + 1;
  if (kind(line, end, true) === 0 && end < line.length) end = runEnd(line, end, true);
  else while (start > 0 && kind(line, start - 1, true) === 0) start--;
  return { start, end };
}

/** Index of the next `quote` from `from` on, or -1. With `escapes`, a character after a backslash does not count. */
export function nextQuote(line: string, from: number, quote: string, escapes: boolean): number {
  for (let i = from; i < line.length; i++) {
    if (escapes && line[i] === '\\') i++;
    else if (line[i] === quote) return i;
  }
  return -1;
}

/** Index of the nearest `quote` before `from` that is not escaped by a backslash, or -1. */
export function previousQuote(line: string, from: number, quote: string): number {
  for (let i = from - 1; i >= 0; i--) {
    if (line[i] !== quote) continue;
    let slashes = 0;
    while (i - slashes > 0 && line[i - slashes - 1] === '\\') slashes++;
    if (slashes % 2 === 0) return i;
  }
  return -1;
}

/**
 * `i( a( i[ a[ i{ a{`: the brackets around the cursor (or the pair the cursor is on); a count takes that many levels further out.
 * When the cursor is not inside any, the next pair after it on the line is taken (as vim 9.1 does).
 */
export function bracketObject(line: string, cursor: number, open: string, close: string, around: boolean, count: number): Span | null {
  // A cursor on the closing bracket is inside its pair.
  let start = seekOpening(line, line[cursor] === close ? cursor - 1 : cursor, -1, open, close);
  const step = start < 0 ? 1 : -1;
  if (start < 0) start = seekOpening(line, cursor + 1, 1, open, close);
  for (let n = 1; n < count && start >= 0; n++) start = seekOpening(line, start + step, step, open, close);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start + 1; i < line.length; i++) {
    if (line[i] === open) depth++;
    else if (line[i] === close && depth-- === 0) return around ? { start, end: i + 1 } : { start: start + 1, end: i };
  }
  return null;
}

/** Index of the first opening bracket from `from` in direction `step` that no closing bracket passed on the way belongs to, or -1. */
export function seekOpening(line: string, from: number, step: number, open: string, close: string): number {
  let depth = 0;
  for (let i = from; i >= 0 && i < line.length; i += step) {
    if (line[i] === close) depth++;
    else if (line[i] === open && depth-- === 0) return i;
  }
  return -1;
}
