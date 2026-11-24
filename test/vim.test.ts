import { describe, expect, it } from 'vitest';
import { createVim, vimKey, vimSetLine, vimStatus, type VimAction, type VimMode, type VimState } from '../src/vim.js';
import { itemAt } from './support/list.js';

const ESC = '\x1b';

/** Keys that are not one printable character. In a key string they are written as <Name>. */
const NAMED: Record<string, string> = {
  Esc: ESC,
  CR: '\r',
  BS: '\x7f',
  Tab: '\t',
  lt: '<',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
  Home: '\x1b[H',
  Del: '\x1b[3~',
  'C-r': '\x12',
  'C-c': '\x03',
  'C-v': '\x16',
};

interface Run {
  state: VimState;
  actions: VimAction[];
}

/** Splits a key string such as "d2w<Esc>" into single keys. */
function keysOf(text: string): string[] {
  return Array.from(text.matchAll(/<([A-Za-z-]+)>|[^]/gu), (m) => {
    if (m[1] === undefined) return m[0];
    const named = NAMED[m[1]];
    if (named === undefined) throw new Error(`Unknown key <${m[1]}>`);
    return named;
  });
}

/** Makes every write to the state (or anything in it) throw, so that a mutation cannot go unnoticed. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** Plays the ordinary line editor for a key that vim passed on in insert mode. */
function lineEditor(state: VimState, key: string): VimState {
  const { line, cursor } = state;
  if (key === NAMED.BS) {
    const start = cursor - (cursor >= 2 && line.codePointAt(cursor - 2)! > 0xffff ? 2 : 1);
    return cursor > 0 ? vimSetLine(state, line.slice(0, start) + line.slice(cursor), start) : state;
  }
  if (key === NAMED.Left) return vimSetLine(state, line, cursor - 1);
  if (key === NAMED.Right) return vimSetLine(state, line, cursor + 1);
  if (key < ' ' || key.startsWith(ESC)) return state;
  return vimSetLine(state, line.slice(0, cursor) + key + line.slice(cursor), cursor + key.length);
}

/** Feeds one key to a frozen state. Text that vim leaves to the line editor in insert mode is typed into the line. */
function press(state: VimState, key: string): { state: VimState; action: VimAction } {
  const result = vimKey(deepFreeze(state), key);
  if (result.state === state) throw new Error('vimKey returned its argument');
  const typing = result.state.mode === 'insert' && result.action.type === 'pass';
  return typing ? { state: lineEditor(deepFreeze(result.state), key), action: result.action } : result;
}

function feed(start: VimState, keys: string): Run {
  let state = start;
  const actions: VimAction[] = [];
  for (const key of keysOf(keys)) {
    const result = press(state, key);
    state = result.state;
    actions.push(result.action);
  }
  return { state, actions };
}

/** Starts in normal mode with the cursor at `cursor` and feeds `keys`. */
function run(line: string, cursor: number, keys = ''): Run {
  const normal = vimSetLine(vimKey(createVim(line, cursor), ESC).state, line, cursor);
  return feed(normal, keys);
}

const types = (actions: VimAction[]) => actions.map((a) => a.type);

const LINE = 'foo bar baz';
const WORDS = 'foo.bar  baz_1 (x)';
const UNICODE = 'über straße 東京';
const LIST = 'a,b,c,d';
const NESTED = 'a (b [c] {d}) e';
const CALL = 'f(a, [b, {c}], d)';
const QUOTED = 'say "hello world" now';
const PARENS = '((a) (b))';

describe('vim: start and status', () => {
  it('starts in insert mode at the end of the line', () => {
    expect(createVim()).toMatchObject({ mode: 'insert', line: '', cursor: 0, pending: '', register: { text: '', linewise: false } });
    expect(createVim('abc')).toMatchObject({ mode: 'insert', line: 'abc', cursor: 3 });
    expect(createVim('abc', 1).cursor).toBe(1);
    expect(createVim('abc', 99).cursor).toBe(3);
    expect(createVim('abc', -4).cursor).toBe(0);
  });

  it('names the mode and shows the keys of an unfinished command', () => {
    expect(vimStatus(createVim('abc'))).toBe('-- INSERT --');
    expect(vimStatus(run('abc', 0).state)).toBe('-- NORMAL --');
    expect(vimStatus(run('abc', 0, 'v').state)).toBe('-- VISUAL --');
    expect(vimStatus(run('abc', 0, 'V').state)).toBe('-- VISUAL LINE --');
    expect(vimStatus(run('abc', 0, '2d').state)).toBe('-- NORMAL -- 2d');
    expect(vimStatus(run('abc', 0, 'vi').state)).toBe('-- VISUAL -- i');
  });

  it.each(['2', '12', 'd', '2d', 'd2', '2d3', 'c', 'ci', 'ya', 'f', 'dt', 'r', 'g', 'dg', '>', '<lt>'])('keeps %s as pending', (keys) => {
    const { state, actions } = run(LINE, 4, keys);
    expect(state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4, pending: keys === '<lt>' ? '<' : keys });
    expect(new Set(types(actions))).toEqual(new Set(['none']));
  });
});

describe('vim: insert mode', () => {
  it.each(['x', ' ', '0', 'd', '<CR>', '<BS>', '<Left>', '<Up>', '<Tab>', '<C-r>', '<C-c>', '<Del>'])('passes %s on and changes nothing', (name) => {
    const state = deepFreeze(createVim('hello', 2));
    const result = vimKey(state, itemAt(keysOf(name), 0));
    expect(result.action).toEqual({ type: 'pass' });
    expect(result.state).toEqual(state);
  });

  it('leaves with Esc and steps one to the left, but not below 0', () => {
    const left = vimKey(createVim('foo', 3), ESC);
    expect(left.action).toEqual({ type: 'none' });
    expect(left.state).toMatchObject({ mode: 'normal', cursor: 2 });
    expect(vimKey(createVim('foo', 1), ESC).state.cursor).toBe(0);
    expect(vimKey(createVim('foo', 0), ESC).state.cursor).toBe(0);
    expect(vimKey(createVim(''), ESC).state).toMatchObject({ mode: 'normal', cursor: 0 });
  });

  it.each<[string, string, number, number]>([
    ['i', '  foo bar', 4, 4],
    ['a', '  foo bar', 4, 5],
    ['I', '  foo bar', 4, 2],
    ['A', '  foo bar', 4, 9],
    ['o', '  foo bar', 4, 9],
    ['O', '  foo bar', 4, 2],
    ['a', 'foo', 2, 3],
    ['i', '', 0, 0],
    ['a', '', 0, 0],
    ['A', '', 0, 0],
    ['I', '   ', 1, 3],
  ])('%s on %j at %i starts typing at %i', (key, line, cursor, expected) => {
    const { state, actions } = run(line, cursor, key);
    expect(state).toMatchObject({ mode: 'insert', line, cursor: expected, pending: '' });
    expect(actions).toEqual([{ type: 'none' }]);
  });

  it('takes typed text over with vimSetLine', () => {
    expect(run('foo', 0, 'Abar<Esc>').state).toMatchObject({ mode: 'normal', line: 'foobar', cursor: 5 });
    expect(run('foo', 1, 'iXY<Esc>').state).toMatchObject({ line: 'fXYoo', cursor: 2 });
    expect(run('foo', 1, 'aXY<Esc>').state).toMatchObject({ line: 'foXYo', cursor: 3 });
    expect(run('  foo', 4, 'I- <Esc>').state).toMatchObject({ line: '  - foo', cursor: 3 });
    expect(run('foo', 0, 'o!<Esc>').state.line).toBe('foo!');
    expect(run(' foo', 3, 'O!<Esc>').state.line).toBe(' !foo');
  });

  it('writes the typed text as often as the count says', () => {
    expect(run('ab', 0, '3ix<Esc>').state).toMatchObject({ line: 'xxxab', cursor: 2 });
    expect(run('ab', 0, '2Axy<Esc>').state).toMatchObject({ line: 'abxyxy', cursor: 5 });
    expect(run('ab', 0, '3ix<Esc>u').state.line).toBe('ab');
  });
});

describe('vim: Esc, Enter and keys that vim does not know', () => {
  it('passes Esc on in normal mode when nothing is pending', () => {
    const { state, actions } = run(LINE, 4, '<Esc>');
    expect(actions).toEqual([{ type: 'pass' }]);
    expect(state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4 });
  });

  it.each(['d', '2', '2d', 'ci', 'f', 'r', 'g', 'dt'])('clears a pending %s with Esc', (keys) => {
    const { state, actions } = run(LINE, 4, `${keys}<Esc>`);
    expect(actions.at(-1)).toEqual({ type: 'none' });
    expect(state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4, pending: '' });
  });

  it.each(['<CR>', '<Tab>', '<C-c>', '<C-v>', '<Home>', '<Del>'])('passes %s on in normal and visual mode', (key) => {
    for (const before of ['', 'd', '2', 'f', 'v', 'V', 'vi']) {
      const start = run(LINE, 4, before).state;
      const { state, actions } = feed(start, key);
      expect(actions).toEqual([{ type: 'pass' }]);
      expect(state).toEqual({ ...start, pending: '' });
    }
  });

  it.each(['q', 'Z', 'm', '"', 'z', 'K', 'R', '&', '-', '<BS>', 'é', '😀'])('ignores %s', (key) => {
    for (const before of ['', 'd', '3', 'v', 'V']) {
      const start = run(LINE, 4, before).state;
      const { state, actions } = feed(start, key);
      expect(actions).toEqual([{ type: 'none' }]);
      expect(state).toEqual({ ...start, pending: '' });
    }
  });

  it.each(['dq', 'dv', 'cx', 'gx', 'diq', 'ciz', '>w', '<lt>>', 'yp', 'dr'])('drops the command %s that does not exist', (keys) => {
    const { state, actions } = run(LINE, 4, keys);
    expect(state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4, pending: '' });
    expect(state.undo).toHaveLength(0);
    expect(new Set(types(actions))).toEqual(new Set(['none']));
  });

  it('does not treat Ctrl+R as a shortcut of the caller', () => {
    expect(run(LINE, 4, '<C-r>').actions).toEqual([{ type: 'none' }]);
    expect(run(LINE, 4, 'v<C-r>')).toMatchObject({ actions: [{ type: 'none' }, { type: 'none' }], state: { mode: 'visual' } });
    expect(run(LINE, 4, 'f<C-r>')).toMatchObject({ actions: [{ type: 'none' }, { type: 'none' }], state: { pending: '' } });
  });
});

