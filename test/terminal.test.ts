import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ESCAPE_GAP_MS, fitsLine, HistorySearch, holds, KeySplitter, PASTE_GAP_MS, PasteFilter, splitKeys } from '../src/input.js';
import {
  ACTIONS,
  CHORD_MS,
  classicSequence,
  decodeKey,
  DEFAULT_BINDINGS,
  DOUBLE_PRESS_MS,
  editorSequence,
  keybindingsTemplate,
  keyLabel,
  KeyMatcher,
  keyName,
  loadKeybindings,
  parseKey,
  resolveBindings,
  type KeyStroke,
} from '../src/keybindings.js';
import { DETAIL_LINES, PagerView, Transcript, TRANSCRIPT_LINES } from '../src/pager.js';
import { appendToJsonList, detectTerminal, stripJsonComments, terminalSetup } from '../src/terminal-setup.js';
import { cutStyled, markStyled, truncate, width, wrapStyled } from '../src/text.js';
import {
  addThemes,
  backgroundOf,
  colorCode,
  colorOf,
  contrastOf,
  currentTheme,
  detectBackground,
  nearest256,
  PALETTE,
  parseColor,
  rgbOf,
  setTheme,
  syntaxCode,
  theme,
  themeNames,
  type ColorRole,
} from '../src/theme.js';
import { attentionSequence, editorCommand, notificationSequence, Terminal } from '../src/ui.js';

const scratch = (name: string) => mkdtempSync(join(tmpdir(), `brain-terminal-${name}-`));
const stroke = (key: string, modifiers: Partial<KeyStroke> = {}): KeyStroke => ({ key, ctrl: false, alt: false, shift: false, ...modifiers });
const RED = '\x1b[31m';
const OFF = '\x1b[0m';

