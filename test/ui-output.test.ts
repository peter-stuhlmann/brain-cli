import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { Terminal } from '../src/terminal.js';
import { COLOR, GLYPH, setColor } from '../src/theme.js';
import { footerRows, inputRows, outputRows } from './support/ui-screen.js';
import { createTty, FakeKeyboard, openTty, type Tty } from './support/ui-tty.js';

let tty: Tty | undefined;
const colorAtStart = COLOR;
afterEach(() => {
  tty?.close();
  tty = undefined;
  setColor(colorAtStart);
});

const P = GLYPH.prompt;
const SPIN = GLYPH.spinner;

function open(options: Parameters<typeof openTty>[0] = {}): Tty {
  tty = openTty(options);
  return tty;
}

/** A Terminal on streams that are no terminals: a pipe for the answer and one for everything else. */
function piped(): { term: Terminal; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  const sink = (add: (text: string) => void) =>
    new Writable({
      decodeStrings: false,
      write(chunk: string, _encoding, done) {
        add(String(chunk));
        done();
      },
    });
  const stdin = new FakeKeyboard();
  stdin.isTTY = false;
  const term = new Terminal({ stdin, stdout: sink((text) => (out += text)), stderr: sink((text) => (err += text)), env: {} });
  return { term, out: () => out, err: () => err };
}

describe('output without a terminal', () => {
  it('passes the answer through unchanged and keeps the rest on the other stream', () => {
    const { term, out, err } = piped();
    expect(term.interactive).toBe(false);
    term.out('An **answer**');
    term.out(' in two parts');
    term.log('a status line');
    term.thought('not shown without a terminal');
    term.startSpinner('Working');
    term.attention('nobody sees it');
    term.endLine();
    expect(out()).toBe('An **answer** in two parts\n');
    expect(err()).toBe('a status line\n');
    term.open(); // nobody types here
    expect(term.currentLine).toBe('');
  });

  it('prints the transcript view and a note instead of showing them', async () => {
    const { term, err } = piped();
    await term.page('Title', ['one', 'two']);
    term.flash('a note');
    term.refresh();
    expect(err()).toBe('one\ntwo\n  a note\n');
  });
});

describe('output on a terminal', () => {
  it('renders the answer as Markdown, in the chat with a bullet and an indent', async () => {
    const t = open();
    t.term.chat = true;
    t.term.out('# Title\n\nSome **bold** text\nand a second line');
    t.term.endLine();
    expect(await t.screen()).toBe(`${GLYPH.bullet} Title\n\n  Some bold text\n  and a second line`);
  });

  it('renders the answer without bullet outside the chat, and writes to a stdout that is a pipe as it is', async () => {
    const t = open();
    t.term.out('*x*\n');
    expect(await t.screen()).toBe('x');
    const p = open({ stdoutIsTTY: false });
    p.term.out('*x*\n');
    p.term.log('status');
    expect(p.stdoutPiped()).toBe('*x*\n');
    expect(await p.screen()).toBe('status');
  });

  it('shows reasoning dimmed and wrapped before the last column, with tabs as spaces', async () => {
    const t = open({ cols: 30 });
    t.term.chat = true;
    t.term.log('before');
    t.term.thought(`a\tb ${'x'.repeat(40)}\r\nnext line`);
    t.term.thought(' and more words that wrap here');
    t.term.out('answer');
    t.term.endLine();
    const screen = await t.screen();
    expect(screen.split('\n')).toEqual(['before', '', 'a  b xxxxxxxxxxxxxxxxxxxxxxxx', 'xxxxxxxxxxxxxxxx', 'next line and more words that', 'wrap here', '', `${GLYPH.bullet} answer`]);
    setColor(true);
    t.term.thought('dim');
    expect(await t.style('dim')).toMatchObject({ dim: true, italic: true });
  });

  it('shows the control characters of the answer and the reasoning instead of obeying them', async () => {
    const t = open();
    t.term.thought('thinking\x1b[2K\x1b[1Gerased\r');
    t.term.thought('\nmore');
    t.term.out('safe\x1b[2K\x1b[1Gevil\n');
    t.term.endLine();
    expect((await t.screen()).split('\n')).toEqual(['thinking^[[2K^[[1Gerased', 'more', 'safe^[[2K^[[1Gevil']);
  });

  it('separates blocks by a blank line in the chat, and ends an unfinished line before a status line', async () => {
    const t = open();
    t.term.chat = true;
    t.term.out('half a line');
    t.term.log('status');
    t.term.section();
    t.term.error('went wrong');
    t.term.log();
    t.term.section();
    t.term.log('after');
    expect(await t.screen()).toBe(`${GLYPH.bullet} half a line\nstatus\n\nwent wrong\n\nafter`);
  });

  it('draws the frame of the banner', async () => {
    const t = open({ cols: 60 });
    t.term.banner('brain', [['model', 'm'], ['folder', 'x'.repeat(80)]], 'a footer');
    const rows = (await t.screen()).split('\n');
    expect(rows[0]).toBe(`${GLYPH.box[0]}${GLYPH.line.repeat(56)}${GLYPH.box[1]}`);
    expect(rows[1]).toBe(`${GLYPH.bar} brain${' '.repeat(50)}${GLYPH.bar}`);
    expect(rows[3]).toBe(`${GLYPH.bar}   model   m${' '.repeat(44)}${GLYPH.bar}`);
    expect(rows[4]).toContain('…');
    expect(rows.at(-1)).toBe('  a footer');
  });

  it('prints what the user entered as a bar, wrapped, and coloured where colours are on', async () => {
    const t = open({ cols: 30 });
    t.term.userMessage('a message\twith a tab and a long line that wraps');
    expect((await t.screen()).split('\n')).toEqual([`${P} a message  with a tab and`, '  a long line that wraps']);
    setColor(true);
    t.term.userMessage('coloured');
    expect(await t.style('coloured')).toMatchObject({ bg: 237 });
  });

  it('keeps detail for the transcript only, and ignores empty detail', async () => {
    const t = open();
    t.term.detail('   ');
    t.term.detail('the full output');
    expect(await t.screen()).toBe('');
  });
});

