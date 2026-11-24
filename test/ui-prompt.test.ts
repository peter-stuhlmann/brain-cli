import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PromptOptions } from '../src/input-area.js';
import { GLYPH } from '../src/theme.js';
import { footerRows, inputRows, outputRows } from './support/ui-screen.js';
import { openTty, type Tty, type TtyOptions } from './support/ui-tty.js';

let tty: Tty | undefined;
afterEach(() => {
  tty?.close();
  tty = undefined;
});

const scratch = (name: string) => mkdtempSync(join(tmpdir(), `brain-ui-${name}-`));

/** A chat terminal. */
function chat(options: TtyOptions & { historyFile?: string } = {}): Tty {
  tty = openTty(options);
  tty.term.chat = true;
  return tty;
}

/** Opens a prompt and waits until its status line is on the screen. */
async function ask(t: Tty, options: Partial<PromptOptions> = {}): Promise<{ answer: Promise<string | null> }> {
  const answer = t.term.prompt({ status: () => 'the status line', ...options });
  await t.waitFor((screen) => footerRows(screen).length > 0 && inputRows(screen).length > 0);
  return { answer }; // wrapped: an async function would wait for a promise it returns
}

const input = async (t: Tty) => inputRows(await t.screen()).join('\n');
const footer = async (t: Tty) => footerRows(await t.screen()).join('\n');
const P = GLYPH.prompt;

describe('the input line of the chat', () => {
  it('shows the prompt between two rules with the status line below, and gives the line back', async () => {
    const t = chat();
    const { answer } = await ask(t);
    expect(await input(t)).toBe(P);
    expect(await footer(t)).toBe('  the status line');
    await t.type('hello world');
    await t.waitFor(`${P} hello world`);
    await t.press('enter');
    expect(await answer).toBe('hello world');
    // What the prompt drew is gone again: the caller prints the message in its own way.
    expect(await t.screen()).toBe('');
  });

  it('moves the cursor and edits like the line editor', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('helo');
    await t.press('left', 'left');
    await t.type('l');
    await t.press('end', 'backspace', 'home', 'delete');
    await t.waitFor(`${P} ell`);
    await t.press('enter');
    expect(await answer).toBe('ell');
  });

  it('brings back earlier lines with the arrow keys, also from the history file of an earlier session', async () => {
    const historyFile = join(scratch('history'), 'history.json');
    writeFileSync(historyFile, JSON.stringify(['from before']));
    const t = chat({ historyFile });
    let { answer } = await ask(t);
    await t.type('new one');
    await t.press('enter');
    expect(await answer).toBe('new one');
    ({ answer } = await ask(t));
    await t.press('up', 'up');
    await t.waitFor(`${P} from before`);
    await t.press('down');
    await t.waitFor(`${P} new one`);
    await t.press('enter');
    expect(await answer).toBe('new one');
    expect(JSON.parse(readFileSync(historyFile, 'utf8'))).toEqual(['new one', 'from before']);
  });

  it('lists suggestions under the input, and Tab completes as far as they agree', async () => {
    const t = chat();
    const commands = [
      { value: '/model', label: '/model', hint: 'choose the model' },
      { value: '/mode', label: '/mode', hint: 'how changes are approved' },
    ];
    const { answer } = await ask(t, { suggest: (line) => (line.startsWith('/m') ? commands.filter((c) => c.value.startsWith(line)) : []) });
    await t.type('/m');
    await t.waitFor('choose the model');
    expect(footerRows(await t.screen())).toEqual(['  /model  choose the model', '  /mode   how changes are approved']);
    await t.press('tab');
    await t.waitFor(`${P} /mode`);
    await t.type('l');
    await t.press('tab'); // one suggestion left, and the line holds it already: nothing changes
    await t.waitFor(`${P} /model`);
    await t.press('enter');
    expect(await answer).toBe('/model');
  });

  it('takes the best suggestion for a match in the middle, and says how many more there are', async () => {
    const t = chat();
    const files = Array.from({ length: 8 }, (_, i) => ({ value: `@src/file${i}.ts `, label: `src/file${i}.ts` }));
    const { answer } = await ask(t, { suggest: (line) => (line === '@fi' ? files : []) });
    await t.type('@fi');
    await t.waitFor('… 2 more');
    await t.press('tab');
    await t.waitFor(`${P} @src/file0.ts`);
    // With the cursor inside the line, Tab completes nothing.
    await t.press('left', 'tab');
    await t.press('enter');
    expect(await answer).toBe('@src/file0.ts ');
  });

  it('lists queued messages, the status of several lines and the extra lines under the input', async () => {
    const t = chat();
    const queue = ['first', 'second  with\nbreaks', 'third', 'fourth'];
    const { answer } = await ask(t, { status: () => 'one\ntwo', queued: () => queue, extra: () => ['extra a\nextra b'] });
    expect(footerRows(await t.screen())).toEqual([
      `  ${GLYPH.corner} queued: first`,
      `  ${GLYPH.corner} queued: second with breaks`,
      `  ${GLYPH.corner} queued: third`,
      '    … 1 more',
      '  one',
      '  two',
      'extra a',
      'extra b',
    ]);
    t.term.cancelQuestion();
    expect(await answer).toBeNull();
  });

  it('shows shell mode for a line that starts with "!"', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('!ls');
    await t.waitFor('shell mode: the command runs on your computer');
    expect(await input(t)).toBe('! !ls');
    await t.press('enter');
    expect(await answer).toBe('!ls');
  });

  it('marks a further line of a message, and the lines before it; only the last ones where the screen is small', async () => {
    const t = chat({ rows: 14 });
    const preface = Array.from({ length: 6 }, (_, i) => `line ${i + 1}`);
    const { answer } = await ask(t, { continuation: true, preface });
    expect(inputRows(await t.screen())).toEqual([`${GLYPH.more} … 3 lines above`, `${GLYPH.more} line 4`, `${GLYPH.more} line 5`, `${GLYPH.more} line 6`, `${GLYPH.more}`]);
    await t.type('last');
    await t.press('enter');
    expect(await answer).toBe('last');
  });

  it('gives the rules and the prompt the colour of the session', async () => {
    const t = chat();
    t.term.promptColor = 'red';
    const { setColor, COLOR } = await import('../src/theme.js');
    const before = COLOR;
    setColor(true);
    try {
      const { answer } = await ask(t);
      expect((await t.style('─')).fg).toBe(203);
      expect((await t.style(P)).fg).toBe(203);
      t.term.cancelQuestion();
      expect(await answer).toBeNull();
    } finally {
      setColor(before);
    }
  });
});

