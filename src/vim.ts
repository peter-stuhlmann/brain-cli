/**
 * Vim editing for the one-line prompt, as pure logic.
 *
 * `vimKey` takes the state and one key and returns the new state, plus what the caller has to
 * do besides taking it over. Nothing here reads keys or writes to the terminal.
 *
 * The prompt is a single line. So the motions that change the line in vim (j, k, gg, G) ask
 * for another prompt from the history instead, and line-wise commands (dd, cc, yy) take the
 * whole line. Where things are in the line (words, brackets, text objects) is the business of vim-text.ts.
 */
import {
  after,
  backward,
  before,
  clamp,
  endOfWord,
  findChar,
  firstNonBlank,
  forward,
  kind,
  lastIndex,
  mapCase,
  matchingBracket,
  nextWord,
  previousWord,
  repeated,
  repeatStep,
  splice,
  QUOTES,
  swapCase,
  textObject,
  upperCase,
  type Span,
} from './vim-text.js';

export type VimMode = 'insert' | 'normal' | 'visual' | 'visual-line';

/** A version of the line that undo or redo can bring back. */
export interface VimSnapshot {
  line: string;
  /** Where the cursor goes when this version comes back. */
  cursor: number;
}

/** A command that changed the line, kept so that `.` can run it again. */
export interface VimChange {
  /** The command without its count, e.g. "dw", "ciw", "rx", "A". */
  keys: string;
  count: number | null;
  /** What was typed in insert mode, for commands that go there. */
  text: string;
  /** For a command given in visual mode: how many characters were selected, or 'line' in visual-line mode. */
  selection: number | 'line' | null;
}

/** A character search, kept for `;` and `,`. */
export interface VimFind {
  kind: 'f' | 'F' | 't' | 'T';
  char: string;
}

/** What is known about a running insert. Needed to undo and repeat it once it has ended. */
export interface VimInsert {
  /** The line before the command that led into insert mode. */
  before: VimSnapshot;
  /** The line when insert mode began. */
  base: string;
  /** Where in `base` the typing started. */
  at: number;
  change: VimChange;
  /** How often the typed text is written in the end (`3ix` gives "xxx"). */
  times: number;
}

export interface VimState {
  mode: VimMode;
  line: string;
  /** Index into `line`. In normal and visual mode it never stands behind the last character (except on an empty line, where it is 0). */
  cursor: number;
  /** Where a visual selection started. */
  anchor: number;
  /** Keys of a command that is not complete yet, e.g. "d", "2d", "ci", "f". Shown to the user. */
  pending: string;
  /** What was yanked or deleted last. `linewise` is true when a whole line was taken (dd, yy, cc, Y, visual-line). */
  register: { text: string; linewise: boolean };
  /** Earlier versions of the line, oldest first. `u` brings back the last one. */
  undo: readonly VimSnapshot[];
  /** Versions taken back by `u`, for Ctrl+R. The next change empties it. */
  redo: readonly VimSnapshot[];
  /** The last command that changed the line, for `.`. */
  lastChange: VimChange | null;
  /** The last f F t T search, for `;` and `,`. */
  lastFind: VimFind | null;
  /** Set while in insert mode. */
  insert: VimInsert | null;
  /** True right after a history or search-history action: the line the caller sets next is another prompt, not an edit of this one. */
  recalling: boolean;
}

/** What the caller has to do besides taking over line, cursor and mode. */
export type VimAction =
  | { type: 'none' }
  | { type: 'history'; direction: 'previous' | 'next' | 'first' | 'last' }
  | { type: 'search-history' }
  | { type: 'pass' };

interface Step {
  state: VimState;
  action: VimAction;
}

/** A complete command as typed, e.g. "2d3w" or "ci(". */
interface Command {
  /** Both counts multiplied ("2d3w" is 6), or null when none was typed. */
  count: number | null;
  /** d, c or y, or empty. */
  op: string;
  /** The motion, text object or command: "w", "gg", "iw", "p", ">>". For dd, cc and yy it is the operator again. */
  name: string;
  /** The character that f F t T and r take. */
  arg: string;
}