describe('text with escape codes', () => {
  it('cuts plain text exactly like truncate', () => {
    for (const text of ['short', 'a text that is longer than the room it has', '日本語のテキストです', '']) {
      for (const max of [5, 12, 80]) expect(cutStyled(text, max)).toBe(truncate(text, max));
    }
  });

  it('cuts styled text by what is visible, keeps the codes and ends the colours', () => {
    const text = `${RED}red and long${OFF} plain`;
    expect(cutStyled(text, 80)).toBe(text);
    const cut = cutStyled(text, 8);
    expect(stripVTControlCharacters(cut)).toBe('red and…');
    expect(cut.startsWith(RED)).toBe(true);
    expect(cut.endsWith(OFF)).toBe(true);
    expect(width(cut)).toBe(8);
  });

  it('wraps where a row is full and carries the colour into the next row', () => {
    expect(wrapStyled('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
    expect(wrapStyled('', 10)).toEqual(['']);
    expect(wrapStyled('fits', 10)).toEqual(['fits']);
    const rows = wrapStyled(`${RED}abcdef${OFF}gh`, 4);
    expect(rows).toEqual([`${RED}abcd${OFF}`, `${RED}ef${OFF}gh`]);
    expect(rows.map((row) => stripVTControlCharacters(row)).join('')).toBe('abcdefgh');
  });

  it('counts wide characters as two columns and tabs as two spaces when wrapping', () => {
    expect(wrapStyled('日本語', 4)).toEqual(['日本', '語']);
    expect(wrapStyled('a\tb', 10)).toEqual(['a  b']);
    for (const row of wrapStyled('日本語のテキスト', 5)) expect(width(row)).toBeLessThanOrEqual(5);
  });

  it('marks ranges of the visible text, also across colour codes', () => {
    expect(markStyled('hello world', [])).toBe('hello world');
    expect(markStyled('hello world', [[6, 11]])).toBe('hello \x1b[7mworld\x1b[27m');
    expect(markStyled('hello world', [[0, 2], [4, 5]])).toBe('\x1b[7mhe\x1b[27mll\x1b[7mo\x1b[27m world');
    const marked = markStyled(`he${RED}llo${OFF} world`, [[1, 4]]);
    expect(stripVTControlCharacters(marked)).toBe('hello world');
    // The colour code inside the marked part is followed by the mark again, because a reset would end it.
    expect(marked).toBe(`h\x1b[7me${RED}\x1b[7mll\x1b[27mo${OFF} world`);
  });
});

describe('keys as a keybindings file writes them', () => {
  it('reads modifiers, names and aliases', () => {
    expect(parseKey('ctrl+g')).toEqual([stroke('g', { ctrl: true })]);
    expect(parseKey('Ctrl+Shift+P')).toEqual([stroke('p', { ctrl: true, shift: true })]);
    expect(parseKey('shift+enter')).toEqual([stroke('enter', { shift: true })]);
    expect(parseKey('meta+p')).toEqual([stroke('p', { alt: true })]);
    expect(parseKey('opt+t')).toEqual(parseKey('alt+t'));
    expect(parseKey('esc')).toEqual([stroke('escape')]);
    expect(parseKey('return')).toEqual([stroke('enter')]);
    expect(parseKey('pgdn')).toEqual([stroke('pagedown')]);
    expect(parseKey('f5')).toEqual([stroke('f5')]);
    expect(parseKey('ctrl++')).toEqual([stroke('+', { ctrl: true })]);
    expect(parseKey('ctrl+_')).toEqual([stroke('_', { ctrl: true })]);
  });

  it('reads several keys in a row', () => {
    expect(parseKey('ctrl+x ctrl+e')).toEqual([stroke('x', { ctrl: true }), stroke('e', { ctrl: true })]);
    expect(parseKey('  escape   escape ')).toEqual([stroke('escape'), stroke('escape')]);
  });

  it('refuses what is not a key', () => {
    for (const text of ['', '   ', 'ctrl+', 'ctrl+nothing', 'cmd+p', 'super+p', 'hyper+x', 'ctrl+alt', 'enterr']) expect(parseKey(text), text).toBeUndefined();
  });

  it('writes a key press in one normal form', () => {
    expect(keyName(stroke('x', { shift: true, ctrl: true, alt: true }))).toBe('ctrl+alt+shift+x');
    expect(parseKey('shift+alt+ctrl+x')!.map(keyName)).toEqual(['ctrl+alt+shift+x']);
    expect(keyName(stroke('enter'))).toBe('enter');
  });

  it('writes keys the way a hint names them', () => {
    expect(keyLabel('ctrl+s')).toBe('Ctrl+S');
    expect(keyLabel('ctrl+x ctrl+e')).toBe('Ctrl+X Ctrl+E');
    expect(keyLabel('shift+enter')).toBe('Shift+Enter');
    expect(keyLabel('f5')).toBe('F5');
  });
});

describe('keys as a terminal sends them', () => {
  const name = (sequence: string) => {
    const key = decodeKey(sequence);
    return key ? keyName(key) : undefined;
  };

  it('knows control characters', () => {
    expect(name('\x01')).toBe('ctrl+a');
    expect(name('\x12')).toBe('ctrl+r');
    expect(name('\x1a')).toBe('ctrl+z');
    expect(name('\r')).toBe('enter');
    expect(name('\n')).toBe('ctrl+j');
    expect(name('\t')).toBe('tab');
    expect(name('\x7f')).toBe('backspace');
    expect(name('\b')).toBe('backspace');
    expect(name('\x1b')).toBe('escape');
    expect(name('\x00')).toBe('ctrl+space');
    expect(name('\x1f')).toBe('ctrl+_');
    expect(name('\x1c')).toBe('ctrl+\\');
  });

  it('knows characters, with Shift for capitals', () => {
    expect(name('a')).toBe('a');
    expect(name('A')).toBe('shift+a');
    expect(name('?')).toBe('?');
    expect(name(' ')).toBe('space');
    expect(name('ä')).toBe('ä');
    expect(name('😀')).toBe('😀');
    expect(name('ab')).toBeUndefined();
  });

  it('knows arrows, editing keys and function keys', () => {
    expect(name('\x1b[A')).toBe('up');
    expect(name('\x1b[B')).toBe('down');
    expect(name('\x1b[C')).toBe('right');
    expect(name('\x1b[D')).toBe('left');
    expect(name('\x1bOA')).toBe('up');
    expect(name('\x1b[H')).toBe('home');
    expect(name('\x1b[F')).toBe('end');
    expect(name('\x1b[1~')).toBe('home');
    expect(name('\x1b[3~')).toBe('delete');
    expect(name('\x1b[5~')).toBe('pageup');
    expect(name('\x1b[6~')).toBe('pagedown');
    expect(name('\x1bOP')).toBe('f1');
    expect(name('\x1b[15~')).toBe('f5');
    expect(name('\x1b[24~')).toBe('f12');
    expect(name('\x1b[Z')).toBe('shift+tab');
    expect(name('\x1b[1;5A')).toBe('ctrl+up');
    expect(name('\x1b[1;3D')).toBe('alt+left');
    expect(name('\x1b[3;2~')).toBe('shift+delete');
  });

  it('knows every way Shift+Enter and Alt+Enter arrive', () => {
    expect(name('\x1b[13;2u')).toBe('shift+enter');
    expect(name('\x1b[27;2;13~')).toBe('shift+enter');
    expect(name('\x1b\r')).toBe('alt+enter');
    expect(name('\x1b\n')).toBe('alt+enter');
    expect(name('\x1b[13;3u')).toBe('alt+enter');
    expect(name('\x1b[13;5u')).toBe('ctrl+enter');
  });

  it('knows keys reported with their modifiers', () => {
    expect(name('\x1b[97;5u')).toBe('ctrl+a');
    expect(name('\x1b[97;6u')).toBe('ctrl+shift+a');
    expect(name('\x1b[65;1u')).toBe('shift+a');
    expect(name('\x1b[27u')).toBe('escape');
    expect(name('\x1b[9;2u')).toBe('shift+tab');
    expect(name('\x1b[127;3u')).toBe('alt+backspace');
    expect(name('\x1b[27;5;13~')).toBe('ctrl+enter');
    expect(name('\x1b[27;6;80~')).toBe('ctrl+shift+p');
    expect(name('\x1b[97:65;2:1u')).toBe('shift+a'); // kitty adds the shifted key and the kind of event
  });

  it('knows Alt with a key', () => {
    expect(name('\x1bp')).toBe('alt+p');
    expect(name('\x1bP')).toBe('alt+shift+p');
    expect(name('\x1b\x7f')).toBe('alt+backspace');
    expect(name('\x1b\x10')).toBe('ctrl+alt+p');
    expect(name('\x1b\x1b[A')).toBe('alt+up');
  });

  it('gives up on what is no key', () => {
    for (const sequence of ['\x1b[I', '\x1b[?1;2c', '\x1b[12;40R', '\x1b[99~', '\x1b[27~', '\x1b[57358u', '\x1bab', 'hello']) expect(name(sequence), JSON.stringify(sequence)).toBeUndefined();
  });

  it('hands the line editor only what it understands', () => {
    expect(editorSequence('a')).toBe('a');
    expect(editorSequence('hello')).toBe('hello');
    expect(editorSequence('\x01')).toBe('\x01');
    expect(editorSequence('\x1b[A')).toBe('\x1b[A');
    expect(editorSequence('\x1b[1;5C')).toBe('\x1b[1;5C');
    expect(editorSequence('\x1bb')).toBe('\x1bb');
    expect(editorSequence('\x1bOA')).toBe('\x1bOA');
    // Newer ways to report a key become what the key sends in a plain terminal.
    expect(editorSequence('\x1b[13;2u')).toBe('\r');
    expect(editorSequence('\x1b[27;2;13~')).toBe('\r');
    expect(editorSequence('\x1b[97;5u')).toBe('\x01');
    expect(editorSequence('\x1b[97u')).toBe('a');
    expect(editorSequence('\x1b[65;2u')).toBe('A');
    expect(editorSequence('\x1b[98;3u')).toBe('\x1bb');
    expect(editorSequence('\x1b[9;2u')).toBe('\x1b[Z');
    expect(editorSequence('\x1b[127u')).toBe('\x7f');
    expect(editorSequence('\x1b[91;5u')).toBe('\x1b'); // Ctrl+[
    expect(editorSequence('\x1b[57414u')).toBe('\r'); // Enter on the number pad
    expect(editorSequence('\x1b[57419;5u')).toBe('\x1b[1;5A'); // Ctrl with the up arrow of the number pad
    expect(editorSequence('\x1b[57426u')).toBe('\x1b[3~');
    // Reports of the terminal and unknown keys are left out, or the editor would type them.
    expect(editorSequence('\x1b[I')).toBeUndefined();
    expect(editorSequence('\x1b[12;40R')).toBeUndefined();
    expect(editorSequence('\x1b[?1u')).toBeUndefined();
    expect(editorSequence('\x1b[57358u')).toBeUndefined();
    expect(editorSequence('\x1b[49;5u')).toBeUndefined();
  });

  it('writes a key the classic way where that says the same, and only there', () => {
    // What a terminal sends that reports every key with its modifiers, and what the same key sends the classic way.
    const same: Array<[reported: string, classic: string]> = [
      ['\x1b[99;5u', '\x03'],
      ['\x1b[100;5u', '\x04'],
      ['\x1b[106;5u', '\n'],
      ['\x1b[114;5u', '\x12'],
      ['\x1b[122;5u', '\x1a'],
      ['\x1b[27u', '\x1b'],
      ['\x1b[112;3u', '\x1bp'],
      ['\x1b[13;3u', '\x1b\r'],
      ['\x1b[127;3u', '\x1b\x7f'],
      ['\x1b[9;2u', '\x1b[Z'],
      ['\x1b[32;5u', '\x00'],
      ['\x1b[97u', 'a'],
      ['\x1b[65;2u', 'A'],
      ['\x1b[57414u', '\r'],
      ['\x1b[27;5;99~', '\x03'],
      ['\x1b[27;3;112~', '\x1bp'],
    ];
    for (const [reported, classic] of same) {
      expect(classicSequence(reported), JSON.stringify(reported)).toBe(classic);
      expect(keyName(decodeKey(classicSequence(reported))!)).toBe(keyName(decodeKey(reported)!));
    }
    // Keys the classic way cannot tell from another key stay as they were reported, so they can be bound.
    for (const kept of ['\x1b[13;2u', '\x1b[27;2;13~', '\x1b[13;5u', '\x1b[112;6u', '\x1b[9;5u', '\x1b[109;5u', '\x1b[105;5u', '\x1b[49;5u']) expect(classicSequence(kept), JSON.stringify(kept)).toBe(kept);
    // Everything else is passed through untouched.
    for (const other of ['a', 'hello', '\x03', '\x1b', '\x1b[A', '\x1b[1;5C', '\x1bp', '\x1b[?1u', '\x1b[57358u']) expect(classicSequence(other)).toBe(other);
  });
});

describe('the table of key bindings', () => {
  const bound = (bindings: Array<{ keys: string; action: string }>, keys: string) => bindings.filter((binding) => binding.keys === keys).map((binding) => binding.action);

  it('has a default for every action, written in a way that can be read', () => {
    const { bindings, problems } = resolveBindings();
    expect(problems).toEqual([]);
    expect(new Set(bindings.map((binding) => binding.action))).toEqual(new Set(ACTIONS));
    for (const block of DEFAULT_BINDINGS) for (const keys of Object.keys(block.bindings)) expect(parseKey(keys), keys).toBeDefined();
    expect(bound(bindings, 'ctrl+g')).toEqual(['chat:externalEditor']);
    expect(bound(bindings, 'ctrl+x ctrl+e')).toEqual(['chat:externalEditor']);
    expect(bound(bindings, 'ctrl+j')).toEqual(['chat:newline']);
    expect(bound(bindings, 'shift+enter')).toEqual(['chat:newline']);
    expect(bound(bindings, 'alt+enter')).toEqual(['chat:newline']);
    // Two contexts bind Esc Esc; the one of the chat is tried first.
    expect(bound(bindings, 'escape escape')).toEqual(['chat:clearInput', 'message:rewind']);
  });

  it('lets a file add, replace and take away bindings', () => {
    const { bindings, problems } = resolveBindings([
      { context: 'Chat', bindings: { 'ctrl+e': 'chat:externalEditor', 'ctrl+x ctrl+k': 'chat:killAgents', 'ctrl+s': null, 'Ctrl+G': 'chat:stash' } },
      { context: 'Global', bindings: { 'ctrl+t': null, f5: 'app:toggleTodos' } },
    ]);
    expect(problems).toEqual([]);
    expect(bound(bindings, 'ctrl+e')).toEqual(['chat:externalEditor']);
    expect(bound(bindings, 'ctrl+s')).toEqual([]);
    expect(bound(bindings, 'ctrl+g')).toEqual(['chat:stash']);
    expect(bound(bindings, 'ctrl+t')).toEqual([]);
    expect(bound(bindings, 'f5')).toEqual(['app:toggleTodos']);
    expect(bound(bindings, 'ctrl+x ctrl+e')).toEqual(['chat:externalEditor']); // untouched
  });

  it('takes a key away only in the context that names it', () => {
    const { bindings } = resolveBindings([{ context: 'Chat', bindings: { 'escape escape': null, 'ctrl+t': null } }]);
    expect(bound(bindings, 'escape escape')).toEqual(['message:rewind']);
    expect(bound(bindings, 'ctrl+t')).toEqual(['app:toggleTodos']); // bound in "Global"
  });

  it('never lets go of Ctrl+C and Ctrl+D', () => {
    const { bindings, problems } = resolveBindings([{ context: 'Global', bindings: { 'ctrl+c': null, 'ctrl+d': 'app:redraw', 'ctrl+x ctrl+c': 'app:redraw' } }]);
    expect(bound(bindings, 'ctrl+c')).toEqual(['app:interrupt']);
    expect(bound(bindings, 'ctrl+d')).toEqual(['app:exit']);
    expect(bound(bindings, 'ctrl+x ctrl+c')).toEqual([]);
    expect(problems).toHaveLength(3);
    for (const problem of problems) expect(problem).toMatch(/Ctrl\+C and Ctrl\+D cannot be changed/);
    // Another key may do the same as well.
    expect(bound(resolveBindings([{ context: 'Global', bindings: { 'ctrl+q': 'app:exit' } }]).bindings, 'ctrl+q')).toEqual(['app:exit']);
  });

  it('reports what it cannot use and keeps the rest', () => {
    const { bindings, problems } = resolveBindings([
      { context: 'Chat', bindings: { 'ctrl+y': 'chat:nothing', 'cmd+p': 'chat:modelPicker', a: 'chat:stash', 'ctrl+h': 'chat:stash', 'ctrl+m': 'chat:newline', 'alt+k': 'chat:killAgents', enter: 'chat:newline' } },
      { context: 'Autocomplete', bindings: { tab: 'autocomplete:accept' } },
      { bindings: {} },
      'nonsense',
    ]);
    expect(bound(bindings, 'alt+k')).toEqual(['chat:killAgents']);
    expect(bound(bindings, 'enter')).toEqual(['chat:newline']); // a named key may be bound without a modifier
    expect(bound(bindings, 'a')).toEqual([]);
    expect(problems.join('\n')).toMatch(/"ctrl\+y": there is no action "chat:nothing"/);
    expect(problems.join('\n')).toMatch(/"cmd\+p" is not a key/);
    expect(problems.join('\n')).toMatch(/"a" would take a character away from typing/);
    expect(problems.join('\n')).toMatch(/"ctrl\+h": a terminal sends the same for ctrl\+h as for Backspace/);
    expect(problems.join('\n')).toMatch(/"ctrl\+m": a terminal sends the same for ctrl\+m as for Enter/);
    expect(problems.join('\n')).toMatch(/the context "Autocomplete" is not known here/);
    expect(problems.filter((problem) => /a block needs a "context"/.test(problem))).toHaveLength(2);
    expect(resolveBindings({ not: 'a list' }).problems).toHaveLength(1);
  });

  it('reads the file, and falls back to the defaults when it cannot', () => {
    const dir = scratch('keys');
    const file = join(dir, 'keybindings.json');
    const defaults = resolveBindings().bindings;
    expect(loadKeybindings(file)).toEqual({ bindings: defaults, problems: [] });

    writeFileSync(file, '\uFEFF{ "$schema": "x", "bindings": [ { "context": "Chat", "bindings": { "ctrl+e": "chat:externalEditor", "ctrl+s": null } } ] }');
    const loaded = loadKeybindings(file);
    expect(loaded.problems).toEqual([]);
    expect(bound(loaded.bindings, 'ctrl+e')).toEqual(['chat:externalEditor']);
    expect(bound(loaded.bindings, 'ctrl+s')).toEqual([]);

    writeFileSync(file, '{ not json');
    expect(loadKeybindings(file).bindings).toEqual(defaults);
    expect(loadKeybindings(file).problems[0]).toMatch(/cannot be read as JSON/);
    writeFileSync(file, '{ "keys": [] }');
    expect(loadKeybindings(file).problems[0]).toMatch(/needs a list named "bindings"/);
    writeFileSync(file, '[]');
    expect(loadKeybindings(file).problems[0]).toMatch(/needs a list named "bindings"/);
  });

  it('offers the defaults as a file to start from', () => {
    const template = keybindingsTemplate();
    expect(JSON.parse(template)).toEqual({ bindings: DEFAULT_BINDINGS });
    const dir = scratch('template');
    writeFileSync(join(dir, 'keybindings.json'), template);
    // The fixed keys are part of the defaults; a file that repeats them is told so and changes nothing.
    const loaded = loadKeybindings(join(dir, 'keybindings.json'));
    expect(loaded.bindings).toEqual(resolveBindings().bindings);
    expect(loaded.problems).toHaveLength(2);
  });
});

describe('KeyMatcher', () => {
  const matcher = () => new KeyMatcher(resolveBindings().bindings);
  const ctrl = (key: string) => stroke(key, { ctrl: true });

  it('finds what a single key is bound to', () => {
    const keys = matcher();
    expect(keys.press(ctrl('g'))).toEqual({ actions: ['chat:externalEditor'], pending: false });
    expect(keys.press(stroke('enter', { shift: true }))).toEqual({ actions: ['chat:newline'], pending: false });
    expect(keys.press(stroke('a'))).toEqual({ actions: [], pending: false });
    expect(keys.actionsOf('ctrl+o')).toEqual(['app:toggleTranscript']);
    expect(keys.keysOf('chat:newline')).toEqual(['ctrl+j', 'shift+enter', 'alt+enter']);
  });

  it('waits for the second key of a combination', () => {
    const keys = matcher();
    expect(keys.press(ctrl('x'), 1000)).toEqual({ actions: [], pending: true });
    expect(keys.press(ctrl('e'), 1500)).toEqual({ actions: ['chat:externalEditor'], pending: false });
    expect(keys.press(ctrl('x'), 2000).pending).toBe(true);
    expect(keys.press(ctrl('k'), 2100).actions).toEqual(['chat:killAgents']);
    // Afterwards the second key is itself again.
    expect(keys.press(ctrl('e'), 2200)).toEqual({ actions: [], pending: false });
  });

  it('lets a key that does not continue the combination count on its own', () => {
    const keys = matcher();
    keys.press(ctrl('x'), 0);
    expect(keys.press(ctrl('r'), 100)).toEqual({ actions: ['history:search'], pending: false });
    keys.press(ctrl('x'), 200);
    expect(keys.press(stroke('a'), 300)).toEqual({ actions: [], pending: false });
    expect(keys.press(ctrl('e'), 400).actions).toEqual([]);
  });

  it('forgets a combination that was begun too long ago, or that was reset', () => {
    const keys = matcher();
    keys.press(ctrl('x'), 0);
    expect(keys.press(ctrl('e'), CHORD_MS + 1).actions).toEqual([]);
    keys.press(ctrl('x'), 10_000);
    keys.reset();
    expect(keys.press(ctrl('e'), 10_001).actions).toEqual([]);
  });

  it('takes two Esc as a pair only when they follow each other quickly', () => {
    const keys = matcher();
    expect(keys.press(stroke('escape'), 0)).toEqual({ actions: [], pending: true });
    expect(keys.press(stroke('escape'), DOUBLE_PRESS_MS - 1)).toEqual({ actions: ['chat:clearInput', 'message:rewind'], pending: false });
    // A third one starts over.
    expect(keys.press(stroke('escape'), DOUBLE_PRESS_MS)).toEqual({ actions: [], pending: true });
    expect(keys.press(stroke('escape'), 2 * DOUBLE_PRESS_MS + 1)).toEqual({ actions: [], pending: true });
    expect(keys.press(stroke('escape'), 2 * DOUBLE_PRESS_MS + 100).actions).toEqual(['chat:clearInput', 'message:rewind']);
  });
});

describe('splitting keyboard input into keys', () => {
  it('keeps text together and gives every control character its own piece', () => {
    expect(splitKeys('hello')).toEqual({ keys: ['hello'], rest: '' });
    expect(splitKeys('ab\x12cd\r')).toEqual({ keys: ['ab', '\x12', 'cd', '\r'], rest: '' });
    expect(splitKeys('\x18\x05')).toEqual({ keys: ['\x18', '\x05'], rest: '' });
    expect(splitKeys('')).toEqual({ keys: [], rest: '' });
  });

  it('keeps escape sequences whole', () => {
    expect(splitKeys('\x1b[A\x1b[1;5C\x1b[13;2ux')).toEqual({ keys: ['\x1b[A', '\x1b[1;5C', '\x1b[13;2u', 'x'], rest: '' });
    expect(splitKeys('\x1b[27;2;13~')).toEqual({ keys: ['\x1b[27;2;13~'], rest: '' });
    expect(splitKeys('\x1bOA\x1bOP')).toEqual({ keys: ['\x1bOA', '\x1bOP'], rest: '' });
    expect(splitKeys('\x1bp\x1b\r\x1b\x7f')).toEqual({ keys: ['\x1bp', '\x1b\r', '\x1b\x7f'], rest: '' });
    expect(splitKeys('\x1b\x1b[A')).toEqual({ keys: ['\x1b\x1b[A'], rest: '' });
    expect(splitKeys('\x1b😀')).toEqual({ keys: ['\x1b😀'], rest: '' });
  });

  it('holds back the beginning of a sequence at the end', () => {
    expect(splitKeys('a\x1b')).toEqual({ keys: ['a'], rest: '\x1b' });
    expect(splitKeys('\x1b[')).toEqual({ keys: [], rest: '\x1b[' });
    expect(splitKeys('\x1b[1;')).toEqual({ keys: [], rest: '\x1b[1;' });
    expect(splitKeys('\x1bO')).toEqual({ keys: [], rest: '\x1bO' });
    expect(splitKeys('\x1b\x1b')).toEqual({ keys: ['\x1b'], rest: '\x1b' });
    expect(splitKeys('\x1b\x1b[')).toEqual({ keys: [], rest: '\x1b\x1b[' });
  });

  describe('KeySplitter', () => {
    let seen: string[];
    let splitter: KeySplitter;
    beforeEach(() => {
      vi.useFakeTimers();
      seen = [];
      splitter = new KeySplitter((key) => seen.push(key));
    });
    afterEach(() => vi.useRealTimers());

    it('passes a lone Esc on after a moment', () => {
      splitter.feed('\x1b');
      expect(seen).toEqual([]);
      vi.advanceTimersByTime(ESCAPE_GAP_MS + 1);
      expect(seen).toEqual(['\x1b']);
    });

    it('joins a sequence that arrives in two pieces', () => {
      splitter.feed('\x1b');
      splitter.feed('[A');
      expect(seen).toEqual(['\x1b[A']);
      splitter.feed('\x1b[1;');
      vi.advanceTimersByTime(ESCAPE_GAP_MS - 10);
      splitter.feed('5C');
      expect(seen).toEqual(['\x1b[A', '\x1b[1;5C']);
      vi.advanceTimersByTime(1000);
      expect(seen).toHaveLength(2);
    });

    it('takes Esc and a key that follows quickly as two keys, not as Alt with the key', () => {
      splitter.feed('\x1b');
      splitter.feed('k');
      expect(seen).toEqual(['\x1b', 'k']);
      splitter.feed('\x1b');
      splitter.feed('\x1b');
      expect(seen).toEqual(['\x1b', 'k', '\x1b']);
      vi.advanceTimersByTime(ESCAPE_GAP_MS + 1);
      expect(seen).toEqual(['\x1b', 'k', '\x1b', '\x1b']);
    });

    it('gives up on a sequence that never ends', () => {
      splitter.feed('\x1b[');
      vi.advanceTimersByTime(ESCAPE_GAP_MS + 1);
      expect(seen).toEqual(['\x1b', '[']);
      splitter.feed('\x1b');
      splitter.flush();
      expect(seen).toEqual(['\x1b', '[', '\x1b']);
    });
  });
});

describe('PasteFilter and the keys for a new line', () => {
  let seen: Array<[string, boolean]>;
  let filter: PasteFilter;
  const wait = () => vi.advanceTimersByTime(PASTE_GAP_MS + 1);
  beforeEach(() => {
    vi.useFakeTimers();
    seen = [];
    filter = new PasteFilter((text, pasted) => {
      if (text) seen.push([text, pasted]);
    });
  });
  afterEach(() => vi.useRealTimers());

  it('passes Enter on as a carriage return and Ctrl+J as a line feed', () => {
    filter.feed('\r');
    wait();
    filter.feed('\n');
    wait();
    expect(seen).toEqual([['\r', false], ['\n', false]]);
  });

  it('takes a lone line feed for Ctrl+J from the start', () => {
    filter.feed('a');
    filter.feed('\n');
    wait();
    expect(seen).toEqual([['a', false], ['\n', false]]);
  });

  it('takes a line feed for Enter when lines arrive in one piece with it, as a program types them', () => {
    filter.feed('hello\n');
    wait();
    expect(seen).toEqual([['hello', false], ['\r', false]]);
    filter.feed('\n');
    wait();
    expect(seen.at(-1)).toEqual(['\r', false]);
    // A carriage return shows that a keyboard is there after all: from then on a line feed is Ctrl+J for good.
    filter.feed('\r');
    wait();
    filter.feed('\n');
    wait();
    expect(seen.at(-1)).toEqual(['\n', false]);
    filter.feed('again\n');
    wait();
    expect(seen.slice(-2)).toEqual([['again', false], ['\n', false]]);
  });

  it('leaves Alt+Enter and the other sequences for Shift+Enter whole', () => {
    for (const key of ['\x1b\r', '\x1b\n', '\x1b[13;2u', '\x1b[27;2;13~']) filter.feed(key);
    wait();
    expect(seen).toEqual([['\x1b\r', false], ['\x1b\n', false], ['\x1b[13;2u', false], ['\x1b[27;2;13~', false]]);
  });

  it('keeps a text behind a placeholder on request', () => {
    expect(fitsLine('one line')).toBe(true);
    expect(fitsLine('two\nlines')).toBe(false);
    expect(fitsLine('a\ttab')).toBe(false);
    expect(fitsLine('x'.repeat(1001))).toBe(false);
    const token = filter.hold('first\n\tsecond');
    expect(token).toBe('[Pasted text #1 +2 lines]');
    expect(filter.expand(`see ${token}!`)).toBe('see first\n\tsecond!');
    expect(seen).toEqual([]); // nothing is typed by it
    filter.feed('\x1b[200~a\nb\x1b[201~');
    expect(seen).toEqual([['[Pasted text #2 +2 lines]', true]]);
  });

  it('says which text was pasted', () => {
    filter.feed('typed');
    filter.feed('\x1b[200~dd one line\x1b[201~');
    filter.feed('\x1b[200~two\nlines\x1b[201~');
    filter.feed('alpha\rbeta\r');
    wait();
    expect(seen).toEqual([['typed', false], ['dd one line', true], ['[Pasted text #1 +2 lines]', true], ['[Pasted text #2 +2 lines]', true]]);
  });
});

describe('searching the history', () => {
  const history = ['git push', 'npm run Build', 'git status', 'npm test', 'git commit'];

  it('narrows as the query grows and keeps the line found while it still matches', () => {
    const search = new HistorySearch(history);
    expect(search.match).toBeUndefined();
    expect(search.describe()).toBe("(reverse-i-search)'': ");
    search.type('g');
    expect(search.match).toBe('git push');
    search.type('it s');
    expect(search.match).toBe('git status');
    expect(search.describe()).toBe("(reverse-i-search)'git s': git status");
  });

  it('goes to older lines, and says when there is none', () => {
    const search = new HistorySearch(history);
    search.type('git');
    search.older();
    expect(search.match).toBe('git status');
    search.older();
    expect(search.match).toBe('git commit');
    search.older();
    expect(search.failed).toBe(true);
    expect(search.match).toBe('git commit');
    expect(search.describe()).toBe("(failed reverse-i-search)'git': git commit");
  });

  it('keeps the last line found when the query stops matching, and recovers with Backspace', () => {
    const search = new HistorySearch(history);
    search.type('npm');
    search.type('x');
    expect(search.failed).toBe(true);
    expect(search.match).toBe('npm run Build');
    search.backspace();
    expect(search.failed).toBe(false);
    expect(search.match).toBe('npm run Build');
    search.backspace();
    search.backspace();
    search.backspace();
    expect(search.query).toBe('');
    expect(search.match).toBeUndefined();
    search.older(); // nothing to look for
    expect(search.match).toBeUndefined();
  });

  it('ignores case unless the query has a capital', () => {
    expect(holds('npm run Build', 'build')).toBe(true);
    expect(holds('npm run Build', 'Build')).toBe(true);
    expect(holds('npm run build', 'Build')).toBe(false);
    const search = new HistorySearch(['npm run build', 'npm run Build']);
    search.type('Build');
    expect(search.match).toBe('npm run Build');
  });

  it('finds nothing in an empty history', () => {
    const search = new HistorySearch([]);
    search.type('a');
    expect(search.failed).toBe(true);
    expect(search.match).toBeUndefined();
  });
});

describe('themes', () => {
  const ROLES: ColorRole[] = ['accent', 'tool', 'code', 'link', 'added', 'removed', 'message', 'keyword', 'string', 'number', 'comment', 'function', 'variable', 'key', 'meta', 'addedText', 'removedText'];
  let colorterm: string | undefined;
  let colorfgbg: string | undefined;
  beforeEach(() => {
    colorterm = process.env.COLORTERM;
    colorfgbg = process.env.COLORFGBG;
    delete process.env.COLORTERM;
    delete process.env.COLORFGBG;
  });
  afterEach(() => {
    setTheme('dark');
    if (colorterm === undefined) delete process.env.COLORTERM;
    else process.env.COLORTERM = colorterm;
    if (colorfgbg === undefined) delete process.env.COLORFGBG;
    else process.env.COLORFGBG = colorfgbg;
  });

  it('reads colours in the three ways a theme file may give them', () => {
    expect(parseColor('#ff8800')).toEqual({ r: 255, g: 136, b: 0 });
    expect(parseColor('#F80')).toEqual({ r: 255, g: 136, b: 0 });
    expect(parseColor(141)).toBe(141);
    expect(parseColor('141')).toBe(141);
    expect(parseColor(0)).toBe(0);
    expect(parseColor('red')).toBe(1);
    expect(parseColor('Bright Blue')).toBe(12);
    expect(parseColor('bright-magenta')).toBe(13);
    expect(parseColor('brightWhite')).toBe(15);
    expect(parseColor('gray')).toBe(8);
    expect(parseColor('ansi:cyan')).toBe(6);
    for (const bad of ['#ff88', 'ff8800', '#gggggg', 256, -1, 1.5, 'orange', '', null, undefined, {}, true]) expect(parseColor(bad), String(bad)).toBeUndefined();
  });

  it('maps exact colours to the nearest of the 256 codes', () => {
    expect(nearest256({ r: 0, g: 0, b: 0 })).toBe(16);
    expect(nearest256({ r: 255, g: 255, b: 255 })).toBe(231);
    expect(nearest256({ r: 255, g: 0, b: 0 })).toBe(196);
    expect(nearest256({ r: 0x33, g: 0x88, b: 0xff })).toBe(69);
    expect(nearest256({ r: 128, g: 128, b: 128 })).toBe(244);
    expect(nearest256({ r: 18, g: 18, b: 18 })).toBe(233);
    // Every fixed code is its own nearest colour.
    for (let code = 16; code < 256; code++) expect(rgbOf(nearest256(rgbOf(code))), String(code)).toEqual(rgbOf(code));
    expect(rgbOf(141)).toEqual({ r: 175, g: 135, b: 255 });
    expect(rgbOf(232)).toEqual({ r: 8, g: 8, b: 8 });
  });

  it('writes the code that fits the colour and the terminal', () => {
    expect(colorCode(141)).toBe('38;5;141');
    expect(colorCode(141, true)).toBe('48;5;141');
    expect(colorCode(1)).toBe('31');
    expect(colorCode(1, true)).toBe('41');
    expect(colorCode(12)).toBe('94');
    expect(colorCode(12, true)).toBe('104');
    const exact = { r: 0x33, g: 0x88, b: 0xff };
    expect(colorCode(exact)).toBe('38;5;69');
    expect(colorCode(exact, true)).toBe('48;5;69');
    process.env.COLORTERM = 'truecolor';
    expect(colorCode(exact)).toBe('38;2;51;136;255');
    expect(colorCode(exact, true)).toBe('48;2;51;136;255');
    expect(colorCode(141)).toBe('38;5;141'); // a code stays a code
    process.env.COLORTERM = '24bit';
    expect(colorCode(exact)).toBe('38;2;51;136;255');
    process.env.COLORTERM = 'yes';
    expect(colorCode(exact)).toBe('38;5;69');
  });

  it('starts with the dark theme, whose colours are the ones brain always had', () => {
    expect(currentTheme()).toBe('dark');
    expect(themeNames().slice(0, 6)).toEqual(['dark', 'light', 'dark-daltonized', 'light-daltonized', 'dark-ansi', 'light-ansi']);
    expect({ ...PALETTE }).toEqual({ accent: 141, tool: 80, code: 180, link: 75 });
    expect(colorOf('accent')).toBe('38;5;141');
    expect(`${backgroundOf('added')};${contrastOf('added')}`).toBe('48;5;22;38;5;255');
    expect(`${backgroundOf('removed')};${contrastOf('removed')}`).toBe('48;5;52;38;5;255');
    expect(`${backgroundOf('message')};${contrastOf('message')}`).toBe('48;5;237;38;5;255');
    expect(['keyword', 'string', 'number', 'comment', 'function', 'variable', 'key', 'added', 'removed', 'meta'].map((kind) => syntaxCode(kind as Parameters<typeof syntaxCode>[0]))).toEqual(
      ['38;5;176', '38;5;114', '38;5;215', '38;5;245', '38;5;75', '38;5;80', '38;5;75', '38;5;114', '38;5;203', '38;5;80'],
    );
  });

  it('switches at once, for everything that was imported before', () => {
    const palette = PALETTE;
    const paint = theme;
    expect(setTheme('light')).toBe(true);
    expect(currentTheme()).toBe('light');
    expect(PALETTE).toBe(palette);
    expect(theme).toBe(paint);
    expect(palette.accent).toBe(92);
    expect(colorOf('accent')).toBe('38;5;92');
    // On a light background the text of a changed line is dark.
    expect(`${backgroundOf('added')};${contrastOf('added')}`).toBe('48;5;194;38;5;16');
    expect(setTheme('no-such-theme')).toBe(false);
    expect(currentTheme()).toBe('light');
    expect(setTheme('dark')).toBe(true);
    expect(palette.accent).toBe(141);
  });

  it('has no red and green pair in the daltonized themes', () => {
    /** True for a colour whose hue is red or green: the two that are hard to tell apart for many people. */
    const redOrGreen = (role: ColorRole) => {
      const code = Number(/^[34]8;5;(\d+)$/.exec(role === 'added' || role === 'removed' ? backgroundOf(role) : colorOf(role))![1]);
      const { r, g, b } = rgbOf(code);
      const high = Math.max(r, g, b);
      const span = high - Math.min(r, g, b);
      if (span === 0) return false; // a grey
      const hue = (60 * (high === r ? ((g - b) / span + 6) % 6 : high === g ? (b - r) / span + 2 : (r - g) / span + 4)) % 360;
      return hue < 20 || hue > 340 || (hue > 80 && hue < 160);
    };
    for (const name of ['dark-daltonized', 'light-daltonized']) {
      expect(setTheme(name)).toBe(true);
      for (const role of ['added', 'removed', 'addedText', 'removedText'] as const) expect(redOrGreen(role), `${name} ${role}`).toBe(false);
    }
    setTheme('dark');
    expect(redOrGreen('added') && redOrGreen('removed')).toBe(true); // the test can tell
  });

  it('uses only the 16 ANSI colours in the ANSI themes', () => {
    for (const name of ['dark-ansi', 'light-ansi']) {
      setTheme(name);
      for (const role of ROLES) {
        expect(colorOf(role), `${name} ${role}`).toMatch(/^(3[0-7]|9[0-7])$/);
        expect(backgroundOf(role), `${name} ${role}`).toMatch(/^(4[0-7]|10[0-7])$/);
        expect(contrastOf(role), `${name} ${role}`).toMatch(/^(30|97)$/);
      }
      expect(PALETTE.accent).toBeLessThan(16);
    }
  });

  it('picks dark or light by the background the terminal reports', () => {
    expect(detectBackground({})).toBe('dark');
    expect(detectBackground({ COLORFGBG: '15;0' })).toBe('dark');
    expect(detectBackground({ COLORFGBG: '0;15' })).toBe('light');
    expect(detectBackground({ COLORFGBG: '0;default;7' })).toBe('light');
    expect(detectBackground({ COLORFGBG: '7;8' })).toBe('dark');
    expect(detectBackground({ COLORFGBG: 'nonsense' })).toBe('dark');
    process.env.COLORFGBG = '0;15';
    expect(setTheme('auto')).toBe(true);
    expect(currentTheme()).toBe('light');
    delete process.env.COLORFGBG;
    expect(setTheme('auto')).toBe(true);
    expect(currentTheme()).toBe('dark');
  });

  it('adds the themes of a folder and reports their problems', () => {
    const dir = scratch('themes');
    writeFileSync(join(dir, 'sea.json'), JSON.stringify({ name: 'deep sea', base: 'light', colors: { accent: '#3388ff', tool: 80, link: 'bright blue', added: '#003366' } }));
    writeFileSync(join(dir, 'plain.json'), JSON.stringify({ colors: { code: 208 } }));
    writeFileSync(join(dir, 'odd.json'), JSON.stringify({ name: 7, base: 'nowhere', extra: true, colors: { accent: 'no colour', glow: 3, keyword: '#ff00ff' } }));
    writeFileSync(join(dir, 'broken.json'), '{ nope');
    writeFileSync(join(dir, 'list.json'), '[]');
    writeFileSync(join(dir, 'dark.json'), JSON.stringify({ colors: { accent: 1 } }));
    writeFileSync(join(dir, 'notes.txt'), 'not a theme');

    const problems = addThemes(dir);
    expect(themeNames()).toEqual(expect.arrayContaining(['deep sea', 'plain', 'odd']));
    expect(themeNames()).not.toContain('broken');
    expect(problems.filter((problem) => problem.startsWith('sea.json') || problem.startsWith('plain.json'))).toEqual([]);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^broken\.json: cannot be read as JSON/),
        expect.stringMatching(/^list\.json: a theme is an object/),
        expect.stringMatching(/^dark\.json: the name "dark" is taken by a built-in theme/),
        expect.stringMatching(/^odd\.json: unknown key "extra"/),
        expect.stringMatching(/^odd\.json: "name" must be text; the file name is used/),
        expect.stringMatching(/^odd\.json: unknown base "nowhere"; "dark" is used/),
        expect.stringMatching(/^odd\.json: "accent": "no colour" is not a colour/),
        expect.stringMatching(/^odd\.json: unknown colour "glow"/),
      ]),
    );
    expect(problems).toHaveLength(8);

    expect(setTheme('deep sea')).toBe(true);
    expect(colorOf('accent')).toBe('38;5;69');
    expect(PALETTE.accent).toBe(69);
    process.env.COLORTERM = 'truecolor';
    expect(colorOf('accent')).toBe('38;2;51;136;255');
    expect(`${backgroundOf('added')};${contrastOf('added')}`).toBe('48;2;0;51;102;38;5;255');
    expect(colorOf('tool')).toBe('38;5;80');
    expect(colorOf('link')).toBe('94');
    expect(colorOf('code')).toBe('38;5;130'); // from its base, the light theme
    setTheme('plain');
    expect(colorOf('code')).toBe('38;5;208');
    expect(colorOf('accent')).toBe('38;5;141'); // the base is the dark theme when none is named
    setTheme('odd');
    expect(colorOf('accent')).toBe('38;5;141');
    expect(colorOf('keyword')).toBe('38;2;255;0;255');

    // A theme in use that is read again takes effect at once.
    writeFileSync(join(dir, 'odd.json'), JSON.stringify({ colors: { accent: 200 } }));
    expect(addThemes(dir).some((problem) => problem.startsWith('odd.json'))).toBe(false);
    expect(colorOf('accent')).toBe('38;5;200');
    expect(addThemes(join(dir, 'missing'))).toEqual([]);
  });
});

