/** The escape codes the Terminal class writes to ask things of the terminal, and the keys it treats on their own. */

/** Asks the terminal to mark pasted text, so a paste can be told apart from typing; and the way back. */
export const BRACKETED_PASTE_ON = '\x1b[?2004h';
export const BRACKETED_PASTE_OFF = '\x1b[?2004l';
/**
 * Asks the terminal whether it can report keys with their modifiers (the "kitty keyboard protocol").
 * A terminal that can answers with its setting; the others say nothing.
 */
export const KEY_REPORTING_QUERY = '\x1b[?u';
export const KEY_REPORTING_ANSWER = /^\x1b\[\?\d*u$/;
/** Asks for those reports for the keys the classic way cannot tell apart, such as Shift+Enter; and takes the request back. */
export const KEY_REPORTING_ON = '\x1b[>1u';
export const KEY_REPORTING_OFF = '\x1b[<u';
/** A screen of its own that leaves what was on the screen untouched, and the way back. */
export const ALTERNATE_SCREEN_ON = '\x1b[?1049h';
export const ALTERNATE_SCREEN_OFF = '\x1b[?1049l';
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';
/** The cursor as a block, as vim shows it outside of insert mode, and as the terminal has it otherwise. */
export const CURSOR_BLOCK = '\x1b[2 q';
export const CURSOR_USUAL = '\x1b[0 q';
/** Back to the start of the row, and everything from there to the end of the screen erased. */
export const ERASE_DOWN = '\r\x1b[J';
/** Back to the start of the row, and that row erased. */
export const ERASE_ROW = '\r\x1b[K';

/** Ctrl+V, and Alt+V for terminals (Windows Terminal among them) that use Ctrl+V to paste text themselves. */
export const PASTE_IMAGE_KEY = '\x16';
export const PASTE_IMAGE_ALT_KEY = '\x1bv';
/** Ctrl+B: move running work to the background. */
export const BACKGROUND_KEY = '\x02';
/** Ctrl+Z: on macOS and Linux it stops the program until the shell brings it back with `fg`. */
export const SUSPEND_KEY = '\x1a';

/** True for a piece of input that is text: no control character and no escape sequence. */
export const isText = (sequence: string): boolean => /^[^\x00-\x1f\x7f]+$/.test(sequence);