describe('messages of several lines', () => {
  it('starts a new line with Ctrl+J, Shift+Enter and Alt+Enter, and Backspace joins them again', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('one');
    await t.press('ctrl+j');
    await t.type('two');
    await t.press('shift+enter');
    await t.type('three');
    await t.press('alt+enter');
    await t.waitFor(`${GLYPH.more} three`);
    expect(inputRows(await t.screen())).toEqual([`${GLYPH.more} one`, `${GLYPH.more} two`, `${GLYPH.more} three`, GLYPH.more]);
    await t.press('backspace');
    await t.waitFor((screen) => inputRows(screen).at(-1) === `${GLYPH.more} three`);
    await t.press('enter');
    expect(await answer).toBe('one\ntwo\nthree');
  });

  it('splits what is typed into it at its line breaks, also in the middle of a line', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('ab');
    await t.press('left');
    t.term.typeInto('1\r\n2\n3');
    expect(t.term.currentLine).toBe('a1\n2\n3b');
    await t.press('enter');
    expect(await answer).toBe('a1\n2\n3b');
  });

  it('keeps a paste of several lines behind a placeholder, and gives the text back on request', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.paste('line one\nline two\nline three');
    await t.waitFor('[Pasted text #1 +3 lines]');
    await t.press('enter');
    const message = await answer;
    expect(message).toBe('[Pasted text #1 +3 lines]');
    expect(t.term.expandPastes(message!)).toBe('line one\nline two\nline three');
  });

  it('asks for an image on Ctrl+V, Alt+V and a paste without text', async () => {
    const t = chat();
    const asked: boolean[] = [];
    t.term.onPasteImage = (byKey) => asked.push(byKey);
    const { answer } = await ask(t);
    await t.press('ctrl+v', 'alt+v');
    await t.paste('');
    expect(asked).toEqual([true, true, false]);
    t.term.inputLocked = true;
    await t.paste(''); // not while the model works and no input line is shown
    expect(asked).toHaveLength(3);
    t.term.inputLocked = false;
    t.term.cancelQuestion();
    await answer;
  });

  it('passes Ctrl+V on to the line editor where nothing asks for images', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('ab');
    await t.press('ctrl+v'); // nothing bound does anything with it
    await t.press('enter');
    expect(await answer).toBe('ab');
  });
});