/** Where a motion lands. `inclusive` tells an operator to take the character there as well. */
interface Landing {
  at: number;
  inclusive: boolean;
}

const ESC = '\x1b';
const CTRL_R = '\x12';
/** Arrow keys count as the motions they stand for. */
const ARROWS = new Map([
  ['\x1b[A', 'k'],
  ['\x1b[B', 'j'],
  ['\x1b[C', 'l'],
  ['\x1b[D', 'h'],
  ['\x1bOA', 'k'],
  ['\x1bOB', 'j'],
  ['\x1bOC', 'l'],
  ['\x1bOD', 'h'],
]);
const MOTIONS = 'hl webWEB0^$;,%jkG';
const FINDS = 'fFtT';
const OBJECTS = 'wW"\'`()b[]{}B';
const INSERT_KEYS = 'iIaAoO';
const NORMAL_KEYS = `${INSERT_KEYS}DCxXsSpPJ~u.vV/Y${CTRL_R}`;
const VISUAL_KEYS = 'dxycspP~uU><JovV';
/** Motions that leave the line in vim. Here they recall prompts; under an operator they mean the whole line. */
const HISTORY = new Map<string, 'previous' | 'next' | 'first' | 'last'>([
  ['k', 'previous'],
  ['j', 'next'],
  ['gg', 'first'],
  ['G', 'last'],
]);
/** Short commands and the operator with motion each one stands for. */
const SHORT_FORMS = new Map([
  ['x', 'dl'],
  ['X', 'dh'],
  ['D', 'd$'],
  ['C', 'c$'],
  ['s', 'cl'],
  ['S', 'cc'],
  ['Y', 'yy'],
]);
const REVERSED = { f: 'F', F: 'f', t: 'T', T: 't' } as const;
const LABELS: Record<VimMode, string> = {
  insert: '-- INSERT --',
  normal: '-- NORMAL --',
  visual: '-- VISUAL --',
  'visual-line': '-- VISUAL LINE --',
};
const MAX_COUNT = 100_000;
const UNDO_LIMIT = 200;

/** A new state in insert mode, with the cursor at the end of the line unless told otherwise. */
export function createVim(line = '', cursor = line.length): VimState {
  const at = clamp(line, cursor, true);
  return {
    mode: 'insert',
    line,
    cursor: at,
    anchor: clamp(line, at),
    pending: '',
    register: { text: '', linewise: false },
    undo: [],
    redo: [],
    lastChange: null,
    lastFind: null,
    insert: { before: { line, cursor: at }, base: line, at, change: { keys: 'i', count: null, text: '', selection: null }, times: 1 },
    recalling: false,
  };
}

/** Feeds one key. Keys are single characters, or: '\x1b' Esc, '\r' Enter, '\x7f' Backspace, '\x16' etc. Arrow keys arrive as '\x1b[A' (up), '\x1b[B' (down), '\x1b[C' (right), '\x1b[D' (left). */
export function vimKey(state: VimState, key: string): { state: VimState; action: VimAction } {
  const current: VimState = { ...state, recalling: false };
  if (current.mode !== 'insert') return command(current, key);
  // Typing is the job of the ordinary line editor. Only Esc is ours.
  return key === ESC ? none(leaveInsert(current)) : pass(current);
}

/** A short text for the status line: the mode, followed by the keys of an unfinished command. */
export function vimStatus(state: VimState): string {
  const label = LABELS[state.mode];
  return state.pending ? `${label} ${state.pending}` : label;
}

/**
 * Lets the caller replace the line: after history recall, or after the ordinary editor changed it.
 * Keeps mode and register, clamps the cursor, clears pending.
 *
 * In insert mode the change belongs to the running insert, which becomes one undo step when it ends.
 * Outside of it a changed line is one undo step of its own, except right after a history or
 * search-history action: that line is another prompt and starts with an empty undo history.
 */
