import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DENIED, FORBIDDEN, PLAN_DENIED } from '../src/approval.js';
import { describeCall, describeNestedCall, parseMcpName, renderError, renderResult, renderTodos, summarize, underCall } from '../src/display.js';
import { editorCommand, editorLaunch, editThroughFile, runEditor } from '../src/external-editor.js';
import { highlightLine, tokenize } from '../src/highlight.js';
import { KeySplitter, MAX_PASTE_CHARS, PASTE_END_WAIT_MS, PasteFilter } from '../src/input.js';
import { classicSequence, editorSequence, loadKeybindings, parseKey, type KeyStroke } from '../src/keybindings.js';
import { box, preview } from '../src/layout.js';
import { createLineEditor, endPosition, readHistory, remember, writeHistory, type LineEditor } from '../src/line-editor.js';
import { MarkdownStream } from '../src/markdown.js';
import { menuLines, multipleChoiceMenu, singleChoiceMenu } from '../src/menu.js';
import { PagerView } from '../src/pager.js';
import { Spinner } from '../src/spinner.js';
import { columnsOf, resolveIO, rowsOf } from '../src/terminal-io.js';
import { appendToJsonList, stripJsonComments, terminalSetup } from '../src/terminal-setup.js';
import { charWidth, cutStyled, errorMessage, markStyled, printable, showable, width, wrapPlain, wrapStyled } from '../src/text.js';
import {
  addThemes,
  COLOR,
  colorWanted,
  currentTheme,
  glyphsFor,
  GLYPH,
  PALETTE,
  pc,
  promptPaint,
  setColor,
  setTheme,
  showsUnicode,
  theme,
} from '../src/theme.js';

const plain = (text: string) => stripVTControlCharacters(text);
const scratch = (name: string) => mkdtempSync(join(tmpdir(), `brain-ui-${name}-`));
const colorAtStart = COLOR;

afterEach(() => {
  setColor(colorAtStart);
  setTheme('dark');
  vi.restoreAllMocks();
});

describe('menus as text and keys', () => {
  const key = (name: string, extra: Partial<KeyStroke> = {}): KeyStroke => ({ key: name, ctrl: false, alt: false, shift: false, ...extra });

  it('draws the rows with the selected one marked, and leaves hints out where there is no room', () => {
    const rows = menuLines([{ label: 'one', hint: 'the first' }, { label: 'two' }], 1, 60).map(plain);
    expect(rows).toEqual(['  one  the first', `${GLYPH.prompt} two`]);
    // Too narrow for any hint, and a hint that is cut.
    expect(menuLines([{ label: 'one', hint: 'the first' }], 0, 14).map(plain)).toEqual([`${GLYPH.prompt} one`]);
    expect(plain(menuLines([{ label: 'a', hint: 'x'.repeat(40) }], 0, 30)[0]!)).toBe(`${GLYPH.prompt} a  ${'x'.repeat(23)}…`);
  });

  it('moves with arrows, j/k and Tab, and picks with Enter, a digit or a key of its own', () => {
    const choices = [
      { label: 'Yes', value: 'yes', key: 'y' },
      { label: 'No', value: 'no' },
      { label: 'Later', value: 'later' },
    ];
    const menu = singleChoiceMenu(choices, 7); // an initial entry past the end means the last one
    expect(menu.keysHint).toContain('Enter to select');
    expect(menu.press('\r', key('enter'), false)).toEqual({ result: 'later', summary: 'Later' });
    expect(menu.press(undefined, key('down'), false)).toBe('redraw');
    expect(menu.press('\r', key('enter'), false)).toEqual({ result: 'yes', summary: 'Yes' });
    expect(menu.press('k', key('k'), false)).toBe('redraw');
    expect(plain(menu.rows(40).join('\n'))).toContain(`${GLYPH.prompt} Later`);
    expect(menu.press('j', key('j'), false)).toBe('redraw');
    expect(menu.press(undefined, key('tab'), false)).toBe('redraw');
    expect(menu.press(undefined, key('up'), false)).toBe('redraw');
    expect(menu.press('Y', key('y'), false)).toEqual({ result: 'yes', summary: 'Yes' });
    expect(menu.press('2', key('2'), false)).toEqual({ result: 'no', summary: 'No' });
    expect(menu.press('9', key('9'), false)).toBeUndefined();
    expect(menu.press('x', key('x'), false)).toBeUndefined();
    expect(menu.press(undefined, key('f5'), false)).toBeUndefined();
    expect(menu.press(undefined, undefined, false)).toBeUndefined();
    // Keys held with Ctrl or Alt are no answers; Ctrl+J is the Enter some terminals send.
    expect(menu.press(undefined, key('y', { ctrl: true }), false)).toBeUndefined();
    expect(menu.press(undefined, key('j', { alt: true }), false)).toBeUndefined();
    expect(menu.press('\n', key('j', { ctrl: true }), false)).toEqual({ result: 'yes', summary: 'Yes' });
    // While the user types a message, letters and digits are not answers, and j/k are not moves.
    expect(menu.press('y', key('y'), true)).toBeUndefined();
    expect(menu.press('j', key('j'), true)).toBeUndefined();
    expect(singleChoiceMenu(choices, -3).press('\r', key('enter'), false)).toEqual({ result: 'yes', summary: 'Yes' });
  });

  it('ticks entries with Space, a digit or a key, and confirms them with Enter', () => {
    const menu = multipleChoiceMenu([
      { label: 'apple', value: 1, hint: 'red' },
      { label: 'banana', value: 2, key: 'b' },
      { label: 'cherry', value: 3 },
    ]);
    expect(menu.keysHint).toContain('Space to tick');
    expect(menu.press('\r', key('enter'), false)).toEqual({ result: [], summary: 'none' });
    expect(menu.press(' ', key('space'), false)).toBe('redraw');
    expect(menu.press('b', key('b'), false)).toBe('redraw');
    expect(menu.press('3', key('3'), false)).toBe('redraw');
    expect(menu.press('3', key('3'), false)).toBe('redraw'); // the second time takes the tick away
    expect(menu.press('j', key('j'), false)).toBe('redraw');
    expect(menu.press(undefined, key('up'), false)).toBe('redraw');
    expect(plain(menu.rows(40).join('\n'))).toBe(`${GLYPH.prompt} [x] apple   red\n  [x] banana\n  [ ] cherry`);
    expect(menu.press('7', key('7'), false)).toBeUndefined();
    expect(menu.press(undefined, key('f5'), false)).toBeUndefined();
    expect(menu.press('b', key('b'), true)).toBeUndefined();
    expect(menu.press('\r', key('enter'), false)).toEqual({ result: [1, 2], summary: 'apple, banana' });
  });
});

