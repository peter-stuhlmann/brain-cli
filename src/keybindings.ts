import { readFileSync } from 'node:fs';
import { errorMessage } from './text.js';

/**
 * Which key does what at the input line.
 *
 * The table has the format of Claude Code's keybindings.json: blocks of bindings, each for a
 * context. A key is written as its modifiers and its name joined by "+" ("ctrl+g", "shift+enter",
 * "alt+p"); keys pressed one after the other are separated by a space ("ctrl+x ctrl+e"). A file
 * of the user adds to the defaults, replaces them key by key, or takes a key away with `null`.
 *
 * brain has one place where keys are bound, the input line, so every context applies there.
 * The context still matters when two bindings share a key: the one in "Chat" is tried first,
 * then "Task", then "Global", and the first whose action applies takes the key.
 */

/** One key press: a key, and the modifier keys held with it. */
export interface KeyStroke {
  /** A character in lower case, or a name such as "enter", "escape", "up" or "f5". */
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/** One binding in force. `keys` is the normalized way to write the keys, e.g. "ctrl+x ctrl+e". */
export interface KeyBinding {
  context: string;
  keys: string;
  action: KeyAction;
}

/** The contexts brain knows, the one that is tried first in front. */
export const CONTEXTS = ['Chat', 'Task', 'Global'] as const;

/** What a key can be bound to. */
export const ACTIONS = [
  'chat:externalEditor',
  'chat:stash',
  'chat:newline',
  'chat:modelPicker',
  'chat:thinkingToggle',
  'chat:cycleMode',
  'chat:imagePaste',
  'chat:killAgents',
  'chat:clearInput',
  'app:toggleTranscript',
  'app:toggleTodos',
  'app:redraw',
  'app:exit',
  'app:interrupt',
  'history:search',
  'task:background',
  'message:rewind',
  'voice:pushToTalk',
] as const;

/** What a key can be bound to. */
export type KeyAction = (typeof ACTIONS)[number];

/** True for the name of an action a key can be bound to. */
const isAction = (name: unknown): name is KeyAction => (ACTIONS as readonly unknown[]).includes(name);

/** The usual bindings. Their keys are written the normal way (see `keyName`), as `defaultBindings` takes them as they are. */
export const DEFAULT_BINDINGS: Array<{ context: (typeof CONTEXTS)[number]; bindings: Record<string, KeyAction> }> = [
  {
    context: 'Global',
    bindings: {
      'ctrl+c': 'app:interrupt',
      'ctrl+d': 'app:exit',
      'ctrl+l': 'app:redraw',
      'ctrl+o': 'app:toggleTranscript',
      'ctrl+t': 'app:toggleTodos',
      'ctrl+r': 'history:search',
      'escape escape': 'message:rewind',
    },
  },
  {
    context: 'Chat',
    bindings: {
      'ctrl+g': 'chat:externalEditor',
      'ctrl+x ctrl+e': 'chat:externalEditor',
      'ctrl+s': 'chat:stash',
      'ctrl+j': 'chat:newline',
      'shift+enter': 'chat:newline',
      'alt+enter': 'chat:newline',
      'alt+p': 'chat:modelPicker',
      'alt+t': 'chat:thinkingToggle',
      'shift+tab': 'chat:cycleMode',
      'ctrl+v': 'chat:imagePaste',
      'alt+v': 'chat:imagePaste',
      'ctrl+x ctrl+k': 'chat:killAgents',
      'escape escape': 'chat:clearInput',
      // Only with speech input on (/voice), and only on an empty line; otherwise Space types a space.
      space: 'voice:pushToTalk',
    },
  },
  {
    context: 'Task',
    bindings: {
      'ctrl+b': 'task:background',
    },
  },
];

/** Keys that always do the same: without them a session could not be stopped or left. */
const FIXED_KEYS: Record<string, string> = { 'ctrl+c': 'app:interrupt', 'ctrl+d': 'app:exit' };

/** Key combinations for which a terminal sends the same code as for another key. */
const SAME_CODE: Record<string, string> = { 'ctrl+m': 'Enter', 'ctrl+i': 'Tab', 'ctrl+[': 'Esc', 'ctrl+h': 'Backspace' };

const MODIFIERS: Record<string, 'ctrl' | 'alt' | 'shift'> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  opt: 'alt',
  option: 'alt',
  meta: 'alt',
  shift: 'shift',
};