export function vimSetLine(state: VimState, line: string, cursor: number): VimState {
  const inserting = state.mode === 'insert';
  const next: VimState = { ...state, line, cursor: clamp(line, cursor, inserting), anchor: clamp(line, state.anchor), pending: '', recalling: false };
  if (inserting || line === state.line) return next;
  if (state.recalling) return { ...next, undo: [], redo: [] };
  return { ...next, undo: remember(state.undo, { line: state.line, cursor: state.cursor }), redo: [] };
}

function none(state: VimState): Step {
  return { state, action: { type: 'none' } };
}

function pass(state: VimState): Step {
  return { state, action: { type: 'pass' } };
}

/** One key in normal or visual mode. */
function command(state: VimState, key: string): Step {
  const visual = state.mode !== 'normal';
  const cleared: VimState = { ...state, pending: '' };
  // After f F t T and r the next key is a character to find or to write, not a command.
  const wantsChar = /[fFtTr]$/.test(state.pending);
  const k = wantsChar ? key : (ARROWS.get(key) ?? key);
  if (k === ESC) {
    if (state.pending) return none(cleared);
    return visual ? none({ ...cleared, mode: 'normal' }) : pass(cleared);
  }
  if (!isCharacter(k) && (k !== CTRL_R || wantsChar)) return isShortcut(k) ? pass(cleared) : none(cleared);
  const parsed = parse([...Array.from(state.pending), k], visual);
  if (parsed === 'partial') return none({ ...state, pending: state.pending + k });
  if (parsed === 'invalid') return none(cleared);
  const ready: VimState = FINDS.includes(parsed.name) ? { ...cleared, lastFind: { kind: parsed.name as VimFind['kind'], char: parsed.arg } } : cleared;
  return visual ? runVisual(ready, parsed) : runNormal(ready, parsed);
}

/** True for a key that is one printable character. */
function isCharacter(key: string): boolean {
  const code = key.codePointAt(0);
  return code !== undefined && code >= 0x20 && code !== 0x7f && key.length === (code > 0xffff ? 2 : 1);
}

/** True for keys that are not vim's but may mean something to the caller: Enter, Ctrl keys and the terminal's key sequences. */
function isShortcut(key: string): boolean {
  if (key === CTRL_R) return false;
  return key.length === 1 ? key < ' ' : key.startsWith(ESC);
}

/** Reads the keys typed so far as a command. 'partial' means more keys are needed, 'invalid' that no command starts like this. */
function parse(keys: string[], visual: boolean): Command | 'partial' | 'invalid' {
  let at = 0;
  // A count never starts with 0: that is the motion to the start of the line.
  const number = (): number | null => {
    let digits = '';
    while (at < keys.length && (digits ? /^[0-9]$/ : /^[1-9]$/).test(keys[at]!)) digits += keys[at++]!;
    return digits ? Math.min(Number(digits), MAX_COUNT) : null;
  };
  const first = number();
  const op = !visual && at < keys.length && 'dcy'.includes(keys[at]!) ? keys[at++]! : '';
  const second = op ? number() : null;
  if (at >= keys.length) return 'partial';
  const count = first === null && second === null ? null : (first ?? 1) * (second ?? 1);
  const head = keys[at]!; // there is a key there: see just above
  const next: string | undefined = keys[at + 1];
  const done = (name: string, arg = ''): Command => ({ count, op, name, arg });
  if (head === 'g') return next === undefined ? 'partial' : next === 'g' ? done('gg') : 'invalid';
  if (FINDS.includes(head) || (head === 'r' && !op)) return next === undefined ? 'partial' : done(head, next);
  if ((op || visual) && (head === 'i' || head === 'a')) return next === undefined ? 'partial' : OBJECTS.includes(next) ? done(head + next) : 'invalid';
  if (MOTIONS.includes(head)) return done(head);
  if (op) return head === op ? done(op) : 'invalid';
  if (!visual && (head === '>' || head === '<')) return next === undefined ? 'partial' : next === head ? done(head + head) : 'invalid';
  return (visual ? VISUAL_KEYS : NORMAL_KEYS).includes(head) ? done(head) : 'invalid';
}

