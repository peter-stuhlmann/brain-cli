import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { ChatKeys, draftOf, splitDraft, type UiAction } from './chat-keys.js';
import {
  ALTERNATE_SCREEN_OFF,
  ALTERNATE_SCREEN_ON,
  BACKGROUND_KEY,
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  CURSOR_HIDE,
  CURSOR_SHOW,
  ERASE_DOWN,
  ERASE_ROW,
  isText,
  KEY_REPORTING_ANSWER,
  KEY_REPORTING_OFF,
  KEY_REPORTING_ON,
  KEY_REPORTING_QUERY,
  PASTE_IMAGE_ALT_KEY,
  PASTE_IMAGE_KEY,
  SUSPEND_KEY,
} from './escape-codes.js';
import { editorCommand, editThroughFile } from './external-editor.js';
import { InputArea, type InputAreaHost, type PromptOptions } from './input-area.js';
import { fitsLine, KeySplitter, PasteFilter } from './input.js';
import {
  classicSequence,
  decodeKey,
  editorSequence,
  keybindingsTemplate,
  keyLabel,
  KeyMatcher,
  keyName,
  loadKeybindings,
  resolveBindings,
  type KeyAction,
  type KeyStroke,
} from './keybindings.js';
import { createLineEditor, type LineEditor } from './line-editor.js';
import { multipleChoiceMenu, singleChoiceMenu, type Choice, type Menu } from './menu.js';
import { PagerView } from './pager.js';
import { columnsOf, rowsOf, type TerminalIO } from './terminal-io.js';
import { TerminalScreen } from './terminal-screen.js';
import { printable, truncate, width } from './text.js';
import { pc, theme } from './theme.js';
import { VimInput } from './vim-input.js';
import type { VimMode } from './vim.js';

export type { UiAction } from './chat-keys.js';

/**
 * Someone who answers the questions of the session in place of the keyboard: a program at the
 * other end of the JSON stream, such as the chat window of the editor (see remote.ts).
 */
export interface RemoteQuestions {
  /**
   * Offers choices; resolves with the indexes picked (one, unless `multi`), or null when not
   * answered. `context` is what was shown since the last question, such as the command to run.
   */
  choose(title: string, choices: Array<{ label: string; hint?: string }>, options: { initial: number; multi: boolean; context: string }): Promise<number[] | null>;
  /** Asks for a line of text; null when not answered. */
  question(prompt: string, context: string): Promise<string | null>;
  /** Withdraws the questions that wait; false when none did. */
  cancel(): boolean;
}

/** A question that waits for its answer. */
interface Pending {
  resolve: (value: string | null) => void;
  abort: AbortController;
  /** Removes what the prompt drew, once it is answered or cancelled. */
  cleanup?: (answer: string | null) => void;
  /** The line editor that asks. */
  editor: LineEditor;
  /** For the chat prompt: opens it again with `draft` in it, after a plain question had taken its place. */
  reopen?: (draft: string) => void;
}

/** A text from the editor with more lines than this is kept like pasted text, behind a placeholder. */
const MAX_DRAFT_LINES = 50;
/** Keys typed this recently mean the user is typing a message, which a menu that appears must not take as its answer. */
const TYPING_MS = 3000;
/** Enter and Space this soon after such a key are part of the message too; a menu takes them only after a pause this long. */
const TYPING_GRACE_MS = 800;
/** At most this many lines logged before a question go with it to the remote end. */
const REMOTE_CONTEXT_LINES = 60;
/** Where nothing can stop the program on Ctrl+Z (no shell with job control is in charge), it goes on by itself after this. */
const RESUME_UNASKED_MS = 100;

/**
 * All terminal I/O in one place: the output (see `TerminalScreen`), the input line of the chat,
 * menus, the transcript view and the user's editor.
 *
 * `io` gives the streams, the environment and what is asked of the process; without it the real
 * terminal is used. Tests pass streams of their own (see test/support/ui-tty.ts).
 */