const KEY_ALIASES: Record<string, string> = {
  esc: 'escape',
  return: 'enter',
  del: 'delete',
  ins: 'insert',
  pgup: 'pageup',
  pgdn: 'pagedown',
  pgdown: 'pagedown',
  spacebar: 'space',
  plus: '+',
};

const NAMED_KEYS = new Set([
  'enter', 'escape', 'tab', 'space', 'backspace', 'delete', 'insert', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);

const plain = (key: string): KeyStroke => ({ key, ctrl: false, alt: false, shift: false });

/** The normalized way to write a key press: "ctrl+alt+shift+key", with only the modifiers held. */
export function keyName(stroke: KeyStroke): string {
  return `${stroke.ctrl ? 'ctrl+' : ''}${stroke.alt ? 'alt+' : ''}${stroke.shift ? 'shift+' : ''}${stroke.key}`;
}

/** Keys as a person reads them: "ctrl+x ctrl+e" becomes "Ctrl+X Ctrl+E". */
export function keyLabel(keys: string): string {
  const capital = (part: string) => part.charAt(0).toUpperCase() + part.slice(1);
  return keys.split(' ').map((key) => key.split('+').map(capital).join('+')).join(' ');
}

/**
 * Reads keys as a keybindings file writes them: "ctrl+g", "shift+enter", or several in a row
 * as in "ctrl+x ctrl+e". Undefined when a part is not a key (an unknown name, a modifier
 * a terminal does not report such as "cmd", or nothing at all).
 */
export function parseKey(text: string): KeyStroke[] | undefined {
  const strokes: KeyStroke[] = [];
  for (const part of text.trim().toLowerCase().split(/\s+/)) {
    if (!part) return undefined;
    // "ctrl++" binds the plus key: the last "+" is the key, not a separator.
    const pieces = part === '+' ? ['+'] : part.endsWith('++') ? [...part.slice(0, -2).split('+'), '+'] : part.split('+');
    const name = pieces.pop()!;
    const key = KEY_ALIASES[name] ?? name;
    if (!NAMED_KEYS.has(key) && [...key].length !== 1) return undefined;
    const stroke = plain(key);
    for (const piece of pieces) {
      const modifier = MODIFIERS[piece];
      if (!modifier) return undefined;
      stroke[modifier] = true;
    }
    strokes.push(stroke);
  }
  return strokes;
}

const CSI_LETTERS: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', P: 'f1', Q: 'f2', R: 'f3', S: 'f4', Z: 'tab' };
const CSI_NUMBERS: Record<number, string> = {
  1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end',
  11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4', 15: 'f5', 17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12',
};
/** Keys by the number "CSI u" gives them. Those from 57399 on are the keys of the number pad, which kitty numbers on its own. */
const CODE_NAMES: Record<number, string> = {
  13: 'enter', 9: 'tab', 27: 'escape', 127: 'backspace', 8: 'backspace', 32: 'space',
  57399: '0', 57400: '1', 57401: '2', 57402: '3', 57403: '4', 57404: '5', 57405: '6', 57406: '7', 57407: '8', 57408: '9',
  57409: '.', 57410: '/', 57411: '*', 57412: '-', 57413: '+', 57414: 'enter', 57415: '=',
  57417: 'left', 57418: 'right', 57419: 'up', 57420: 'down', 57421: 'pageup', 57422: 'pagedown', 57423: 'home', 57424: 'end', 57425: 'insert', 57426: 'delete',
};

/** The key a character stands for: a capital letter is the letter with Shift. */
function strokeOfCodePoint(codePoint: number): KeyStroke | undefined {
  const named = CODE_NAMES[codePoint];
  if (named) return plain(named);
  // Not a character: a control code, or one of the numbers kitty gives keys of their own.
  if (!Number.isInteger(codePoint) || codePoint < 32 || codePoint > 0x10ffff || (codePoint >= 0xe000 && codePoint <= 0xf8ff)) return undefined;
  const char = String.fromCodePoint(codePoint);
  const lower = char.toLowerCase();
  return { ...plain(lower), shift: lower !== char && lower.toUpperCase() === char };
}

/** Adds the modifiers a terminal reports as a number: one more than 1 for Shift, 2 for Alt, 4 for Ctrl. */
function withModifiers(stroke: KeyStroke | undefined, parameter: string | undefined): KeyStroke | undefined {
  if (!stroke) return undefined;
  const bits = Math.max(0, parseInt(parameter ?? '1', 10) - 1) || 0;
  return { key: stroke.key, shift: stroke.shift || Boolean(bits & 1), alt: stroke.alt || Boolean(bits & 2) || Boolean(bits & 32), ctrl: stroke.ctrl || Boolean(bits & 4) };
}

/**
 * Tells which key a terminal means by what it sent: a control character, a character, or an
 * escape sequence (arrows and function keys, "CSI u" as kitty and others send it, and xterm's
 * "modifyOtherKeys"). Undefined for anything else, such as several characters of text.
 */
export function decodeKey(sequence: string): KeyStroke | undefined {
  if (sequence === '\x1b') return plain('escape');
  if (sequence.startsWith('\x1b')) {
    const rest = sequence.slice(1);
    const csi = /^\[([0-9;:]*)([A-Za-z~])$/.exec(rest);
    if (csi) {
      // A parameter may carry more after a colon (kitty: the shifted key, the kind of event); the first part is enough.
      const parameters = csi[1]!.split(';').map((parameter) => parameter.split(':')[0]!);
      const final = csi[2]!;
      if (final === 'u') return withModifiers(strokeOfCodePoint(Number(parameters[0])), parameters[1]);
      if (final === '~' && parameters[0] === '27') return withModifiers(strokeOfCodePoint(Number(parameters[2])), parameters[1]);
      const name = final === '~' ? CSI_NUMBERS[Number(parameters[0])] : CSI_LETTERS[final];
      // A key that ends in a letter has no first parameter but 1. With another one it is a report, e.g. of where the cursor is.
      if (!name || (final !== '~' && parameters[0] !== '' && parameters[0] !== '1')) return undefined;
      return withModifiers({ ...plain(name), shift: final === 'Z' }, parameters[1]);
    }
    const ss3 = /^O([A-DFHP-S])$/.exec(rest);
    if (ss3) return plain(CSI_LETTERS[ss3[1]!]!);
    // Alt+Enter arrives as Esc with a carriage return or, from some terminals, with a line feed.
    if (rest === '\n') return { ...plain('enter'), alt: true };
    // Alt with a key arrives as Esc followed by what the key sends alone.
    const inner = rest.startsWith('\x1b[') || rest.startsWith('\x1bO') || [...rest].length === 1 ? decodeKey(rest) : undefined;
    return inner ? { ...inner, alt: true } : undefined;
  }
  if ([...sequence].length !== 1) return undefined;
  const codePoint = sequence.codePointAt(0)!;
  if (sequence === '\r') return plain('enter');
  if (sequence === '\t') return plain('tab');
  if (sequence === '\x7f' || sequence === '\b') return plain('backspace');
  if (codePoint === 0) return { ...plain('space'), ctrl: true };
  if (codePoint <= 26) return { ...plain(String.fromCharCode(codePoint + 96)), ctrl: true };
  if (codePoint < 32) return { ...plain('\\]^_'[codePoint - 28]!), ctrl: true };
  return strokeOfCodePoint(codePoint);
}

/** True for the newer ways to report a key with its modifiers: "CSI u" and xterm's "modifyOtherKeys". */
const isReported = (sequence: string) => /^\x1b\[[0-9;:]*u$|^\x1b\[27;[0-9;:]*~$/.test(sequence);

const CLASSIC_LETTERS: Record<string, string> = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F', f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };
const CLASSIC_NUMBERS: Record<string, number> = { insert: 2, delete: 3, pageup: 5, pagedown: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };
/** The characters that give a control character with Ctrl, besides the letters: Ctrl+[ is Esc, and so on. */
const CONTROL_PUNCTUATION = '[\\]^_';

/**
 * What a key sends in a terminal that reports keys the classic way. That way cannot carry every
 * modifier (Shift+Enter is Enter, Ctrl+Shift+P is Ctrl+P): what it cannot carry is left out.
 * Undefined for a key that has no classic sequence at all, e.g. Ctrl+1.
 */
function classicOf(stroke: KeyStroke): string | undefined {
  const alt = stroke.alt ? '\x1b' : '';
  const modifiers = 1 + (stroke.shift ? 1 : 0) + (stroke.alt ? 2 : 0) + (stroke.ctrl ? 4 : 0);
  if (stroke.key === 'enter') return `${alt}\r`;
  if (stroke.key === 'tab') return stroke.shift ? '\x1b[Z' : '\t';
  if (stroke.key === 'escape') return '\x1b';
  if (stroke.key === 'backspace') return `${alt}\x7f`;
  if (stroke.key === 'space') return stroke.ctrl ? '\x00' : `${alt} `;
  const letter = CLASSIC_LETTERS[stroke.key];
  if (letter) return modifiers === 1 ? `\x1b[${letter}` : `\x1b[1;${modifiers}${letter}`;
  const number = CLASSIC_NUMBERS[stroke.key];
  if (number) return modifiers === 1 ? `\x1b[${number}~` : `\x1b[${number};${modifiers}~`;
  // What is left is a key of one character: every key with a name was written above.
  if (!stroke.ctrl) return `${alt}${stroke.shift ? stroke.key.toUpperCase() : stroke.key}`;
  if (/^[a-z]$/.test(stroke.key)) return `${alt}${String.fromCharCode(stroke.key.charCodeAt(0) - 96)}`;
  const punctuation = CONTROL_PUNCTUATION.indexOf(stroke.key);
  return punctuation < 0 ? undefined : `${alt}${String.fromCharCode(27 + punctuation)}`;
}

/**
 * The classic sequence for a key that was reported the newer way, where the classic one means the
 * very same key: Ctrl+C reported as "CSI 99;5u" becomes the control character. Everything after
 * this then sees one way of writing a key. A key the classic way cannot tell apart, such as
 * Shift+Enter, stays as it was reported.
 */
export function classicSequence(sequence: string): string {
  if (!isReported(sequence)) return sequence;
  const stroke = decodeKey(sequence);
  const classic = stroke && classicOf(stroke);
  const again = classic === undefined ? undefined : decodeKey(classic);
  return stroke && classic !== undefined && again && keyName(again) === keyName(stroke) ? classic : sequence;
}

/**
 * What to hand the line editor for a key nothing is bound to. The editor knows the classic
 * sequences but not the newer ways to report a key with its modifiers; those are translated to
 * what the key sends in a plain terminal. Undefined when there is nothing the editor could do with it.
 */
export function editorSequence(sequence: string): string | undefined {
  if (!sequence.startsWith('\x1b[')) return sequence;
  const stroke = decodeKey(sequence);
  if (!stroke) return undefined; // a report of the terminal, or a key the editor would print as rubbish
  return isReported(sequence) ? classicOf(stroke) : sequence;
}

/** The defaults as a list, the bindings of the context that is tried first in front. Their keys are written the normal way already. */
function defaultBindings(): KeyBinding[] {
  return CONTEXTS.flatMap((context) =>
    DEFAULT_BINDINGS.filter((block) => block.context === context).flatMap((block) =>
      Object.entries(block.bindings).map(([keys, action]) => ({ context, keys, action })),
    ),
  );
}

/** What is wrong with a binding of the user's file (`strokes` are its keys as read); empty when it can be used. */
function bindingProblem(written: string, strokes: KeyStroke[] | undefined, action: unknown): string {
  const first = strokes?.[0];
  if (!strokes || !first) return `"${written}" is not a key. Write it like "ctrl+g", "shift+enter" or "ctrl+x ctrl+e"`;
  const names = strokes.map(keyName);
  if (names.some((name) => name in FIXED_KEYS)) return `"${written}": Ctrl+C and Ctrl+D cannot be changed`;
  const same = names.find((name) => name in SAME_CODE);
  if (same) return `"${written}": a terminal sends the same for ${same} as for ${SAME_CODE[same]}; bind that key instead`;
  if (!first.ctrl && !first.alt && !NAMED_KEYS.has(first.key)) return `"${written}" would take a character away from typing; start with Ctrl or Alt`;
  if (action !== null && !isAction(action)) return `"${written}": there is no action ${JSON.stringify(action)}`;
  return '';
}

/**
 * Applies the blocks of a user's file to the defaults. A binding replaces the default for the same
 * key in the same context, `null` takes it away. What cannot be used is left out and reported.
 */
export function resolveBindings(user: unknown = []): { bindings: KeyBinding[]; problems: string[] } {
  let bindings = defaultBindings();
  const problems: string[] = [];
  if (!Array.isArray(user)) return { bindings, problems: ['"bindings" must be a list of blocks, each with a "context" and its "bindings"'] };

  for (const block of user) {
    const field = (name: string): unknown => (typeof block === 'object' && block !== null ? Reflect.get(block, name) : undefined);
    const context = field('context');
    const entries = field('bindings');
    if (typeof context !== 'string' || typeof entries !== 'object' || entries === null || Array.isArray(entries)) {
      problems.push('a block needs a "context" and an object of "bindings"');
      continue;
    }
    if (!(CONTEXTS as readonly string[]).includes(context)) {
      problems.push(`the context "${context}" is not known here (there are ${CONTEXTS.join(', ')}); its bindings are left out`);
      continue;
    }
    for (const [written, action] of Object.entries(entries)) {
      const strokes = parseKey(written);
      const problem = bindingProblem(written, strokes, action);
      if (problem || !strokes) {
        problems.push(problem);
        continue;
      }
      const keys = strokes.map(keyName).join(' ');
      bindings = bindings.filter((binding) => binding.context !== context || binding.keys !== keys);
      if (isAction(action)) bindings.push({ context, keys, action });
    }
  }
  // Bindings of the user came last; put them where their context stands.
  bindings = CONTEXTS.flatMap((context) => bindings.filter((binding) => binding.context === context));
  return { bindings, problems };
}

/**
 * Reads a keybindings file: `{ "bindings": [ { "context": "Chat", "bindings": { "ctrl+e": "chat:externalEditor" } } ] }`.
 * Without the file the defaults apply. Problems never stop the rest from being used.
 */
export function loadKeybindings(file: string): { bindings: KeyBinding[]; problems: string[] } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return resolveBindings();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    return { bindings: resolveBindings().bindings, problems: [`${file} cannot be read as JSON (${errorMessage(err)}); the usual keys apply`] };
  }
  const blocks = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { bindings?: unknown }).bindings : undefined;
  if (blocks === undefined) return { bindings: resolveBindings().bindings, problems: [`${file} needs a list named "bindings"; the usual keys apply`] };
  return resolveBindings(blocks);
}

/** The text of a keybindings file that holds the defaults, as a start for one's own. */
export function keybindingsTemplate(): string {
  return `${JSON.stringify({ bindings: DEFAULT_BINDINGS }, null, 2)}\n`;
}

/** Two presses of the same key count as a pair when the second follows this soon. */
export const DOUBLE_PRESS_MS = 500;
/** How long the first key of a combination such as Ctrl+X Ctrl+E waits for the next one. */
export const CHORD_MS = 2000;

export interface KeyMatch {
  /** What the keys pressed so far are bound to, the binding to try first in front. */
  actions: KeyAction[];
  /** The keys so far begin a longer combination: the next key may complete it. */
  pending: boolean;
}

/** Follows the keys as they are pressed and says what they are bound to. */
export class KeyMatcher {
  /** The keys of a combination that has begun. */
  private begun: string[] = [];
  private begunAt = 0;

  constructor(private bindings: KeyBinding[]) {}

  /** The actions bound to exactly these keys ("ctrl+o"), whatever was pressed before. */
  actionsOf(keys: string): KeyAction[] {
    return this.bindings.filter((binding) => binding.keys === keys).map((binding) => binding.action);
  }

  /** The keys an action is bound to, e.g. to name them in a hint. */
  keysOf(action: KeyAction): string[] {
    return this.bindings.filter((binding) => binding.action === action).map((binding) => binding.keys);
  }

  /** Forgets a combination that has begun. */
  reset(): void {
    this.begun = [];
  }

  /** Takes the next key press. `now` is the time in milliseconds, given by tests. */
  press(stroke: KeyStroke, now = Date.now()): KeyMatch {
    const name = keyName(stroke);
    const limit = this.begun.every((key) => key === name) ? DOUBLE_PRESS_MS : CHORD_MS;
    if (this.begun.length && now - this.begunAt > limit) this.begun = [];
    let match = this.look([...this.begun, name]);
    // The key does not continue what was begun: it counts on its own.
    if (this.begun.length && !match.actions.length && !match.pending) match = this.look([name]);
    else if (this.begun.length) return this.remember(match, [...this.begun, name], now);
    return this.remember(match, [name], now);
  }

  private remember(match: KeyMatch, keys: string[], now: number): KeyMatch {
    this.begun = match.pending ? keys : [];
    this.begunAt = now;
    return match;
  }

  private look(keys: string[]): KeyMatch {
    const written = keys.join(' ');
    return { actions: this.actionsOf(written), pending: this.bindings.some((binding) => binding.keys.startsWith(`${written} `)) };
  }
}