describe('vim: history actions', () => {
  it.each<[string, VimAction]>([
    ['k', { type: 'history', direction: 'previous' }],
    ['j', { type: 'history', direction: 'next' }],
    ['<Up>', { type: 'history', direction: 'previous' }],
    ['<Down>', { type: 'history', direction: 'next' }],
    ['gg', { type: 'history', direction: 'first' }],
    ['G', { type: 'history', direction: 'last' }],
    ['3k', { type: 'history', direction: 'previous' }],
    ['/', { type: 'search-history' }],
  ])('%s asks for it and leaves the line alone', (keys, action) => {
    const { state, actions } = run(LINE, 4, keys);
    expect(actions.at(-1)).toEqual(action);
    expect(actions.slice(0, -1).every((a) => a.type === 'none')).toBe(true);
    expect(state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4, pending: '' });
  });

  it('accepts the arrow keys of the application mode as well', () => {
    expect(vimKey(run(LINE, 4).state, '\x1bOA').action).toEqual({ type: 'history', direction: 'previous' });
    expect(vimKey(run(LINE, 4).state, '\x1bOD').state.cursor).toBe(3);
  });
});

describe('vim: motions', () => {
  it.each<[line: string, cursor: number, keys: string, expected: number]>([
    // h, l, Space and the arrow keys
    ['foo', 1, 'h', 0],
    ['foo', 0, 'h', 0],
    ['foo', 1, 'l', 2],
    ['foo', 2, 'l', 2],
    ['foo', 0, ' ', 1],
    ['foo', 2, ' ', 2],
    ['foo', 1, '<Left>', 0],
    ['foo', 0, '<Left>', 0],
    ['foo', 1, '<Right>', 2],
    ['foo', 2, '<Right>', 2],
    ['foo bar', 0, '3l', 3],
    ['foo bar', 0, '99l', 6],
    ['foo bar', 6, '4h', 2],
    ['foo bar', 2, '99h', 0],
    ['foo bar', 0, '3<Right>', 3],
    ['foo bar', 0, '12l', 6],
    ['abcdefghijklmnop', 0, '10l', 10],
    ['abcdefghijklmnop', 12, '10h', 2],
    // the empty line
    ['', 0, 'h', 0],
    ['', 0, 'l', 0],
    ['', 0, 'w', 0],
    ['', 0, 'e', 0],
    ['', 0, 'b', 0],
    ['', 0, 'W', 0],
    ['', 0, 'E', 0],
    ['', 0, 'B', 0],
    ['', 0, '0', 0],
    ['', 0, '^', 0],
    ['', 0, '$', 0],
    ['', 0, '%', 0],
    ['', 0, 'fx', 0],
    ['', 0, ';', 0],
    // w
    [WORDS, 0, 'w', 3],
    [WORDS, 3, 'w', 4],
    [WORDS, 4, 'w', 9],
    [WORDS, 9, 'w', 15],
    [WORDS, 15, 'w', 16],
    [WORDS, 16, 'w', 17],
    [WORDS, 17, 'w', 17],
    [WORDS, 0, '3w', 9],
    [WORDS, 0, '99w', 17],
    ['foo   ', 0, 'w', 5],
    ['  foo', 0, 'w', 2],
    // W
    [WORDS, 0, 'W', 9],
    [WORDS, 9, 'W', 15],
    [WORDS, 15, 'W', 17],
    [WORDS, 0, '2W', 15],
    // e
    [WORDS, 0, 'e', 2],
    [WORDS, 2, 'e', 3],
    [WORDS, 3, 'e', 6],
    [WORDS, 6, 'e', 13],
    [WORDS, 13, 'e', 15],
    [WORDS, 15, 'e', 16],
    [WORDS, 16, 'e', 17],
    [WORDS, 17, 'e', 17],
    [WORDS, 0, '2e', 3],
    [WORDS, 7, 'e', 13],
    ['foo   ', 2, 'e', 5],
    // E
    [WORDS, 0, 'E', 6],
    [WORDS, 6, 'E', 13],
    [WORDS, 13, 'E', 17],
    [WORDS, 0, '2E', 13],
    // b
    [WORDS, 17, 'b', 16],
    [WORDS, 16, 'b', 15],
    [WORDS, 15, 'b', 9],
    [WORDS, 9, 'b', 4],
    [WORDS, 4, 'b', 3],
    [WORDS, 3, 'b', 0],
    [WORDS, 0, 'b', 0],
    [WORDS, 9, '2b', 3],
    [WORDS, 17, '99b', 0],
    [WORDS, 8, 'b', 4],
    ['foo   ', 5, 'b', 0],
    ['  foo', 2, 'b', 0],
    // B
    [WORDS, 17, 'B', 15],
    [WORDS, 15, 'B', 9],
    [WORDS, 9, 'B', 0],
    [WORDS, 17, '2B', 9],
    // words are letters and digits of any script
    [UNICODE, 0, 'w', 5],
    [UNICODE, 5, 'w', 12],
    [UNICODE, 12, 'w', 13],
    [UNICODE, 0, 'e', 3],
    [UNICODE, 3, 'e', 10],
    [UNICODE, 10, 'e', 13],
    [UNICODE, 13, 'b', 12],
    [UNICODE, 12, 'b', 5],
    [UNICODE, 5, 'b', 0],
    // 0, ^ and $
    ['  foo bar', 5, '0', 0],
    ['  foo bar', 5, '^', 2],
    ['  foo bar', 0, '^', 2],
    ['  foo bar', 0, '$', 8],
    ['  foo bar', 8, '$', 8],
    ['foo', 1, '$', 2],
    ['foo', 1, '3$', 2],
    ['   ', 0, '^', 2],
    ['foo', 2, '0', 0],
    // f, F, t, T
    [LIST, 0, 'f,', 1],
    [LIST, 0, '2f,', 3],
    [LIST, 0, '3f,', 5],
    [LIST, 0, '4f,', 0],
    [LIST, 5, 'f,', 5],
    [LIST, 0, 'fz', 0],
    [LIST, 0, 'fd', 6],
    [LIST, 0, 't,', 0],
    [LIST, 1, 't,', 2],
    [LIST, 0, '2t,', 2],
    [LIST, 0, 'td', 5],
    [LIST, 6, 'F,', 5],
    [LIST, 6, '2F,', 3],
    [LIST, 1, 'F,', 1],
    [LIST, 6, 'Fa', 0],
    [LIST, 6, 'T,', 6],
    [LIST, 5, 'T,', 4],
    [LIST, 6, '2T,', 4],
    [LIST, 6, 'Ta', 1],
    // the key behind f and t is a character, whatever it means otherwise
    ['a d;0 3.x', 0, 'fd', 2],
    ['a d;0 3.x', 0, 'f;', 3],
    ['a d;0 3.x', 0, 'f0', 4],
    ['a d;0 3.x', 0, 'f3', 6],
    ['a d;0 3.x', 0, 'f.', 7],
    ['a d;0 3.x', 2, 'f ', 5],
    ['a d;0 3.x', 8, 'F ', 5],
    // ; and ,
    [LIST, 0, ';', 0],
    [LIST, 0, ',', 0],
    [LIST, 0, 'f,;', 3],
    [LIST, 0, 'f,;;', 5],
    [LIST, 0, 'f,;;;', 5],
    [LIST, 0, 'f,2;', 5],
    [LIST, 0, 'f,;,', 1],
    [LIST, 0, 'f,;;2,', 1],
    [LIST, 0, 't,;', 2],
    [LIST, 0, 't,;;', 4],
    [LIST, 6, 'T,;', 4],
    [LIST, 6, 'F,;', 3],
    [LIST, 6, 'F,,', 5],
    [LIST, 6, 'F,;,', 5],
    [LIST, 3, 't,,', 2],
    [LIST, 0, 'fz;', 0],
    // %
    [NESTED, 0, '%', 12],
    [NESTED, 2, '%', 12],
    [NESTED, 12, '%', 2],
    [NESTED, 3, '%', 7],
    [NESTED, 5, '%', 7],
    [NESTED, 7, '%', 5],
    [NESTED, 9, '%', 11],
    [NESTED, 10, '%', 9],
    [NESTED, 13, '%', 13],
    [NESTED, 0, '%%', 2],
    ['((a))', 0, '%', 4],
    ['((a))', 1, '%', 3],
    ['((a))', 2, '%', 1],
    ['((a))', 4, '%', 0],
    ['(a', 0, '%', 0],
    ['a)', 0, '%', 0],
    ['(]', 0, '%', 0],
  ])('%j at %i: %s leads to %i', (line, cursor, keys, expected) => {
    const { state, actions } = run(line, cursor, keys);
    expect(state).toMatchObject({ mode: 'normal', line, cursor: expected, pending: '' });
    expect(state.undo).toHaveLength(0);
    expect(new Set(types(actions))).toEqual(new Set(['none']));
  });
});

type Edit = [line: string, cursor: number, keys: string, result: string, cursorAfter: number, register?: string];

/** Checks one row, and that the change can be undone and redone. */
function expectEdit([line, cursor, keys, result, cursorAfter, register]: Edit, mode: VimMode = 'normal'): void {
  const { state, actions } = run(line, cursor, keys);
  expect(state).toMatchObject({ mode, line: result, cursor: cursorAfter, pending: '' });
  if (register !== undefined) expect(state.register.text).toBe(register);
  expect(new Set(types(actions))).toEqual(new Set(['none']));
  const leave = mode === 'insert' ? '<Esc>' : '';
  expect(state.undo).toHaveLength(result === line || leave ? 0 : 1);
  expect(run(line, cursor, `${keys}${leave}u`).state).toMatchObject({ mode: 'normal', line });
  expect(run(line, cursor, `${keys}${leave}u<C-r>`).state).toMatchObject({ mode: 'normal', line: result });
}

