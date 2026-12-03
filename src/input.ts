/**
 * Recognizes pasted text in the keyboard input.
 *
 * The line editor works on one line, and to it a pasted line break looks like
 * the Enter key: a multi-line paste would be sent off after its first line.
 * This filter sits in front of the editor. A paste of several lines is replaced
 * by a short placeholder such as "[Pasted text #1 +12 lines]"; `expand` puts the
 * real text back when the message is sent.
 *
 * Pastes are found in two ways:
 * - Terminals with "bracketed paste" mark them with escape sequences.
 * - Otherwise by timing: text that follows a line break within a few
 *   milliseconds was not typed by hand.
 */

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
/** Input arriving this soon after a line break belongs to a paste. */
export const PASTE_GAP_MS = 12;
/** A single pasted line up to this length goes into the input as if typed. */
const MAX_INLINE = 1000;
/**
 * A marked paste whose end mark has not come after this long without more of it, or that has grown
 * this large, is taken as ended: otherwise a lost end mark would swallow every key from then on, Ctrl+C too.
 */
export const PASTE_END_WAIT_MS = 1000;
export const MAX_PASTE_CHARS = 10_000_000;

/** True for text the line editor can hold as it is: one line without tabs, and not too long. */
export function fitsLine(text: string): boolean {
  return !/[\n\t]/.test(text) && text.length <= MAX_INLINE;
}

const ONLY_BREAKS = /^[\r\n]+$/;
/** A line break that is a key of its own. After Esc it is part of a key combination (Alt+Enter). */
const LINE_BREAK = /(?<!\x1b)[\r\n]/;

export class PasteFilter {
  /** The pieces of a bracketed paste that has started but not ended yet. */
  private bracketed: string[] | null = null;
  /** How many characters those pieces hold. */
  private pasteSize = 0;
  /** Their last characters, where the start of an end mark that was cut in two would be. */
  private pasteSeam = '';
  /** Ends a marked paste whose end mark does not come. */
  private pasteTimer?: NodeJS.Timeout;
  /** Input since a line break, kept back until it is clear whether it is a paste. */
  private burst: string | null = null;
  private timer?: NodeJS.Timeout;
  private count = 0;
  private stored = new Map<string, string>();
  private carriageReturnSeen = false;
  /**
   * Enter arrives as a line feed here. A keyboard sends a carriage return for Enter and a line
   * feed only for Ctrl+J; a program that types for a user may end its lines with a line feed.
   */
  private lineFeedIsEnter = false;

  /**
   * Called for a marked paste without any text. Terminals that keep the paste key for
   * themselves send that when the clipboard holds something other than text, e.g. an image.
   */
  onEmptyPaste?: () => void;

  /**
   * `forward` receives what the line editor should see. `pasted` is true for text that was
   * pasted: it is text even where it looks like keys. The Enter key is passed on as "\r",
   * and Ctrl+J, where it can be told apart from Enter, as "\n".
   */
  constructor(private forward: (text: string, pasted: boolean) => void) {}

  feed(chunk: string): void {
    let rest = chunk;
    while (rest) {
      const pieces = this.bracketed;
      if (pieces !== null) {
        // The end mark may have been cut in two: only the new piece and the last characters before it
        // are searched, and the pieces are joined once, at the end, so a long paste costs no more than its length.
        const seam = this.pasteSeam;
        const found = (seam + rest).indexOf(PASTE_END);
        if (found < 0) {
          pieces.push(rest);
          this.pasteSize += rest.length;
          this.pasteSeam = (seam + rest).slice(1 - PASTE_END.length);
          if (this.pasteSize > MAX_PASTE_CHARS) this.endPaste(pieces.join(''));
          else this.waitForPasteEnd(pieces);
          return;
        }
        const all = pieces.join('') + rest;
        const end = this.pasteSize - seam.length + found;
        this.endPaste(all.slice(0, end));
        rest = all.slice(end + PASTE_END.length);
        continue;
      }
      const start = rest.indexOf(PASTE_START);
      if (start < 0) {
        this.plain(rest);
        return;
      }
      this.plain(rest.slice(0, start));
      this.settle(); // what was held back came before the paste
      const started: string[] = [];
      this.bracketed = started;
      this.pasteSize = 0;
      this.pasteSeam = '';
      this.waitForPasteEnd(started);
      rest = rest.slice(start + PASTE_START.length);
    }
  }

