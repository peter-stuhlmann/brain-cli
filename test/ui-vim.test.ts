import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLOR, GLYPH, setColor } from '../src/theme.js';
import { footerRows } from './support/ui-screen.js';
import { openTty, type Tty } from './support/ui-tty.js';

let tty: Tty | undefined;
const colorAtStart = COLOR;
afterEach(() => {
  tty?.close();
  tty = undefined;
  setColor(colorAtStart);
});

const P = GLYPH.prompt;

function vim(history: string[] = []): Tty {
  const historyFile = join(mkdtempSync(join(tmpdir(), 'brain-ui-vim-')), 'history.json');
  writeFileSync(historyFile, JSON.stringify(history));
  tty = openTty({ historyFile });
  tty.term.chat = true;
  tty.term.vim = true;
  return tty;
}

async function prompt(t: Tty): Promise<{ answer: Promise<string | null> }> {
  const answer = t.term.prompt({ status: () => 'status' });
  await t.waitFor('status');
  return { answer };
}

const footer = async (t: Tty) => footerRows(await t.screen()).join('\n');

describe('vim keys at the input line', () => {
  it('starts in insert mode, goes to normal mode with Esc, and edits with commands', async () => {
    const t = vim();
    const { answer } = await prompt(t);
    expect(t.term.vimMode).toBe('insert');
    expect(await footer(t)).toBe('  -- INSERT -- · status');
    await t.type('hello world');
    await t.press('escape');
    expect(t.term.vimMode).toBe('normal');
    expect(t.output()).toContain('\x1b[2 q'); // the cursor is a block
    await t.waitFor('  -- NORMAL -- · status');
    await t.type('0dw');
    await t.waitFor(`${P} world`);
    await t.type('x');
    await t.waitFor(`${P} orld`);
    await t.type('u');
    await t.waitFor(`${P} world`);
    await t.type('A!');
    expect(t.term.vimMode).toBe('insert');
    await t.press('enter');
    expect(await answer).toBe('world!');
    expect(t.output()).toContain('\x1b[0 q');
  });

  it('goes through the history with k, j, gg and G, and searches it with /', async () => {
    const t = vim(['newest', 'middle', 'oldest']);
    const { answer } = await prompt(t);
    await t.press('escape');
    await t.type('k');
    await t.waitFor(`${P} newest`);
    await t.type('k');
    await t.waitFor(`${P} middle`);
    await t.type('j');
    await t.waitFor(`${P} newest`);
    await t.type('gg');
    await t.waitFor(`${P} oldest`);
    await t.type('k'); // there is nothing older
    await t.type('G');
    await t.waitFor((screen) => screen.includes(`\n${P}\n`));
    await t.type('j'); // nothing newer
    await t.type('/');
    await t.waitFor("(reverse-i-search)'':");
    await t.type('mid');
    await t.press('enter');
    expect(await answer).toBe('middle');
  });

  it('marks the selection of the visual modes where colours are on', async () => {
    setColor(true);
    const t = vim();
    const { answer } = await prompt(t);
    await t.type('select 😀 me');
    await t.press('escape');
    await t.type('0v');
    await t.waitFor(() => t.term.vimMode === 'visual');
    await t.type('e');
    expect((await t.style('select')).inverse).toBe(true);
    await t.type('$');
    expect((await t.style('😀')).inverse).toBe(true);
    await t.press('escape');
    await t.type('V');
    await t.waitFor(() => t.term.vimMode === 'visual-line');
    expect((await t.style('me')).inverse).toBe(true);
    await t.press('escape');
    expect((await t.style('select')).inverse).toBe(false);
    await t.type('dd');
    await t.press('escape');
    // On an empty line, too.
    await t.type('v');
    await t.press('escape');
    t.term.cancelQuestion();
    await answer;
  });

  it('keeps what was yanked for the next prompt, which starts in insert mode again', async () => {
    const t = vim();
    let { answer } = await prompt(t);
    await t.type('yank me');
    await t.press('escape');
    await t.type('0yw');
    await t.press('enter');
    expect(await answer).toBe('yank me');
    ({ answer } = await prompt(t));
    expect(t.term.vimMode).toBe('insert');
    await t.press('escape');
    await t.type('P');
    await t.waitFor(`${P} yank`);
    await t.press('enter');
    expect(await answer).toBe('yank ');
  });

  it('follows the line when it is changed by other means, and is switched off again', async () => {
    const t = vim();
    const { answer } = await prompt(t);
    await t.press('escape');
    t.term.typeInto('typed in');
    await t.waitFor(`${P} typed in`);
    await t.type('0'); // a vim command again: the cursor goes to the start
    await t.press('ctrl+j');
    await t.waitFor(`${GLYPH.more} typed in`);
    await t.press('ctrl+r');
    await t.press('escape');
    t.term.clearLine();
    t.term.vim = false;
    expect(t.term.vimMode).toBeUndefined();
    await t.waitFor((screen) => footerRows(screen).join() === '  status');
    t.term.cancelQuestion();
    await answer;
  });

  it('gives the cursor its shape back when the program ends in normal mode', async () => {
    const t = vim();
    const answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor('status');
    await t.press('escape');
    t.events.emit('exit');
    expect(t.output().endsWith('\x1b[0 q')).toBe(true);
    t.term.cancelQuestion();
    await answer;
  });
});