describe('vim: delete', () => {
  it.each<Edit>([
    [LINE, 0, 'dw', 'bar baz', 0, 'foo '],
    [LINE, 4, 'dw', 'foo baz', 4, 'bar '],
    [LINE, 5, 'dw', 'foo bbaz', 5, 'ar '],
    [LINE, 8, 'dw', 'foo bar ', 7, 'baz'],
    [LINE, 3, 'dw', 'foobar baz', 3, ' '],
    [LINE, 0, '2dw', 'baz', 0, 'foo bar '],
    [LINE, 0, 'd2w', 'baz', 0, 'foo bar '],
    [LINE, 0, '9dw', '', 0, LINE],
    ['a b c d e', 0, '2d2w', 'e', 0, 'a b c d '],
    [LINE, 0, 'de', ' bar baz', 0, 'foo'],
    [LINE, 2, 'de', 'fo baz', 2, 'o bar'],
    [LINE, 0, 'd2e', ' baz', 0, 'foo bar'],
    [LINE, 10, 'de', 'foo bar ba', 9, 'z'],
    [LINE, 4, 'db', 'bar baz', 0, 'foo '],
    [LINE, 6, 'db', 'foo r baz', 4, 'ba'],
    [LINE, 10, '2db', 'foo z', 4, 'bar ba'],
    ['foo.bar baz', 0, 'dW', 'baz', 0, 'foo.bar '],
    ['foo.bar baz', 0, 'dw', '.bar baz', 0, 'foo'],
    ['foo.bar baz', 0, 'dE', ' baz', 0, 'foo.bar'],
    ['foo.bar baz', 8, 'dB', 'baz', 0, 'foo.bar '],
    ['foo.bar baz', 8, 'db', 'foo.baz', 4, 'bar '],
    [LINE, 4, 'd0', 'bar baz', 0, 'foo '],
    ['  foo bar', 6, 'd^', '  bar', 2, 'foo '],
    ['  foo bar', 0, 'd^', 'foo bar', 0, '  '],
    [LINE, 4, 'd$', 'foo ', 3, 'bar baz'],
    [LINE, 0, 'd$', '', 0, LINE],
    [LINE, 4, 'dh', 'foobar baz', 3, ' '],
    [LINE, 4, '3dh', 'fbar baz', 1, 'oo '],
    [LINE, 4, 'd<Left>', 'foobar baz', 3, ' '],
    [LINE, 4, 'dl', 'foo ar baz', 4, 'b'],
    [LINE, 4, 'd3l', 'foo  baz', 4, 'bar'],
    [LINE, 4, 'd ', 'foo ar baz', 4, 'b'],
    [LINE, 4, 'd<Right>', 'foo ar baz', 4, 'b'],
    [LINE, 10, 'dl', 'foo bar ba', 9, 'z'],
    [LIST, 0, 'df,', 'b,c,d', 0, 'a,'],
    [LIST, 0, 'd2f,', 'c,d', 0, 'a,b,'],
    [LIST, 0, '2df,', 'c,d', 0, 'a,b,'],
    [LIST, 0, 'dt,', ',b,c,d', 0, 'a'],
    [LIST, 0, 'd2t,', ',c,d', 0, 'a,b'],
    ['a,bcd', 4, 'dF,', 'ad', 1, ',bc'],
    ['a,bcd', 4, 'dT,', 'a,d', 2, 'bc'],
    [LIST, 0, 'f,d;', 'ac,d', 1, ',b,'],
    [LIST, 0, 'f,;d,', 'a,c,d', 1, ',b'],
    ['a (b c) d', 2, 'd%', 'a  d', 2, '(b c)'],
    ['a (b c) d', 0, 'd%', ' d', 0, 'a (b c)'],
    ['a (b c) d', 6, 'd%', 'a  d', 2, '(b c)'],
    // the short forms
    [LINE, 4, 'D', 'foo ', 3, 'bar baz'],
    [LINE, 0, 'D', '', 0, LINE],
    [LINE, 0, 'x', 'oo bar baz', 0, 'f'],
    [LINE, 0, '3x', ' bar baz', 0, 'foo'],
    [LINE, 0, '5x', 'ar baz', 0, 'foo b'],
    [LINE, 10, 'x', 'foo bar ba', 9, 'z'],
    [LINE, 8, '99x', 'foo bar ', 7, 'baz'],
    [LINE, 4, 'X', 'foobar baz', 3, ' '],
    [LINE, 4, '2X', 'fobar baz', 2, 'o '],
    [LINE, 2, '99X', 'o bar baz', 0, 'fo'],
  ])('%j at %i: %s gives %j, cursor %i', (...row) => expectEdit(row));

  it.each(['dd', 'dj', 'dk', 'dG', 'dgg', 'd<Up>', 'd<Down>', '3dd', 'd2j'])('%s takes the whole line', (keys) => {
    const { state } = run('foo bar', 3, keys);
    expect(state).toMatchObject({ mode: 'normal', line: '', cursor: 0, register: { text: 'foo bar', linewise: true } });
    expect(run('foo bar', 3, `${keys}u`).state.line).toBe('foo bar');
  });

  it.each<[string, number, string]>([
    [LINE, 0, 'dh'],
    [LINE, 0, 'db'],
    [LINE, 0, 'd0'],
    [LINE, 0, 'X'],
    [LINE, 0, 'dfq'],
    [LINE, 0, 'dtq'],
    [LINE, 0, 'dFo'],
    [LINE, 0, 'd;'],
    [LINE, 0, 'd%'],
    [LINE, 0, 'di('],
    [LINE, 0, 'da"'],
    [LINE, 0, 'd9iw'],
    [LINE, 8, 'd2iw'],
    [LINE, 8, 'd2aw'],
    [LINE, 4, 'd3aw'],
    ['', 0, 'x'],
    ['', 0, 'X'],
    ['', 0, 'dw'],
    ['', 0, 'de'],
    ['', 0, 'd$'],
    ['', 0, 'dd'],
    ['', 0, 'D'],
    ['', 0, 'diw'],
    ['', 0, 'daw'],
  ])('%j at %i: %s has nothing to delete', (line, cursor, keys) => {
    const { state } = run(line, cursor, keys);
    expect(state).toMatchObject({ mode: 'normal', line, cursor, pending: '', register: { text: '', linewise: false }, lastChange: null });
    expect(state.undo).toHaveLength(0);
  });
});

describe('vim: yank', () => {
  it.each<[line: string, cursor: number, keys: string, cursorAfter: number, text: string, linewise: boolean]>([
    [LINE, 0, 'yw', 0, 'foo ', false],
    [LINE, 4, 'yb', 0, 'foo ', false],
    [LINE, 4, 'ye', 4, 'bar', false],
    [LINE, 4, 'y$', 4, 'bar baz', false],
    [LINE, 4, 'y0', 0, 'foo ', false],
    [LINE, 0, 'yW', 0, 'foo ', false],
    [LINE, 0, 'yE', 0, 'foo', false],
    [LINE, 4, 'yB', 0, 'foo ', false],
    [LINE, 4, 'yh', 3, ' ', false],
    [LINE, 4, 'yl', 4, 'b', false],
    ['  foo bar', 6, 'y^', 2, 'foo ', false],
    [LINE, 6, 'yTo', 3, ' ba', false],
    [LIST, 0, 'f,y;', 1, ',b,', false],
    [LIST, 0, 'f,;y,', 1, ',b', false],
    [LINE, 4, 'y2w', 4, 'bar baz', false],
    [LINE, 5, 'yiw', 4, 'bar', false],
    [LINE, 5, 'yaw', 4, 'bar ', false],
    [LINE, 0, 'yfb', 0, 'foo b', false],
    [LINE, 0, 'ytb', 0, 'foo ', false],
    [LINE, 6, 'yFo', 2, 'o ba', false],
    [QUOTED, 0, 'yi"', 5, 'hello world', false],
    [CALL, 10, 'ya{', 9, '{c}', false],
    [CALL, 16, 'y%', 1, '(a, [b, {c}], d)', false],
    [LINE, 4, 'yy', 4, LINE, true],
    [LINE, 4, 'Y', 4, LINE, true],
    [LINE, 4, 'yj', 4, LINE, true],
    [LINE, 4, 'yk', 4, LINE, true],
    [LINE, 4, 'yG', 4, LINE, true],
    [LINE, 4, 'ygg', 4, LINE, true],
  ])('%j at %i: %s moves to %i and holds %j', (line, cursor, keys, cursorAfter, text, linewise) => {
    const { state, actions } = run(line, cursor, keys);
    expect(state).toMatchObject({ mode: 'normal', line, cursor: cursorAfter, pending: '', register: { text, linewise }, lastChange: null });
    expect(state.undo).toHaveLength(0);
    expect(new Set(types(actions))).toEqual(new Set(['none']));
  });

  it('keeps the register when there is nothing to yank', () => {
    expect(run(LINE, 0, 'yiwyh').state.register.text).toBe('foo');
    expect(run(LINE, 0, 'yiwyfq').state.register.text).toBe('foo');
    expect(run('', 0, 'yy').state.register).toEqual({ text: '', linewise: false });
  });
});

describe('vim: change', () => {
  it.each<Edit>([
    [LINE, 0, 'cw', ' bar baz', 0, 'foo'],
    [LINE, 1, 'cw', 'f bar baz', 1, 'oo'],
    [LINE, 2, 'cw', 'fo bar baz', 2, 'o'],
    [LINE, 3, 'cw', 'foobar baz', 3, ' '],
    [LINE, 0, '2cw', ' baz', 0, 'foo bar'],
    [LINE, 0, 'c2w', ' baz', 0, 'foo bar'],
    [LINE, 8, 'cw', 'foo bar ', 8, 'baz'],
    ['foo.bar baz', 0, 'cw', '.bar baz', 0, 'foo'],
    ['foo.bar baz', 0, 'cW', ' baz', 0, 'foo.bar'],
    ['a b', 0, 'cw', ' b', 0, 'a'],
    [LINE, 0, 'ce', ' bar baz', 0, 'foo'],
    [LINE, 2, 'ce', 'fo baz', 2, 'o bar'],
    [LINE, 4, 'cb', 'bar baz', 0, 'foo '],
    [LINE, 4, 'c$', 'foo ', 4, 'bar baz'],
    [LINE, 4, 'C', 'foo ', 4, 'bar baz'],
    [LINE, 4, 'c0', 'bar baz', 0, 'foo '],
    [LINE, 4, 'cE', 'foo  baz', 4, 'bar'],
    [LINE, 6, 'cB', 'foo r baz', 4, 'ba'],
    [LINE, 4, 'ch', 'foobar baz', 3, ' '],
    [LINE, 4, 'cl', 'foo ar baz', 4, 'b'],
    ['  foo bar', 6, 'c^', '  bar', 2, 'foo '],
    [LINE, 0, 'cfb', 'ar baz', 0, 'foo b'],
    [LINE, 0, 'ctb', 'bar baz', 0, 'foo '],
    ['a,bcd', 4, 'cF,', 'ad', 1, ',bc'],
    ['a,bcd', 4, 'cT,', 'a,d', 2, 'bc'],
    [LIST, 0, 'f,c;', 'ac,d', 1, ',b,'],
    [LIST, 0, 'f,;c,', 'a,c,d', 1, ',b'],
    ['a (b c) d', 2, 'c%', 'a  d', 2, '(b c)'],
    [LINE, 4, 'cc', '', 0, LINE],
    [LINE, 4, 'S', '', 0, LINE],
    [LINE, 4, 'cj', '', 0, LINE],
    [LINE, 4, 'cgg', '', 0, LINE],
    [LINE, 0, 's', 'oo bar baz', 0, 'f'],
    [LINE, 0, '3s', ' bar baz', 0, 'foo'],
    [LINE, 10, 's', 'foo bar ba', 10, 'z'],
    [LINE, 5, 'ciw', 'foo  baz', 4, 'bar'],
    [LINE, 5, 'caw', 'foo baz', 4, 'bar '],
    [QUOTED, 7, 'ci"', 'say "" now', 5, 'hello world'],
    [QUOTED, 0, 'ci"', 'say "" now', 5, 'hello world'],
    [CALL, 2, 'ci(', 'f()', 2, 'a, [b, {c}], d'],
    [CALL, 6, 'ca[', 'f(a, , d)', 5, '[b, {c}]'],
    // nothing to remove, but typing starts all the same
    ['x = ""', 0, 'ci"', 'x = ""', 5, ''],
    ['()', 0, 'ci(', '()', 1, ''],
    ['', 0, 'cw', '', 0, ''],
    ['', 0, 'cc', '', 0, ''],
    ['', 0, 's', '', 0, ''],
    ['', 0, 'C', '', 0, ''],
    ['', 0, 'ciw', '', 0, ''],
  ])('%j at %i: %s gives %j and types at %i', (...row) => expectEdit(row, 'insert'));

  it('marks a whole line in the register', () => {
    for (const keys of ['cc', 'S', 'ck', 'cG']) expect(run(LINE, 4, keys).state.register).toEqual({ text: LINE, linewise: true });
    expect(run(LINE, 4, 'C').state.register).toEqual({ text: 'bar baz', linewise: false });
  });

  it.each(['cfq', 'ctq', 'c;', 'c%', 'ci(', 'ci"', 'ca{', 'cb', 'cB', 'c9iW'])('%s stays in normal mode when its target does not exist', (keys) => {
    expect(run(LINE, 0, keys).state).toMatchObject({ mode: 'normal', line: LINE, cursor: 0, pending: '' });
  });

  it('replaces what was removed with the typed text', () => {
    expect(run(LINE, 0, 'cwqux<Esc>').state).toMatchObject({ mode: 'normal', line: 'qux bar baz', cursor: 2 });
    expect(run(QUOTED, 0, 'ci"bye<Esc>').state).toMatchObject({ line: 'say "bye" now', cursor: 7 });
    expect(run(LINE, 4, 'Cend<Esc>').state).toMatchObject({ line: 'foo end', cursor: 6 });
    expect(run(LINE, 4, 'Snew<Esc>').state).toMatchObject({ line: 'new', cursor: 2 });
    expect(run(LINE, 0, 'sF<Esc>').state).toMatchObject({ line: 'Foo bar baz', cursor: 0 });
  });
});