describe('Transcript', () => {
  it('keeps finished lines and the one that is being written', () => {
    const transcript = new Transcript();
    transcript.write('first\nsec');
    expect(transcript.lines()).toEqual(['first', 'sec']);
    expect(transcript.unfinished).toBe('sec');
    transcript.write('ond\r\nthird\n');
    expect(transcript.lines()).toEqual(['first', 'second', 'third']);
    expect(transcript.unfinished).toBe('');
    expect(transcript.tail(2)).toEqual(['second', 'third']);
    expect(transcript.tail(0)).toEqual([]);
  });

  it('puts detail right after the last finished line, indented and without its escape codes', () => {
    const transcript = new Transcript();
    transcript.write('● Run ls\nand an unfinished');
    transcript.detail('a.txt\n\x1b[31mb.txt\x1b[0m\n\n');
    transcript.write(' line\n');
    expect(transcript.lines().map((line) => stripVTControlCharacters(line))).toEqual(['● Run ls', '    a.txt', '    b.txt', 'and an unfinished line']);
    // What is drawn again after the screen was cleared is what was printed: the detail is not part of it.
    expect(transcript.tail(10)).toEqual(['● Run ls', 'and an unfinished line']);
  });

  it('shows the control characters of detail that are no escape code', () => {
    const transcript = new Transcript();
    transcript.detail('ok\rhidden\r\nlone \x1b and \u202Eback\x07');
    expect(transcript.lines().map((line) => stripVTControlCharacters(line))).toEqual(['    ok^Mhidden', '    lone ^[ and <U+202E>back^G']);
  });

  it('keeps no more than the last lines, and of one piece of detail only its beginning', () => {
    const transcript = new Transcript();
    transcript.write(`${Array.from({ length: TRANSCRIPT_LINES + 20 }, (_, i) => `line ${i}`).join('\n')}\n`);
    expect(transcript.lines()).toHaveLength(TRANSCRIPT_LINES);
    expect(transcript.lines()[0]).toBe('line 20');
    const other = new Transcript();
    other.detail(Array.from({ length: DETAIL_LINES + 5 }, (_, i) => `row ${i}`).join('\n'));
    expect(other.lines()).toHaveLength(DETAIL_LINES + 1);
    expect(stripVTControlCharacters(other.lines().at(-1)!)).toBe('    … +5 lines');
  });
});