/** The entry `.` keeps for a command given in normal mode. */
function changeOf(cmd: Command): VimChange {
  return { keys: cmd.op + cmd.name + cmd.arg, count: cmd.count, text: '', selection: null };
}

function isObject(name: string): boolean {
  return name.length === 2 && (name[0] === 'i' || name[0] === 'a');
}

/** Runs a complete command in normal mode. */
function runNormal(state: VimState, typed: Command): Step {
  const short = typed.op ? undefined : SHORT_FORMS.get(typed.name);
  const cmd: Command = short ? { ...typed, op: short.charAt(0), name: short.slice(1) } : typed;
  const { line, cursor } = state;
  const { name } = cmd;
  const count = cmd.count ?? 1;
  if (cmd.op) return none(operate(state, cmd) ?? state);
  const direction = HISTORY.get(name);
  if (direction) return { state: { ...state, recalling: true }, action: { type: 'history', direction } };
  if (name === '/') return { state: { ...state, recalling: true }, action: { type: 'search-history' } };
  if (INSERT_KEYS.includes(name)) {
    const at = insertPoint(line, cursor, name);
    return none(startInsert(state, at, { line, cursor: at }, changeOf(cmd), count));
  }
  // A command that did something is the one `.` repeats.
  const change = (next: VimState | null): Step => none(next ? { ...next, lastChange: changeOf(cmd) } : state);
  switch (name) {
    case 'p':
      return change(put(state, false, count));
    case 'P':
      return change(put(state, true, count));
    case 'r':
      return change(replaceChars(state, cmd.arg, count));
    case '~':
      return change(toggleCase(state, count));
    case '>>':
      return change(indent(state, true, 1, lineOrigin(state)));
    case '<<':
      return change(indent(state, false, 1, lineOrigin(state)));
    case 'u':
      return none(timeTravel(state, count, true));
    case CTRL_R:
      return none(timeTravel(state, count, false));
    case '.':
      return none(repeat(state, cmd.count) ?? state);
    case 'v':
      return none({ ...state, mode: 'visual', anchor: cursor });
    case 'V':
      return none({ ...state, mode: 'visual-line', anchor: cursor });
    case 'J':
      return none(state); // one line: nothing to join
    default: {
      const to = motion(state, name, cmd.arg, count);
      return none(to ? { ...state, cursor: clamp(line, to.at) } : state);
    }
  }
}