describe('vim: text objects', () => {
  it.each<Edit>([
    // words
    [LINE, 5, 'diw', 'foo  baz', 4, 'bar'],
    [LINE, 4, 'diw', 'foo  baz', 4, 'bar'],
    [LINE, 6, 'diw', 'foo  baz', 4, 'bar'],
    [LINE, 3, 'diw', 'foobar baz', 3, ' '],
    [LINE, 0, 'd2iw', 'bar baz', 0, 'foo '],
    [LINE, 0, 'd3iw', ' baz', 0, 'foo bar'],
    [LINE, 0, 'd5iw', '', 0, LINE],
    [LINE, 5, 'daw', 'foo baz', 4, 'bar '],
    [LINE, 1, 'daw', 'bar baz', 0, 'foo '],
    [LINE, 9, 'daw', 'foo bar', 6, ' baz'],
    [LINE, 3, 'daw', 'foo baz', 3, ' bar'],
    [LINE, 0, 'd2aw', 'baz', 0, 'foo bar '],
    [LINE, 5, 'd2aw', 'foo', 2, ' bar baz'],
    ['foo', 0, 'daw', '', 0, 'foo'],
    ['  foo', 3, 'daw', '  ', 1, 'foo'],
    ['foo  bar', 3, 'diw', 'foobar', 3, '  '],
    ['foo.bar baz', 1, 'diw', '.bar baz', 0, 'foo'],
    ['foo.bar baz', 3, 'diw', 'foobar baz', 3, '.'],
    ['foo.bar baz', 1, 'diW', ' baz', 0, 'foo.bar'],
    ['foo.bar baz', 5, 'daW', 'baz', 0, 'foo.bar '],
    ['foo.bar baz', 9, 'daW', 'foo.bar', 6, ' baz'],
    [UNICODE, 7, 'diw', 'über  東京', 5, 'straße'],
    // quotes
    [QUOTED, 7, 'di"', 'say "" now', 5, 'hello world'],
    [QUOTED, 7, 'da"', 'say now', 4, '"hello world" '],
    [QUOTED, 0, 'di"', 'say "" now', 5, 'hello world'],
    [QUOTED, 0, 'da"', 'say now', 4, '"hello world" '],
    [QUOTED, 4, 'di"', 'say "" now', 5, 'hello world'],
    [QUOTED, 16, 'di"', 'say "" now', 5, 'hello world'],
    [QUOTED, 16, 'da"', 'say now', 4, '"hello world" '],
    ['x "a"', 3, 'da"', 'x', 0, ' "a"'],
    ['"a" x', 1, 'da"', 'x', 0, '"a" '],
    ["a 'b' c", 3, "di'", "a '' c", 3, 'b'],
    ["a 'b' c", 0, "da'", 'a c', 2, "'b' "],
    ['run `ls -l` now', 6, 'di`', 'run `` now', 5, 'ls -l'],
    ['run `ls -l` now', 0, 'da`', 'run now', 4, '`ls -l` '],
    ['a "b \\" c" d', 3, 'di"', 'a "" d', 3, 'b \\" c'],
    ['a "b" c "d" e', 10, 'di"', 'a "b" c "" e', 9, 'd'],
    ['a "b" c "d" e', 0, 'di"', 'a "" c "d" e', 3, 'b'],
    // between two strings vim takes the text between them for a string of its own
    ['a "b" c "d" e', 6, 'di"', 'a "b""d" e', 5, ' c '],
    // with a count the quotes go along, but no blanks
    [QUOTED, 7, 'd2i"', 'say  now', 4, '"hello world"'],
    // brackets
    [CALL, 2, 'di(', 'f()', 2, 'a, [b, {c}], d'],
    [CALL, 2, 'di)', 'f()', 2, 'a, [b, {c}], d'],
    [CALL, 2, 'dib', 'f()', 2, 'a, [b, {c}], d'],
    [CALL, 2, 'da(', 'f', 0, '(a, [b, {c}], d)'],
    [CALL, 2, 'da)', 'f', 0, '(a, [b, {c}], d)'],
    [CALL, 2, 'dab', 'f', 0, '(a, [b, {c}], d)'],
    [CALL, 10, 'di(', 'f()', 2, 'a, [b, {c}], d'],
    [CALL, 6, 'di[', 'f(a, [], d)', 6, 'b, {c}'],
    [CALL, 6, 'di]', 'f(a, [], d)', 6, 'b, {c}'],
    [CALL, 6, 'da[', 'f(a, , d)', 5, '[b, {c}]'],
    [CALL, 6, 'da]', 'f(a, , d)', 5, '[b, {c}]'],
    [CALL, 10, 'di[', 'f(a, [], d)', 6, 'b, {c}'],
    [CALL, 10, 'di{', 'f(a, [b, {}], d)', 10, 'c'],
    [CALL, 10, 'di}', 'f(a, [b, {}], d)', 10, 'c'],
    [CALL, 10, 'diB', 'f(a, [b, {}], d)', 10, 'c'],
    [CALL, 10, 'da{', 'f(a, [b, ], d)', 9, '{c}'],
    [CALL, 10, 'da}', 'f(a, [b, ], d)', 9, '{c}'],
    [CALL, 10, 'daB', 'f(a, [b, ], d)', 9, '{c}'],
    // nested, and with the cursor on a bracket
    [PARENS, 2, 'di(', '(() (b))', 2, 'a'],
    [PARENS, 2, 'da(', '( (b))', 1, '(a)'],
    [PARENS, 2, 'd2i(', '()', 1, '(a) (b)'],
    [PARENS, 2, 'd2a(', '', 0, PARENS],
    [PARENS, 1, 'di(', '(() (b))', 2, 'a'],
    [PARENS, 3, 'di(', '(() (b))', 2, 'a'],
    [PARENS, 6, 'di(', '((a) ())', 6, 'b'],
    [PARENS, 4, 'di(', '()', 1, '(a) (b)'],
    [PARENS, 0, 'di(', '()', 1, '(a) (b)'],
    [PARENS, 8, 'di(', '()', 1, '(a) (b)'],
    [PARENS, 8, 'da(', '', 0, PARENS],
    // not inside any brackets: the next pair on the line
    ['a (b) c', 0, 'di(', 'a () c', 3, 'b'],
    ['a (b) c', 1, 'da(', 'a  c', 2, '(b)'],
    [CALL, 0, 'di[', 'f(a, [], d)', 6, 'b, {c}'],
    [CALL, 2, 'di{', 'f(a, [b, {}], d)', 10, 'c'],
    ['x ((a) b) (c)', 0, 'di(', 'x () (c)', 3, '(a) b'],
    ['x ((a) b) (c)', 0, 'd2i(', 'x (() b) (c)', 4, 'a'],
  ])('%j at %i: %s gives %j, cursor %i', (...row) => expectEdit(row));

  it.each<[string, number, string]>([
    ['a (b) c', 5, 'di('],
    ['a (b) c', 6, 'da('],
    ['a (b', 3, 'di('],
    ['a b) c', 2, 'di('],
    ['a ) (b) c', 0, 'di('],
    [PARENS, 2, 'd3i('],
    [CALL, 13, 'di{'],
    [CALL, 13, 'di['],
    ['abc', 1, 'di"'],
    ['a "b', 3, 'di"'],
    [QUOTED, 19, 'di"'],
    ['foo  ', 4, 'daw'],
  ])('%j at %i: %s finds nothing to take', (line, cursor, keys) => {
    const { state } = run(line, cursor, keys);
    expect(state).toMatchObject({ mode: 'normal', line, cursor, pending: '', register: { text: '', linewise: false } });
    expect(state.undo).toHaveLength(0);
  });

  it.each<[string, number, string[]]>([
    [LINE, 5, ['iw', 'aw', 'iW', 'aW', '2iw', '2aw']],
    ['x "a b" \'c d\' `e f` y', 4, ['i"', 'a"', '2i"']],
    ['x "a b" \'c d\' `e f` y', 10, ["i'", "a'"]],
    ['x "a b" \'c d\' `e f` y', 16, ['i`', 'a`']],
    [CALL, 2, ['i(', 'a(', 'i)', 'a)', 'ib', 'ab']],
    [CALL, 6, ['i[', 'a[', 'i]', 'a]']],
    [CALL, 10, ['i{', 'a{', 'i}', 'a}', 'iB', 'aB']],
    [PARENS, 2, ['i(', 'a(', '2i(', '2a(']],
  ])('d, c and y take the same text from %j at %i', (line, cursor, objects) => {
    for (const object of objects) {
      const deleted = run(line, cursor, `d${object}`).state;
      expect(deleted.register.text).not.toBe('');
      expect(deleted.line.length).toBe(line.length - deleted.register.text.length);
      expect(run(line, cursor, `y${object}`).state).toMatchObject({ mode: 'normal', line, cursor: line.indexOf(deleted.register.text), register: deleted.register });
      expect(run(line, cursor, `c${object}`).state).toMatchObject({ mode: 'insert', line: deleted.line, cursor: line.indexOf(deleted.register.text), register: deleted.register });
      // visual mode selects the same text
      expect(run(line, cursor, `v${object}y`).state.register).toEqual(deleted.register);
    }
  });

  it('only goes to an object that is empty', () => {
    for (const [line, cursor, keys, cursorAfter] of [['()', 0, 'di(', 1], ['x = ""', 0, 'di"', 5], ['x = ""', 0, 'yi"', 5], ['f() x', 0, 'yib', 2]] as const) {
      const { state } = run(line, cursor, keys);
      expect(state).toMatchObject({ mode: 'normal', line, cursor: cursorAfter, register: { text: '', linewise: false }, lastChange: null });
      expect(state.undo).toHaveLength(0);
    }
  });
});

