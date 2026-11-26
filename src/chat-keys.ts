import { isText } from './escape-codes.js';
import type { InputArea } from './input-area.js';
import { HistorySearch } from './input.js';
import { DOUBLE_PRESS_MS, editorSequence, keyName, type KeyAction, type KeyMatcher, type KeyStroke } from './keybindings.js';
import { remember } from './line-editor.js';
import type { VimInput } from './vim-input.js';

/**
 * What the keys do at the input line of the chat while a prompt is open: the search through earlier
 * input, vim, the bindings of keybindings.json and the keys with a fixed meaning. A key that none of
 * them takes goes to the line editor. The Terminal class hands the keys over and does the drawing.
 */

/**
 * What a key asks the session to do, beyond editing the input line:
 * "tasks" shows or hides the task list (Ctrl+T), "model" opens the choice of models (Alt+P),
 * "thinking" switches extended thinking (Alt+T), "rewind" opens the list of checkpoints
 * (Esc Esc on an empty line), "stopBackground" stops the sub-agents in the background
 * (Ctrl+X Ctrl+K), "takeQueued" puts the last waiting message back into the input (arrow up),
 * "help" shows the keys and commands ("?" on an empty line).
 */
export type UiAction = 'tasks' | 'model' | 'thinking' | 'rewind' | 'stopBackground' | 'takeQueued' | 'help';

/** What the session hears of the keys; see the fields of the same names on the Terminal class. */
export interface ChatCallbacks {
  onInterrupt?: () => void;
  onEscape?: () => void;
  onPasteImage?: (byKey: boolean) => void;
  onBackground?: () => boolean;
  onAction?: (action: UiAction) => boolean | void;
  /** Space, for speech input; gets what the line holds and returns true when it took the key. */
  onVoiceKey?: (draft: string) => boolean;
}

/** What the keys need from the Terminal. */
export interface ChatKeyHost {
  /** The bindings in force; they change when keybindings.json is read again. */
  matcher(): KeyMatcher;
  readonly vim: VimInput;
  /** The session's callbacks, read when a key needs them. */
  readonly callbacks: ChatCallbacks;
  /** Hands a key on to the line editor as it is. */
  toLineEditor(sequence: string): void;
  /** Changes the input line so that the area is drawn again around the change. */
  edit(change: () => void): void;
  refresh(): void;
  /** Draws the screen again from nothing (Ctrl+L). */
  redraw(): void;
  showTranscript(): void;
  /** Lets the user's editor change the draft (Ctrl+G). */
  editDraft(field: InputArea): void;
  flash(text: string, ms?: number): void;
}

/** How long the second Ctrl+D has to follow the first to leave. */
const EXIT_CONFIRM_MS = 2000;

/** Everything typed at a prompt: all lines of a message of several. */
export function draftOf(field: InputArea): string {
  return field.lines.length ? [...field.lines, field.editor.line].join('\n') : field.editor.line;
}

/** A draft as the input line holds it: the lines finished with the newline key, and the one being typed. */
export function splitDraft(text: string): { earlier: string[]; last: string } {
  const at = text.lastIndexOf('\n');
  return { earlier: at < 0 ? [] : text.slice(0, at).split('\n'), last: text.slice(at + 1) };
}

export class ChatKeys {
  /** A draft that was put aside with Ctrl+S. */
  private stash?: string;
  /** A message was sent since the draft was put aside: the next empty prompt gets it back. */
  private stashDue = false;
  /** Until when a second Ctrl+D leaves. */
  private exitUntil = 0;
  /** The draft as it was at the first Esc of a pair. Stopping, which that Esc does, may change the draft. */
  private draftAtEscape?: { text: string; at: number };

  constructor(private host: ChatKeyHost) {}

  /** True while a draft is put aside. */
  get stashed(): boolean {
    return this.stash !== undefined;
  }

  /** A message was sent: a draft that was put aside comes back at the next prompt. */
  sent(message: string): void {
    if (this.stash !== undefined && message.trim() && !message.endsWith('\\')) this.stashDue = true;
  }

  /** At the start of a prompt for a new message: the draft that was put aside, when it is due; it is no longer put aside then. */
  takeStash(): string | undefined {
    if (!this.stashDue) return undefined;
    const draft = this.stash;
    this.stash = undefined;
    this.stashDue = false;
    return draft;
  }