/** Runs a complete command in visual or visual-line mode. */
function runVisual(state: VimState, cmd: Command): Step {
  const { line, cursor } = state;
  const { name } = cmd;
  const count = cmd.count ?? 1;
  const linewise = state.mode === 'visual-line';
  const start = linewise ? 0 : Math.min(cursor, state.anchor);
  const end = linewise ? line.length : after(line, Math.max(cursor, state.anchor));
  const text = line.slice(start, end);
  const normal: VimState = { ...state, mode: 'normal' };
  const taken: VimState = text ? { ...normal, register: { text, linewise } } : normal;
  const change: VimChange = { keys: name + cmd.arg, count: cmd.count, text: '', selection: linewise ? 'line' : Array.from(text).length };
  // Afterwards the cursor rests at the start of what was selected, unless told otherwise. Undo puts it there, too.
  const rewrite = (from: VimState, selected: string, at = start): Step => {
    const next = splice(line, start, end, selected);
    return none({ ...edited(from, next, clamp(next, at), start), lastChange: change });
  };
  switch (name) {
    case 'v':
      return none(linewise ? { ...state, mode: 'visual' } : normal);
    case 'V':
      return none(linewise ? normal : { ...state, mode: 'visual-line' });
    case 'o':
      return none({ ...state, cursor: state.anchor, anchor: cursor });
    case 'J':
      return none(normal);
    case 'y':
      return none({ ...taken, cursor: start });
    case 'd':
    case 'x':
      return rewrite(taken, '');
    case 'c':
    case 's':
      return none(startInsert({ ...taken, line: splice(line, start, end, '') }, start, { line, cursor: start }, change, 1));
    case 'p':
    case 'P': {
      // `p` swaps selection and register, `P` keeps the register (as vim does).
      const written = repeated(state.register.text, count, line.length);
      // The cursor rests on the last character written; after a whole line, on its first non-blank.
      return rewrite(name === 'p' ? taken : normal, written, linewise ? firstNonBlank(written) : Math.max(start, start + written.length - 1));
    }
    case 'r':
      return rewrite(normal, Array.from(text, () => cmd.arg).join(''));
    case '~':
      return rewrite(normal, mapCase(text, swapCase));
    case 'u':
      return rewrite(normal, mapCase(text, (ch) => ch.toLowerCase()));
    case 'U':
      return rewrite(normal, mapCase(text, upperCase));
    case '>':
    case '<':
      return none({ ...indent(normal, name === '>', count, start), lastChange: change });
    default: {
      if (HISTORY.has(name)) return none(state); // there is no other line to select into
      if (isObject(name)) {
        const span = textObject(line, cursor, name, count);
        if (!span) return none(state);
        if (span.end > span.start) return none({ ...state, mode: 'visual', anchor: span.start, cursor: before(line, span.end) });
        // A selection cannot be empty. For "" vim selects the two quotes instead; empty brackets it leaves alone.
        return none(QUOTES.includes(name.charAt(1)) ? { ...state, mode: 'visual', anchor: span.start, cursor: span.start - 1 } : state);
      }
      const to = motion(state, name, cmd.arg, count);
      return none(to ? { ...state, cursor: clamp(line, to.at) } : state);
    }
  }
}

/** Runs d, c or y on its motion or text object. Null when nothing happened. */
function operate(state: VimState, cmd: Command): VimState | null {
  const span = target(state, cmd);
  if (!span) return null;
  const { line } = state;
  const text = line.slice(span.start, span.end);
  const taken: VimState = text ? { ...state, register: { text, linewise: span.linewise === true } } : state;
  const origin = span.linewise ? lineOrigin(state) : span.start;
  const rest = splice(line, span.start, span.end, '');
  if (cmd.op === 'c') return startInsert({ ...taken, line: rest }, span.start, { line, cursor: origin }, changeOf(cmd), 1);
  // An empty text object (the inside of "" or of ()) still takes the cursor there.
  if (!text) return span.start === state.cursor ? null : { ...state, cursor: clamp(line, span.start) };
  if (cmd.op === 'y') return { ...taken, cursor: span.linewise ? state.cursor : span.start };
  return { ...edited(taken, rest, clamp(rest, span.start), origin), lastChange: changeOf(cmd) };
}

/** Where undo puts the cursor after a command on the whole line: where it was, but not past the first non-blank (as in vim). */
function lineOrigin(state: VimState): number {
  return Math.min(state.cursor, firstNonBlank(state.line));
}

/** The part of the line an operator works on, or null when its motion or text object fails. */
function target(state: VimState, cmd: Command): Span | null {
  const { line, cursor } = state;
  const { name } = cmd;
  const count = cmd.count ?? 1;
  if (name === cmd.op || HISTORY.has(name)) return { start: 0, end: line.length, linewise: true };
  if (isObject(name)) return textObject(line, cursor, name, count);
  // vim's special case: on a word, `cw` changes up to the end of the word like `ce` and leaves the blanks after it.
  const big = name === 'W';
  const likeEnd = cmd.op === 'c' && (name === 'w' || big) && kind(line, cursor, big) !== 0;
  const to = likeEnd
    ? { at: repeatStep(line, cursor, count, (at, first) => endOfWord(line, at, big, first)), inclusive: true }
    : motion(state, name, cmd.arg, count);
  if (!to) return null;
  const low = Math.min(cursor, to.at);
  const high = Math.max(cursor, to.at);
  return { start: low, end: to.inclusive ? after(line, high) : high };
}

