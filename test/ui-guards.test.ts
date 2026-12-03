/**
 * The input that must not do what it looks like: a question asked while the input line is open,
 * keys meant for a message while a menu appears, a paste into a menu, text from outside with
 * escape codes, keys that come fast after Esc, and a terminal that changes its size.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ESCAPE_GAP_MS } from '../src/input.js';
import type { PromptOptions } from '../src/input-area.js';
import { GLYPH } from '../src/theme.js';
import { footerRows, inputRows } from './support/ui-screen.js';
import { openTty, type Tty } from './support/ui-tty.js';

let tty: Tty | undefined;
afterEach(() => {
  tty?.close();
  tty = undefined;
});

const P = GLYPH.prompt;
const M = GLYPH.more;
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const yesNo = [
  { label: 'Yes', value: 'yes', key: 'y' },
  { label: 'No', value: 'no' },
];

function chat(cols = 80, rows = 24): Tty {
  tty = openTty({ cols, rows });
  tty.term.chat = true;
  return tty;
}

/** Opens the chat prompt and waits until it is on the screen. */
async function ask(t: Tty, options: Partial<PromptOptions> = {}): Promise<{ answer: Promise<string | null> }> {
  const answer = t.term.prompt({ status: () => 'the status line', ...options });
  await t.waitFor((screen) => footerRows(screen).length > 0 && inputRows(screen).length > 0);
  return { answer };
}

const input = async (t: Tty) => inputRows(await t.screen()).join('\n');

describe('a plain question while the input line is open', () => {
  it('is answered, and then the message that was being typed comes back as it was', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('first line');
    await t.press('shift+enter');
    await t.type('second');
    const reason = t.term.question('Why? ');
    await t.waitFor('Why?');
    expect(await t.screen()).not.toContain('the status line');
    await t.type('because');
    await t.press('enter');
    expect(await reason).toBe('because');
    await t.waitFor((screen) => inputRows(screen).join('\n') === `${M} first line\n${M} second`);
    await t.type(' and more');
    await t.press('enter');
    expect(await answer).toBe('first line\nsecond and more');
  });

  it('is left with Esc or Ctrl+C, and the input line comes back each time', async () => {
    const t = chat();
    const interrupts: Array<string | undefined> = [];
    t.term.onInterrupt = (at) => void interrupts.push(at);
    const { answer } = await ask(t);
    await t.type('draft');
    for (const key of ['escape', 'ctrl+c']) {
      const reason = t.term.question('Why? ');
      await t.waitFor('Why?');
      await t.type('half');
      await t.press(key);
      expect(await reason).toBeNull();
      await t.waitFor(async () => (await input(t)) === `${P} draft`);
    }
    // Only Ctrl+C stops what asked.
    expect(interrupts).toEqual(['question']);
    await t.press('enter');
    expect(await answer).toBe('draft');
  });

  it('gives a pasted text of several lines as it was pasted, not as its placeholder', async () => {
    const t = chat();
    const { answer } = await ask(t);
    const reason = t.term.question('Why? ');
    await t.waitFor('Why?');
    await t.paste('one\ntwo\nthree');
    await t.waitFor('[Pasted text');
    await t.press('enter');
    expect(await reason).toBe('one\ntwo\nthree');
    await t.waitFor(async () => (await input(t)) === P);
    t.term.cancelQuestion();
    expect(await answer).toBeNull();
  });

  it('is cancelled together with the input line it stands in for', async () => {
    const t = chat();
    const { answer } = await ask(t);
    await t.type('draft');
    const reason = t.term.question('Why? ');
    await t.waitFor('Why?');
    expect(t.term.cancelQuestion()).toBe(true);
    expect(await reason).toBeNull();
    expect(await answer).toBeNull();
    expect(t.term.cancelQuestion()).toBe(false);
  });
});

describe('a menu while a message is being typed', () => {
  it('takes no letters while the user types, also when the line being typed is a new empty one', async () => {
    const t = chat();
    await ask(t);
    await t.type('a first line');
    await t.press('shift+enter'); // the line in the editor is empty now; the message is not
    const picked = t.term.select('Allow it?', yesNo);
    await t.waitFor('Allow it?');
    await t.press('y', 'enter'); // a letter of the message, and Enter too soon after it
    expect(await t.screen()).toContain(`${P} Yes`);
    await t.press('down'); // an arrow key: the user turned to the menu
    await t.press('y');
    expect(await picked).toBe('yes');
  });

  it('takes no letters right after a message was sent, but Enter is an answer then', async () => {
    const t = chat();
    let { answer } = await ask(t);
    await t.type('sent');
    await t.press('enter');
    expect(await answer).toBe('sent');
    // The menu appears at once, and the next message is begun at once: the letters are not answers.
    let picked = t.term.select('Allow it?', yesNo);
    await t.waitFor('Allow it?');
    await t.send('yes');
    await wait(20);
    expect(await t.screen()).toContain(`${P} Yes`);
    await t.press('down', 'enter');
    expect(await picked).toBe('no');
    // Sent, and Enter right away: there is no message it could belong to.
    ({ answer } = await ask(t));
    await t.type('again');
    await t.press('enter');
    expect(await answer).toBe('again');
    picked = t.term.select('Allow it?', yesNo);
    await t.waitFor('Allow it?');
    await t.press('enter');
    expect(await picked).toBe('yes');
  });

  it('takes its letters at once after Ctrl+C or Esc at the input line', async () => {
    const t = chat();
    t.term.onInterrupt = () => undefined;
    t.term.onEscape = () => undefined;
    for (const key of ['ctrl+c', 'escape']) {
      const { answer } = await ask(t);
      await t.type('given up');
      await t.press(key);
      const picked = t.term.select('Allow it?', yesNo);
      await t.waitFor('Allow it?');
      await t.press('y');
      expect(await picked).toBe('yes');
      t.term.cancelQuestion();
      await answer;
    }
  });

  it('is not answered by a paste: its letters are meant for a message', async () => {
    const t = chat();
    const picked = t.term.select('Allow it?', [...yesNo, { label: "Yes, and don't ask again", value: 'always', key: 'a' }]);
    await t.waitFor('Allow it?');
    await t.paste('a');
    await t.paste('2\n');
    await wait(30);
    expect(await t.screen()).toContain(`${P} Yes`);
    await t.press('down', 'enter');
    expect(await picked).toBe('no');
  });

  it('on Ctrl+C closes, stops what asked, and leaves the message being typed alone', async () => {
    const t = chat();
    const interrupts: Array<string | undefined> = [];
    t.term.onInterrupt = (at) => void interrupts.push(at);
    const { answer } = await ask(t);
    await t.type('keep me');
    const picked = t.term.select('Allow it?', yesNo);
    await t.waitFor('Allow it?');
    await t.press('ctrl+c');
    expect(await picked).toBeNull();
    expect(interrupts).toEqual(['question']);
    await t.waitFor(async () => (await input(t)) === `${P} keep me`);
    await t.press('enter');
    expect(await answer).toBe('keep me');
  });
});

