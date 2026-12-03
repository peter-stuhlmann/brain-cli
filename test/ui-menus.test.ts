import { afterEach, describe, expect, it } from 'vitest';
import { GLYPH } from '../src/theme.js';
import { footerRows, inputRows } from './support/ui-screen.js';
import { openTty, type Tty } from './support/ui-tty.js';

let tty: Tty | undefined;
afterEach(() => {
  tty?.close();
  tty = undefined;
});

const P = GLYPH.prompt;
const choices = [
  { label: 'first', value: 1, hint: 'the one' },
  { label: 'second', value: 2, key: 's' },
  { label: 'third', value: 3 },
];

function open(cols = 80): Tty {
  tty = openTty({ cols });
  return tty;
}

describe('a menu', () => {
  it('moves with the arrow keys and puts one line with the answer in its place', async () => {
    const t = open();
    t.term.log('before');
    const picked = t.term.select('Which one?', choices);
    await t.waitFor('Which one? (↑/↓ to move, Enter to select)');
    expect((await t.screen()).split('\n')).toEqual(['before', 'Which one? (↑/↓ to move, Enter to select)', `${P} first   the one`, "  second", "  third"]);
    await t.press('down', 'down', 'up');
    await t.waitFor(`${P} second`);
    await t.press('enter');
    expect(await picked).toBe(2);
    expect(await t.screen()).toBe('before\nWhich one? second');
  });

  it('picks by a digit or a key of its own, starts where it is told, and is indented as asked', async () => {
    const t = open();
    let picked = t.term.select('Pick', choices, 2, '    ');
    await t.waitFor(`    ${P} third`);
    await t.press('1');
    expect(await picked).toBe(1);
    picked = t.term.select('Pick', choices);
    await t.waitFor(`${P} first`);
    await t.press('S');
    expect(await picked).toBe(2);
    picked = t.term.select('Pick', choices);
    await t.waitFor(`${P} first`);
    await t.press('x', '9'); // nothing
    await t.paste('2'); // a paste is meant for a message, not for the menu
    await t.press('3');
    expect(await picked).toBe(3);
    expect(await t.screen()).toBe('    Pick: first\nPick: second\nPick: third');
  });

  it('is cancelled with Esc, Ctrl+D and Ctrl+C, which also interrupts', async () => {
    const t = open();
    let interrupts = 0;
    t.term.onInterrupt = () => interrupts++;
    for (const key of ['escape', 'ctrl+d', 'ctrl+c']) {
      const picked = t.term.select('Pick', choices);
      await t.waitFor(`${P} first`);
      await t.press(key);
      expect(await picked).toBeNull();
    }
    expect(interrupts).toBe(1);
    expect(await t.screen()).toBe('');
  });

  it('ticks several entries', async () => {
    const t = open();
    const picked = t.term.multiSelect('Which fruits?', choices);
    await t.waitFor('Space to tick');
    await t.press('space', 'down', 's', '3', '3');
    await t.waitFor(`${P} [x] second`);
    expect((await t.screen()).split('\n').slice(1)).toEqual(['  [x] first   the one', `${P} [x] second`, '  [ ] third']);
    await t.press('enter');
    expect(await picked).toEqual([1, 2]);
    expect(await t.screen()).toBe('Which fruits? first, second');
    expect(await t.term.multiSelect('Nothing to choose', [])).toEqual([]);
    expect(await t.term.select('Nothing to choose', [])).toBeNull();
  });

  it('shortens its title and leaves the hint out on a narrow screen', async () => {
    const t = open(24);
    const picked = t.term.select('A title that is far too long', choices);
    await t.waitFor('A title that is far to…');
    expect((await t.screen()).split('\n')[0]).toBe('A title that is far to…');
    await t.press('enter');
    expect(await picked).toBe(1);
  });

  it('takes the input area off the screen while it is open, and lets other output wait', async () => {
    const t = open();
    t.term.chat = true;
    const answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor('status');
    t.term.startSpinner('Working');
    const picked = t.term.select('Allow it?', choices);
    await t.waitFor('Allow it?');
    t.term.log('waiting output');
    t.term.out('waiting answer\n');
    t.term.thought('waiting thought');
    t.term.userMessage('waiting message');
    t.term.section();
    t.term.endLine();
    t.term.stopSpinner();
    t.term.startSpinner('Later');
    let screen = await t.screen();
    expect(screen).not.toContain('status');
    expect(screen).not.toContain('waiting');
    await t.press('enter');
    expect(await picked).toBe(1);
    screen = await t.waitFor('waiting message');
    expect(screen).toContain('waiting output');
    expect(screen).toContain('waiting thought');
    expect(footerRows(screen)).toEqual(['  status']);
    t.term.stopSpinner();
    t.term.cancelQuestion();
    await answer;
  });

  it('waits behind another menu', async () => {
    const t = open();
    const first = t.term.select('First?', choices);
    await t.waitFor('First?');
    const second = t.term.multiSelect('Second?', choices);
    const third = t.term.select('Third?', choices);
    await t.press('enter');
    expect(await first).toBe(1);
    await t.waitFor('Second?');
    await t.press('enter');
    expect(await second).toEqual([]);
    await t.waitFor('Third?');
    await t.press('enter');
    expect(await third).toBe(1);
  });

  it('does not take keys meant for a message that is being typed as its answer', async () => {
    const t = open();
    t.term.chat = true;
    const answer = t.term.prompt({ status: () => 'status' });
    await t.type('draft');
    const picked = t.term.select('Allow it?', [{ label: 'Yes', value: true, key: 'y' }, { label: 'No', value: false }]);
    await t.waitFor('Allow it?');
    await t.press('y', 'j'); // letters do not answer, and j does not move
    await t.press('enter'); // too soon after typing
    expect(await t.screen()).toContain(`${P} Yes`);
    const started = Date.now();
    await t.waitFor(() => Date.now() - started > 900, 3000);
    await t.press('down', 'enter');
    expect(await picked).toBe(false);
    await t.waitFor((screen) => inputRows(screen).join() === `${P} draft`);
    await t.press('enter');
    expect(await answer).toBe('draft');
  });

  it('is closed with nothing chosen when the terminal closes', async () => {
    const t = open();
    const picked = t.term.select('Pick', choices);
    await t.waitFor(`${P} first`);
    t.term.close();
    expect(await picked).toBeNull();
  });

  it('keeps Ctrl+B and Ctrl+V to itself', async () => {
    const t = open();
    const calls: string[] = [];
    t.term.onBackground = () => (calls.push('background'), true);
    t.term.onPasteImage = () => void calls.push('image');
    const picked = t.term.select('Pick', choices);
    await t.waitFor(`${P} first`);
    await t.press('ctrl+b', 'ctrl+v');
    await t.paste('');
    await t.press('enter');
    expect(await picked).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe('a plain question', () => {
  it('reads a line, and is cancelled on request', async () => {
    const t = open();
    let answer = t.term.question('Your name? ');
    await t.waitFor('Your name?');
    await t.type('Ann');
    await t.paste(' Lee');
    await t.press('enter');
    expect(await answer).toBe('Ann Lee');
    answer = t.term.question('Again? ');
    await t.waitFor('Again?');
    await t.type('half');
    expect(t.term.cancelQuestion()).toBe(true);
    expect(await answer).toBeNull();
  });

  it('passes Ctrl+C, Ctrl+B and Ctrl+V on to the session, and reported keys the editor knows', async () => {
    const t = open();
    const calls: string[] = [];
    t.term.onInterrupt = (at) => calls.push(`interrupt ${at}`);
    t.term.onBackground = () => (calls.push('background'), true);
    t.term.onPasteImage = (byKey) => void calls.push(`image ${byKey}`);
    // Ctrl+C takes the question back, as Esc does, and stops what asked it.
    const dropped = t.term.question('? ');
    await t.waitFor('?');
    await t.type('half');
    await t.press('ctrl+c');
    expect(await dropped).toBeNull();
    const answer = t.term.question('? ');
    await t.waitFor('?');
    await t.press('ctrl+b', 'ctrl+v', 'alt+v');
    await t.send('\x1b[49;5u'); // Ctrl+1, which the line editor knows nothing of
    await t.send('\x1b[97u'); // "a", reported the new way
    await t.press('enter');
    expect(await answer).toBe('a');
    expect(calls).toEqual(['interrupt question', 'background', 'image true', 'image true']);
  });

  it('ends with nothing when the terminal closes', async () => {
    const t = open();
    const answer = t.term.question('? ');
    await t.waitFor('?');
    t.term.close();
    expect(await answer).toBeNull();
  });
});

describe('while the model works', () => {
  it('only takes the keys that stop it while no input line is shown', async () => {
    const t = open();
    const calls: string[] = [];
    t.term.onInterrupt = () => calls.push('interrupt');
    t.term.onEscape = () => calls.push('escape');
    t.term.inputLocked = true;
    await t.type('typed');
    await t.paste('pasted');
    await t.press('ctrl+c', 'escape', 'ctrl+t');
    expect(calls).toEqual(['interrupt', 'escape']);
    t.term.inputLocked = false;
    expect(t.term.currentLine).toBe('');
  });

  it('keeps what is typed between two prompts for the next one', async () => {
    const t = open();
    t.term.chat = true;
    await t.type('early');
    t.term.onBackground = () => false;
    await t.press('ctrl+b'); // nothing to move: the key moves the cursor
    expect(t.term.currentLine).toBe('early');
    const answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor(`${P} early`);
    await t.press('enter');
    expect(await answer).toBe('early');
  });
});