/** Where a motion leads from the cursor, or null when it cannot be done. The result may be the line length; the caller clamps it. */
function motion(state: VimState, name: string, arg: string, count: number): Landing | null {
  const { line, cursor } = state;
  const big = name === 'W' || name === 'E' || name === 'B';
  const land = (at: number | null, inclusive = false): Landing | null => (at === null ? null : { at, inclusive });
  const search = (find: VimFind, again: boolean) => land(findChar(line, cursor, find, count, again), find.kind === 'f' || find.kind === 't');
  switch (name) {
    case 'h':
      return land(backward(line, cursor, count));
    case 'l':
    case ' ':
      return land(forward(line, cursor, count));
    case 'w':
    case 'W':
      return land(repeatStep(line, cursor, count, (at) => nextWord(line, at, big)));
    case 'e':
    case 'E':
      return land(repeatStep(line, cursor, count, (at) => endOfWord(line, at, big, false)), true);
    case 'b':
    case 'B':
      // At the start of the line there is no way back: vim calls that a failure, so `cb` there does not start typing.
      return cursor === 0 ? null : land(repeatStep(line, cursor, count, (at) => previousWord(line, at, big)));
    case '0':
      return land(0);
    case '^':
      return land(firstNonBlank(line));
    case '$':
      return land(lastIndex(line), true);
    case '%':
      return land(matchingBracket(line, cursor), true);
    case 'f':
    case 'F':
    case 't':
    case 'T':
      return search({ kind: name, char: arg }, false);
    case ';':
      return state.lastFind ? search(state.lastFind, true) : null;
    default:
      // ",": the other motions are named above, and j, k and G (the history) are taken before a motion is asked for.
      return state.lastFind ? search({ kind: REVERSED[state.lastFind.kind], char: state.lastFind.char }, true) : null;
  }
}

/** Goes to insert mode with the cursor at `at`. `before` is the version undo returns to once the insert has ended. */
function startInsert(state: VimState, at: number, before: VimSnapshot, change: VimChange, times: number): VimState {
  return { ...state, mode: 'insert', cursor: at, insert: { before, base: state.line, at, change, times } };
}

/** Esc in insert mode: back to normal mode, with the insert as one undo step and as the change `.` repeats. */
function leaveInsert(state: VimState): VimState {
  const session = state.insert;
  let { line, cursor, lastChange, undo, redo } = state;
  if (session) {
    const typed = typedText(session.base, session.at, line);
    if (typed && session.times > 1 && cursor === session.at + typed.length) {
      const more = repeated(typed, session.times - 1, line.length);
      line = splice(line, cursor, cursor, more);
      cursor += more.length;
    }
    // An insert that neither typed nor removed anything is not worth repeating.
    if (typed || session.base !== session.before.line) lastChange = { ...session.change, text: typed ?? '' };
    if (line !== session.before.line) {
      undo = remember(undo, session.before);
      redo = [];
    }
  }
  // Like vim, the cursor steps back onto the last character typed.
  return { ...state, mode: 'normal', line, cursor: clamp(line, before(line, cursor)), pending: '', insert: null, lastChange, undo, redo };
}

/** The text typed in insert mode, as far as it can be told: the line must differ from `base` by one insertion at `at`. */
function typedText(base: string, at: number, line: string): string | null {
  const length = line.length - base.length;
  if (length < 0 || line.slice(0, at) !== base.slice(0, at) || line.slice(at + length) !== base.slice(at)) return null;
  return line.slice(at, at + length);
}

/** Where typing starts for i I a A o O. The prompt is one line, so `o` appends like `A` and `O` inserts like `I`. */
function insertPoint(line: string, cursor: number, key: string): number {
  if (key === 'i') return cursor;
  if (key === 'a') return after(line, cursor);
  if (key === 'A' || key === 'o') return line.length;
  const at = line.search(/\S/);
  return at < 0 ? line.length : at;
}