export class Terminal extends TerminalScreen {
  /** True when the keyboard and the screen are a terminal. */
  private readonly tty: boolean;
  /** Answers the questions in place of the keyboard; see `RemoteQuestions`. */
  remote?: RemoteQuestions;
  /** What was logged since the last question to the remote end, without colours: it goes with the question. */
  private told: string[] = [];
  /**
   * Called when the user presses Ctrl+C. `at` is "question" when the key cancelled a question (a
   * menu or a plain question): it then has nothing to do with what is typed at the input line.
   */
  onInterrupt?: (at?: 'question') => void;
  /** Called when the user presses Esc at the input line, or while the input is locked. */
  onEscape?: () => void;
  /**
   * Called when the user asks to paste an image from the clipboard: Ctrl+V, or Alt+V where the
   * terminal keeps Ctrl+V for itself. `byKey` is false when it is only a guess (a paste without text).
   */
  onPasteImage?: (byKey: boolean) => void;
  /**
   * Called on Ctrl+B: move what is running to the background. Returns false when there was
   * nothing to move; the key then does what it does in the line editor (one character left).
   */
  onBackground?: () => boolean;
  /** Called when a key asks the session for something; see `UiAction`. Returns true when something was done. */
  onAction?: (action: UiAction) => boolean | void;
  /** Called on Space with speech input on (see voice.ts): `draft` is what the line holds; true when it took the key. */
  onVoiceKey?: (draft: string) => boolean;
  /** The colour of the prompt of this session, by name ("red", "blue", …); undefined for the usual one. */
  promptColor?: string;
  /** Set while the model works and no input line is shown: only Ctrl+C and Esc are handled then. */
  inputLocked = false;
  /** What was wrong with keybindings.json when it was read last. */
  keybindingProblems: string[] = [];

  private rl?: LineEditor;
  /** What the line editor reads: the keyboard input after the paste filter. */
  private keys?: PassThrough;
  private pastes = new PasteFilter((text, pasted) => this.forward(text, pasted));
  private splitter = new KeySplitter((sequence) => this.key(sequence));
  private matcher = new KeyMatcher(resolveBindings().bindings);
  private decoder = new StringDecoder('utf8');
  private pending?: Pending;
  /** When a key last went into the message at the input line: Enter and Space soon after it belong to the message too. */
  private lastTypedAt = 0;
  /** Until when the user counts as typing a message: a menu that appears meanwhile must not take the keys that follow for its answer. */
  private typingUntil = 0;
  /** The keys of the menu that is open; they reach it as they come, not through the line editor. */
  private menuKey?: (sequence: string, stroke: KeyStroke | undefined) => void;
  /** Draws the open menu again from nothing, after the terminal changed its size. */
  private menuRedraw?: () => void;
  /** The scroll view while it is open. */
  private pager?: { key(sequence: string, stroke: KeyStroke | undefined): void; close(): void };
  /** The input area of the chat prompt while it is open: what the keys work on. */
  private field?: InputArea;
  /** A note shown in place of the status line for a moment. */
  private note?: { text: string; timer: NodeJS.Timeout };
  /** The terminal reports keys with their modifiers, because it said it can and was asked to. */
  private reportingKeys = false;
  private vimInput = new VimInput({ editor: () => this.rl, edit: (change) => this.edit(change) });
  /** What the keys do at the input line while a prompt is open. */
  private chatKeys = new ChatKeys({
    matcher: () => this.matcher,
    vim: this.vimInput,
    callbacks: this,
    toLineEditor: (sequence) => this.keys?.write(sequence),
    edit: (change) => this.edit(change),
    refresh: () => this.refresh(),
    redraw: () => this.repaint(false),
    showTranscript: () => void this.page('Transcript', this.transcript.lines(), { start: 'end' }),
    editDraft: (field) => void this.editDraft(field),
    flash: (text, ms) => this.flash(text, ms),
  });

  constructor(io?: TerminalIO) {
    super(io);
    this.tty = Boolean(this.io.stdin.isTTY && this.io.stderr.isTTY);
  }