describe('PagerView', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}${i % 10 === 0 ? ' marker' : ''}`);
  const plain = (view: PagerView) => view.render().map((row) => stripVTControlCharacters(row));
  const press = (view: PagerView, ...keys: string[]) => keys.map((key) => view.key(decodeKey(key), /^[^\x00-\x1f\x7f]+$/.test(key) ? key : ''));
  /** A screen of 11 rows: 10 of text and the status row. */
  const open = (start: 'top' | 'end' = 'top') => new PagerView('Test', lines, 100, 11, start);

  it('fills the screen: rows of text and the status row', () => {
    const view = open();
    const rows = plain(view);
    expect(rows).toHaveLength(11);
    expect(rows.slice(0, 3)).toEqual(['line 1 marker', 'line 2', 'line 3']);
    expect(rows[10]).toMatch(/^ Test · 1-10 of 100 · /);
    for (const row of rows) expect(width(row)).toBeLessThanOrEqual(99);
    // On a narrow screen the status row is cut, never wrapped.
    const narrow = plain(new PagerView('Test', lines, 30, 11));
    expect(narrow).toHaveLength(11);
    for (const row of narrow) expect(width(row)).toBeLessThanOrEqual(29);
    expect(narrow[10]!.endsWith('…')).toBe(true);
  });

  it('starts at the end when asked to', () => {
    const view = open('end');
    expect(view.position).toBe(90);
    expect(plain(view)[9]).toBe('line 100');
    expect(plain(view)[10]).toMatch(/91-100 of 100/);
  });

  it('moves by rows, pages, and to both ends', () => {
    const view = open();
    press(view, '\x1b[B', '\x1b[B', 'j');
    expect(view.position).toBe(3);
    press(view, '\x1b[A', 'k');
    expect(view.position).toBe(1);
    press(view, ' ');
    expect(view.position).toBe(11);
    press(view, '\x1b[6~');
    expect(view.position).toBe(21);
    press(view, '\x1b[5~');
    expect(view.position).toBe(11);
    press(view, 'G');
    expect(view.position).toBe(90);
    press(view, '\x1b[B', ' ');
    expect(view.position).toBe(90); // not past the end
    press(view, 'g');
    expect(view.position).toBe(0);
    press(view, '\x1b[A', '\x1b[5~');
    expect(view.position).toBe(0); // not before the start
    press(view, '\x1b[F');
    expect(view.position).toBe(90);
    press(view, '\x1b[H');
    expect(view.position).toBe(0);
  });

  it('leaves on q, Esc and Ctrl+C, and on nothing else', () => {
    expect(press(open(), 'q')).toEqual([false]);
    expect(press(open(), '\x1b')).toEqual([false]);
    expect(press(open(), '\x03')).toEqual([false]);
    expect(press(open(), 'x', '\r', '\x1b[C', '\x0f')).toEqual([true, true, true, true]);
  });

  it('searches, goes on with n and back with N, around the ends', () => {
    const view = open();
    press(view, '/', 'm', 'a', 'r', 'k');
    expect(plain(view)[10]).toBe('/mark');
    expect(press(view, 'q')).toEqual([true]); // a letter of the search term, not the key to leave
    press(view, '\x7f', '\r');
    expect(view.position).toBe(0);
    expect(plain(view)[10]).toMatch(/"mark": 1 of 10 found · n\/N next\/previous/);
    expect(view.render()[0]).toContain('\x1b[7mmark\x1b[27m');
    press(view, 'n');
    expect(plain(view)[10]).toMatch(/2 of 10 found/);
    expect(plain(view).slice(0, 10)).toContain('line 11 marker');
    press(view, 'N', 'N');
    expect(plain(view)[10]).toMatch(/10 of 10 found/);
    expect(plain(view).slice(0, 10)).toContain('line 91 marker');
    press(view, 'n');
    expect(plain(view)[10]).toMatch(/1 of 10 found/);
    expect(view.position).toBe(0);
  });

  it('starts a search from what is on the screen', () => {
    const view = open();
    press(view, ' ', ' ', ' ', '/', 'm', 'a', 'r', 'k', 'e', 'r', '\r');
    expect(plain(view)[10]).toMatch(/4 of 10 found/);
    expect(plain(view).slice(0, 10)).toContain('line 31 marker');
  });

  it('says so when nothing is found, and gives a search up with Esc', () => {
    const view = open();
    press(view, 'n');
    expect(plain(view)[10]).toMatch(/Nothing was searched for yet/);
    press(view, '/', 'z', 'z', 'z', '\r');
    expect(plain(view)[10]).toMatch(/Nothing found for "zzz"/);
    expect(view.position).toBe(0);
    expect(press(view, '/', 'm', '\x1b')).toEqual([true, true, true]); // Esc ends the typing, not the view
    expect(plain(view)[10]).toMatch(/^ Test · 1-10 of 100/);
    expect(press(view, '/', '\x7f')).toEqual([true, true]); // Backspace on an empty term too
    expect(plain(view)[10]).not.toMatch(/^\//);
  });

  it('breaks long lines into rows and lays them out again for another size', () => {
    const view = new PagerView('Wide', ['short', 'x'.repeat(100), 'last'], 41, 6);
    expect(plain(view).slice(0, 5)).toEqual(['short', 'x'.repeat(40), 'x'.repeat(40), 'x'.repeat(20), 'last']);
    press(view, 'j');
    expect(view.position).toBe(0); // everything fits: nothing to scroll
    view.resize(21, 4);
    expect(plain(view)).toHaveLength(4);
    expect(plain(view).slice(0, 3)).toEqual(['short', 'x'.repeat(20), 'x'.repeat(20)]);
    press(view, 'G');
    expect(plain(view)[2]).toBe('last');
    view.resize(41, 4);
    expect(plain(view)[2]).toBe('last'); // what was at the end stays at the end
  });

  it('shows an empty view without failing', () => {
    const view = new PagerView('Empty', [], 30, 5);
    expect(plain(view)).toHaveLength(5);
    expect(plain(view)[4]).toMatch(/Empty · empty/);
    expect(press(view, 'j', 'G', '/', 'a', '\r', 'n')).toEqual([true, true, true, true, true, true]);
  });
});

describe('terminal setup for Shift+Enter', () => {
  const vscode = { TERM_PROGRAM: 'vscode' };
  const entry = { key: 'shift+enter', command: 'workbench.action.terminal.sendSequence', args: { text: '\u001b\r' }, when: 'terminalFocus' };
  /** A home folder with the settings folder of VS Code as Windows has it. */
  const homeWithCode = (name = 'Code') => {
    const home = scratch('home');
    const user = join(home, 'AppData', 'Roaming', name, 'User');
    mkdirSync(user, { recursive: true });
    return { home, file: join(user, 'keybindings.json') };
  };

  it('reads settings files with comments and trailing commas', () => {
    expect(JSON.parse(stripJsonComments('// top\n[ /* in */ { "a": "//not a comment", "b": [1, 2,], }, ]'))).toEqual([{ a: '//not a comment', b: [1, 2] }]);
    expect(JSON.parse(stripJsonComments('\uFEFF[]'))).toEqual([]);
  });

  it('adds an entry to a list and leaves everything else as it is', () => {
    const added = '  { "x": 1 }';
    expect(appendToJsonList('[]', added)).toBe(`[\n${added}\n]`);
    expect(appendToJsonList('// note\n[\n]\n', added)).toBe(`// note\n[\n${added}\n]\n`);
    expect(appendToJsonList('[\n  { "a": 1 } // why\n]', added)).toBe(`[\n  { "a": 1 }, // why\n${added}\n]`);
    expect(appendToJsonList('[\n  { "a": "]" },\n]', added)).toBe(`[\n  { "a": "]" },\n${added}\n]`);
    expect(appendToJsonList('[ [1], { "b": [2] } ] // end', added)).toBe(`[ [1], { "b": [2] },\n${added}\n] // end`);
    for (const text of ['{}', '', '[', '[1] 2', '[1,,]', 'nonsense']) expect(appendToJsonList(text, added), text).toBeUndefined();
  });

  it('tells the terminals apart', () => {
    expect(detectTerminal(vscode)).toBe('vscode');
    expect(detectTerminal({ TERM_PROGRAM: 'iTerm.app' })).toBe('iterm2');
    expect(detectTerminal({ TERM_PROGRAM: 'WezTerm' })).toBe('wezterm');
    expect(detectTerminal({ TERM_PROGRAM: 'ghostty' })).toBe('ghostty');
    expect(detectTerminal({ TERM: 'xterm-kitty' })).toBe('kitty');
    expect(detectTerminal({ KITTY_WINDOW_ID: '1', TERM: 'xterm-256color' })).toBe('kitty');
    expect(detectTerminal({ ALACRITTY_WINDOW_ID: '1' })).toBe('alacritty');
    expect(detectTerminal({ TERM_PROGRAM: 'zed' })).toBe('zed');
    expect(detectTerminal({ TERM_PROGRAM: 'WarpTerminal' })).toBe('warp');
    expect(detectTerminal({ TERM_PROGRAM: 'Apple_Terminal' })).toBe('apple-terminal');
    expect(detectTerminal({ WT_SESSION: 'x' })).toBe('windows-terminal');
    expect(detectTerminal({ TERM: 'xterm-256color' })).toBe('unknown');
  });

  it('creates the key bindings file of VS Code when there is none', () => {
    const { home, file } = homeWithCode();
    const result = terminalSetup(vscode, home, 'win32');
    expect(result.problems).toEqual([]);
    expect(result.done[0]).toContain(file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([entry]);
    expect(existsSync(`${file}.bak`)).toBe(false);
    // The file holds the escape written out, not the control characters themselves.
    expect(readFileSync(file, 'utf8')).toContain('"\\u001b\\r"');
  });

  it('adds to an existing file of VS Code, keeps its content and a copy of it', () => {
    const { home, file } = homeWithCode();
    const before = '// Place your key bindings in this file to override the defaults\n[\n    {\n        "key": "ctrl+k", // my key\n        "command": "x",\n    },\n]\n';
    writeFileSync(file, before);
    const result = terminalSetup(vscode, home, 'win32');
    expect(result.problems).toEqual([]);
    expect(result.done[0]).toContain(`${file}.bak`);
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe(before);
    const after = readFileSync(file, 'utf8');
    expect(after.startsWith(before.slice(0, before.lastIndexOf(']')).trimEnd())).toBe(true);
    expect(after).toContain('// my key');
    expect(JSON.parse(stripJsonComments(after))).toEqual([{ key: 'ctrl+k', command: 'x' }, entry]);

    // A second run finds the binding and changes nothing.
    const again = terminalSetup(vscode, home, 'win32');
    expect(again.done[0]).toMatch(/already has a binding for Shift\+Enter/);
    expect(readFileSync(file, 'utf8')).toBe(after);
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe(before);
  });

  it('respects a Shift+Enter binding for the terminal that is already there, and no other', () => {
    const { home, file } = homeWithCode();
    writeFileSync(file, '[ { "key": "Shift+Enter", "command": "workbench.action.terminal.sendSequence", "args": { "text": "\\\\\\r\\n" }, "when": "terminalFocus" } ]');
    expect(terminalSetup(vscode, home, 'win32').done[0]).toMatch(/already has a binding/);
    writeFileSync(file, '[ { "key": "shift+enter", "command": "editor.action.insertLineAfter", "when": "editorTextFocus" } ]');
    expect(terminalSetup(vscode, home, 'win32').problems).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(2);
  });

  it('leaves a file alone that it cannot read, and says what to add by hand', () => {
    const { home, file } = homeWithCode();
    for (const text of ['{ "key": "x" }', '[ { "key": ', 'not json at all']) {
      writeFileSync(file, text);
      const result = terminalSetup(vscode, home, 'win32');
      expect(result.done).toEqual([]);
      expect(result.problems[0]).toMatch(/left alone/);
      expect(result.problems[0]).toContain('"key": "shift+enter"');
      expect(readFileSync(file, 'utf8')).toBe(text);
      expect(existsSync(`${file}.bak`)).toBe(false);
    }
  });

  it('writes nothing for VS Code without its settings folder, or over a remote connection', () => {
    const home = scratch('home');
    const missing = terminalSetup(vscode, home, 'win32');
    expect(missing.done).toEqual([]);
    expect(missing.problems[0]).toMatch(/settings folder of VS Code was not found/);
    expect(readdirSync(home)).toEqual([]);

    const { home: other, file } = homeWithCode();
    for (const remote of [{ SSH_CONNECTION: '1' }, { WSL_DISTRO_NAME: 'Ubuntu' }, { CODESPACES: 'true' }]) {
      const result = terminalSetup({ ...vscode, ...remote }, other, 'win32');
      expect(result.problems[0]).toMatch(/runs on another computer/);
      expect(existsSync(file)).toBe(false);
    }
  });

  it('finds the settings of VS Code on each system, and of its relatives', () => {
    const mac = scratch('home');
    mkdirSync(join(mac, 'Library', 'Application Support', 'Code', 'User'), { recursive: true });
    expect(terminalSetup(vscode, mac, 'darwin').done[0]).toContain(join(mac, 'Library', 'Application Support', 'Code', 'User', 'keybindings.json'));

    const linux = scratch('home');
    mkdirSync(join(linux, '.config', 'Code', 'User'), { recursive: true });
    expect(terminalSetup(vscode, linux, 'linux').done[0]).toContain(join(linux, '.config', 'Code', 'User', 'keybindings.json'));

    const cursor = homeWithCode('Cursor');
    expect(terminalSetup({ ...vscode, CURSOR_TRACE_ID: 'abc' }, cursor.home, 'win32').done[0]).toContain(cursor.file);
    const windsurf = homeWithCode('Windsurf');
    expect(terminalSetup({ ...vscode, VSCODE_GIT_ASKPASS_NODE: 'C:\\Programs\\Windsurf\\Windsurf.exe' }, windsurf.home, 'win32').done[0]).toContain(windsurf.file);
    const insiders = homeWithCode('Code - Insiders');
    expect(terminalSetup({ ...vscode, TERM_PROGRAM_VERSION: '1.99.0-insider' }, insiders.home, 'win32').done[0]).toContain(insiders.file);
    // The settings of one are not taken for the settings of another.
    expect(terminalSetup({ ...vscode, CURSOR_TRACE_ID: 'abc' }, homeWithCode('Code').home, 'win32').done).toEqual([]);
  });

  it('never writes outside of the home folder it was given', () => {
    const { home, file } = homeWithCode();
    const elsewhere = scratch('elsewhere');
    mkdirSync(join(elsewhere, 'Code', 'User'), { recursive: true });
    const result = terminalSetup({ ...vscode, APPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere }, home, 'win32');
    expect(result.done[0]).toContain(file);
    expect(readdirSync(join(elsewhere, 'Code', 'User'))).toEqual([]);
    // A folder inside the home folder that the environment names is used.
    const inside = join(home, 'Roaming2');
    mkdirSync(join(inside, 'Code', 'User'), { recursive: true });
    expect(terminalSetup({ ...vscode, APPDATA: inside }, home, 'win32').done[0]).toContain(join(inside, 'Code', 'User', 'keybindings.json'));
  });

  it('sets Alacritty up, and only where that is safe', () => {
    const alacritty = { ALACRITTY_WINDOW_ID: '1' };
    const home = scratch('home');
    const file = join(home, '.config', 'alacritty', 'alacritty.toml');
    const block = '[[keyboard.bindings]]\nkey = "Enter"\nmods = "Shift"\nchars = "\\u001b\\r"\n';

    // No settings yet: the file is created.
    expect(terminalSetup(alacritty, home, 'linux').done[0]).toContain(file);
    expect(readFileSync(file, 'utf8')).toBe(block);
    expect(terminalSetup(alacritty, home, 'linux').done[0]).toMatch(/already has a binding/);
    expect(readFileSync(file, 'utf8')).toBe(block);

    // Existing settings stay, with a copy.
    const before = '[font]\nsize = 12\n\n[[keyboard.bindings]]\nkey = "N"\nmods = "Control|Shift"\naction = "CreateNewWindow"';
    writeFileSync(file, before);
    expect(terminalSetup(alacritty, home, 'darwin').problems).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(`${before}\n\n${block}`);
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe(before);

    // Bindings in one list cannot be added to from outside.
    const inline = '[keyboard]\nbindings = [\n  { key = "N", mods = "Control", action = "CreateNewWindow" },\n]\n';
    writeFileSync(file, inline);
    const refused = terminalSetup(alacritty, home, 'linux');
    expect(refused.done).toEqual([]);
    expect(refused.problems[0]).toMatch(/lists its key bindings in one piece/);
    expect(readFileSync(file, 'utf8')).toBe(inline);

    // The old format is not touched, and no new file is put next to it.
    const old = scratch('home');
    mkdirSync(join(old, '.config', 'alacritty'), { recursive: true });
    writeFileSync(join(old, '.config', 'alacritty', 'alacritty.yml'), 'font:\n  size: 12\n');
    expect(terminalSetup(alacritty, old, 'linux').problems[0]).toMatch(/old format/);
    expect(readdirSync(join(old, '.config', 'alacritty'))).toEqual(['alacritty.yml']);

    // On Windows the file lives in %APPDATA%.
    const windows = scratch('home');
    expect(terminalSetup(alacritty, windows, 'win32').done[0]).toContain(join(windows, 'AppData', 'Roaming', 'alacritty', 'alacritty.toml'));
  });

  it('sets Zed up', () => {
    const zed = { TERM_PROGRAM: 'zed' };
    const home = scratch('home');
    expect(terminalSetup(zed, home, 'linux').problems[0]).toMatch(/settings folder of Zed was not found/);
    mkdirSync(join(home, '.config', 'zed'), { recursive: true });
    const file = join(home, '.config', 'zed', 'keymap.json');
    const wanted = { context: 'Terminal', bindings: { 'shift-enter': ['terminal::SendText', '\u001b\r'] } };

    expect(terminalSetup(zed, home, 'linux').done[0]).toContain(file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([wanted]);
    expect(terminalSetup(zed, home, 'darwin').done[0]).toMatch(/already has a binding/);

    const before = '// Zed keymap\n[\n  {\n    "context": "Workspace",\n    "bindings": { "shift shift": "file_finder::Toggle" }\n  }\n]\n';
    writeFileSync(file, before);
    expect(terminalSetup(zed, home, 'linux').problems).toEqual([]);
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe(before);
    expect(JSON.parse(stripJsonComments(readFileSync(file, 'utf8')))).toEqual([{ context: 'Workspace', bindings: { 'shift shift': 'file_finder::Toggle' } }, wanted]);
    expect(readFileSync(file, 'utf8')).toContain('// Zed keymap');
  });

  it('says that nothing is needed where the terminal reports the key when brain asks for it', () => {
    for (const env of [{ TERM_PROGRAM: 'iTerm.app' }, { TERM_PROGRAM: 'ghostty' }, { TERM: 'xterm-kitty' }]) {
      const home = scratch('home');
      const result = terminalSetup(env, home, 'darwin');
      expect(result.problems).toEqual([]);
      expect(result.done[0]).toMatch(/brain asks: nothing needs setting up/);
      expect(readdirSync(home)).toEqual([]);
      // Where brain does not ask, it says what to set by hand instead.
      for (const [where, [extra, platform]] of Object.entries({ 'on Windows': [{}, 'win32'], 'inside tmux': [{ TMUX: '/tmp/tmux-1/default,1,0' }, 'linux'], 'inside screen': [{ STY: '1.pts' }, 'linux'], 'BRAIN_KEY_REPORTING=off': [{ BRAIN_KEY_REPORTING: 'off' }, 'linux'] } as const)) {
        const other = terminalSetup({ ...env, ...extra }, home, platform);
        expect(other.done).toEqual([]);
        expect(other.problems[0]).toContain(`${where} brain does not ask`);
        expect(other.problems[0]).toMatch(/send_text all \\x1b\\r|text:\\x1b\\r|0x1b 0x0d/);
      }
      expect(readdirSync(home)).toEqual([]);
    }
    expect(terminalSetup({ TERM_PROGRAM: 'iTerm.app' }, scratch('home'), 'darwin').done[0]).toMatch(/before version 3\.5 cannot/);
  });

  it('says what WezTerm needs, and writes nothing', () => {
    const home = scratch('home');
    const result = terminalSetup({ TERM_PROGRAM: 'WezTerm' }, home, 'linux');
    expect(result.done).toEqual([]);
    expect(result.problems[0]).toMatch(/enable_kitty_keyboard = true/);
    expect(result.problems[0]).toContain("SendString '\\x1b\\r'");
    expect(readdirSync(home)).toEqual([]);
  });

  it('writes nothing for the terminals it cannot set up, and says what works', () => {
    for (const env of [{ TERM_PROGRAM: 'WarpTerminal' }, { TERM_PROGRAM: 'Apple_Terminal' }, { WT_SESSION: 'x' }, { TERM: 'xterm' }, {}]) {
      const home = scratch('home');
      const result = terminalSetup(env, home, 'win32');
      expect(result.done).toEqual([]);
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toMatch(/Ctrl\+J starts a new line in every terminal/);
      expect(readdirSync(home)).toEqual([]);
    }
  });
});