describe('the search through earlier input (Ctrl+R)', () => {
  async function withHistory(lines: string[]): Promise<Tty> {
    const historyFile = join(scratch('search'), 'history.json');
    writeFileSync(historyFile, JSON.stringify(lines));
    return chat({ historyFile });
  }

  it('finds lines as the query grows, looks further back, and sends the line found with Enter', async () => {
    const t = await withHistory(['git push', 'npm test', 'git commit']);
    const { answer } = await ask(t);
    await t.type('draft');
    await t.press('ctrl+r');
    await t.waitFor("(reverse-i-search)'':");
    expect(await footer(t)).toContain('Ctrl+R looks further back');
    await t.type('git');
    await t.waitFor("(reverse-i-search)'git': git push");
    await t.press('ctrl+r');
    await t.waitFor("'git': git commit");
    await t.press('ctrl+r');
    await t.waitFor("(failed reverse-i-search)'git': git commit");
    await t.press('backspace');
    await t.waitFor("(reverse-i-search)'gi': git push");
    await t.press('enter');
    expect(await answer).toBe('git push');
  });

  it('gives up with Esc, Ctrl+G or Ctrl+C, and puts the line found into the input with Tab or an arrow', async () => {
    const t = await withHistory(['npm test']);
    const { answer } = await ask(t);
    await t.type('draft');
    for (const key of ['escape', 'ctrl+g', 'ctrl+c']) {
      await t.press('ctrl+r');
      await t.type('npm');
      await t.waitFor("'npm': npm test");
      await t.press(key);
      await t.waitFor(`${P} draft`);
    }
    await t.press('ctrl+r');
    await t.type('npm');
    await t.press('tab');
    await t.waitFor(`${P} npm test`);
    await t.press('ctrl+r');
    await t.paste('test');
    await t.waitFor("'test': npm test");
    await t.press('left');
    await t.waitFor(`${P} npm test`);
    // A key the search has no use for ends it with the line found, and then does its own work.
    await t.press('ctrl+r');
    await t.type('npm');
    await t.press('ctrl+a');
    await t.type('X');
    await t.waitFor(`${P} Xnpm test`);
    await t.press('ctrl+r');
    t.term.typeInto('!'); // typing into the input ends the search, with the draft back as it was
    await t.waitFor(`${P} X!npm test`);
    await t.press('enter');
    expect(await answer).toBe('X!npm test');
  });

  it('is ended by cancelling the prompt', async () => {
    const t = await withHistory(['npm test']);
    const { answer } = await ask(t);
    await t.press('ctrl+r');
    await t.type('npm');
    expect(t.term.cancelQuestion()).toBe(true);
    expect(await answer).toBeNull();
    expect(t.term.cancelQuestion()).toBe(false);
  });
});