describe('layout', () => {
  it('frames lines, at least as wide as asked and never wider than the screen', () => {
    const framed = box(['hello', 'a'], 40, 8).map(plain);
    expect(framed).toEqual([
      `${GLYPH.box[0]}${GLYPH.line.repeat(10)}${GLYPH.box[1]}`,
      `${GLYPH.bar} hello    ${GLYPH.bar}`,
      `${GLYPH.bar} a        ${GLYPH.bar}`,
      `${GLYPH.box[2]}${GLYPH.line.repeat(10)}${GLYPH.box[3]}`,
    ]);
    expect(plain(box(['x'.repeat(50)], 20)[0]!)).toHaveLength(19);
  });

  it('shortens long text to its first lines', () => {
    expect(preview('a\tb\nc\nd\ne\n\n')).toBe('a  b\nc\nd\n… +1 lines');
    expect(preview('x'.repeat(20), 3, 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('the spinner', () => {
  it('turns, counts the seconds, and leaves the hint out on a narrow screen', () => {
    const spinner = new Spinner('Thinking', 1000);
    expect(plain(spinner.text(80, 'Esc to stop', 3500))).toBe(`${GLYPH.spinner[0]} Thinking… (2s · Esc to stop)`);
    expect(plain(spinner.text(50, 'Esc to stop', 3500))).toBe(`${GLYPH.spinner[1]} Thinking…`);
    for (let i = 2; i < GLYPH.spinner.length; i++) spinner.text(80, '');
    expect(plain(spinner.text(40, ''))).toBe(`${GLYPH.spinner[0]} Thinking…`);
    expect(plain(new Spinner('Now').text(40, ''))).toBe(`${GLYPH.spinner[0]} Now…`);
  });
});

describe('the line editor and its history', () => {
  const editor = (history: string[] = []) => {
    const keys = new PassThrough();
    const rl = createLineEditor(keys, new PassThrough(), undefined);
    rl.history.push(...history);
    return rl;
  };

  it('remembers lines newest first, each once, and never an empty one', () => {
    const rl = editor(['b', 'a']);
    const saved: string[][] = [];
    rl.on('history', (lines: string[]) => saved.push([...lines]));
    remember(rl, 'a');
    remember(rl, 'a');
    remember(rl, '   ');
    remember(rl, 'c');
    expect(rl.history).toEqual(['c', 'a', 'b']);
    expect(saved).toEqual([['a', 'b'], ['c', 'a', 'b']]);
    for (let i = 0; i < 600; i++) remember(rl, `line ${i}`);
    expect(rl.history).toHaveLength(500);
    rl.close();
  });

  it('saves the history to a file and reads it back, without pasted placeholders', () => {
    const dir = scratch('history');
    const file = join(dir, 'deeper', 'history.json');
    writeHistory(file, ['one', '[Pasted text #1 +3 lines]', 'look at [Image #2]', 'two']);
    expect(readHistory(file)).toEqual(['one', 'two']);
    writeFileSync(file, JSON.stringify(['ok', 3, null, 'fine']));
    expect(readHistory(file)).toEqual(['ok', 'fine']);
    writeFileSync(file, '{"not": "a list"}');
    expect(readHistory(file)).toEqual([]);
    expect(readHistory(join(dir, 'missing.json'))).toEqual([]);
    // A folder where the file should be: nothing is saved, and nothing fails.
    mkdirSync(join(dir, 'taken.json'));
    expect(() => writeHistory(join(dir, 'taken.json'), ['x'])).not.toThrow();
  });

  it('reads and keeps the history of a line editor with a file', async () => {
    const dir = scratch('history-editor');
    const file = join(dir, 'history.json');
    writeFileSync(file, JSON.stringify(['earlier']));
    const keys = new PassThrough();
    const rl = createLineEditor(keys, new PassThrough(), file);
    expect(rl.history).toEqual(['earlier']);
    const answer = new Promise((resolve) => rl.question('', resolve));
    keys.write('later\r');
    expect(await answer).toBe('later');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(['later', 'earlier']);
    rl.close();
  });

  it('knows where the cursor ends up, also for an editor without its own way to tell', () => {
    const rl = editor();
    expect(endPosition(rl, 'abc', 80)).toEqual({ rows: 0, cols: 3 });
    const bare = { _getDisplayPos: undefined } as unknown as LineEditor; // an editor of another Node version
    expect(endPosition(bare, 'x'.repeat(25), 10)).toEqual({ rows: 2, cols: 5 });
    rl.close();
  });
});

describe('what the Terminal works on', () => {
  it('takes the real terminal and process where nothing else is given', () => {
    const io = resolveIO(undefined);
    expect(io.stdin).toBe(process.stdin);
    expect(io.stdout).toBe(process.stdout);
    expect(io.stderr).toBe(process.stderr);
    expect(io.env).toBe(process.env);
    expect(io.platform).toBe(process.platform);
    expect(io.events).toBe(process);
    expect(io.keybindingsFile()).toMatch(/keybindings\.json$/);
  });

  it('stops the process with SIGTSTP', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    resolveIO(undefined).suspend();
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTSTP');
  });

  it('runs the real editor where none is given', async () => {
    const dir = scratch('io-editor');
    const file = join(dir, 'f.txt');
    writeFileSync(file, 'x');
    const script = join(dir, 'editor.mjs');
    writeFileSync(script, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], 'edited');");
    expect(await resolveIO({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, platform: 'win32' }).runEditor(`"${process.execPath}" "${script}"`, file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('edited');
  });

  it('keeps what is given', () => {
    const events = new EventEmitter();
    const suspend = () => undefined;
    const runEditor = async () => true;
    const io = resolveIO({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: { A: '1' }, platform: 'linux', events, suspend, runEditor, keybindingsFile: () => 'k.json' });
    expect([io.env, io.platform, io.events, io.suspend, io.runEditor, io.keybindingsFile()]).toEqual([{ A: '1' }, 'linux', events, suspend, runEditor, 'k.json']);
  });

  it('reads the size of a screen, 80 by 24 where it does not say', () => {
    expect([columnsOf({ columns: 120 } as NodeJS.WriteStream), rowsOf({ rows: 50 } as NodeJS.WriteStream)]).toEqual([120, 50]);
    expect([columnsOf({} as NodeJS.WriteStream), rowsOf({} as NodeJS.WriteStream)]).toEqual([80, 24]);
  });
});

describe('the external editor', () => {
  it('is found in VISUAL, then EDITOR', () => {
    expect(editorCommand({ VISUAL: ' ', EDITOR: 'nano' })).toBe('nano');
    expect(editorCommand({})).toBeUndefined();
  });

  it('is started through the shell on Windows, and with the file as an argument elsewhere', () => {
    expect(editorLaunch('code --wait', 'C:\\a b\\f.md', 'win32')).toEqual({ command: 'code --wait "C:\\a b\\f.md"', args: [], shell: true });
    expect(editorLaunch('vim -u NONE', '/tmp/a b/f.md', 'linux')).toEqual({ command: '/bin/sh', args: ['-c', 'vim -u NONE "$@"', 'sh', '/tmp/a b/f.md'], shell: false });
  });

  it('tells whether the editor ended well', async () => {
    const dir = scratch('editor-run');
    const file = join(dir, 'f.txt');
    writeFileSync(file, 'x');
    const node = `"${process.execPath}"`;
    expect(await runEditor(`${node} -e "process.exit(0)"`, file, 'win32')).toBe(true);
    expect(await runEditor(`${node} -e "process.exit(3)"`, file, 'win32')).toBe(false);
    // An editor that cannot even be started.
    const failing = () => {
      const child = new EventEmitter();
      setImmediate(() => child.emit('error', new Error('ENOENT')));
      return child;
    };
    expect(await runEditor('vi', file, 'linux', failing as unknown as typeof import('node:child_process').spawn)).toBe(false);
  });

  it('edits a text through a file that is gone afterwards', async () => {
    let seen = '';
    const edited = await editThroughFile('before', '.txt', async (file) => {
      seen = file;
      expect(readFileSync(file, 'utf8')).toBe('before');
      writeFileSync(file, 'after');
      return true;
    });
    expect(edited).toBe('after');
    expect(seen).toMatch(/message\.txt$/);
    expect(existsSync(seen)).toBe(false);
    expect(await editThroughFile('x', '.md', async () => false)).toBeUndefined();
    expect(await editThroughFile('x', '.md', async () => Promise.reject(new Error('boom')))).toBeUndefined();
  });

  it('gives nothing back when no file can be made for it', async () => {
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    const nowhere = join(scratch('no-temp'), 'missing', 'deeper');
    try {
      process.env.TEMP = nowhere;
      process.env.TMP = nowhere;
      process.env.TMPDIR = nowhere;
      expect(await editThroughFile('x', '.md', async () => true)).toBeUndefined();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('colours and symbols', () => {
  it('wants colours only where they can be shown and a terminal or FORCE_COLOR asks for them', () => {
    expect(colorWanted(true, [{ isTTY: false }, { isTTY: true }], {})).toBe(true);
    expect(colorWanted(true, [{}], { FORCE_COLOR: '1' })).toBe(true);
    expect(colorWanted(true, [{}], {})).toBe(false);
    expect(colorWanted(false, [{ isTTY: true }], { FORCE_COLOR: '1' })).toBe(false);
  });

  it('switches every style on and off at once', () => {
    setColor(true);
    expect(pc.bold('x')).toBe('\x1b[1mx\x1b[22m');
    expect(theme.accent('x')).toMatch(/^\x1b\[38;5;141mx\x1b\[39m$/);
    setColor(false);
    expect(pc.bold('x')).toBe('x');
    expect(theme.accent('x')).toBe('x');
  });

  it('chooses the symbols by what the terminal can show', () => {
    expect(showsUnicode('win32', {})).toBe(false);
    expect(showsUnicode('win32', { WT_SESSION: '1' })).toBe(true);
    expect(showsUnicode('win32', { TERM_PROGRAM: 'vscode' })).toBe(true);
    expect(showsUnicode('linux', { TERM: 'linux' })).toBe(false);
    expect(showsUnicode('darwin', { TERM: 'xterm-256color' })).toBe(true);
    expect(glyphsFor(true).prompt).toBe('❯');
    expect(glyphsFor(false).prompt).toBe('>');
    expect(glyphsFor(false).spinner).toContain('\\');
  });

  it('paints the prompt in the colour of the session, the nearest ANSI one in an ANSI theme', () => {
    setColor(true);
    expect(promptPaint('red')('x')).toBe('\x1b[38;5;203mx\x1b[39m');
    expect(promptPaint(undefined)('x')).toBe(theme.accent('x'));
    expect(promptPaint('no such colour')('x')).toBe(theme.accent('x'));
    setTheme('dark-ansi');
    expect(promptPaint('red')('x')).toBe('\x1b[91mx\x1b[39m');
  });

  it('gives exact colours of a theme as the nearest of the 256 codes', () => {
    const dir = scratch('themes');
    writeFileSync(join(dir, 'exact.json'), JSON.stringify({ colors: { accent: '#ff0000' } }));
    expect(addThemes(dir)).toEqual([]);
    expect(setTheme('exact')).toBe(true);
    expect(PALETTE.accent).toBe(196);
    // The theme in use, read again, takes effect at once.
    writeFileSync(join(dir, 'exact.json'), JSON.stringify({ colors: { accent: '#00ff00' } }));
    addThemes(dir);
    expect(currentTheme()).toBe('exact');
    expect(PALETTE.accent).toBe(46);
  });

  it('reports a theme file that is a folder', () => {
    const dir = scratch('themes-folder');
    mkdirSync(join(dir, 'odd.json'));
    expect(addThemes(dir)[0]).toMatch(/^odd\.json: cannot be read as JSON \(EISDIR/);
  });
});

describe('Markdown and code in colour', () => {
  const render = (source: string, columns = 80) => {
    let out = '';
    const stream = new MarkdownStream({ write: (text) => (out += text), width: () => columns });
    stream.push(source);
    stream.end();
    return out;
  };

  it('styles inline markup with codes, and nothing more without colours', () => {
    setColor(true);
    const styled = render('**bold** *it* ~~gone~~ `code` [link](https://x.y) > not a quote\n# Head\n> quote\n');
    expect(styled).toContain('\x1b[1mbold\x1b[0m');
    expect(styled).toContain('\x1b[3mit\x1b[0m');
    expect(styled).toContain('\x1b[9mgone\x1b[0m');
    expect(styled).toMatch(/\x1b\[38;5;180mcode\x1b\[0m/);
    expect(styled).toMatch(/\x1b\[4;38;5;75mlink\x1b\[0m/);
    expect(styled).toContain('\x1b[2m(https://x.y)\x1b[0m');
    expect(styled).toMatch(/\x1b\[1;38;5;141mHead\x1b\[0m/);
    expect(styled).toContain('\x1b[2;3mquote\x1b[0m');
    expect(render('```\nplain code\n```\n')).toMatch(/\x1b\[38;5;180mplain code/);
    setColor(false);
    expect(render('**bold** `code`\n')).toBe('bold code\n');
  });

  it('highlights code with the colours of the theme', () => {
    setColor(true);
    expect(highlightLine('const x = 1;', 'js')).toBe('\x1b[38;5;176mconst\x1b[39m x = \x1b[38;5;215m1\x1b[39m;');
    setColor(false);
    expect(highlightLine('const x = 1;', 'js')).toBe('const x = 1;');
  });

  it('copes with markup cut at the end of a piece, and with markup that leads nowhere', () => {
    const pieces = (source: string, size: number) => {
      let out = '';
      const stream = new MarkdownStream({ write: (text) => (out += text), width: () => 80 });
      for (let i = 0; i < source.length; i += size) stream.push(source.slice(i, i + size));
      stream.end();
      return plain(out);
    };
    for (const size of [1, 2, 3, 100]) {
      expect(pieces('a `b`` c` d\n', size)).toBe('a b`` c d\n');
      expect(pieces('x \\* y \\q z\\\n', size)).toBe('x * y \\q z\\\n');
      expect(pieces('a ** b ** c\n', size)).toBe('a ** b ** c\n');
      expect(pieces('a ~ b ~~c~~\n', size)).toBe('a ~ b c\n');
      expect(pieces('wow! ![alt](pic.png)!\n', size)).toBe('wow! alt (pic.png)!\n');
      expect(pieces('[](https://only.url) [same](same)\n', size)).toBe('https://only.url same\n');
    }
  });

  it('renders lines that waited for their end, and tables with ragged rows', () => {
    expect(plain(render('12\n   \n- \n'))).toBe(`12\n\n${GLYPH.dot} \n`);
    expect(plain(render('| a |\n'))).toBe('| a |\n');
    const table = plain(render('| a | b |\n|---|---|\n| 1 |\n'));
    expect(table).toContain('│ 1 │   │');
  });
});

describe('text', () => {
  it('measures control, combining and wide characters', () => {
    expect([charWidth(0x07), charWidth(0x85), charWidth(0x301), charWidth(0xfe0f), charWidth(0x200d)]).toEqual([0, 0, 0, 0, 0]);
    for (const wide of [0x1100, 0x3042, 0xac00, 0xf900, 0xfe30, 0xff01, 0xffe0, 0x1f600, 0x20000]) expect(charWidth(wide)).toBe(2);
    expect(charWidth(0x41)).toBe(1);
  });

  it('gives characters the columns the line editor gives them, so the cursor stands where the text ends', () => {
    // Emoji shown as pictures take two columns (✅ ☕ 😀), those shown as text one (⚠ 🌡).
    expect([0x2705, 0x2615, 0x1f600, 0x26a0, 0x1f321].map(charWidth)).toEqual([2, 2, 2, 1, 1]);
    // A flag is two letters of two columns each; the parts of a joined emoji count one by one.
    expect(width('🇩🇪')).toBe(4);
    expect(width('👩‍💻')).toBe(4);
    // Zero width space and the joiners take none; the soft hyphen takes its column.
    expect([0x200b, 0x200d, 0x2060, 0xad].map(charWidth)).toEqual([0, 0, 0, 1]);
  });

  it('keeps a lone Esc out of styled text and wraps where spaces fall at the end of a row', () => {
    expect(cutStyled('ab\x1bcd'.repeat(3), 4)).toBe('abc…');
    expect(wrapStyled('a\x1b', 5)).toEqual(['a']);
    expect(markStyled('abc', [])).toBe('abc');
    expect(wrapPlain('abc   def', 4)).toEqual(['abc', 'def']);
  });

  it('shows the control characters of foreign text instead of letting the terminal obey them', () => {
    expect(showable('plain text\twith a tab\nand a line')).toBe('plain text\twith a tab\nand a line');
    expect(showable('a\x1b[2K\x1b[1Gb')).toBe('a^[[2K^[[1Gb');
    expect(showable('\x1b]52;c;aGk=\x07')).toBe('^[]52;c;aGk=^G');
    expect(showable('one\r\ntwo\rthree')).toBe('one\ntwo^Mthree');
    expect(showable('\x00\x08\x0b\x0c\x1f\x7f')).toBe('^@^H^K^L^_^?');
    expect(showable('\x9b31m \x85')).toBe('<U+009B>31m <U+0085>');
    expect(showable('a\u202Eb\u202Ac\u2066d\u2069')).toBe('a<U+202E>b<U+202A>c<U+2066>d<U+2069>');
    expect(showable('日本 é ‍')).toBe('日本 é ‍');
  });

  it('gives the message of an error, or what was thrown as text', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
  });
});

describe('keys and pastes', () => {
  it('reads the plus key and refuses nothing at all', () => {
    expect(parseKey('+')).toEqual([{ key: '+', ctrl: false, alt: false, shift: false }]);
    expect(parseKey('ctrl++')).toEqual([{ key: '+', ctrl: true, alt: false, shift: false }]);
    expect(parseKey('')).toBeUndefined();
  });

  it('writes reported keys the classic way where that way means the same', () => {
    expect(classicSequence('\x1b[32u')).toBe(' ');
    expect(classicSequence('\x1b[32;5u')).toBe('\x00');
    expect(classicSequence('\x1b[32;3u')).toBe('\x1b ');
    expect(classicSequence('\x1b[57419;5u')).toBe('\x1b[1;5A');
    expect(classicSequence('\x1b[57426;5u')).toBe('\x1b[3;5~');
    expect(editorSequence('\x1b[49;5u')).toBeUndefined(); // Ctrl+1 has no classic sequence
  });

  it('reads a keybindings file that is not JSON, with the reason', () => {
    const file = join(scratch('keys'), 'keybindings.json');
    writeFileSync(file, '{ nope');
    expect(loadKeybindings(file).problems[0]).toMatch(/cannot be read as JSON \(.+\); the usual keys apply/);
  });

  it('ignores an empty paste without a handler and a paste of nothing but control characters', async () => {
    const forwarded: string[] = [];
    const filter = new PasteFilter((text) => forwarded.push(text));
    filter.feed('\x1b[200~ \x1b[201~');
    filter.feed('\x1b[200~\x01\x02\x1b[201~');
    expect(forwarded).toEqual([]);
  });

  it('ends a marked paste whose end mark does not come, so the keys after it work again', () => {
    vi.useFakeTimers();
    try {
      const forwarded: Array<[string, boolean]> = [];
      const filter = new PasteFilter((text, pasted) => forwarded.push([text, pasted]));
      let empty = 0;
      filter.onEmptyPaste = () => empty++;
      filter.feed('\x1b[200~half a');
      vi.advanceTimersByTime(PASTE_END_WAIT_MS - 1);
      filter.feed(' paste'); // more of it: the wait begins again
      vi.advanceTimersByTime(PASTE_END_WAIT_MS - 1);
      expect(forwarded).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(forwarded).toEqual([['half a paste', true]]);
      filter.feed('x');
      expect(forwarded.at(-1)).toEqual(['x', false]);
      // A start mark alone is an empty paste once the wait is over.
      filter.feed('\x1b[200~');
      vi.advanceTimersByTime(PASTE_END_WAIT_MS);
      expect(empty).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finds an end mark cut into pieces, and ends a paste that grows too large', () => {
    const forwarded: Array<[string, boolean]> = [];
    const filter = new PasteFilter((text, pasted) => forwarded.push([text, pasted]));
    filter.feed('\x1b[200~ab');
    filter.feed('c\x1b[2');
    filter.feed('01');
    filter.feed('~d');
    expect(forwarded).toEqual([['abc', true], ['d', false]]);
    // The rest a character at a time, as a slow connection may bring it.
    filter.feed('\x1b[200~');
    for (const char of 'xy\x1b[201~') filter.feed(char);
    expect(forwarded.at(-1)).toEqual(['xy', true]);
    filter.feed('\x1b[200~');
    filter.feed('z'.repeat(MAX_PASTE_CHARS));
    expect(forwarded).toHaveLength(3);
    filter.feed('z');
    expect(forwarded.at(-1)).toEqual([`[Pasted text #1 ${MAX_PASTE_CHARS + 1} chars]`, true]);
    expect(filter.expand(forwarded.at(-1)![0])).toHaveLength(MAX_PASTE_CHARS + 1);
    filter.feed('typed');
    expect(forwarded.at(-1)).toEqual(['typed', false]);
  });

  it('has nothing to pass on when nothing is held back', () => {
    const keys: string[] = [];
    const splitter = new KeySplitter((key) => keys.push(key));
    splitter.flush();
    expect(keys).toEqual([]);
  });
});

describe('the transcript view', () => {
  const ctrl = (key: string) => ({ key, ctrl: true, alt: false, shift: false });
  const plainKey = (key: string, shift = false) => ({ key, ctrl: false, alt: false, shift });
  const lines = Array.from({ length: 40 }, (_, i) => `Line ${i} of text`);
  const status = (view: PagerView) => plain(view.render().at(-1)!);

  it('scrolls half a screen, and leaves keys with Alt alone', () => {
    const view = new PagerView('T', lines, 40, 11);
    view.key(ctrl('d'));
    expect(view.position).toBe(5);
    view.key(ctrl('u'));
    expect(view.position).toBe(0);
    expect(view.key({ key: 'q', ctrl: false, alt: true, shift: false })).toBe(true);
  });

  it('searches with capitals exactly, gives up with Ctrl+C or Ctrl+G, and leaves with Backspace on an empty term', () => {
    const view = new PagerView('T', [...lines, 'line 99 lower'], 100, 11);
    view.key(plainKey('/'), '/');
    for (const ch of 'Line 3') view.key(plainKey(ch), ch);
    view.key(plainKey('enter'));
    expect(status(view)).toContain('"Line 3": 1 of 11 found');
    view.key(plainKey('/'), '/');
    view.key(ctrl('c'));
    view.key(plainKey('/'), '/');
    view.key(ctrl('g'));
    view.key(plainKey('/'), '/');
    view.key(plainKey('x'), 'x');
    view.key(plainKey('backspace'));
    view.key(plainKey('backspace'));
    expect(status(view)).not.toMatch(/^\//);
    view.key(plainKey('/'), '/');
    view.key({ key: 'x', ctrl: true, alt: false, shift: false }, 'x'); // a key with Ctrl types nothing
    expect(status(view)).toBe('/');
  });

  it('searches again after a resize and steps from what is visible', () => {
    const view = new PagerView('T', lines, 100, 11);
    view.key(plainKey('/'), '/');
    for (const ch of 'of') view.key(plainKey(ch), ch);
    view.key(plainKey('enter'));
    view.key(plainKey('end'));
    view.resize(90, 11);
    expect(status(view)).toContain('"of": 40 found');
    view.key(plainKey('n', true));
    expect(status(view)).toContain('30 of 40');
    view.resize(90, 12);
    view.key(plainKey('home'));
    view.key(plainKey('n'));
    expect(status(view)).toContain('1 of 40');
  });

  it('starts a search from the top when nothing below was found', () => {
    const view = new PagerView('T', ['needle', ...lines], 40, 11, 'end');
    view.key(plainKey('/'), '/');
    for (const ch of 'needle') view.key(plainKey(ch), ch);
    view.key(plainKey('enter'));
    expect(view.position).toBe(0);
    view.resize(40, 10);
    view.key(plainKey('end'));
    view.key(plainKey('n'));
    expect(status(view)).toContain('1 of 1');
  });
});

describe('the highlighter on its edges', () => {
  it('keeps an open block from the caller, single characters, escapes and empty pieces', () => {
    expect(tokenize('still */ x', 'js', { until: '*/' })).toEqual([
      { type: 'comment', text: 'still */' },
      { type: 'plain', text: ' x' },
    ]);
    expect(tokenize("'a' 'b", 'rust').map((token) => token.type)).toEqual(['string', 'plain']);
    expect(tokenize('"a\\"b"', 'js')).toEqual([{ type: 'string', text: '"a\\"b"' }]);
    expect(tokenize('', 'js')).toEqual([]);
    expect(tokenize('name: x', 'yaml')).toEqual([
      { type: 'key', text: 'name' },
      { type: 'plain', text: ': x' },
    ]);
    expect(tokenize('a < b', 'html')).toEqual([{ type: 'plain', text: 'a < b' }]);
  });
});

describe('terminal setup on its edges', () => {
  const home = () => scratch('setup-home');
  const vscodeFile = (root: string, variant = 'Code') => join(root, 'AppData', 'Roaming', variant, 'User', 'keybindings.json');

  it('strips comments that do not end, and adds to lists with block comments', () => {
    expect(stripJsonComments('[1] /* open')).toBe('[1] ');
    expect(appendToJsonList('[ /* a */ 1 /* b */ ]', '2')).toBe('[ /* a */ 1, /* b */\n2\n]');
    expect(appendToJsonList('[1] /* end', '2')).toBe('[1,\n2\n] /* end');
    expect(appendToJsonList('[1]', '{"x": ')).toBeUndefined();
    expect(appendToJsonList('[1]', '3, 4')).toBeUndefined(); // two entries are not one
    expect(appendToJsonList('[1]', '"a,]"')).toBeUndefined(); // reading the result back would change the entry
    expect(appendToJsonList('[1]', '[3]')).toBe('[1,\n[3]\n]');
  });

  it('finds VSCodium, and adds next to a Shift+Enter binding that is not for the terminal', () => {
    const root = home();
    const file = vscodeFile(root, 'VSCodium');
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '[ { "key": "shift+enter", "command": "editor.action.insertLineAfter" } ]');
    const result = terminalSetup({ TERM_PROGRAM: 'vscode', VSCODE_GIT_ASKPASS_NODE: 'C:/VSCodium/codium.exe' }, root, 'win32');
    expect(result.done[0]).toBe(`Added Shift+Enter to ${file} (the file as it was: ${file}.bak). It works in new terminals of VSCodium.`);
  });

  it('finds Windsurf, and keeps away from a binding that is not an object or has no "when"', () => {
    const root = home();
    const file = vscodeFile(root, 'Windsurf');
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '[ "odd", { "key": "shift+enter", "command": "terminal.send" } ]');
    const result = terminalSetup({ TERM_PROGRAM: 'vscode', VSCODE_CWD: 'C:/Windsurf' }, root, 'win32');
    expect(result.done[0]).toContain('already has a binding for Shift+Enter');
  });

  it('leaves a file alone that it cannot read or add to', () => {
    const root = home();
    const file = vscodeFile(root);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '[1] // end\n[2]');
    expect(terminalSetup({ TERM_PROGRAM: 'vscode' }, root, 'win32').problems[0]).toContain('could not be read, so it was left alone');
    writeFileSync(file, '{ "key": "shift+enter" }');
    expect(terminalSetup({ TERM_PROGRAM: 'vscode' }, root, 'win32').problems[0]).toContain('is not a list of key bindings brain can add to');
  });

  it('reports an Alacritty file that cannot be written', () => {
    const root = home();
    const folder = join(root, 'AppData', 'Roaming', 'alacritty');
    mkdirSync(join(folder, '..'), { recursive: true });
    writeFileSync(folder, 'a file where the folder should be');
    const result = terminalSetup({ ALACRITTY_WINDOW_ID: '1' }, root, 'win32');
    expect(result.problems[0]).toMatch(/could not be written \(.+\)\. Add to/);
  });

  it('sets Zed up on Windows, and leaves its keymap alone where it cannot read or change it', () => {
    const root = home();
    const folder = join(root, 'AppData', 'Roaming', 'Zed');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'keymap.json');
    expect(terminalSetup({ TERM_PROGRAM: 'zed' }, root, 'win32').done[0]).toBe(`Added Shift+Enter to ${file}.`);
    writeFileSync(file, '{ broken');
    expect(terminalSetup({ TERM_PROGRAM: 'zed' }, root, 'win32').problems[0]).toContain('could not be read');
    writeFileSync(file, '{}');
    expect(terminalSetup({ TERM_PROGRAM: 'zed' }, root, 'win32').problems[0]).toContain('is not a list');
    writeFileSync(file, '[ 1, { "context": "Editor", "bindings": { "shift-enter": "x" } }, { "context": "Terminal" }, { "bindings": 2 } ]');
    expect(terminalSetup({ TERM_PROGRAM: 'zed' }, root, 'win32').done[0]).toBe(`Added Shift+Enter to ${file} (the file as it was: ${file}.bak).`);
  });
});

describe('tool calls in the transcript', () => {
  const cwd = process.cwd();

  it('says what each tool does', () => {
    const call = (name: string, input: unknown) => plain(describeCall(name, input, 200)).slice(2);
    expect(call('read_file', { path: 'a.ts', offset: 10 })).toBe('Read a.ts from line 10');
    expect(call('read_file', {})).toBe('Read');
    expect(call('list_dir', {})).toBe('List .');
    expect(call('list_dir', { path: join(cwd, 'src') })).toBe('List src');
    expect(call('glob', { pattern: '*.ts' })).toBe('Find *.ts');
    expect(call('glob', { pattern: '*.ts', path: 'src' })).toBe('Find *.ts in src');
    expect(call('glob', {})).toBe('Find');
    expect(call('grep', { pattern: 'x' })).toBe('Search "x"');
    expect(call('grep', {})).toBe('Search ""');
    expect(call('edit_file', { path: 'b.ts' })).toBe('Edit b.ts');
    expect(call('write_file', {})).toBe('Write');
    expect(call('shell', {})).toBe('Run');
    expect(call('shell_output', { id: 'bg1' })).toBe('Output of bg1');
    expect(call('shell_stop', {})).toBe('Stop');
    expect(call('web_fetch', {})).toBe('Fetch');
    expect(call('web_search', {})).toBe('Search the web for ""');
    expect(call('view_image', { path: 'p.png' })).toBe('Look at p.png');
    expect(call('view_image', {})).toBe('Look at');
    expect(call('task', { description: 'look around' })).toBe('Task look around');
    expect(call('task', { description: 'fix it', type: 'general', background: true, isolation: 'worktree' })).toBe(
      'Task fix it (may change things, in the background, in a worktree of its own)',
    );
    expect(call('task', { type: 'reviewer' })).toBe('Task (reviewer)');
    expect(call('skill', { name: 'pdf', arguments: 'a.pdf' })).toBe('Skill pdf a.pdf');
    expect(call('skill', {})).toBe('Skill');
    expect(call('task_stop', { id: 't1' })).toBe('Stop sub-agent t1');
    expect(call('task_stop', {})).toBe('Stop sub-agent');
    expect(call('list_mcp_resources', { server: 'docs' })).toBe('List resources of docs');
    expect(call('list_mcp_resources', {})).toBe('List resources');
    expect(call('read_mcp_resource', { server: 'docs', uri: 'a://b' })).toBe('Read resource docs:a://b');
    expect(call('read_mcp_resource', {})).toBe('Read resource :');
    expect(call('custom', undefined)).toBe('custom');
    expect(call('custom', { path: 7 })).toBe('custom {"path":7}');
    expect(parseMcpName('mcp__only')).toBeUndefined();
    expect(plain(describeCall('read_file', { path: 'a' }))).toBe(`${GLYPH.bullet} Read a`);
  });

  it('shows the calls of sub-agents dimmed and indented by their level', () => {
    expect(plain(describeNestedCall('read_file', { path: 'a.ts' }))).toBe(`  ${GLYPH.bar} Read a.ts`);
    expect(plain(describeNestedCall('read_file', { path: 'a.ts' }, 'scout', 2, 100))).toBe(`  ${GLYPH.bar}   ${GLYPH.bar} scout: Read a.ts`);
    expect(plain(describeNestedCall('todo_write', {}, '', 0, 100))).toBe(`  ${GLYPH.bar} Tasks`);
  });

  it('sums up results', () => {
    const sum = (name: string, output: string) => plain(summarize(name, output));
    expect(sum('shell', `${FORBIDDEN} (Bash rm).`)).toBe('Forbidden by the rule Bash rm');
    expect(sum('shell', FORBIDDEN)).toBe('Forbidden by the rule');
    expect(sum('write_file', DENIED)).toBe('Denied');
    expect(sum('shell', PLAN_DENIED)).toBe('Not done: plan mode is on');
    expect(sum('read_file', '1\tonly')).toBe('1 line');
    expect(sum('list_dir', '(empty folder)')).toBe('empty');
    expect(sum('list_dir', 'a')).toBe('1 entry');
    expect(sum('glob', 'No files found')).toBe('no files');
    expect(sum('glob', 'a\nb\n… 3 more')).toBe('2 files');
    expect(sum('grep', 'a.ts:1:x')).toBe('1 match');
    expect(sum('grep', 'a.ts')).toBe('1 file');
    expect(sum('shell', '')).toBe('');
    expect(sum('shell_output', 'new text\nStill running')).toBe('new text\nStill running');
    expect(sum('shell_output', '\nExited with 0')).toBe('(no new output)\nExited with 0');
    expect(sum('shell_output', '')).toBe('(no new output)\n');
    expect(sum('web_fetch', 'just text')).toBe('just text');
    expect(sum('web_fetch', '')).toBe('');
    expect(sum('web_fetch', 'https://a (status 404)')).toBe('status 404, 0 characters');
    expect(sum('web_fetch', 'https://a (status 200)\n\nx')).toBe('status 200, 1 character');
    expect(sum('web_search', 'No results.')).toBe('no results');
    expect(sum('web_search', '1. only')).toBe('1 result');
    expect(sum('view_image', 'The image p.png (10 KB) is shown to the model.')).toBe('shown to the model (10 KB)');
    expect(sum('view_image', 'Cannot read p.png')).toBe('Cannot read p.png');
    expect(sum('anything', 'a\nb\nc\nd')).toBe('a\nb\nc\n… +1 lines');
  });

  it('shows the task list, results and errors under the call', () => {
    expect(plain(renderTodos([{ content: 'a', status: 'pending' }]))).toBe(`  ${GLYPH.todo} a`);
    expect(plain(renderResult('todo_write', { todos: [] }, 'Task list updated.'))).toBe(`  ${GLYPH.corner} empty`);
    expect(plain(renderResult('todo_write', undefined, 'Task list updated.'))).toBe(`  ${GLYPH.corner} empty`);
    expect(plain(renderResult('todo_write', {}, 'Something else'))).toBe(`  ${GLYPH.corner} Something else`);
    expect(plain(renderError('boom\nsecond'))).toBe(`  ${GLYPH.corner} boom\n    second`);
    expect(plain(underCall(''))).toBe(`  ${GLYPH.corner} `);
  });
});

describe('the last edges', () => {
  it('takes a bracketed paste that arrives in pieces, and pasted text that follows a line break', async () => {
    const forwarded: Array<[string, boolean]> = [];
    const filter = new PasteFilter((text, pasted) => forwarded.push([text, pasted]));
    filter.feed('\x1b[200~first ');
    filter.feed('half\x1b[201~');
    expect(forwarded).toEqual([['first half', true]]);
    filter.feed('a\r');
    filter.feed('b\rc');
    await new Promise((done) => setTimeout(done, 30));
    expect(forwarded.slice(1)).toEqual([['a', false], ['[Pasted text #1 +3 lines]', true]]);
    expect(filter.expand('[Pasted text #1 +3 lines]')).toBe('\nb\nc');
    filter.feed(`\x1b[200~${'y'.repeat(1200)}\x1b[201~`);
    expect(forwarded.at(-1)).toEqual(['[Pasted text #2 1200 chars]', true]);
  });

  it('writes a reported key without modifiers the classic way, and keeps the usual keys in their normal form', () => {
    expect(classicSequence('\x1b[57419u')).toBe('\x1b[A');
    for (const keys of loadKeybindings(join(scratch('no-file'), 'missing.json')).bindings.map((binding) => binding.keys)) {
      expect(parseKey(keys)?.map((stroke) => `${stroke.ctrl ? 'ctrl+' : ''}${stroke.alt ? 'alt+' : ''}${stroke.shift ? 'shift+' : ''}${stroke.key}`).join(' ')).toBe(keys);
    }
  });

  it('owes no blank line before the first line of an answer, and repeats the last search on an empty one', () => {
    let out = '';
    const stream = new MarkdownStream({ write: (text) => (out += text), width: () => 80 });
    stream.push('\n\nfirst\n');
    stream.end();
    expect(out).toBe('first\n');
    const view = new PagerView('T', ['a', 'b', 'a'], 80, 11);
    view.key({ key: '/', ctrl: false, alt: false, shift: false }, '/');
    view.key({ key: 'enter', ctrl: false, alt: false, shift: false });
    expect(plain(view.render().at(-1)!)).toContain('Nothing was searched for yet');
  });

  it('leaves control characters out of styled text and keeps codes that are no colours', () => {
    expect(cutStyled('a\x01b\x7fc'.repeat(3), 4)).toBe('abc…');
    expect(wrapStyled('ab\x1b[2Kcd', 2)).toEqual(['ab\x1b[2K', 'cd']);
    expect(wrapPlain('abc ', 3)).toEqual(['abc']);
  });

  it('reports "colors" that is no object, and takes a theme without colours as its base', () => {
    const dir = scratch('themes-colors');
    writeFileSync(join(dir, 'list.json'), JSON.stringify({ colors: [1, 2] }));
    writeFileSync(join(dir, 'bare.json'), JSON.stringify({ base: 'light' }));
    expect(addThemes(dir)).toEqual(['list.json: "colors" must be an object']);
    expect(setTheme('bare')).toBe(true);
    expect(PALETTE.accent).toBe(92);
  });
});

describe('printable', () => {
  it("keeps brain's colours and shows everything else that would act on the terminal", () => {
    const BS = String.fromCharCode(27);
    expect(printable(`${BS}[31mred${BS}[39m and ${BS}]52;c;aGk=${BS}[2K\r`)).toBe(`${BS}[31mred${BS}[39m and ^[]52;c;aGk=^[[2K^M`);
    expect(printable('plain')).toBe('plain');
  });
});