  /**
   * A key at the input line. In turn it may belong to the search through the history, to vim, to a
   * binding of keybindings.json or to one of the fixed keys; what is left is the line editor's.
   */
  press(field: InputArea, sequence: string, stroke: KeyStroke | undefined): void {
    if (field.search && this.searchKey(field, field.search, sequence, stroke)) return;
    const vim = this.host.vim.press(sequence, field.editor);
    if (vim === 'search') this.startSearch(field);
    if (vim !== 'pass') return;
    const matcher = this.host.matcher();
    if (!stroke) matcher.reset(); // text ends a combination that was begun
    else {
      const match = matcher.press(stroke);
      for (const action of match.actions) if (this.act(field, action)) return;
      if (sequence === '\x1b') return this.escape(field);
      if (match.pending) return; // the first key of a combination: the next one decides
      if (this.fixedKey(field, sequence, stroke)) return;
    }
    this.toEditor(field, sequence);
  }

  /** Hands a key at the chat prompt to the line editor. */
  private toEditor(field: InputArea, sequence: string): void {
    const known = editorSequence(sequence);
    // Nothing the editor could do anything with; and a tab it would type, which the input line cannot show.
    if (known === undefined || known === '\x1b' || known === '\t') return;
    this.host.toLineEditor(known);
    this.host.vim.follow(field.editor);
    field.touched();
  }

  /** Does what a key is bound to. Returns false when it does not apply right now; the key then goes on to its next meaning. */
  private act(field: InputArea, action: KeyAction): boolean {
    const { callbacks } = this.host;
    switch (action) {
      case 'app:interrupt':
        callbacks.onInterrupt?.();
        return true;
      case 'app:exit':
        return this.exitKey(field);
      case 'app:redraw':
        this.host.redraw();
        return true;
      case 'app:toggleTranscript':
        this.host.showTranscript();
        return true;
      case 'app:toggleTodos':
        callbacks.onAction?.('tasks');
        return true;
      case 'history:search':
        this.startSearch(field);
        return true;
      case 'task:background':
        return callbacks.onBackground?.() ?? false;
      case 'chat:externalEditor':
        this.host.editDraft(field);
        return true;
      case 'chat:stash':
        this.stashKey(field);
        return true;
      case 'chat:newline':
        this.newline(field);
        return true;
      case 'chat:modelPicker':
        callbacks.onAction?.('model');
        return true;
      case 'chat:thinkingToggle':
        callbacks.onAction?.('thinking');
        return true;
      case 'chat:cycleMode':
        field.options.onShiftTab?.();
        this.host.refresh();
        return true;
      case 'chat:imagePaste':
        if (!callbacks.onPasteImage) return false;
        callbacks.onPasteImage(true);
        return true;
      case 'chat:killAgents':
        callbacks.onAction?.('stopBackground');
        return true;
      case 'chat:clearInput':
        if (this.draftBeforeEscape(field) === '' || draftOf(field) === '') return false;
        this.setDraft(field, '');
        return true;
      case 'message:rewind':
        if (this.draftBeforeEscape(field) !== '') return false;
        callbacks.onAction?.('rewind');
        return true;
      case 'voice:pushToTalk':
        return callbacks.onVoiceKey?.(draftOf(field)) ?? false;
    }
  }

  /** Keys with a fixed meaning at the input line. Returns true when the key was used up. */
  private fixedKey(field: InputArea, sequence: string, stroke: KeyStroke): boolean {
    const rl = field.editor;
    const name = keyName(stroke);
    if (name === 'tab') {
      field.complete();
      field.touched();
      return true;
    }
    const empty = draftOf(field) === '';
    const { onAction } = this.host.callbacks;
    if (sequence === '?' && empty && !field.options.preface?.length) return onAction?.('help') === true;
    if (name === 'up' && empty && field.options.queued?.().length) return onAction?.('takeQueued') === true;
    const previous = field.lines.at(-1);
    if (name === 'backspace' && rl.cursor === 0 && previous !== undefined) {
      // At the start of a line Backspace takes away the line break before it.
      this.host.edit(() => {
        field.lines.pop();
        rl.line = previous + rl.line;
        rl.cursor = previous.length;
      });
      return true;
    }
    return false;
  }