describe('vim: replace, case, indent, join', () => {
  it.each<Edit>([
    [LINE, 0, 'rX', 'Xoo bar baz', 0],
    [LINE, 10, 'rX', 'foo bar baX', 10],
    [LINE, 0, '3rX', 'XXX bar baz', 2],
    [LINE, 8, '3rX', 'foo bar XXX', 10],
    [LINE, 3, 'r_', 'foo_bar baz', 3],
    [LINE, 0, 'r ', ' oo bar baz', 0],
    [LINE, 0, 'r.', '.oo bar baz', 0],
    [LINE, 0, 'r3', '3oo bar baz', 0],
    [LINE, 0, 'rd', 'doo bar baz', 0],
    ['foo Bar', 0, '~', 'Foo Bar', 1],
    ['foo Bar', 0, '4~', 'FOO Bar', 4],
    ['foo Bar', 4, '9~', 'foo bAR', 6],
    ['foo Bar', 6, '~', 'foo BaR', 6],
    ['éa', 0, '~', 'Éa', 1],
    ['ß', 0, '~', 'ẞ', 0],
    ['ẞ', 0, '~', 'ß', 0],
    ['foo', 1, '>>', '  foo', 2],
    ['foo', 1, '3>>', '  foo', 2],
    ['  foo', 0, '>>', '    foo', 4],
    ['    foo', 5, '<lt><lt>', '  foo', 2],
    [' foo', 2, '<lt><lt>', 'foo', 0],
  ])('%j at %i: %s gives %j, cursor %i', (...row) => expectEdit(row));

  it.each<[string, number, string, number]>([
    [LINE, 8, '4rX', 8],
    [LINE, 0, 'r<Esc>', 0],
    ['', 0, 'rX', 0],
    ['', 0, '~', 0],
    ['', 0, '>>', 0],
    ['foo', 1, '<lt><lt>', 0],
    ['foo', 1, 'J', 1],
    ['foo', 1, '3J', 1],
    ['1.', 0, '~', 1],
    ['ŉ', 0, '~', 0],
  ])('%j at %i: %s leaves the line as it is', (line, cursor, keys, cursorAfter) => {
    const { state } = run(line, cursor, keys);
    expect(state).toMatchObject({ mode: 'normal', line, cursor: cursorAfter, pending: '' });
    expect(state.undo).toHaveLength(0);
  });
});

describe('vim: put', () => {
  it.each<Edit>([
    ['foo bar', 0, 'yiw$p', 'foo barfoo', 9],
    ['foo bar', 0, 'yiwwP', 'foo foobar', 6],
    ['foo bar', 0, 'yiwp', 'ffoooo bar', 3],
    ['foo bar', 0, 'yiwP', 'foofoo bar', 2],
    ['ab cd', 0, 'yiw3p', 'aabababb cd', 6],
    ['ab cd', 0, 'yiw2P', 'ababab cd', 3],
    ['ab', 0, 'yyp', 'aabb', 2],
    ['ab', 0, 'yyP', 'abab', 1],
    ['ab', 0, 'xp', 'ba', 1],
    ['abc', 1, 'xP', 'abc', 1],
  ])('%j at %i: %s gives %j, cursor %i', (line, cursor, keys, result, cursorAfter) => {
    expect(run(line, cursor, keys).state).toMatchObject({ mode: 'normal', line: result, cursor: cursorAfter });
  });

  it('writes a deleted line back as text', () => {
    const { state } = run('ab', 0, 'ddp');
    expect(state).toMatchObject({ line: 'ab', cursor: 1, register: { text: 'ab', linewise: true } });
    expect(run('ab', 0, 'ddP').state).toMatchObject({ line: 'ab', cursor: 1 });
  });

  it('does nothing while the register is empty', () => {
    for (const keys of ['p', 'P', '3p']) {
      const { state } = run(LINE, 4, keys);
      expect(state).toMatchObject({ line: LINE, cursor: 4, lastChange: null });
      expect(state.undo).toHaveLength(0);
    }
  });

  it('keeps the register over a put', () => {
    expect(run('ab', 0, 'yiwpp').state).toMatchObject({ line: 'aababb', register: { text: 'ab', linewise: false } });
  });
});

describe('vim: counts', () => {
  it.each<[string, number, string, string, number]>([
    ['a b c d e f g', 0, '3w', 'a b c d e f g', 6],
    ['a b c d e f g', 0, '2dw', 'c d e f g', 0],
    ['a b c d e f g', 0, 'd2w', 'c d e f g', 0],
    ['a b c d e f g', 0, '2d3w', 'g', 0],
    ['a b c d e f g', 0, '5x', ' d e f g', 0],
    ['a b c d e f g', 0, '10x', 'f g', 0],
    ['a b c d e f g', 0, '12l', 'a b c d e f g', 12],
    ['a b c d e f g', 12, '10h', 'a b c d e f g', 2],
    ['a b c d e f g', 6, '0', 'a b c d e f g', 0],
    ['a b c d e f g', 6, 'd0', 'd e f g', 0],
    ['a b c d e f g', 0, 'd10l', 'f g', 0],
    ['a b c d e f g', 0, 'x3.', 'c d e f g', 0],
  ])('%j at %i: %s gives %j, cursor %i', (line, cursor, keys, result, cursorAfter) => {
    expect(run(line, cursor, keys).state).toMatchObject({ mode: 'normal', line: result, cursor: cursorAfter, pending: '' });
  });

  it('survives a count that is far too large', () => {
    const many = '9'.repeat(40);
    expect(run(LINE, 0, `${many}x`).state.line).toBe('');
    expect(run(LINE, 0, `${many}w`).state.cursor).toBe(10);
    expect(run(LINE, 0, `d${many}w`).state.line).toBe('');
    expect(run(LINE, 0, `${many}u`).state.line).toBe(LINE);
    expect(run('ab', 0, `yy${many}p`).state.line.length).toBeLessThanOrEqual(100_000);
    expect(run('ab', 0, `${many}ix<Esc>`).state.line.length).toBeLessThanOrEqual(100_000);
    expect(run('ab', 0, `v${many}>`).state.line.length).toBeLessThanOrEqual(100_000);
  });
});

describe('vim: undo and redo', () => {
  it('goes back and forth through several changes', () => {
    const lines = (keys: string) => run(LINE, 0, keys).state.line;
    expect(lines('dwdw')).toBe('baz');
    expect(lines('dwdwu')).toBe('bar baz');
    expect(lines('dwdwuu')).toBe(LINE);
    expect(lines('dwdwuuu')).toBe(LINE);
    expect(lines('dwdwuu<C-r>')).toBe('bar baz');
    expect(lines('dwdwuu<C-r><C-r>')).toBe('baz');
    expect(lines('dwdwuu<C-r><C-r><C-r>')).toBe('baz');
    expect(lines('dwdwuu<C-r>u')).toBe(LINE);
  });

  it('takes a count', () => {
    expect(run(LINE, 0, 'xxx3u').state.line).toBe(LINE);
    expect(run(LINE, 0, 'xxx2u').state.line).toBe('oo bar baz');
    expect(run(LINE, 0, 'xxx9u').state.line).toBe(LINE);
    expect(run(LINE, 0, 'xxx3u2<C-r>').state.line).toBe('o bar baz');
    expect(run(LINE, 0, 'xxx3u9<C-r>').state.line).toBe(' bar baz');
  });

  it('forgets what was undone once the line is changed again', () => {
    const { state } = run(LINE, 0, 'dwux<C-r>');
    expect(state.line).toBe('oo bar baz');
    expect(state.redo).toHaveLength(0);
    expect(run(LINE, 0, 'dwuxu').state.line).toBe(LINE);
  });

  it('does nothing without a history', () => {
    expect(run(LINE, 4, 'u').state).toMatchObject({ line: LINE, cursor: 4 });
    expect(run(LINE, 4, '<C-r>').state).toMatchObject({ line: LINE, cursor: 4 });
    expect(run(LINE, 4, 'wbyiwu').state).toMatchObject({ line: LINE, cursor: 4 });
  });

  it('puts the cursor back where the change began', () => {
    expect(run(LINE, 0, 'wdw0u').state).toMatchObject({ line: LINE, cursor: 4 });
    expect(run(LINE, 0, 'wdw0u$<C-r>').state).toMatchObject({ line: 'foo baz', cursor: 4 });
    expect(run(LINE, 6, 'db$u').state).toMatchObject({ line: LINE, cursor: 4 });
    expect(run(LINE, 4, 'rXlllu').state).toMatchObject({ line: LINE, cursor: 4 });
    expect(run(LINE, 4, 'vlld0u').state).toMatchObject({ line: LINE, cursor: 4 });
  });

  it('puts the cursor not behind the first non-blank after a command on the whole line', () => {
    expect(run('  foo bar', 6, 'ddu').state).toMatchObject({ line: '  foo bar', cursor: 2 });
    expect(run('  foo bar', 1, 'ddu').state).toMatchObject({ line: '  foo bar', cursor: 1 });
    expect(run('  foo bar', 6, 'ccx<Esc>u').state).toMatchObject({ line: '  foo bar', cursor: 2 });
    expect(run('  foo bar', 6, '>>$u').state).toMatchObject({ line: '  foo bar', cursor: 2 });
    expect(run('  foo bar', 6, 'Vdu').state).toMatchObject({ line: '  foo bar', cursor: 0 });
  });

  it('treats everything typed in one go as one change', () => {
    expect(run(LINE, 5, 'ciwxyz<Esc>').state).toMatchObject({ line: 'foo xyz baz', cursor: 6 });
    expect(run(LINE, 5, 'ciwxyz<Esc>u').state).toMatchObject({ line: LINE, cursor: 4 });
    expect(run(LINE, 5, 'ciwxyz<Esc>u<C-r>').state.line).toBe('foo xyz baz');
    expect(run('foo', 0, 'Ahello<Esc>u').state).toMatchObject({ line: 'foo', cursor: 2 });
    expect(run('foo', 0, 'Ahello<Esc>u<C-r>').state.line).toBe('foohello');
    expect(run('foo', 0, 'A<Esc>').state.undo).toHaveLength(0);
    expect(run('foo', 0, 'Ax<BS><Esc>').state.undo).toHaveLength(0);
  });

  it('undoes the first text typed into a new prompt', () => {
    const typed = feed(createVim(), 'hello<Esc>').state;
    expect(typed).toMatchObject({ mode: 'normal', line: 'hello', cursor: 4 });
    expect(feed(typed, 'u').state.line).toBe('');
    expect(feed(typed, 'u<C-r>').state.line).toBe('hello');
  });

  it.each(['rX', '~', '3~', 'yiwP', '>>', 'D', 'x', 'vld', 'Vd', 'vU', 'v>', 'ywvp'])('takes back %s', (keys) => {
    const changed = run('  foo bar', 3, keys).state;
    expect(changed.line).not.toBe('  foo bar');
    expect(changed.undo).toHaveLength(1);
    expect(run('  foo bar', 3, `${keys}u`).state.line).toBe('  foo bar');
    expect(run('  foo bar', 3, `${keys}u<C-r>`).state.line).toBe(changed.line);
  });
});