describe('attention', () => {
  it('rings the bell and, where the terminal has them, shows a notification', () => {
    expect(attentionSequence('brain waits', 'auto', {})).toBe('\x07');
    expect(attentionSequence('brain waits', 'auto', { TERM_PROGRAM: 'iTerm.app' })).toBe('\x1b]9;brain waits\x07\x07');
    expect(attentionSequence('brain waits', 'auto', { TERM_PROGRAM: 'ghostty' })).toBe('\x1b]9;brain waits\x07\x07');
    expect(attentionSequence('brain waits', 'auto', { TERM_PROGRAM: 'WezTerm' })).toBe('\x1b]9;brain waits\x07\x07');
    expect(attentionSequence('brain waits', 'auto', { TERM: 'xterm-kitty' })).toBe('\x1b]99;;brain waits\x1b\\\x07');
    expect(attentionSequence('brain waits', 'auto', { KITTY_WINDOW_ID: '3' })).toBe('\x1b]99;;brain waits\x1b\\\x07');
  });

  it('keeps to the channel that was chosen', () => {
    const iterm = { TERM_PROGRAM: 'iTerm.app' };
    expect(attentionSequence('x', 'bell', iterm)).toBe('\x07');
    expect(attentionSequence('x', 'notification', iterm)).toBe('\x1b]9;x\x07');
    expect(attentionSequence('x', 'notification', {})).toBe('');
    expect(attentionSequence('x', 'off', iterm)).toBe('');
  });

  it('keeps control characters out of the notification and sends none through tmux', () => {
    expect(notificationSequence('line one\nline\x1b]two\x07', { TERM_PROGRAM: 'iTerm.app' })).toBe('\x1b]9;line one line ]two\x07');
    expect(notificationSequence('x'.repeat(500), { TERM_PROGRAM: 'iTerm.app' })).toHaveLength(200 + 5);
    expect(notificationSequence('x', { TERM_PROGRAM: 'iTerm.app', TMUX: '/tmp/tmux' })).toBe('');
    expect(notificationSequence('  ', { TERM_PROGRAM: 'iTerm.app' })).toBe('');
    expect(notificationSequence('x', { TERM_PROGRAM: 'vscode' })).toBe('');
  });
});