  /** Esc at the input line stops what is running. The draft is noted, for a second Esc that follows at once. */
  private escape(field: InputArea): void {
    this.draftAtEscape = { text: draftOf(field), at: Date.now() };
    this.host.callbacks.onEscape?.();
  }

  /** The draft as it was when a pair of Esc presses began; the draft as it is when something else asks. */
  private draftBeforeEscape(field: InputArea): string {
    const noted = this.draftAtEscape;
    return noted && Date.now() - noted.at <= DOUBLE_PRESS_MS ? noted.text : draftOf(field);
  }

  /**
   * Ctrl+D. With text in the line it deletes the character under the cursor, which the line editor
   * does. On an empty line the first press asks for a second one, and the second leaves.
   */
  private exitKey(field: InputArea): boolean {
    if (field.editor.line !== '') return false;
    if (field.lines.length) return true; // earlier lines of the message are there: nothing to delete, and no reason to leave
    if (Date.now() < this.exitUntil) {
      this.exitUntil = 0;
      this.host.toLineEditor('\x04'); // on an empty line the line editor closes, which ends the session
      return true;
    }
    this.exitUntil = Date.now() + EXIT_CONFIRM_MS;
    this.host.flash('Press Ctrl+D again to exit', EXIT_CONFIRM_MS);
    return true;
  }

  /** Ctrl+S: puts the draft aside, or brings back the one that was put aside. With both, they change places. */
  private stashKey(field: InputArea): void {
    const draft = draftOf(field);
    const kept = this.stash;
    if (draft === '' && kept === undefined) return this.host.flash('Nothing to stash: Ctrl+S puts aside what is typed');
    this.stash = draft === '' ? undefined : draft;
    this.stashDue = false;
    this.setDraft(field, kept ?? '');
  }

  /** Starts a new line of the message: what stands left of the cursor is finished, the rest goes on in the new line. */
  private newline(field: InputArea): void {
    const rl = field.editor;
    this.host.edit(() => {
      const finished = rl.line.slice(0, rl.cursor);
      // Kept like a line that was continued with a backslash, so that the arrow keys bring it back the same way.
      remember(rl, `${finished}\\`);
      field.lines.push(finished);
      rl.line = rl.line.slice(rl.cursor);
      rl.cursor = 0;
      this.host.vim.follow(rl);
    });
  }

  /** Ctrl+R, or "/" in vim's normal mode: opens the search through earlier input. Never while one is open: its keys are the search's then. */
  private startSearch(field: InputArea): void {
    this.host.edit(() => (field.search = new HistorySearch(field.editor.history)));
  }

  /** Ends the search. With `accept` the line found replaces the line that was being typed; otherwise that line is back as it was. */
  endSearch(field: InputArea, accept: boolean): void {
    const search = field.search;
    if (!search) return;
    const rl = field.editor;
    this.host.edit(() => {
      field.search = undefined;
      const found = search.match;
      if (accept && found !== undefined) {
        rl.line = found;
        rl.cursor = found.length;
      }
      this.host.vim.follow(rl);
    });
  }

  /** A key while the search is open. Returns false for a key that ended the search and still has its own work to do. */
  private searchKey(field: InputArea, search: HistorySearch, sequence: string, stroke: KeyStroke | undefined): boolean {
    const name = stroke ? keyName(stroke) : '';
    const edit = (change: () => void) => this.host.edit(change);
    if (name && this.host.matcher().actionsOf(name).includes('history:search')) edit(() => search.older());
    else if (name === 'enter') {
      this.endSearch(field, true);
      this.toEditor(field, '\r');
    } else if (name === 'escape' || name === 'ctrl+g' || name === 'ctrl+c') this.endSearch(field, false);
    else if (['tab', 'up', 'down', 'left', 'right', 'home', 'end'].includes(name)) this.endSearch(field, true);
    else if (name === 'backspace') edit(() => search.backspace());
    else if (isText(sequence)) edit(() => search.type(sequence));
    else {
      this.endSearch(field, true);
      return false;
    }
    return true;
  }

  /** Replaces everything typed at the prompt. The cursor goes to the end. */
  setDraft(field: InputArea, text: string): void {
    const rl = field.editor;
    this.host.edit(() => {
      const { earlier, last } = splitDraft(text);
      field.search = undefined;
      rl.line = last;
      rl.cursor = last.length;
      field.lines = earlier;
      this.host.vim.follow(rl);
    });
  }
}