describe('vim: repeat with .', () => {
  it.each<[string, number, string, string, number]>([
    // deletes
    ['a b c d', 0, 'dw.', 'c d', 0],
    ['a b c d', 0, 'dw..', 'd', 0],
    ['a b c d e', 0, 'd2w.', 'e', 0],
    ['a b c d e f', 0, 'dw2.', 'd e f', 0],
    ['a b c d e f', 0, 'dw2..', 'f', 0],
    ['abcdefgh', 0, 'x.', 'cdefgh', 0],
    ['abcdefgh', 0, '2x.', 'efgh', 0],
    ['abcdefgh', 0, '2x3.', 'fgh', 0],
    ['abcdefgh', 0, '2x3..', '', 0],
    ['abcdefgh', 7, 'X.', 'abcdeh', 5],
    ['axbxcx', 0, 'dfx.', 'cx', 0],
    ['axbxcx', 0, 'dtx.', 'xcx', 0],
    ['foo bar baz', 0, 'diww.', '  baz', 1],
    ['foo bar baz', 0, 'dawdaw', 'baz', 0],
    ['foo bar baz', 0, 'daw.', 'baz', 0],
    ['(a) (b)', 1, 'di(f(.', '() ()', 4],
    ['foo bar baz', 4, 'D0.', '', 0],
    ['foo', 0, 'dd.', '', 0],
    // replace, case, put, indent
    ['abc', 0, 'rXl.', 'XXc', 1],
    ['abcd', 0, '2rXl.', 'XXXX', 3],
    ['abcd', 0, 'rXl3.', 'XXXX', 3],
    ['abc', 0, '~.', 'ABc', 2],
    ['abcdef', 0, '2~.', 'ABCDef', 4],
    ['ab', 0, 'yiwp.', 'aababb', 4],
    ['ab', 0, 'yiwP.', 'aabbab', 2],
    ['a', 0, '>>.', '    a', 4],
    ['      a', 0, '<lt><lt>.', '  a', 2],
    // changes with typed text
    ['foo bar baz', 0, 'cwxy<Esc>w.', 'xy xy baz', 4],
    ['foo bar baz', 0, 'cwxy<Esc>w.w.', 'xy xy xy', 7],
    ['foo bar baz', 0, 'ciwX<Esc>ww.', 'X bar X', 6],
    ['foo bar', 0, 'cwabx<BS>c<Esc>w.', 'abc abc', 6],
    ['foo bar', 0, 'cwab<Left>X<Esc>w.', 'aXb aXb', 6],
    ['"a" "b"', 0, 'ci"x y<Esc>f";.', '"x y" "x y"', 9],
    ['abcdef', 0, 'sX<Esc>l.', 'XXcdef', 1],
    ['abcdef', 0, '2sX<Esc>l.', 'XXef', 1],
    ['foo bar', 0, 'Cx<Esc>0.', 'x', 0],
    ['foo', 0, 'Sbar<Esc>.', 'bar', 2],
    // inserts
    ['x', 0, 'Aab<Esc>.', 'xabab', 4],
    ['x', 0, 'Aab<Esc>3.', 'xabababab', 8],
    ['x', 0, 'Aab<Esc>3..', 'x' + 'ab'.repeat(7), 14],
    ['x', 0, 'i-<Esc>.', '--x', 0],
    ['ab', 0, 'a-<Esc>.', 'a--b', 2],
    ['ab', 1, 'I-<Esc>.', '--ab', 0],
    ['ab', 0, 'o!<Esc>.', 'ab!!', 3],
    ['ab', 0, '3ix<Esc>.', 'xxxxxxab', 4],
    ['ab', 0, '3ix<Esc>2.', 'xxxxxab', 3],
    // not changes: motions, yanks, undo
    ['ab cd', 0, 'xyww.', 'b d', 2],
    ['abc', 0, 'xu.', 'bc', 0],
    ['abc', 0, 'x$h.', 'c', 0],
    ['abc', 1, '.', 'abc', 1],
    ['abc', 1, '3.', 'abc', 1],
    ['abc', 1, 'yl.', 'abc', 1],
    ['abc', 1, 'i<Esc>.', 'abc', 0],
    // commands from visual mode work on as much text again
    ['abcdef', 0, 'vld.', 'ef', 0],
    ['abcde', 0, 'vlld.', '', 0],
    ['abcdef', 0, 'vd.', 'cdef', 0],
    ['abcdef', 0, 'vlU$.', 'ABcdeF', 5],
    ['abcdef', 0, 'vl~ll.', 'ABCDef', 2],
    ['abcdef', 0, 'vlrxll.', 'xxxxef', 2],
    ['abcdef', 0, 'vlcXY<Esc>l.', 'XYXYef', 3],
    ['a', 0, 'v>.', '    a', 4],
    ['abc', 0, 'Vd.', '', 0],
  ])('%j at %i: %s gives %j, cursor %i', (line, cursor, keys, result, cursorAfter) => {
    const { state, actions } = run(line, cursor, keys);
    expect(state).toMatchObject({ mode: 'normal', line: result, cursor: cursorAfter, pending: '' });
    expect(types(actions).every((type) => type === 'none' || type === 'pass')).toBe(true);
  });

  it('is one undo step like the change it repeats', () => {
    expect(run('foo bar baz', 0, 'cwxy<Esc>w.u').state.line).toBe('xy bar baz');
    expect(run('foo bar baz', 0, 'cwxy<Esc>w.uu').state.line).toBe('foo bar baz');
    expect(run('abcdef', 0, '2x.u').state.line).toBe('cdef');
    expect(run('x', 0, 'Aab<Esc>3.u').state.line).toBe('xab');
  });

  it('repeats on another line', () => {
    const changed = run('foo bar', 0, 'cwnew<Esc>').state;
    const recalled = vimSetLine(feed(changed, 'k').state, 'old prompt', 4);
    expect(feed(recalled, '.').state).toMatchObject({ line: 'old new', cursor: 6 });
  });

  it('keeps the removal of a change whose typed text cannot be told', () => {
    // The space behind "ab" was there before: the line no longer differs by one insertion.
    const messy = run('foo bar baz', 0, 'cwab<Right><BS><Esc>').state;
    expect(messy).toMatchObject({ line: 'abbar baz', cursor: 1, lastChange: { keys: 'cw', text: '' } });
    expect(feed(messy, 'w.').state).toMatchObject({ line: 'abbar ', cursor: 5 });
  });

  it('does not remember an insert whose text cannot be told', () => {
    const before = run('foo bar', 0, 'x').state;
    const messy = feed(before, 'A<Left><BS>!<Esc>').state;
    expect(messy.line).toBe('oo b!r');
    expect(messy.lastChange).toEqual(before.lastChange);
  });
});