  override log(text = ''): void {
    if (this.remote) this.told = [...this.told, printable(text).replace(/\x1b\[[0-9;:]*m/g, '')].slice(-REMOTE_CONTEXT_LINES);
    super.log(text);
  }

  /** What was logged since the last question, and from now on nothing. */
  private takeTold(): string {
    const told = this.told.join('\n').trim();
    this.told = [];
    return told;
  }

  /** True when a human can be asked questions: at the terminal, or at the other end of the stream. */
  get interactive(): boolean {
    return this.tty || this.remote !== undefined;
  }

  /** Vim keys in the input line. Switching them on starts in insert mode. */
  get vim(): boolean {
    return this.vimInput.enabled;
  }

  set vim(on: boolean) {
    if (this.vimInput.switch(on)) this.refresh();
  }

  /** The vim mode of the input line, e.g. for a status line; undefined while vim keys are off. */
  get vimMode(): VimMode | undefined {
    return this.vimInput.mode;
  }

  /**
   * Starts reading the keyboard. With `historyFile`, the lines entered are remembered
   * across sessions (arrow up); leave it out where secrets are typed.
   */
  open(historyFile?: string): void {
    if (!this.tty || this.rl) return;
    const { stdin } = this.io;
    // The keyboard is read here and passed through the paste filter before the line editor sees it.
    const keys = new PassThrough();
    this.keys = keys;
    this.pastes.onEmptyPaste = () => {
      if (!this.inputLocked && !this.menu) this.onPasteImage?.(false);
    };
    this.reloadKeybindings();
    stdin.setRawMode(true);
    stdin.on('data', this.onStdin);
    stdin.resume();
    this.screen.write(`${BRACKETED_PASTE_ON}${this.wantsKeyReporting ? KEY_REPORTING_QUERY : ''}`);
    this.io.events.on('exit', this.restoreTerminal);

    const rl = createLineEditor(keys, this.screen, historyFile);
    this.rl = rl;
    // After the line editor's own listener, which draws its line again on a new size and clears all below it.
    this.screen.on('resize', this.resized);
    // Ctrl+C at a plain question, or between two prompts: the line editor has the key then (at the chat prompt the keys of the chat do).
    rl.on('SIGINT', () => {
      const pending = this.pending;
      if (!pending) return this.onInterrupt?.();
      this.dismiss(pending);
      this.onInterrupt?.('question');
    });
    rl.on('close', () => {
      this.rl = undefined;
      this.pager?.close();
      stdin.off('data', this.onStdin);
      stdin.pause();
      this.screen.off('resize', this.resized);
      this.restoreTerminal();
      this.settle(null);
    });
  }

  /**
   * The terminal changed its size. A terminal that reflows its rows has moved what brain drew, so
   * that the codes that erase the input area or a menu would miss it: the screen is drawn again from nothing.
   */
  private resized = (): void => {
    if (this.pager) return; // the view draws itself
    if (this.menuRedraw) this.menuRedraw();
    else if (this.shownDock) this.repaint(true);
  };

  /**
   * Reads keybindings.json in the configuration folder again. Returns what was wrong with it;
   * the bindings that could be read apply, and the usual ones where the file says nothing.
   */
  reloadKeybindings(): string[] {
    const { bindings, problems } = loadKeybindings(this.io.keybindingsFile());
    this.matcher = new KeyMatcher(bindings);
    this.keybindingProblems = problems;
    return problems;
  }

  /** The text of a keybindings.json that holds the usual bindings, as a start for one's own. */
  keybindingsTemplate(): string {
    return keybindingsTemplate();
  }

  /** The key an action is bound to, as a hint names it ("Ctrl+S"). */
  private keyFor(action: KeyAction): string {
    const keys = this.matcher.keysOf(action)[0];
    return keys ? keyLabel(keys) : 'its key';
  }

  private onStdin = (chunk: Buffer | string): void => this.pastes.feed(this.decoder.write(chunk));

  /** Takes keyboard input from the paste filter: text that was pasted, or keys. */
  private forward(text: string, pasted: boolean): void {
    if (!text) return;
    if (pasted) this.paste(text);
    else this.splitter.feed(text);
  }

  /**
   * Pasted text goes into the input as it is, whatever keys it looks like. A menu is answered by
   * keys, never by pasted text: its letters would pick entries, an approval among them.
   */
  private paste(text: string): void {
    if (this.menu) return;
    // A plain question reads through the line editor. What is pasted is one line there: a longer paste is a placeholder.
    if (this.pending && !this.field) return void this.keys?.write(text);
    if (this.inputLocked && !this.pending) return;
    this.typed();
    const search = this.field?.search;
    if (search) this.edit(() => search.type(text));
    else this.typeInto(text);
  }

  /** One key, as the terminal sent it. */
  private key(received: string): void {
    if (KEY_REPORTING_ANSWER.test(received)) return this.startKeyReporting();
    // From here on a key is written the classic way, wherever that way says the same.
    const sequence = classicSequence(received);
    if (sequence === SUSPEND_KEY && this.io.platform !== 'win32') return this.suspendProcess();
    const stroke = decodeKey(sequence);
    if (this.pager) return this.pager.key(sequence, stroke);
    if (this.menuKey) return this.menuKey(sequence, stroke);
    const pending = this.pending;
    if (pending && !this.field) {
      // A plain question reads its keys through the line editor; Esc leaves it without an answer.
      if (sequence === '\x1b') return this.dismiss(pending);
      return this.toLineEditor(sequence);
    }
    if (this.inputLocked && !this.pending) {
      // No input line is shown. Typing would be drawn into the answer, so only the keys that stop it are handled.
      if (this.interrupts(stroke)) this.onInterrupt?.();
      else if (sequence === '\x1b') this.onEscape?.();
      return;
    }
    if (!this.field) return this.toLineEditor(sequence);
    // Text and the keys that edit it are typing a message; with Ctrl+C or Esc the user turns away from it.
    if (isText(sequence) || stroke?.key === 'enter' || stroke?.key === 'backspace') this.typed();
    else if (sequence === '\x1b' || this.interrupts(stroke)) this.typingUntil = 0;
    this.chatKeys.press(this.field, sequence, stroke);
  }

  /** True for the key that stops what runs (Ctrl+C, unless keybindings.json says otherwise). */
  private interrupts(stroke: KeyStroke | undefined): boolean {
    return stroke !== undefined && this.matcher.actionsOf(keyName(stroke)).includes('app:interrupt');
  }

  /** A key went into the message at the input line, or was meant for it. */
  private typed(): void {
    this.lastTypedAt = Date.now();
    this.typingUntil = this.lastTypedAt + TYPING_MS;
  }

  /**
   * Hands a key to the line editor where no chat prompt is open: in a menu, at a plain question or
   * between two prompts. Two keys mean something there too; a key the editor would not understand
   * is translated or left out.
   */
  private toLineEditor(sequence: string): void {
    const known = editorSequence(sequence);
    if (known === undefined) return;
    if (known === BACKGROUND_KEY && !this.menu && this.onBackground?.()) return;
    if (this.onPasteImage && !this.menu && (known === PASTE_IMAGE_KEY || known === PASTE_IMAGE_ALT_KEY)) return this.onPasteImage(true);
    this.keys?.write(known);
  }

  /** True when the terminal is to be asked for keys with their modifiers. */
  private get wantsKeyReporting(): boolean {
    const env = this.io.env;
    // Not on Windows and not inside tmux or screen: what stands between brain and the terminal there may not pass it on.
    const between = this.io.platform === 'win32' || Boolean(env.TMUX || env.STY);
    return !between && env.BRAIN_KEY_REPORTING !== 'off';
  }

  /** The terminal answered that it can report keys with their modifiers: from now on it is asked to. */
  private startKeyReporting(): void {
    if (this.reportingKeys || !this.wantsKeyReporting) return;
    this.reportingKeys = true;
    this.screen.write(KEY_REPORTING_ON);
  }

  /** Puts the terminal back into the state the shell expects. Safe to call more than once. */
  private restoreTerminal = (): void => {
    if (!this.keys) return;
    this.keys = undefined;
    this.io.events.off('exit', this.restoreTerminal);
    // A view that is still open when the program ends must not leave its screen behind.
    this.screen.write(`${this.pager ? `${CURSOR_SHOW}${ALTERNATE_SCREEN_OFF}` : ''}${this.usualTerminal()}`);
    this.io.stdin.setRawMode(false);
  };

  /** The codes that take back what was asked of the terminal: marked pastes, reported keys, the block cursor. */
  private usualTerminal(): string {
    return `${BRACKETED_PASTE_OFF}${this.reportingKeys ? KEY_REPORTING_OFF : ''}${this.vimInput.usualCursor()}`;
  }

  /** Stops reading the keyboard and gives it back to the terminal as other programs expect it. */
  private releaseKeyboard(): void {
    if (!this.keys) return;
    const { stdin } = this.io;
    stdin.off('data', this.onStdin);
    stdin.pause();
    this.screen.write(`${this.usualTerminal()}${CURSOR_SHOW}`);
    stdin.setRawMode(false);
  }

  /** Takes the keyboard back after `releaseKeyboard`. */
  private claimKeyboard(): void {
    if (!this.keys) return;
    const { stdin } = this.io;
    stdin.setRawMode(true);
    stdin.on('data', this.onStdin);
    stdin.resume();
    this.screen.write(`${BRACKETED_PASTE_ON}${this.reportingKeys ? KEY_REPORTING_ON : ''}`);
  }

  /**
   * Ctrl+Z on macOS and Linux: the terminal is given back to the shell and the program stops,
   * as the shell expects it. When the shell continues it (`fg`), the input area is drawn again.
   */
  private suspendProcess(): void {
    // A menu or a view cannot be drawn again from here, so the key waits until it is closed.
    if (this.menu) return;
    const out = this.screen;
    this.clearInlineSpinner();
    const dock = this.shownDock;
    if (dock) out.write(dock.hide());
    this.suspended = true;
    this.releaseKeyboard();
    let waiting: NodeJS.Timeout | undefined;
    let back = false;
    const resume = () => {
      if (back) return;
      back = true;
      clearTimeout(waiting);
      this.io.events.off('SIGCONT', resume);
      this.claimKeyboard();
      this.suspended = false;
      out.write(`${ERASE_DOWN}${this.unfinishedOnScreen()}${this.dock?.show() ?? ''}`);
    };
    this.io.events.on('SIGCONT', resume);
    this.io.suspend();
    // The program stands still here until the shell continues it. Where nothing can stop it, nothing would bring it back either.
    waiting = setTimeout(resume, RESUME_UNASKED_MS);
  }

  /** Puts back the text that pasted placeholders such as "[Pasted text #1 +12 lines]" stand for. */
  expandPastes(text: string): string {
    return this.pastes.expand(text);
  }

  /**
   * Shows lines in a view of their own that can be scrolled and searched; resolves when the user
   * leaves it. `start` says where it opens: at the top (the default) or at the end. Output that
   * arrives meanwhile is printed afterwards. Without a terminal the lines are just printed.
   */
  async page(title: string, lines: string[], options: { start?: 'top' | 'end' } = {}): Promise<void> {
    if (!this.tty || !this.keys) return this.log(lines.join('\n'));
    if (this.menu) return this.afterMenu(() => this.page(title, lines, options), false);
    const out = this.screen;
    const view = new PagerView(
      title,
      lines.flatMap((line) => line.split('\n')),
      columnsOf(out),
      rowsOf(out),
      options.start,
    );
    // Each row ends its colours, so nothing runs on into the next one.
    const draw = () => out.write(`\x1b[H${view.render().map((row) => `${row}\x1b[0m\x1b[K`).join('\r\n')}`);
    const resize = () => {
      view.resize(columnsOf(out), rowsOf(out));
      draw();
    };
    return new Promise((resolve) => {
      // Only ever called while the view is open, which it no longer is afterwards.
      const close = () => {
        this.pager = undefined;
        out.off('resize', resize);
        out.write(`${CURSOR_SHOW}${ALTERNATE_SCREEN_OFF}`);
        this.leaveMenu();
        resolve();
      };
      const key = (sequence: string, stroke: KeyStroke | undefined) => {
        // The key that opens the transcript closes it again.
        const toggles = stroke !== undefined && this.matcher.actionsOf(keyName(stroke)).includes('app:toggleTranscript');
        if (toggles || !view.key(stroke, isText(sequence) ? sequence : '')) close();
        else draw();
      };
      this.enterMenu();
      out.write(`${ALTERNATE_SCREEN_ON}${CURSOR_HIDE}`);
      out.on('resize', resize);
      this.pager = { key, close };
      draw();
    });
  }

  /**
   * Lets the user edit a text in their editor ($VISUAL or $EDITOR), through a file that is removed
   * afterwards. Undefined when there is no editor or it ended with an error.
   */
  async editExternally(text: string, suffix = '.md'): Promise<string | undefined> {
    if (!editorCommand(this.io.env)) return undefined;
    return editThroughFile(text, suffix, (file) => this.openInEditor(file));
  }

  /**
   * Opens a file in the user's editor and waits until it is closed. The editor gets the terminal
   * for that time; afterwards the screen is drawn again. False when there is no editor, or it
   * ended with an error.
   */
  async openInEditor(file: string): Promise<boolean> {
    const command = editorCommand(this.io.env);
    if (!command) return false;
    if (!this.tty) return this.io.runEditor(command, file);
    if (this.menu) return this.afterMenu(() => this.openInEditor(file), false);
    this.enterMenu();
    this.releaseKeyboard();
    // While the terminal is the editor's, Ctrl+C there may reach this program too. It must not end it.
    const ignore = () => undefined;
    this.io.events.on('SIGINT', ignore);
    try {
      return await this.io.runEditor(command, file);
    } finally {
      this.io.events.off('SIGINT', ignore);
      this.claimKeyboard();
      this.menu = false;
      this.suspended = false;
      this.repaint(true);
      this.runDeferred();
    }
  }

  /** Ctrl+G: the draft goes to the user's editor, and what is saved there becomes the draft. */
  private async editDraft(field: InputArea): Promise<void> {
    if (!editorCommand(this.io.env)) return this.flash('No editor is set: put its command into $VISUAL or $EDITOR');
    // The editor gets what the message holds, not the placeholders that stand for pasted text.
    const edited = await this.editExternally(this.pastes.expand(this.currentLine));
    if (edited === undefined) return this.flash('The editor ended with an error: the message is as it was');
    if (this.field !== field) return; // the prompt was closed meanwhile
    // Editors end a file with a line break, which is not part of the message.
    const text = edited.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    const lines = text.split('\n');
    // What the prompt cannot show line by line (tabs, very long lines, a great many lines) is kept like pasted text.
    const shows = lines.length <= MAX_DRAFT_LINES && lines.every((line) => fitsLine(line) && !/[\x00-\x1f\x7f]/.test(line));
    this.chatKeys.setDraft(field, shows ? text : this.pastes.hold(text));
  }

  /**
   * Shows a note in place of the status line for `ms` milliseconds. Between two prompts of the chat
   * the next one shows it for the rest of that time; where there is no status line at all it is printed.
   */
  flash(text: string, ms = 2000): void {
    if (!this.dock && !(this.chat && this.rl)) return this.log(pc.dim(`  ${text}`));
    clearTimeout(this.note?.timer);
    const timer = setTimeout(() => {
      this.note = undefined;
      this.refresh();
    }, ms);
    timer.unref();
    this.note = { text, timer };
    this.refresh();
  }

  close(): void {
    this.stopSpinner();
    this.endLine();
    this.rl?.close();
  }

  /** Text typed so far at the current prompt: all lines of a message of several. */
  get currentLine(): string {
    const line = this.rl?.line ?? '';
    return this.field?.lines.length ? [...this.field.lines, line].join('\n') : line;
  }

  clearLine(): void {
    if (this.field) return this.chatKeys.setDraft(this.field, '');
    // Ctrl+U only deletes up to the cursor, so move to the end of the line first.
    this.rl?.write(null, { ctrl: true, name: 'e' });
    this.rl?.write(null, { ctrl: true, name: 'u' });
  }

  /** Puts text into the input line, as if it had been typed. */
  typeInto(text: string): void {
    const rl = this.rl;
    const field = this.field;
    if (!rl) return;
    if (!field) {
      rl.write(text);
      this.refresh(); // the line editor drew over what stands below the input
      return;
    }
    this.chatKeys.endSearch(field, false);
    this.edit(() => {
      // Line breaks in the text become lines of the message; the last one stays in the editor.
      const { earlier, last } = splitDraft(`${rl.line.slice(0, rl.cursor)}${text.replace(/\r\n?/g, '\n')}`);
      field.lines.push(...earlier);
      rl.line = last + rl.line.slice(rl.cursor);
      rl.cursor = last.length;
      this.vimInput.follow(rl);
    });
  }

  /** A spinner must not draw into a plain question. */
  protected override plainQuestionOpen(): boolean {
    return this.pending !== undefined && !this.dock;
  }

  // ---------------------------------------------------------------------------------------------
  // Asking.

  /**
   * Asks a plain question. Resolves with null on Esc or Ctrl+C, when the input ends (Ctrl+D on an
   * empty line), on a cancelled prompt or when nobody can answer. The chat prompt, open while the
   * model works, makes room for it and comes back with its draft once the question is answered:
   * the line editor reads one line at a time.
   */
  question(prompt: string): Promise<string | null> {
    if (this.remote) return this.remote.question(prompt.trim(), this.takeTold());
    this.pager?.close(); // an answer is wanted: the view makes room
    this.stopSpinner();
    this.endLine();
    const rl = this.rl;
    if (!rl) return Promise.resolve(null);
    const giveBack = this.parkPrompt();
    const abort = new AbortController();
    return new Promise((resolve) => {
      const answered = (answer: string | null) => {
        giveBack?.();
        // A paste of several lines stands in the line as a placeholder; the answer holds what was pasted.
        resolve(answer === null ? null : this.pastes.expand(answer));
      };
      this.pending = { resolve: answered, abort, editor: rl };
      rl.question(prompt, { signal: abort.signal }, (answer) => this.settle(answer));
    });
  }

  /**
   * Takes the chat prompt off the screen without answering it, for a plain question. Returns what
   * opens it again with its draft; undefined when no chat prompt is open.
   */
  private parkPrompt(): (() => void) | undefined {
    const chat = this.pending;
    const field = this.field;
    const reopen = chat?.reopen;
    if (!chat || !reopen || !field) return undefined;
    // The line editor ends the line it holds, so that line has to be the one on the screen.
    this.chatKeys.endSearch(field, false);
    const typed = chat.editor.line;
    const draft = draftOf(field);
    this.pending = undefined;
    chat.abort.abort(); // the line editor ends the input line, like after Enter
    chat.cleanup?.(typed);
    return () => reopen(draft);
  }

  /** What the input area needs to know of the terminal. */
  private inputAreaHost(): InputAreaHost {
    return {
      screen: this.screen,
      outputAbove: () => this.dirty,
      outputColumn: () => this.outCol,
      toUnfinishedLine: () => this.toUnfinishedLine(),
      spinnerText: () => this.spinnerText(),
      promptColor: () => this.promptColor,
      note: () => this.note?.text,
      stashNote: () => (this.chatKeys.stashed ? `draft stashed (${this.keyFor('chat:stash')} brings it back)` : ''),
      keyFor: (action) => this.keyFor(action),
      vim: this.vimInput,
      refresh: () => this.refresh(),
    };
  }

  /**
   * The input line of the chat: framed by two rules, with a status line below. It
   * stays at the bottom while output is printed above it, so a message can be typed
   * while the model works. Everything it drew is removed again once the line is
   * entered, so the caller can print the message into the transcript in its own style.
   *
   * A message can have several lines: the newline key (Ctrl+J, Shift+Enter, Alt+Enter) finishes
   * a line and goes on in the next, and the answer holds them all, separated by line breaks.
   * A line that ends with a backslash is passed on as it is; the caller asks for the next line.
   */
  prompt(options: PromptOptions): Promise<string | null> {
    return new Promise((resolve) => this.openPrompt(options, resolve));
  }

  /** Opens the chat prompt; `draft`, when given, is what it holds already (it was open before a plain question). */
  private openPrompt(options: PromptOptions, resolve: (value: string | null) => void, draft?: string): void {
    const rl = this.rl;
    if (!rl || !this.keys) return resolve(null);
    const out = this.screen;
    const area = new InputArea(options, rl, this.inputAreaHost());
    const cleanup = (entered: string | null) => {
      this.dock = undefined;
      this.field = undefined;
      out.write(area.close(entered));
    };

    // A spinner drawn on its own line moves into the area.
    if (this.spinner && this.spinInline) {
      out.write(ERASE_ROW);
      this.spinInline = false;
    }
    // The line editor draws its prompt where the cursor is and clears that row. Give it a
    // row of its own, then replace what it drew by the whole area.
    if (this.outCol > 0) out.write('\r\n');
    const abort = new AbortController();
    this.pending = { resolve, abort, cleanup, editor: rl, reopen: (kept) => this.openPrompt(options, resolve, kept) };
    rl.question(area.promptText(), { signal: abort.signal }, (answer) => {
      const message = [...area.lines, answer].join('\n');
      this.chatKeys.sent(message);
      // The next message may follow at once, so a menu that appears takes no letters for a moment.
      // Enter or Space now would start no message, though: they are answers.
      this.lastTypedAt = 0;
      this.typingUntil = Math.min(this.typingUntil, Date.now() + TYPING_GRACE_MS);
      this.settle(message, answer);
    });
    this.dock = area;
    this.field = area;
    // A draft that was put aside comes back once a message went out.
    const restored = draft ?? (!options.continuation && rl.line === '' ? this.chatKeys.takeStash() : undefined);
    if (restored !== undefined) {
      const { earlier, last } = splitDraft(restored);
      rl.line = last;
      rl.cursor = last.length;
      area.lines = earlier;
    }
    this.vimInput.restart(rl);
    out.write(`${ERASE_DOWN}${this.toUnfinishedLine()}${area.show()}`);
  }

  /**
   * Shows a menu that is navigated with the arrow keys (or j/k, a digit, or a choice's own key).
   * Resolves with the chosen value, or null when cancelled (Esc, Ctrl+C) or when nobody can answer.
   */
  select<T>(title: string, choices: Choice<T>[], initial = 0, indent = ''): Promise<T | null> {
    if (this.remote) return this.askRemote(this.remote, title, choices, initial, false).then((picked) => picked?.[0] ?? null);
    if (this.menu) return this.afterMenu(() => this.select(title, choices, initial, indent));
    this.stopSpinner();
    this.endLine();
    const rl = this.rl;
    if (!rl || !this.keys || !choices.length) return Promise.resolve(null);
    return this.openMenu(rl, title, singleChoiceMenu(choices, initial), indent);
  }

  /**
   * A menu in which several entries can be ticked: Space (or a digit, or a choice's own key) ticks,
   * Enter confirms. Resolves with the values ticked, which may be none, or with null when
   * cancelled (Esc, Ctrl+C) or when nobody can answer.
   */
  multiSelect<T>(title: string, choices: Choice<T>[], indent = ''): Promise<T[] | null> {
    if (this.remote) return this.askRemote(this.remote, title, choices, 0, true);
    if (this.menu) return this.afterMenu(() => this.multiSelect(title, choices, indent));
    this.stopSpinner();
    this.endLine();
    const rl = this.rl;
    if (!rl || !this.keys) return Promise.resolve(null);
    if (!choices.length) return Promise.resolve([]);
    return this.openMenu(rl, title, multipleChoiceMenu(choices), indent);
  }

  /**
   * What every menu has in common: the keys go to the menu as they come, not through the line
   * editor, the input area and other output wait, and at the end one line with the answer replaces the menu.
   */
  private openMenu<R>(rl: LineEditor, title: string, menu: Menu<R>, indent: string): Promise<R | null> {
    const out = this.screen;
    return new Promise((resolve) => {
      this.enterMenu();
      let drawn = 0;

      const draw = (first = false) => {
        const lines = menu.rows(columnsOf(out) - indent.length);
        out.write((first ? '' : `\x1b[${drawn}A`) + lines.map((row) => `\x1b[2K${indent}${row}\n`).join(''));
        drawn = lines.length;
      };
      const drawTitle = () => {
        const room = columnsOf(out) - indent.length - 1;
        const shownTitle = truncate(title, room);
        const hint = width(shownTitle) + menu.keysHint.length <= room ? pc.dim(menu.keysHint) : '';
        out.write(`${indent}${pc.bold(shownTitle)}${hint}\n${CURSOR_HIDE}`);
        draw(true);
      };

      const finish = (answer?: { result: R; summary: string }) => {
        this.menuKey = undefined;
        this.menuRedraw = undefined;
        rl.off('close', onClose);
        // Replace the menu with a one-line summary and show the cursor again.
        out.write(`\x1b[${drawn + 1}A\x1b[J${CURSOR_SHOW}`);
        if (answer) {
          const line = `${indent}${title}${/[?:]$/.test(title) ? '' : ':'} ${theme.accent(answer.summary)}\n`;
          out.write(line);
          this.transcript.write(line);
        }
        this.dirty = true;
        this.leaveMenu();
        resolve(answer ? answer.result : null);
      };
      const onClose = () => finish();

      // The user may be typing a message when the menu appears. Keys meant for that message must not
      // answer the question: while they come, the letter shortcuts are off, and Enter and Space count
      // only after a pause. A letter that is not taken is part of the message, so the typing goes on.
      // A key the menu takes shows that the user turned to it: from then on its keys are answers.
      // Right after a message was sent nothing is typed yet: the letters wait out that moment and no
      // longer, so a menu the message opened (/export, say) takes them soon.
      const press = (text: string | undefined, stroke: KeyStroke | undefined) => {
        const now = Date.now();
        const typing = now < this.typingUntil;
        if (typing && now - this.lastTypedAt < TYPING_GRACE_MS && (stroke?.key === 'enter' || stroke?.key === 'space')) {
          this.lastTypedAt = now;
          return;
        }
        const step = menu.press(text, stroke, typing);
        if (step) this.typingUntil = 0;
        if (step === 'redraw') draw();
        else if (step) finish(step);
        else if (typing && text && this.lastTypedAt) this.typed();
      };
      this.menuKey = (sequence, stroke) => {
        if (stroke?.ctrl && stroke.key === 'c') {
          finish();
          return this.onInterrupt?.('question');
        }
        if (sequence === '\x1b' || (stroke?.ctrl && stroke.key === 'd')) return finish();
        // Characters typed fast arrive together: each is a key of its own here.
        if (isText(sequence)) for (const char of sequence) press(char, decodeKey(char));
        else press(undefined, stroke);
      };
      this.menuRedraw = () => {
        this.repaint(true);
        drawTitle();
      };

      drawTitle();
      rl.once('close', onClose);
    });
  }

  /**
   * Asks once the menu, view or editor that has the screen is gone. A view is closed for a
   * question, because an answer is wanted; `closeView` is false for what can wait behind it.
   */
  private afterMenu<R>(ask: () => Promise<R>, closeView = true): Promise<R> {
    return new Promise((resolve) => {
      this.deferred.push(() => resolve(ask()));
      if (closeView) this.pager?.close();
    });
  }

  /** Puts choices to the remote end and gives back the values of those picked; indexes it does not know are left out. */
  private async askRemote<T>(remote: RemoteQuestions, title: string, choices: Choice<T>[], initial: number, multi: boolean): Promise<T[] | null> {
    const picked = await remote.choose(title, choices.map(({ label, hint }) => ({ label, ...(hint === undefined ? {} : { hint }) })), { initial, multi, context: this.takeTold() });
    return picked && picked.flatMap((index) => {
      const choice = choices[index];
      return choice ? [choice.value] : [];
    });
  }

  /**
   * Cancels a pending question (it resolves with null), and the chat prompt that a plain question
   * had taken the place of. Returns false if none was pending.
   */
  cancelQuestion(): boolean {
    if (this.remote) return this.remote.cancel();
    const pending = this.pending;
    if (!pending) return false;
    this.dismiss(pending);
    const reopened = this.pending;
    if (reopened) this.dismiss(reopened);
    return true;
  }

  /** Ends a question without an answer: it resolves with null. */
  private dismiss(pending: Pending): void {
    if (this.field) this.chatKeys.endSearch(this.field, false); // the line editor ends the line it holds, so that line has to be the one on the screen
    const typed = pending.editor.line;
    pending.abort.abort(); // readline ends the input line, like after Enter
    this.settle(null, typed);
  }

  /** Resolves the pending question. `entered` is the text whose input line readline has just ended. */
  private settle(value: string | null, entered: string | null = value): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.cleanup?.(entered);
    pending?.resolve(value);
  }
}