  /** A marked paste of these pieces goes on: its end mark gets a while to come, or it ends with what came. */
  private waitForPasteEnd(pieces: string[]): void {
    clearTimeout(this.pasteTimer);
    this.pasteTimer = setTimeout(() => this.endPaste(pieces.join('')), PASTE_END_WAIT_MS);
  }

  /** Ends a marked paste with what it holds. */
  private endPaste(pasted: string): void {
    clearTimeout(this.pasteTimer);
    this.bracketed = null;
    if (pasted.trim()) this.paste(pasted);
    else this.onEmptyPaste?.();
  }

  /** Replaces the placeholders in `text` by the pasted text they stand for. */
  expand(text: string): string {
    let out = text;
    for (const [token, content] of this.stored) out = out.split(token).join(content);
    return out;
  }

  /** Input outside of bracketed paste marks. */
  private plain(text: string): void {
    if (!text) return;
    if (this.burst !== null) {
      this.burst += text;
    } else {
      const breakAt = text.search(LINE_BREAK);
      if (breakAt < 0) {
        this.forward(text, false);
        return;
      }
      this.learnEnter(text, breakAt);
      if (ONLY_BREAKS.test(text.slice(breakAt))) {
        // Ends with Enter: pass on what was typed, and wait a moment to see whether more follows.
        this.forward(text.slice(0, breakAt), false);
        this.burst = text.slice(breakAt);
      } else {
        this.burst = text; // text continues after a line break: all of it was pasted
      }
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.settle(), PASTE_GAP_MS);
  }

  /** Notes how Enter arrives: as a carriage return (a keyboard), or as a line feed at the end of a line that came in one piece. */
  private learnEnter(text: string, breakAt: number): void {
    if (text.includes('\r')) {
      this.carriageReturnSeen = true;
      this.lineFeedIsEnter = false;
    } else if (!this.carriageReturnSeen && breakAt > 0 && text.slice(breakAt) === '\n') this.lineFeedIsEnter = true;
  }

  /** Decides what the held-back input was. */
  private settle(): void {
    clearTimeout(this.timer);
    const burst = this.burst;
    this.burst = null;
    if (burst === null) return;
    // Nothing followed, so it was a key: Enter, or Ctrl+J when it was a single line feed.
    if (ONLY_BREAKS.test(burst)) this.forward(burst === '\n' && !this.lineFeedIsEnter ? '\n' : '\r', false);
    else this.paste(burst);
  }

  private paste(raw: string): void {
    const text = raw
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') // control characters would act as keys
      .replace(/\n+$/, ''); // a paste never sends the message by itself
    if (!text.trim()) return;
    this.forward(fitsLine(text) ? text : this.hold(text), true);
  }

  /** Keeps a text and returns the placeholder that stands for it in the input line. */
  hold(text: string): string {
    const lines = text.split('\n').length;
    const token = `[Pasted text #${++this.count} ${lines > 1 ? `+${lines} lines` : `${text.length} chars`}]`;
    this.stored.set(token, text);
    return token;
  }
}

// ---------------------------------------------------------------------------------------------
// Keys.

/** How long the start of an escape sequence waits for its rest, which may arrive in a second piece. */
export const ESCAPE_GAP_MS = 50;