describe('the spinner', () => {
  it('turns on a line of its own, counts the seconds, and is gone when it stops', async () => {
    const t = open();
    t.term.stopHint = 'Esc to stop';
    t.term.startSpinner('Working');
    t.term.startSpinner('Again'); // one at a time
    await t.waitFor(`${SPIN[0]} Working… (0s · Esc to stop)`);
    await t.waitFor(`${SPIN[1]} Working…`);
    t.term.stopSpinner();
    t.term.stopSpinner();
    expect(await t.screen()).toBe('');
    t.term.log('a');
    t.term.startSpinner('Below the block', true);
    await t.waitFor(`a\n${SPIN[0]} Below the block`);
    t.term.close();
    expect(await t.screen()).toBe('a');
  });

  it('leaves the hint out on a narrow screen, and is not drawn into a plain question', async () => {
    const t = open({ cols: 40 });
    t.term.startSpinner();
    await t.waitFor(`${SPIN[0]} Thinking…`);
    expect(await t.screen()).toBe(`${SPIN[0]} Thinking…`);
    t.term.stopSpinner();
    const answer = t.term.question('Name? ');
    t.term.startSpinner();
    await t.waitFor('Name?');
    expect(await t.screen()).toBe('Name?');
    await t.type('Ann');
    await t.press('enter');
    expect(await answer).toBe('Ann');
  });

  it('moves into the input area, turns there above the rule, and comes out again', async () => {
    const t = open();
    t.term.chat = true;
    t.term.startSpinner('Working');
    await t.waitFor(`${SPIN[0]} Working`);
    const answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor((screen) => /Working…/.test(outputRows(screen).join('\n')) && inputRows(screen).length > 0);
    await t.waitFor(`${SPIN[2]} Working`);
    await t.type('typing meanwhile');
    await t.press('ctrl+j');
    await t.waitFor(`${SPIN[4 % SPIN.length]} Working`);
    t.term.stopSpinner();
    await t.waitFor((screen) => !screen.includes('Working'));
    t.term.startSpinner('Again');
    await t.waitFor(`${SPIN[0]} Again`);
    t.term.cancelQuestion();
    expect(await answer).toBeNull();
    await t.waitFor(`${SPIN[2]} Again`); // on a line of its own again
  });
});

