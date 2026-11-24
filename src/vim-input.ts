import { CURSOR_BLOCK, CURSOR_USUAL, isText } from './escape-codes.js';
import type { LineEditor } from './line-editor.js';
import { markStyled } from './text.js';
import { COLOR } from './theme.js';
import { createVim, vimKey, vimSetLine, vimStatus, type VimMode, type VimState } from './vim.js';

/** What vim's keys need from the input line. */
export interface VimHost {
  /** The line editor of the open input line; undefined while there is none. */
  editor(): LineEditor | undefined;
  /** Changes the line so that the input area is drawn again around the change. */
  edit(change: () => void): void;
}

/** What became of a key given to vim: not vim's ("pass"), done, or done and the search through earlier input is to open (vim's "/"). */
export type VimPress = 'pass' | 'done' | 'search';

/** Vim keys at the input line: `vim.ts` interprets them, this keeps the line editor and the screen in step with it. */
export class VimInput {
  private on = false;
  private state?: VimState;
  /** The cursor is shown as a block (outside of insert mode). */
  private blockCursor = false;

  constructor(private host: VimHost) {}

  get enabled(): boolean {
    return this.on;
  }

  /** Switches vim keys on or off; on starts in insert mode. Returns false when nothing changed. */
  switch(on: boolean): boolean {
    if (on === this.on) return false;
    this.on = on;
    this.state = undefined;
    return true;
  }

  /** The vim mode, e.g. for a status line; undefined while vim keys are off. */
  get mode(): VimMode | undefined {
    return this.on ? this.now().mode : undefined;
  }

  /** What the status line says about vim: the mode, or nothing while vim keys are off. */
  status(): string {
    return this.on ? vimStatus(this.now()) : '';
  }

  /** The vim state, in step with the line the editor holds. */
  private now(): VimState {
    const editor = this.host.editor();
    const line = editor?.line ?? '';
    const cursor = editor?.cursor ?? 0;
    const state = this.state ?? createVim(line, cursor);
    this.state = state.line === line && state.cursor === cursor ? state : vimSetLine(state, line, cursor);
    return this.state;
  }

  /** After the line of `editor` changed by other means than a vim command: vim learns of it, and the cursor goes where vim allows it. */
  follow(editor: LineEditor): void {
    if (this.on) editor.cursor = this.now().cursor;
  }

  /** A new prompt starts in insert mode. What was yanked stays. */
  restart(editor: LineEditor): void {
    if (!this.on) return;
    const register = this.state?.register;
    this.state = { ...createVim(editor.line, editor.cursor), ...(register ? { register } : {}) };
  }

  /**
   * A key for vim, at the line of `editor`. In insert mode only Esc is vim's; in the other modes
   * every character is a command. A key that is not vim's goes on to its usual meaning.
   */
  press(sequence: string, editor: LineEditor): VimPress {
    if (!this.on) return 'pass';
    let state = this.now();
    if (state.mode === 'insert' && sequence !== '\x1b') return 'pass'; // typing is the line editor's job
    let search = false;
    for (const key of isText(sequence) ? [...sequence] : [sequence]) {
      const step = vimKey(state, key);
      const changed = step.state;
      state = changed;
      this.state = changed;
      if (step.action.type === 'pass') return 'pass';
      this.host.edit(() => {
        editor.line = changed.line;
        editor.cursor = changed.cursor;
      });
      if (step.action.type === 'history') this.recall(editor, step.action.direction);
      if (step.action.type === 'search-history') search = true;
    }
    return search ? 'search' : 'done';
  }

  /** Vim's k, j, gg and G: the line before or after in the history, its oldest line, or back to a new one. */
  private recall(editor: LineEditor, direction: 'previous' | 'next' | 'first' | 'last'): void {
    const history = editor.history;
    const at = editor.historyIndex;
    const oldest = history.length - 1;
    const to = { previous: Math.min(oldest, at + 1), next: Math.max(-1, at - 1), first: oldest, last: -1 }[direction];
    if (to === at) return;
    this.host.edit(() => {
      editor.historyIndex = to;
      editor.line = history[to] ?? ''; // -1 is the new line, which is empty
      editor.cursor = editor.line.length;
      this.follow(editor);
    });
  }

  /** The input line as it is drawn: in vim's visual modes with the selection marked. */
  shownLine(line: string): string {
    const state = this.on ? this.now() : undefined;
    if (!COLOR || !state || state.line !== line) return line;
    if (state.mode === 'visual-line') return markStyled(line, [[0, line.length]]);
    if (state.mode !== 'visual') return line;
    const last = Math.max(state.anchor, state.cursor);
    const lastWidth = (line.codePointAt(last) ?? 0) > 0xffff ? 2 : 1; // a character outside the basic plane takes two code units
    return markStyled(line, [[Math.min(state.anchor, state.cursor), last + lastWidth]]);
  }

  /** The code that gives the cursor the shape of the vim mode, when the shape has to change: a block outside of insert mode. */
  cursorShape(): string {
    const block = this.on && this.now().mode !== 'insert';
    if (block === this.blockCursor) return '';
    this.blockCursor = block;
    return block ? CURSOR_BLOCK : CURSOR_USUAL;
  }

  /** The code that gives the cursor its usual shape back, when it is a block. */
  usualCursor(): string {
    const code = this.blockCursor ? CURSOR_USUAL : '';
    this.blockCursor = false;
    return code;
  }
}