describe('keys that act at the input line', () => {
  it('asks the session for what the keys are bound to', async () => {
    const t = chat();
    const actions: string[] = [];
    t.term.onAction = (action) => {
      actions.push(action);
      return true;
    };
    let modes = 0;
    const { answer } = await ask(t, { onShiftTab: () => modes++ });
    await t.press('ctrl+t', 'alt+p', 'alt+t', 'ctrl+x', 'ctrl+k', 'shift+tab');
    await t.press('?');
    await t.waitFor((screen) => inputRows(screen)[0] === P); // used up: nothing was typed
    expect(actions).toEqual(['tasks', 'model', 'thinking', 'stopBackground', 'help']);
    expect(modes).toBe(1);
    t.term.cancelQuestion();
    await answer;
  });

  it('types "?" and takes the arrow key for the history where the session does nothing with them', async () => {
    const t = chat();
    t.term.onAction = () => false;
    const { answer } = await ask(t, { queued: () => ['waiting'] });
    await t.press('up');
    await t.press('?');
    await t.waitFor(`${P} ?`);
    await t.press('enter');
    expect(await answer).toBe('?');
  });

  it('takes the last queued message back with the arrow key on an empty line', async () => {
    const t = chat();
    const queue = ['queued text'];
    t.term.onAction = (action) => {
      if (action !== 'takeQueued') return false;
      t.term.typeInto(queue.pop() ?? '');
      return true;
    };
    const { answer } = await ask(t, { queued: () => queue });
    await t.press('up');
    await t.waitFor(`${P} queued text`);
    await t.press('enter');
    expect(await answer).toBe('queued text');
  });

  it('types "?" into a line of a message that has lines before it', async () => {
    const t = chat();
    const actions: string[] = [];
    t.term.onAction = (action) => void actions.push(action);
    const { answer } = await ask(t, { continuation: true, preface: ['before'] });
    await t.press('?');
    await t.press('enter');
    expect(await answer).toBe('?');
    expect(actions).toEqual([]);
  });

  it('stops with Esc, clears the draft with Esc Esc, and rewinds with Esc Esc on an empty line', async () => {
    const t = chat();
    let escapes = 0;
    const actions: string[] = [];
    t.term.onEscape = () => escapes++;
    t.term.onAction = (action) => void actions.push(action);
    const { answer } = await ask(t);
    await t.type('draft');
    await t.press('escape');
    expect(escapes).toBe(1);
    await t.send('\x1b\x1b'); // two presses at once
    await t.waitFor((screen) => inputRows(screen)[0] === P);
    expect(t.term.currentLine).toBe('');
    await t.send('\x1b\x1b');
    await t.waitFor(() => actions.includes('rewind'));
    t.term.cancelQuestion();
    await answer;
  });

  it('interrupts with Ctrl+C', async () => {
    const t = chat();
    let interrupts = 0;
    t.term.onInterrupt = () => interrupts++;
    const { answer } = await ask(t);
    await t.press('ctrl+c');
    expect(interrupts).toBe(1);
    t.term.cancelQuestion();
    await answer;
  });

  it('moves work to the background with Ctrl+B, or moves the cursor when there is none', async () => {
    const t = chat();
    let moved = false;
    t.term.onBackground = () => moved;
    const { answer } = await ask(t);
    await t.type('ab');
    await t.press('ctrl+b'); // nothing to move: one character left
    await t.type('X');
    moved = true;
    await t.press('ctrl+b');
    await t.press('enter');
    expect(await answer).toBe('aXb');
  });

  it('redraws the screen with Ctrl+L', async () => {
    const t = chat();
    t.term.log('some output');
    const { answer } = await ask(t);
    await t.type('kept');
    await t.press('ctrl+l');
    await t.waitFor((screen) => !screen.includes('some output') && screen.includes(`${P} kept`));
    t.term.cancelQuestion();
    await answer;
  });

  it('leaves with Ctrl+D pressed twice on an empty line, and deletes a character otherwise', async () => {
    const t = chat();
    let { answer } = await ask(t);
    await t.type('ab');
    await t.press('home', 'ctrl+d');
    await t.waitFor(`${P} b`);
    await t.press('enter');
    expect(await answer).toBe('b');
    ({ answer } = await ask(t));
    await t.press('ctrl+j');
    await t.press('ctrl+d'); // lines of the message are there: no reason to leave
    expect(await footer(t)).toBe('  the status line');
    await t.press('backspace');
    await t.press('ctrl+d');
    await t.waitFor('Press Ctrl+D again to exit');
    await t.press('ctrl+d');
    expect(await answer).toBeNull();
  });

  it('puts the draft aside with Ctrl+S and brings it back, also after a message was sent', async () => {
    const t = chat();
    let { answer } = await ask(t);
    await t.press('ctrl+s');
    await t.waitFor('Nothing to stash');
    await t.type('one');
    await t.press('ctrl+j');
    await t.type('two');
    await t.press('ctrl+s');
    await t.waitFor('draft stashed (Ctrl+S brings it back) · the status line');
    await t.type('other');
    await t.press('ctrl+s'); // they change places
    await t.waitFor(`${GLYPH.more} two`);
    expect(t.term.currentLine).toBe('one\ntwo');
    await t.press('ctrl+s');
    await t.waitFor(`${P} other`);
    await t.press('enter');
    expect(await answer).toBe('other');
    ({ answer } = await ask(t));
    expect(t.term.currentLine).toBe('one\ntwo');
    await t.press('enter');
    expect(await answer).toBe('one\ntwo');
  });

  it('puts the stash note on a row of its own where the status line leaves no room', async () => {
    const t = chat({ cols: 40 });
    const { answer } = await ask(t, { status: () => 'a status line that fills the row' });
    await t.type('x');
    await t.press('ctrl+s');
    await t.waitFor('draft stashed');
    expect(footerRows(await t.screen())).toEqual(['  draft stashed (Ctrl+S brings it back)', '  a status line that fills the row']);
    t.term.cancelQuestion();
    await answer;
  });

  it('clears the line, and puts text in, between two prompts too', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('one');
    await t.press('ctrl+j');
    await t.type('two');
    t.term.clearLine();
    expect(t.term.currentLine).toBe('');
    t.term.cancelQuestion();
    await answer;
    // Between two prompts the line editor holds what is typed until the next prompt takes it.
    t.term.typeInto('early');
    expect(t.term.currentLine).toBe('early');
    t.term.clearLine();
    expect(t.term.currentLine).toBe('');
  });

  it('keeps a line that is drawn exactly to the edge, and one that wraps, in one piece', async () => {
    const t = chat({ cols: 30, rows: 12 });
    t.term.log('above');
    const { answer } = await ask(t);
    await t.type('x'.repeat(28));
    await t.waitFor(`${P} ${'x'.repeat(28)}`);
    await t.type('yyyyyy');
    await t.waitFor('yyyyyy');
    expect(outputRows(await t.screen())).toEqual(['above', '']);
    await t.press('enter');
    expect(await answer).toBe(`${'x'.repeat(28)}yyyyyy`);
    expect(await t.screen()).toBe('above');
  });

  it('draws itself again for another size of the terminal', async () => {
    const t = chat({ cols: 60 });
    const { answer } = await ask(t);
    t.resize(40, 24);
    await t.waitFor((screen) => screen.split('\n').some((line) => line === '─'.repeat(39)));
    t.term.cancelQuestion();
    await answer;
  });
});

describe('keybindings.json', () => {
  it('binds keys anew and names the key of an action in hints, or says "its key" for one that has none', async () => {
    const file = join(scratch('keys'), 'keybindings.json');
    writeFileSync(file, JSON.stringify({ bindings: [{ context: 'Chat', bindings: { 'ctrl+s': null, 'ctrl+y': 'chat:stash' } }, { context: 'Global', bindings: { 'ctrl+r': null } }] }));
    const t = chat({ keybindingsFile: file });
    expect(t.term.keybindingProblems).toEqual([]);
    const { answer } = await ask(t);
    await t.type('draft');
    await t.press('ctrl+y');
    await t.waitFor('draft stashed (Ctrl+Y brings it back)');
    writeFileSync(file, JSON.stringify({ bindings: [{ context: 'Chat', bindings: { 'ctrl+s': null } }] }));
    expect(t.term.reloadKeybindings()).toEqual([]);
    t.term.refresh();
    await t.waitFor('draft stashed (its key brings it back)');
    t.term.cancelQuestion();
    await answer;
  });
});