describe('vim: visual mode', () => {
  it('starts at the cursor and extends with motions', () => {
    expect(run('abcdef', 2, 'v').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 2 });
    expect(run('abcdef', 2, 'vl').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 3 });
    expect(run('abcdef', 2, 'vh').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 1 });
    expect(run('abcdef', 2, 'v$').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 5 });
    expect(run('abcdef', 2, 'v0').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 0 });
    expect(run('abcdef', 2, 'v99l').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 5 });
    expect(run(LINE, 0, 'vw').state).toMatchObject({ mode: 'visual', anchor: 0, cursor: 4 });
    expect(run(LINE, 0, 'v2e').state).toMatchObject({ mode: 'visual', anchor: 0, cursor: 6 });
    expect(run(LINE, 10, 'vb').state).toMatchObject({ mode: 'visual', anchor: 10, cursor: 8 });
    expect(run(LINE, 0, 'vfz').state).toMatchObject({ mode: 'visual', anchor: 0, cursor: 10 });
    expect(run(LINE, 0, 'vfq').state).toMatchObject({ mode: 'visual', anchor: 0, cursor: 0 });
    expect(run(LINE, 0, 'v<Right><Right>').state).toMatchObject({ mode: 'visual', anchor: 0, cursor: 2 });
    expect(run(NESTED, 2, 'v%').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 12 });
  });

  it.each<Edit>([
    ['abcdef', 2, 'vd', 'abdef', 2, 'c'],
    ['abcdef', 2, 'vx', 'abdef', 2, 'c'],
    ['abcdef', 0, 'vlld', 'def', 0, 'abc'],
    ['abcdef', 0, 'v2ld', 'def', 0, 'abc'],
    ['abcdef', 3, 'vhd', 'abef', 2, 'cd'],
    ['abcdef', 5, 'vd', 'abcde', 4, 'f'],
    ['abcdef', 0, 'v$d', '', 0, 'abcdef'],
    [LINE, 0, 'vwd', 'ar baz', 0, 'foo b'],
    [LINE, 0, 'ved', ' bar baz', 0, 'foo'],
    [LINE, 4, 'v$d', 'foo ', 3, 'bar baz'],
    [LINE, 4, 'v0d', 'ar baz', 0, 'foo b'],
    [LINE, 6, 'vbd', 'foo  baz', 4, 'bar'],
    [LIST, 0, 'vf,d', 'b,c,d', 0, 'a,'],
    [LIST, 0, 'vt,d', ',b,c,d', 0, 'a'],
    [LIST, 0, 'vf,;d', 'c,d', 0, 'a,b,'],
    ['a (b) c', 2, 'v%d', 'a  c', 2, '(b)'],
    [LINE, 5, 'viwd', 'foo  baz', 4, 'bar'],
    [LINE, 5, 'vawd', 'foo baz', 4, 'bar '],
    [QUOTED, 0, 'vi"d', 'say "" now', 5, 'hello world'],
    [CALL, 6, 'va[d', 'f(a, , d)', 5, '[b, {c}]'],
    [CALL, 6, 'Vi[d', 'f(a, [], d)', 6, 'b, {c}'],
    ['abc', 0, 'vlrx', 'xxc', 0],
    ['abc', 2, 'vhhr-', '---', 0],
    ['aBc', 0, 'vl~', 'Abc', 0],
    ['FOO bar', 0, 'veu', 'foo bar', 0],
    ['foo bar', 0, 'veU', 'FOO bar', 0],
    ['foo bar', 4, 'v$U', 'foo BAR', 4],
    ['foo', 1, 'v>', '  foo', 2],
    ['foo', 1, 'v2>', '    foo', 4],
    ['   foo', 4, 'v<lt>', ' foo', 1],
    ['   foo', 4, 'v2<lt>', 'foo', 0],
    ['abcdef', 1, 'vlohd', 'def', 0, 'abc'],
  ])('%j at %i: %s gives %j, cursor %i', (...row) => expectEdit(row));

  it('yanks and goes to the start of the selection', () => {
    expect(run(LINE, 0, 'vey').state).toMatchObject({ mode: 'normal', line: LINE, cursor: 0, register: { text: 'foo', linewise: false } });
    expect(run('foo bar', 6, 'vby').state).toMatchObject({ mode: 'normal', cursor: 4, register: { text: 'bar', linewise: false } });
    expect(run(CALL, 10, 'vi(y').state).toMatchObject({ mode: 'normal', cursor: 2, register: { text: 'a, [b, {c}], d' } });
    expect(run(LINE, 0, 'vey').state.undo).toHaveLength(0);
  });

  it.each<Edit>([
    [LINE, 0, 'vec', ' bar baz', 0, 'foo'],
    [LINE, 0, 'ves', ' bar baz', 0, 'foo'],
    [LINE, 6, 'vbc', 'foo  baz', 4, 'bar'],
    [LINE, 4, 'v$c', 'foo ', 4, 'bar baz'],
    [QUOTED, 7, 'vi"c', 'say "" now', 5, 'hello world'],
  ])('%j at %i: %s gives %j and types at %i', (...row) => expectEdit(row, 'insert'));

  it('replaces the selection with the register', () => {
    expect(run('foo bar', 0, 'yiwwvep').state).toMatchObject({ mode: 'normal', line: 'foo foo', cursor: 6, register: { text: 'bar', linewise: false } });
    expect(run('foo bar', 0, 'yiwwveP').state).toMatchObject({ mode: 'normal', line: 'foo foo', cursor: 6, register: { text: 'foo', linewise: false } });
    expect(run('foo bar', 0, 'yiwwve2p').state).toMatchObject({ line: 'foo foofoo', cursor: 9 });
    expect(run('foo bar', 0, 'yiwwvepu').state.line).toBe('foo bar');
    // with an empty register the selection just goes
    expect(run('abc', 0, 'vlp').state).toMatchObject({ mode: 'normal', line: 'c', cursor: 0, register: { text: 'ab' } });
  });

  it('selects text objects', () => {
    expect(run(LINE, 5, 'viw').state).toMatchObject({ mode: 'visual', anchor: 4, cursor: 6 });
    expect(run(LINE, 5, 'vaw').state).toMatchObject({ mode: 'visual', anchor: 4, cursor: 7 });
    expect(run(LINE, 5, 'v2iw').state).toMatchObject({ mode: 'visual', anchor: 4, cursor: 7 });
    expect(run(CALL, 10, 'va{').state).toMatchObject({ mode: 'visual', anchor: 9, cursor: 11 });
    expect(run(CALL, 0, 'vi(').state).toMatchObject({ mode: 'visual', anchor: 2, cursor: 15 });
    expect(run(QUOTED, 0, 'va"').state).toMatchObject({ mode: 'visual', anchor: 4, cursor: 17 });
    expect(run(LINE, 5, 'Viw').state).toMatchObject({ mode: 'visual', anchor: 4, cursor: 6 });
    // nothing there: the selection stays as it is
    expect(run(LINE, 5, 'vi(').state).toMatchObject({ mode: 'visual', anchor: 5, cursor: 5, pending: '' });
    expect(run('()', 0, 'vi(').state).toMatchObject({ mode: 'visual', anchor: 0, cursor: 0 });
    // between empty quotes vim selects the quotes
    expect(run('x = ""', 0, 'vi"').state).toMatchObject({ mode: 'visual', anchor: 5, cursor: 4 });
    expect(run('x = ""', 0, 'vi"d').state.line).toBe('x = ');
  });

  it('swaps the ends with o', () => {
    expect(run('abcdef', 1, 'vllo').state).toMatchObject({ mode: 'visual', anchor: 3, cursor: 1 });
    expect(run('abcdef', 1, 'vlloo').state).toMatchObject({ mode: 'visual', anchor: 1, cursor: 3 });
  });

  it('switches between the two visual modes and leaves them', () => {
    expect(run(LINE, 4, 'vv').state.mode).toBe('normal');
    expect(run(LINE, 4, 'vV').state.mode).toBe('visual-line');
    expect(run(LINE, 4, 'Vv').state.mode).toBe('visual');
    expect(run(LINE, 4, 'VV').state.mode).toBe('normal');
    expect(run(LINE, 4, 'vlV').state).toMatchObject({ mode: 'visual-line', anchor: 4, cursor: 5 });
    for (const keys of ['v<Esc>', 'V<Esc>', 'vll<Esc>']) {
      const { state, actions } = run(LINE, 4, keys);
      expect(state.mode).toBe('normal');
      expect(actions.at(-1)).toEqual({ type: 'none' });
    }
    expect(run(LINE, 4, 'vll<Esc>').state.cursor).toBe(6);
    expect(run(LINE, 4, 'vJ').state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4 });
    expect(run(LINE, 4, 'VJ').state).toMatchObject({ mode: 'normal', line: LINE, cursor: 4 });
  });

  it('clears a pending key with Esc before it leaves', () => {
    const pending = run(LINE, 4, 'vf<Esc>');
    expect(pending.state).toMatchObject({ mode: 'visual', pending: '' });
    expect(feed(pending.state, '<Esc>').state.mode).toBe('normal');
  });

  it.each(['j', 'k', 'gg', 'G', '<Up>', '<Down>', '/', 'D', 'Y', '.'])('has no use for %s', (key) => {
    for (const enter of ['v', 'V']) {
      const { state, actions } = run(LINE, 4, `${enter}l${key}`);
      expect(state).toMatchObject({ mode: enter === 'v' ? 'visual' : 'visual-line', line: LINE, anchor: 4, cursor: 5 });
      expect(new Set(types(actions))).toEqual(new Set(['none']));
    }
  });

  it('works on an empty line', () => {
    for (const keys of ['vd', 'vy', 'v~', 'vU', 'vrx', 'vp', 'Vd', 'Vy', 'v>', 'viw', 'vl$']) {
      const { state } = run('', 0, keys);
      expect(state).toMatchObject({ line: '', cursor: 0, register: { text: '' } });
      expect(state.undo).toHaveLength(0);
    }
    expect(run('', 0, 'vc').state).toMatchObject({ mode: 'insert', line: '', cursor: 0 });
  });
});

describe('vim: visual-line mode', () => {
  it('selects the whole line wherever the cursor goes', () => {
    expect(run('foo bar', 3, 'V').state).toMatchObject({ mode: 'visual-line', anchor: 3, cursor: 3 });
    expect(run('foo bar', 3, 'Vw').state).toMatchObject({ mode: 'visual-line', cursor: 4 });
    for (const keys of ['Vd', 'Vx', 'Vwd', 'V0d', 'V$x']) {
      expect(run('foo bar', 3, keys).state).toMatchObject({ mode: 'normal', line: '', cursor: 0, register: { text: 'foo bar', linewise: true } });
    }
  });

  it.each<Edit>([
    ['foo bar', 3, 'VrX', 'XXXXXXX', 0],
    ['Foo Bar', 3, 'V~', 'fOO bAR', 0],
    ['Foo Bar', 3, 'Vu', 'foo bar', 0],
    ['Foo Bar', 3, 'VU', 'FOO BAR', 0],
    ['foo bar', 3, 'V>', '  foo bar', 2],
    ['  foo bar', 5, 'V<lt>', 'foo bar', 0],
  ])('%j at %i: %s gives %j, cursor %i', (...row) => expectEdit(row));

  it('yanks and goes to the start of the line', () => {
    expect(run('  foo bar', 5, 'Vy').state).toMatchObject({ mode: 'normal', line: '  foo bar', cursor: 0, register: { text: '  foo bar', linewise: true } });
  });

  it('changes the line', () => {
    expectEdit(['foo bar', 3, 'Vc', '', 0, 'foo bar'], 'insert');
    expectEdit(['foo bar', 3, 'Vs', '', 0, 'foo bar'], 'insert');
    expect(run('foo bar', 3, 'Vcnew<Esc>').state).toMatchObject({ mode: 'normal', line: 'new', cursor: 2 });
  });

  it('replaces the line with the register', () => {
    expect(run('foo bar', 0, 'yiwVp').state).toMatchObject({ mode: 'normal', line: 'foo', cursor: 0, register: { text: 'foo bar', linewise: true } });
    expect(run('foo bar', 0, 'yiwVP').state).toMatchObject({ line: 'foo', register: { text: 'foo', linewise: false } });
    // the cursor goes to the first non-blank of the new line
    expect(run('ab  cd', 2, 'yeVp').state).toMatchObject({ line: '  cd', cursor: 2 });
  });
});