/** `.`: runs the last change again at the cursor, with `count` in place of its own if one is given. Null when there is none. */
function repeat(state: VimState, count: number | null): VimState | null {
  const change = state.lastChange;
  if (!change) return null;
  const times = count ?? change.count;
  let next = state;
  if (change.selection !== null) {
    // A visual command is repeated on as much text as it had selected, starting at the cursor.
    const reach = change.selection === 'line' ? 0 : change.selection - 1;
    next = { ...state, mode: change.selection === 'line' ? 'visual-line' : 'visual', anchor: state.cursor, cursor: clamp(state.line, forward(state.line, state.cursor, reach)) };
  }
  for (const key of `${times ?? ''}${change.keys}`) next = command(next, key).state;
  if (next.mode === 'insert') {
    const at = next.cursor;
    next = leaveInsert({ ...next, line: splice(next.line, at, at, change.text), cursor: at + change.text.length });
  }
  return { ...next, lastChange: { ...change, count: times } };
}

/** `u` and Ctrl+R: brings back up to `count` versions of the line from one history and files the current one in the other. */
function timeTravel(state: VimState, count: number, back: boolean): VimState {
  let from = back ? state.undo : state.redo;
  let to = back ? state.redo : state.undo;
  let { line, cursor } = state;
  for (let n = 0; n < count; n++) {
    const version = from.at(-1);
    if (!version) break;
    to = [...to, { line, cursor: version.cursor }];
    from = from.slice(0, -1);
    line = version.line;
    cursor = clamp(line, version.cursor);
  }
  return { ...state, line, cursor, undo: back ? from : to, redo: back ? to : from };
}

/** The state with a new line. The old line goes into the undo history and comes back with the cursor at `origin`. */
function edited(state: VimState, line: string, cursor: number, origin: number): VimState {
  if (line === state.line) return { ...state, cursor };
  return { ...state, line, cursor, undo: remember(state.undo, { line: state.line, cursor: origin }), redo: [] };
}

function remember(history: readonly VimSnapshot[], snapshot: VimSnapshot): VimSnapshot[] {
  return [...history, snapshot].slice(-UNDO_LIMIT);
}

/** `p` and `P`: writes the register into the line after or before the cursor. Null when the register is empty. */
function put(state: VimState, beforeCursor: boolean, count: number): VimState | null {
  const { line, cursor } = state;
  const text = repeated(state.register.text, count, line.length);
  if (!text) return null;
  const at = beforeCursor ? cursor : after(line, cursor);
  const next = splice(line, at, at, text);
  return edited(state, next, before(next, at + text.length), cursor);
}

/** `r`: writes `char` over `count` characters from the cursor on. Null when the line has fewer left. */
function replaceChars(state: VimState, char: string, count: number): VimState | null {
  const { line, cursor } = state;
  let end = cursor;
  for (let n = 0; n < count; n++) {
    if (end >= line.length) return null;
    end = after(line, end);
  }
  const text = char.repeat(count);
  return edited(state, splice(line, cursor, end, text), cursor + text.length - char.length, cursor);
}

/** `~`: switches the case of `count` characters and moves past them. Null on an empty line. */
function toggleCase(state: VimState, count: number): VimState | null {
  const { line, cursor } = state;
  if (!line) return null;
  const end = forward(line, cursor, count);
  const next = splice(line, cursor, end, mapCase(line.slice(cursor, end), swapCase));
  return edited(state, next, clamp(next, end), cursor);
}

/** Adds or removes two leading spaces per level. The cursor goes to the first non-blank, also when the line stays as it is. */
function indent(state: VimState, deeper: boolean, levels: number, origin: number): VimState {
  const { line } = state;
  const leading = /^ */.exec(line)![0].length;
  const next = deeper ? (line ? repeated('  ', levels, line.length) + line : line) : line.slice(Math.min(leading, 2 * levels));
  return edited(state, next, firstNonBlank(next), origin);
}