describe('output while the input area is open', () => {
  it('goes above the area, which stays at the bottom with what was typed', async () => {
    const t = open();
    t.term.chat = true;
    const answer = t.term.prompt({ status: () => 'status' });
    await t.type('draft');
    t.term.log('one');
    t.term.out('streamed');
    t.term.out(' on one line');
    await t.waitFor((screen) => outputRows(screen).join('\n').includes('streamed on one'));
    let screen = await t.screen();
    expect(outputRows(screen)).toEqual(['one', '', `${GLYPH.bullet} streamed on one`, '']); // the last word waits for what follows it
    expect(inputRows(screen)).toEqual([`${P} draft`]);
    expect(footerRows(screen)).toEqual(['  status']);
    t.term.out(' and more\n\nnext paragraph');
    t.term.endLine();
    screen = await t.waitFor('next paragraph');
    expect(outputRows(screen)).toEqual(['one', '', `${GLYPH.bullet} streamed on one line and more`, '', '  next paragraph', '']);
    await t.press('enter');
    expect(await answer).toBe('draft');
  });

  it('opens below an unfinished line and continues it afterwards', async () => {
    const t = open({ cols: 20 });
    t.term.out(`${'x'.repeat(20)} `); // a line that fills its row exactly
    const first = t.term.prompt({ status: () => 's' });
    await t.waitFor(`${P}`);
    t.term.cancelQuestion();
    await first;
    t.term.endLine();
    t.term.thought('more');
    const answer = t.term.prompt({ status: () => 's' });
    await t.waitFor(`${P}`);
    t.term.thought(' words');
    await t.waitFor('more words');
    t.term.cancelQuestion();
    await answer;
    t.term.endLine();
    // Nothing is lost or drawn twice. (After a line that fills its row exactly, blank rows remain where the area was.)
    expect((await t.screen()).split('\n').filter(Boolean)).toEqual(['x'.repeat(20), 'more words']);
  });

  it('shows a note in place of the status line for a moment, also at the next prompt of the chat', async () => {
    const t = open();
    t.term.chat = true;
    let answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor('status');
    t.term.flash('a note', 300);
    t.term.flash('a newer note', 300);
    await t.waitFor((screen) => footerRows(screen).join() === '  a newer note');
    await t.waitFor((screen) => footerRows(screen).join() === '  status', 3000);
    t.term.cancelQuestion();
    await answer;
    t.term.flash('between prompts', 1000);
    answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor('between prompts');
    t.term.cancelQuestion();
    await answer;
  });

  it('draws the area again on request, and does nothing without one', async () => {
    const t = open();
    t.term.refresh();
    expect(t.output()).not.toContain('status');
    const answer = t.term.prompt({ status: () => 'status' });
    await t.waitFor('status');
    const before = t.output().length;
    t.term.refresh();
    expect(t.output().length).toBeGreaterThan(before);
    t.term.vim = false; // no change: nothing to draw
    t.term.cancelQuestion();
    await answer;
  });
});

describe('drawing attention', () => {
  it('rings the bell, and shows a notification where the terminal has one', async () => {
    const t = open({ env: { TERM_PROGRAM: 'iTerm.app' } });
    t.term.attention('brain waits');
    await t.screen();
    expect(t.bells()).toBe(1); // the bell that ends the notification is no ring of its own
    expect(t.notifications()).toEqual(['9;brain waits']);
    t.term.attentionChannel = 'off';
    t.term.attention('quiet');
    const kitty = open({ env: { KITTY_WINDOW_ID: '1' } });
    kitty.term.attentionChannel = 'notification';
    kitty.term.attention('look');
    await kitty.screen();
    expect(kitty.notifications()).toEqual(['99;;look']);
    expect(kitty.bells()).toBe(0);
    const plain = open();
    plain.term.attention('x');
    await plain.screen();
    expect([plain.bells(), plain.notifications()]).toEqual([1, []]);
  });
});

describe('a Terminal that was never opened', () => {
  it('asks no questions and draws no menus', async () => {
    const t = createTty();
    tty = t;
    expect(t.term.interactive).toBe(true);
    expect(await t.term.question('x')).toBeNull();
    expect(await t.term.prompt({ status: () => '' })).toBeNull();
    expect(await t.term.select('x', [{ label: 'a', value: 1 }])).toBeNull();
    expect(await t.term.multiSelect('x', [{ label: 'a', value: 1 }])).toBeNull();
    expect(t.term.vimMode).toBeUndefined();
    t.term.vim = true;
    expect(t.term.vimMode).toBe('insert');
    await t.term.page('Title', ['printed instead']);
    expect(await t.screen()).toBe('printed instead');
    t.term.typeInto('nothing');
    t.term.clearLine();
    expect(t.term.cancelQuestion()).toBe(false);
  });
});