describe('keys that come fast', () => {
  it.each([ESCAPE_GAP_MS + 10, 90])('Esc closes a menu, and a key %i ms later goes to what comes next', async (gap) => {
    const t = chat();
    const first = t.term.select('First?', yesNo);
    const second = t.term.select('Second?', yesNo);
    await t.waitFor('First?');
    await t.send('\x1b');
    await wait(gap);
    await t.send('2');
    expect(await first).toBeNull();
    expect(await second).toBe('no');
  });

  it('takes characters that arrive together in a menu one by one', async () => {
    const t = chat();
    const picked = t.term.multiSelect('Which?', [
      { label: 'one', value: 1 },
      { label: 'two', value: 2 },
      { label: 'three', value: 3 },
    ]);
    await t.waitFor('Which?');
    await t.send('13');
    await t.press('enter');
    expect(await picked).toEqual([1, 3]);
  });
});

describe('text from outside in the input area', () => {
  it('shows the escape codes in suggestions, queued messages, extra lines and messages instead of obeying them', async () => {
    const t = chat();
    const { answer } = await ask(t, {
      suggest: (line) => (line ? [{ value: 'file.ts', label: 'file\x1b]0;owned\x07.ts', hint: 'a \x1b]8;;http://x\x07link' }] : []),
      queued: () => ['queued\x1b]0;owned\x07'],
      extra: () => ['ide: \x1b]0;owned\x07open.ts'],
    });
    const footer = (await t.screen()).split('\n').slice(-3).join('\n');
    expect(footer).toContain('queued: queued^[]0;owned^G');
    expect(footer).toMatch(/ide: .*0;owned.*open\.ts/);
    await t.type('f');
    await t.waitFor('file^[]0;owned^G.ts');
    expect(await t.screen()).toContain('a ^[]8;;http://x^Glink');
    t.term.userMessage('said\x1b]0;owned\x07 by the model');
    await t.waitFor('said^[]0;owned^G by the model');
    expect(t.output()).not.toMatch(/\x1b\](0|8);/);
    t.term.cancelQuestion();
    await answer;
  });
});

describe('a terminal that changes its size', () => {
  const rules = (screen: string) => screen.split('\n').filter((line) => /^─{10,}$/.test(line)).length;

  it('draws the input area again from nothing, with nothing of the old one left', async () => {
    const t = chat(60, 12);
    const { answer } = await ask(t);
    await t.type('word '.repeat(10));
    t.resize(30, 12);
    await t.waitFor(async () => rules(await t.view()) === 2);
    t.resize(70, 12);
    const view = await t.waitFor(async () => (await t.view()).split('\n').some((line) => /^─{69}$/.test(line)), 5000, () => t.view());
    expect(rules(view)).toBe(2);
    expect(view.match(/the status line/g)).toHaveLength(1);
    await t.press('enter');
    expect(await answer).toBe('word '.repeat(10));
  });

  it('draws an open menu again below the output', async () => {
    const t = chat(60, 12);
    const picked = t.term.select('Allow it?', yesNo);
    await t.waitFor('Allow it?');
    t.resize(40, 12);
    const view = await t.waitFor(async () => (await t.view()).match(/Allow it\?/g)?.length === 1, 5000, () => t.view());
    expect(view.match(/Yes/g)).toHaveLength(1);
    await t.press('down');
    await t.waitFor(`${P} No`);
    await t.press('enter');
    expect(await picked).toBe('no');
  });

  it('leaves the transcript view and an empty screen as they are', async () => {
    const t = chat(60, 12);
    t.resize(50, 12);
    const { answer } = await ask(t);
    await t.press('ctrl+o');
    await t.waitFor(async () => t.alternate());
    t.resize(40, 12);
    await t.press('q');
    await t.waitFor(async () => !(await t.alternate()));
    t.term.cancelQuestion();
    expect(await answer).toBeNull();
  });
});