describe('Terminal without a terminal attached', () => {
  let written: string[];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    written = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    saved = { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR, BRAIN_CONFIG_DIR: process.env.BRAIN_CONFIG_DIR };
    delete process.env.VISUAL;
    delete process.env.EDITOR;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('prints the lines of a view instead of showing it', async () => {
    const term = new Terminal();
    expect(term.interactive).toBe(false);
    await term.page('Title', ['one', 'two']);
    expect(written.join('')).toBe('one\ntwo\n');
  });

  it('answers menus with null and keeps quiet about attention', async () => {
    const term = new Terminal();
    expect(await term.multiSelect('Which?', [{ label: 'a', value: 1 }])).toBeNull();
    expect(await term.select('Which?', [{ label: 'a', value: 1 }])).toBeNull();
    expect(await term.prompt({ status: () => '' })).toBeNull();
    term.attention('look here');
    term.detail('kept for the transcript');
    expect(written).toEqual([]);
    expect(term.currentLine).toBe('');
    term.clearLine();
    term.typeInto('nothing happens');
    term.vim = true;
    expect(term.vim).toBe(true);
  });

  it('prints a note that has no status line to stand in', () => {
    const term = new Terminal();
    term.flash('Press Ctrl+C again to exit');
    expect(written.join('')).toBe('  Press Ctrl+C again to exit\n');
  });

  it('finds the editor in VISUAL, then EDITOR', () => {
    expect(editorCommand({})).toBeUndefined();
    expect(editorCommand({ EDITOR: 'nano' })).toBe('nano');
    expect(editorCommand({ VISUAL: 'code --wait', EDITOR: 'nano' })).toBe('code --wait');
    expect(editorCommand({ VISUAL: '  ', EDITOR: ' vi ' })).toBe('vi');
  });

  it('has no text to give back without an editor', async () => {
    const term = new Terminal();
    expect(await term.editExternally('text')).toBeUndefined();
    expect(await term.openInEditor(join(scratch('edit'), 'missing.txt'))).toBe(false);
  });

  it('lets the editor change a text through a file that is gone afterwards', async () => {
    const dir = scratch('editor');
    const script = join(dir, 'editor.mjs');
    writeFileSync(
      script,
      [
        "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
        'const file = process.argv[2];',
        `appendFileSync(${JSON.stringify(join(dir, 'seen.txt'))}, file + '\\n');`,
        "if (readFileSync(file, 'utf8') === 'fail') process.exit(2);",
        "writeFileSync(file, readFileSync(file, 'utf8').toUpperCase() + '\\nsecond line\\n');",
      ].join('\n'),
    );
    process.env.EDITOR = `"${process.execPath}" "${script}"`;
    const term = new Terminal();
    expect(await term.editExternally('some text', '.txt')).toBe('SOME TEXT\nsecond line\n');
    expect(await term.editExternally('fail')).toBeUndefined();
    const [first, second] = readFileSync(join(dir, 'seen.txt'), 'utf8').trim().split('\n');
    expect(first).toMatch(/brain-edit-.*message\.txt$/);
    expect(second).toMatch(/message\.md$/);
    expect(existsSync(first!)).toBe(false);
    expect(existsSync(second!)).toBe(false);

    // An existing file is opened as it is and stays.
    const kept = join(dir, 'kept.txt');
    writeFileSync(kept, 'keep');
    expect(await term.openInEditor(kept)).toBe(true);
    expect(readFileSync(kept, 'utf8')).toBe('KEEP\nsecond line\n');
    process.env.EDITOR = 'brain-no-such-editor-command';
    expect(await term.openInEditor(kept)).toBe(false);
  });

  it('reads keybindings.json from the configuration folder and reports its problems', () => {
    const dir = scratch('config');
    process.env.BRAIN_CONFIG_DIR = dir;
    const term = new Terminal();
    expect(term.reloadKeybindings()).toEqual([]);
    writeFileSync(join(dir, 'keybindings.json'), JSON.stringify({ bindings: [{ context: 'Chat', bindings: { 'ctrl+y': 'chat:nothing', 'ctrl+e': 'chat:externalEditor' } }] }));
    expect(term.reloadKeybindings()).toEqual(['"ctrl+y": there is no action "chat:nothing"']);
    expect(term.keybindingProblems).toEqual(['"ctrl+y": there is no action "chat:nothing"']);
    expect(JSON.parse(term.keybindingsTemplate())).toEqual({ bindings: DEFAULT_BINDINGS });
  });
});