describe('vim: characters outside the basic plane', () => {
  const FACE = 'a😀b';

  it.each<[string, number, string, string, number]>([
    [FACE, 0, 'l', FACE, 1],
    [FACE, 1, 'l', FACE, 3],
    [FACE, 3, 'h', FACE, 1],
    [FACE, 0, '$', FACE, 3],
    ['a😀', 0, '$', 'a😀', 1],
    ['a😀', 0, 'l', 'a😀', 1],
    ['a😀', 1, 'l', 'a😀', 1],
    [FACE, 0, 'f😀', FACE, 1],
    [FACE, 0, 'tb', FACE, 1],
    [FACE, 3, 'T😀', FACE, 3],
    [FACE, 3, 'Ta', FACE, 1],
    [FACE, 1, 'x', 'ab', 1],
    [FACE, 3, 'X', 'ab', 1],
    [FACE, 0, 'dl', '😀b', 0],
    [FACE, 0, '2x', 'b', 0],
    ['a😀', 1, 'x', 'a', 0],
    [FACE, 1, 'rx', 'axb', 1],
    ['ab', 0, 'r😀', '😀b', 0],
    ['abc', 0, '2r😀', '😀😀c', 2],
    [FACE, 1, '~', FACE, 3],
    [FACE, 1, 'vd', 'ab', 1],
    [FACE, 0, 'vld', 'b', 0],
    [FACE, 3, 'vhd', 'a', 0],
    [FACE, 1, 'xp', 'ab😀', 2],
    ['😀 😀', 0, 'dw', '😀', 0],
    ['x 𝒳𝒴 y', 0, 'w', 'x 𝒳𝒴 y', 2],
    ['x 𝒳𝒴 y', 2, 'e', 'x 𝒳𝒴 y', 4],
    ['x 𝒳𝒴 y', 2, 'diw', 'x  y', 2],
  ])('%j at %i: %s gives %j, cursor %i', (line, cursor, keys, result, cursorAfter) => {
    expect(run(line, cursor, keys).state).toMatchObject({ mode: 'normal', line: result, cursor: cursorAfter });
  });

  it('never leaves the cursor inside a character', () => {
    expect(vimSetLine(run(FACE, 0).state, FACE, 2).cursor).toBe(1);
    expect(vimSetLine(run('', 0).state, 'a😀', 99).cursor).toBe(1);
    expect(vimSetLine(createVim(), 'a😀', 2).cursor).toBe(1);
    expect(vimSetLine(createVim(), 'a😀', 99).cursor).toBe(3);
    expect(run(FACE, 1, 'a').state.cursor).toBe(3);
    expect(vimKey(createVim(FACE, 3), ESC).state.cursor).toBe(1);
  });
});

describe('vimSetLine', () => {
  it('clamps the cursor to the mode', () => {
    const normal = run('abc', 0).state;
    expect(vimSetLine(normal, 'hello', 99)).toMatchObject({ mode: 'normal', line: 'hello', cursor: 4 });
    expect(vimSetLine(normal, 'hello', 5).cursor).toBe(4);
    expect(vimSetLine(normal, 'hello', -5).cursor).toBe(0);
    expect(vimSetLine(normal, 'hello', Number.NaN).cursor).toBe(0);
    expect(vimSetLine(normal, 'hello', 2.7).cursor).toBe(2);
    expect(vimSetLine(normal, '', 3).cursor).toBe(0);
    const insert = createVim('abc');
    expect(vimSetLine(insert, 'hello', 99)).toMatchObject({ mode: 'insert', line: 'hello', cursor: 5 });
    expect(vimSetLine(insert, 'hello', -1).cursor).toBe(0);
    expect(vimSetLine(insert, '', 3).cursor).toBe(0);
  });

  it('keeps mode and register, clears pending and never changes its argument', () => {
    const state = deepFreeze(run(LINE, 0, 'yiwd').state);
    expect(state.pending).toBe('d');
    const next = vimSetLine(state, 'other', 2);
    expect(next).not.toBe(state);
    expect(next).toMatchObject({ mode: 'normal', line: 'other', cursor: 2, pending: '', register: { text: 'foo', linewise: false } });
    expect(state).toMatchObject({ line: LINE, cursor: 0, pending: 'd' });
  });

  it('keeps a visual selection inside the new line', () => {
    const visual = run('abcdef', 5, 'vh').state;
    expect(vimSetLine(visual, 'ab', 9)).toMatchObject({ mode: 'visual', cursor: 1, anchor: 1 });
    expect(vimSetLine(visual, '', 0)).toMatchObject({ mode: 'visual', cursor: 0, anchor: 0 });
  });

  it('starts a new undo history for a recalled prompt', () => {
    const asked = run(LINE, 0, 'xk');
    expect(asked.actions.at(-1)).toEqual({ type: 'history', direction: 'previous' });
    const recalled = vimSetLine(asked.state, 'older prompt', 0);
    expect(recalled).toMatchObject({ mode: 'normal', line: 'older prompt', cursor: 0 });
    expect(feed(recalled, 'u').state.line).toBe('older prompt');
    expect(feed(recalled, 'xu').state.line).toBe('older prompt');
    expect(feed(recalled, 'xuu').state.line).toBe('older prompt');
    const found = vimSetLine(run(LINE, 0, 'x/').state, 'found prompt', 0);
    expect(feed(found, 'u').state.line).toBe('found prompt');
  });

  it('counts any other change outside insert mode as one undo step', () => {
    const cleared = vimSetLine(run(LINE, 4, 'x').state, '', 0);
    expect(cleared).toMatchObject({ mode: 'normal', line: '', cursor: 0 });
    expect(feed(cleared, 'u').state).toMatchObject({ line: 'foo ar baz', cursor: 4 });
    expect(feed(cleared, 'uu').state.line).toBe(LINE);
    expect(feed(cleared, 'u<C-r>').state.line).toBe('');
    // only a key in between: the recall is over
    const edited = vimSetLine(run(LINE, 0, 'kl').state, 'edited', 0);
    expect(feed(edited, 'u').state.line).toBe(LINE);
  });

  it('leaves the undo history alone when the line stays the same', () => {
    const state = run(LINE, 0, 'x').state;
    expect(feed(vimSetLine(state, state.line, 3), 'u').state.line).toBe(LINE);
    expect(feed(vimSetLine(feed(state, 'k').state, state.line, 3), 'u').state.line).toBe(LINE);
  });
});

describe('vim: the state given to vimKey', () => {
  it('is never changed', () => {
    const start = run(LINE, 4, 'yiw').state;
    for (const keys of ['x', 'dw', 'ciw', 'p', 'v', 'vd', 'u', 'A', 'f', 'fz', '2', 'k', '.', '<Esc>', '<CR>', 'q']) {
      let state = start;
      for (const key of keysOf(keys)) {
        const copy = structuredClone(state);
        const result = vimKey(state, key);
        expect(state).toEqual(copy);
        expect(result.state).not.toBe(state);
        state = result.state;
      }
    }
  });
});

describe('vim: random keys', () => {
  const MODES = ['insert', 'normal', 'visual', 'visual-line'];
  const ACTIONS = ['none', 'history', 'search-history', 'pass'];
  const LINES = [
    '',
    'a',
    '   ',
    LINE,
    WORDS,
    UNICODE,
    CALL,
    QUOTED,
    PARENS,
    '  indented text here  ',
    "it's 'quoted' and `ticked`",
    'a\\"b" c\\\\"d"',
    ')( ][ }{',
    '"',
    'UPPER lower MiXeD ß',
    'tab\there',
    'x 😀 y 😀😀',
    '𝒳𝒴 (😀) "é"',
  ];
  const ALPHABET = [
    ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
    ...['\r', '\t', '\x7f', '\x12', '\x16', '\x03', '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1b[H', '\x1b[3~', '😀', 'é'],
  ];

  /** A small seeded generator, so that a failure can be repeated. */
  function generator(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const insidePair = (line: string, i: number) => i > 0 && line.codePointAt(i - 1)! > 0xffff;

  /** Says what is wrong with a state, or null. */
  function violation(state: VimState, action: VimAction): string | null {
    const { mode, line, cursor, anchor } = state;
    const last = Math.max(0, line.length - 1);
    if (!MODES.includes(mode)) return `mode ${mode}`;
    if (!ACTIONS.includes(action.type)) return `action ${action.type}`;
    if (/[\r\n]/.test(line)) return 'line break in the line';
    if (!Number.isInteger(cursor) || cursor < 0) return `cursor ${cursor}`;
    if (cursor > (mode === 'insert' ? line.length : last)) return `cursor ${cursor} behind the line of ${line.length}`;
    if (insidePair(line, cursor)) return `cursor ${cursor} inside a character`;
    if (mode.startsWith('visual') && (!Number.isInteger(anchor) || anchor < 0 || anchor > last || insidePair(line, anchor))) return `anchor ${anchor}`;
    if (mode === 'insert' && state.pending) return `pending ${state.pending} in insert mode`;
    if ((mode === 'insert') !== (state.insert !== null)) return 'insert session does not match the mode';
    if (typeof state.register.text !== 'string' || typeof state.register.linewise !== 'boolean') return 'register';
    if (!vimStatus(state).startsWith('-- ')) return 'status';
    return null;
  }

  it('never throw, never break the state, and all changes can be undone', () => {
    const random = generator(20261122);
    const pick = <T>(items: readonly T[]): T => itemAt(items, Math.floor(random() * items.length));
    for (let round = 0; round < 4000; round++) {
      const line = pick(LINES);
      const keys = Array.from({ length: 1 + Math.floor(random() * 40) }, () => (random() < 0.12 ? ESC : pick(ALPHABET)));
      const done: string[] = [];
      try {
        let state = createVim(line, Math.floor(random() * (line.length + 2)));
        const feedOne = (key: string) => {
          done.push(key);
          const result = press(state, key);
          state = result.state;
          const problem = violation(state, result.action);
          if (problem) throw new Error(problem);
        };
        keys.forEach(feedOne);
        // Back to normal mode, then all the way back and forth through the history.
        feedOne(ESC);
        feedOne(ESC);
        if (state.mode !== 'normal' || state.pending) throw new Error('Esc does not lead to normal mode');
        const final = state.line;
        const steps = state.undo.length;
        for (let n = 0; n < steps; n++) feedOne('u');
        if (state.line !== line) throw new Error(`undo ends at ${JSON.stringify(state.line)}`);
        for (let n = 0; n < steps; n++) feedOne('\x12');
        if (state.line !== final) throw new Error(`redo ends at ${JSON.stringify(state.line)}, not ${JSON.stringify(final)}`);
      } catch (error) {
        throw new Error(`${(error as Error).message}\n  line: ${JSON.stringify(line)}\n  keys: ${JSON.stringify(done)}`, { cause: error });
      }
    }
  });
});

describe('vim: the last edges', () => {
  it('leaves an insert it knows nothing about', () => {
    const state = vimKey({ ...createVim('ab'), insert: null }, ESC).state;
    expect(state).toMatchObject({ mode: 'normal', line: 'ab', cursor: 1 });
  });

  it('does not move with j and k in visual mode, where there is only one line', () => {
    const { state } = run(LINE, 4, 'vjk');
    expect(state).toMatchObject({ mode: 'visual', cursor: 4 });
  });

  it('skips escaped quotes when it looks for the quotes around the cursor', () => {
    expect(run('x "a\\"b" y', 6, 'di"').state.line).toBe('x "" y');
    // On an escaped quote that is never closed there is nothing to take.
    expect(run('x "a\\"', 5, 'di"').state.line).toBe('x "a\\"');
  });
});