/** An escape sequence from its "Esc [" on: parameters, then the character that ends it. */
const CSI = /^\x1b\[[0-?]*[ -/]*[@-~]/;
/** The beginning of such a sequence, when its end has not arrived yet. */
const CSI_BEGUN = /^\x1b\[[0-?]*[ -/]*$/;

/**
 * Splits keyboard input into keys: each control character and each escape sequence on its own,
 * text in between in one piece. `rest` is the beginning of an escape sequence at the very end,
 * of which more may follow (a lone Esc among them).
 */
export function splitKeys(text: string): { keys: string[]; rest: string } {
  const keys: string[] = [];
  let at = 0;
  while (at < text.length) {
    const from = text.slice(at);
    if (from[0] !== '\x1b') {
      // Text up to the next control character, or one control character.
      const run = /^[^\x00-\x1f\x7f]+/.exec(from)?.[0] ?? from[0]!;
      keys.push(run);
      at += run.length;
      continue;
    }
    // Alt with an arrow or function key: Esc in front of the key's own sequence.
    const inner = from.startsWith('\x1b\x1b[') || from.startsWith('\x1b\x1bO') ? from.slice(1) : from;
    const lead = from.length - inner.length;
    const sequence = CSI.exec(inner)?.[0] ?? /^\x1bO[\s\S]/.exec(inner)?.[0];
    if (sequence) {
      keys.push(from.slice(0, lead + sequence.length));
      at += lead + sequence.length;
      continue;
    }
    if (inner === '\x1b' || inner === '\x1bO' || CSI_BEGUN.test(inner)) return { keys, rest: from };
    if (lead || from[1] === '\x1b') {
      keys.push('\x1b'); // Esc before another Esc is a key of its own
      at += 1;
      continue;
    }
    // Alt with a character: Esc and the character, which may be longer than one code unit.
    const key = `\x1b${String.fromCodePoint(from.codePointAt(1)!)}`;
    keys.push(key);
    at += key.length;
  }
  return { keys, rest: '' };
}

/**
 * Turns keyboard input into keys, one call of `emit` for each. The beginning of an escape
 * sequence waits a moment for its rest; when nothing follows it is passed on as it is, so a
 * lone Esc is the Esc key.
 */
export class KeySplitter {
  private held = '';
  private timer?: NodeJS.Timeout;

  constructor(private emit: (key: string) => void) {}

  feed(text: string): void {
    clearTimeout(this.timer);
    let input = text;
    if (this.held) {
      // Only "[" or "O" continue a sequence that began with a lone Esc; anything else is a new key after the Esc key.
      if (this.held === '\x1b' && !/^[[O]/.test(text)) this.flush();
      else input = this.held + text;
      this.held = '';
    }
    const { keys, rest } = splitKeys(input);
    for (const key of keys) this.emit(key);
    this.held = rest;
    if (rest) this.timer = setTimeout(() => this.flush(), ESCAPE_GAP_MS);
  }

  /** Passes on what is held back, without waiting any longer. */
  flush(): void {
    clearTimeout(this.timer);
    const held = this.held;
    this.held = '';
    if (!held) return;
    this.emit(held[0]!);
    // What followed the Esc was no sequence after all: its characters are keys of their own.
    if (held.length > 1) this.feed(held.slice(1));
  }
}

// ---------------------------------------------------------------------------------------------
// Searching the history.

/** True when `text` holds `query`. Capitals in the query must match; without any, the case does not matter. */
export function holds(text: string, query: string): boolean {
  return /\p{Lu}/u.test(query) ? text.includes(query) : text.toLowerCase().includes(query.toLowerCase());
}

/**
 * Looks backwards through the lines entered earlier, like Ctrl+R in a shell: each character typed
 * narrows the search, and asking again goes to the next older line that holds the query.
 */
export class HistorySearch {
  query = '';
  /** Position of the line found in the history, -1 before anything was found. */
  private index = -1;
  /** The last change of the query, or the last step back, found nothing. */
  failed = false;

  /** `history` has the newest line first. */
  constructor(private history: readonly string[]) {}

  /** The line found, or undefined when nothing matched yet. */
  get match(): string | undefined {
    return this.index >= 0 ? this.history[this.index] : undefined;
  }

  /** Adds what was typed to the query. The line found stays when it still matches. */
  type(text: string): void {
    this.query += text;
    this.find(Math.max(0, this.index));
  }

  /** Takes the last character off the query and searches again from the newest line. */
  backspace(): void {
    this.query = [...this.query].slice(0, -1).join('');
    this.index = -1;
    this.failed = false;
    if (this.query) this.find(0);
  }

  /** Goes to the next older line that holds the query. */
  older(): void {
    if (this.query) this.find(this.index + 1);
  }

  /** What the input line shows during the search. */
  describe(): string {
    return `(${this.failed ? 'failed ' : ''}reverse-i-search)'${this.query}': ${this.match ?? ''}`;
  }

  /** Finds the first line from `start` on that holds the query; without one the line found before stays. */
  private find(start: number): void {
    for (let i = start; i < this.history.length; i++) {
      if (holds(this.history[i]!, this.query)) {
        this.index = i;
        this.failed = false;
        return;
      }
    }
    this.failed = true;
  }
}
