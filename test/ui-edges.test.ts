import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLOR, GLYPH, setColor } from '../src/theme.js';
import { footerRows, inputRows, outputRows } from './support/ui-screen.js';
import { createTty, openTty, type Tty, type TtyOptions } from './support/ui-tty.js';

let ttys: Tty[] = [];
const colorAtStart = COLOR;
afterEach(() => {
  for (const t of ttys) t.close();
  ttys = [];
  setColor(colorAtStart);
});

const P = GLYPH.prompt;

function chat(options: TtyOptions & { historyFile?: string } = {}): Tty {
  const t = openTty(options);
  t.term.chat = true;
  ttys.push(t);
  return t;
}

async function prompt(t: Tty, options: { suggest?: (line: string) => Array<{ value: string; label: string }> } = {}): Promise<{ answer: Promise<string | null> }> {
  const answer = t.term.prompt({ status: () => 'status', ...options });
  await t.waitFor('status');
  return { answer };
}

describe('the input area on its edges', () => {
  it('erases a line that was typed to the edge of its row and cancelled before it was drawn again', async () => {
    const t = chat({ cols: 40 });
    t.term.log('kept');
    const { answer } = await prompt(t);
    t.stdin.write('x'.repeat(38)); // the prompt and this fill the row exactly
    t.term.cancelQuestion(); // before the area is drawn again
    expect(await answer).toBeNull();
    await new Promise((done) => setImmediate(done));
    expect(await t.screen()).toBe('kept');
  });

  it('completes nothing without suggestions', async () => {
    const t = chat();
    let { answer } = await prompt(t);
    await t.type('ab');
    await t.press('tab');
    t.term.cancelQuestion();
    await answer;
    ({ answer } = await prompt(t, { suggest: () => [] }));
    await t.type('cd');
    await t.press('tab');
    await t.press('enter');
    expect(await answer).toBe('cd');
  });

  it('draws an unfinished line again with Ctrl+L', async () => {
    const t = chat();
    t.term.thought('partial');
    const { answer } = await prompt(t);
    await t.press('ctrl+l');
    await t.waitFor((screen) => screen.startsWith('partial\n'));
    expect(inputRows(await t.screen())).toEqual([P]);
    t.term.cancelQuestion();
    await answer;
  });

  it('takes text typed into it while a menu has the screen, and shows it when the menu is gone', async () => {
    const t = chat();
    const { answer } = await prompt(t);
    const picked = t.term.select('Pick', [{ label: 'a', value: 1 }]);
    await t.waitFor('Pick');
    t.term.typeInto('typed meanwhile');
    await t.press('enter');
    await picked;
    await t.waitFor(`${P} typed meanwhile`);
    t.term.cancelQuestion();
    await answer;
  });

  it('takes several characters that arrive in one piece as text, and leaves keys the editor cannot use', async () => {
    const t = chat();
    const { answer } = await prompt(t);
    await t.send('abc');
    await t.send('\x1b[49;5u'); // Ctrl+1
    await t.send('\x1b[9;5u'); // Ctrl+Tab: a tab the input line cannot show
    await t.press('ctrl+b'); // nobody to move work to the background: the cursor moves
    await t.type('X');
    await t.press('enter');
    expect(await answer).toBe('abXc');
  });

  it('stops with Esc again when the first Esc took the draft away', async () => {
    const t = chat();
    let escapes = 0;
    const actions: string[] = [];
    t.term.onEscape = () => {
      escapes++;
      t.term.clearLine(); // what stopping may do
    };
    t.term.onAction = (action) => void actions.push(action);
    const { answer } = await prompt(t);
    await t.type('draft');
    await t.send('\x1b\x1b');
    await t.waitFor(() => escapes === 2);
    expect(actions).toEqual([]);
    t.term.cancelQuestion();
    await answer;
  });

  it('clears the input with a key of its own, also long after an Esc', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'brain-ui-clear-')), 'keybindings.json');
    writeFileSync(file, JSON.stringify({ bindings: [{ context: 'Chat', bindings: { 'ctrl+y': 'chat:clearInput' } }] }));
    const t = chat({ keybindingsFile: file });
    const { answer } = await prompt(t);
    await t.type('one');
    await t.press('ctrl+y');
    expect(t.term.currentLine).toBe('');
    await t.type('two');
    await t.press('escape');
    const started = Date.now();
    await t.waitFor(() => Date.now() - started > 600, 3000);
    await t.press('ctrl+y');
    expect(t.term.currentLine).toBe('');
    t.term.cancelQuestion();
    await answer;
  });

  it('brings a stashed draft back on an empty line', async () => {
    const t = chat();
    const { answer } = await prompt(t);
    await t.type('kept');
    await t.press('ctrl+s');
    await t.waitFor('draft stashed');
    await t.press('ctrl+s');
    await t.waitFor(`${P} kept`);
    expect(footerRows(await t.screen())).toEqual(['  status']);
    t.term.cancelQuestion();
    await answer;
  });

  it('searches with text that arrives in one piece', async () => {
    const historyFile = join(mkdtempSync(join(tmpdir(), 'brain-ui-edge-')), 'history.json');
    writeFileSync(historyFile, JSON.stringify(['npm test']));
    const t = chat({ historyFile });
    const { answer } = await prompt(t);
    await t.press('ctrl+r');
    await t.send('np');
    await t.waitFor("'np': npm test");
    await t.press('enter');
    expect(await answer).toBe('npm test');
  });

  it('marks a selection that ends on a character outside the basic plane', async () => {
    setColor(true);
    const t = chat();
    t.term.vim = true;
    const { answer } = await prompt(t);
    await t.type('a😀');
    await t.press('escape');
    await t.type('0vl');
    expect((await t.style('😀')).inverse).toBe(true);
    t.term.cancelQuestion();
    await answer;
  });
});

describe('the screen while it is taken', () => {
  it('stops the spinner only once the view is closed, and ignores what is pasted into the view', async () => {
    const t = chat();
    t.term.startSpinner('Working');
    await t.waitFor('Working');
    const shown = t.term.page('View', ['text']);
    await t.waitFor('View ·');
    t.term.stopSpinner();
    await t.paste('ignored');
    await t.press('q');
    await shown;
    await t.waitFor((screen) => !screen.includes('Working'));
    expect(outputRows(await t.screen()).join()).not.toContain('ignored');
  });

  it('leaves the view when the program ends while it is open', async () => {
    const t = chat();
    void t.term.page('View', ['text']);
    await t.waitFor('View ·');
    t.events.emit('exit');
    expect(await t.alternate()).toBe(false);
  });

  it('runs the editor for a Terminal that does not read the keyboard yet', async () => {
    const t = createTty({ env: { VISUAL: 'vi' }, runEditor: async () => true });
    ttys.push(t);
    expect(await t.term.openInEditor('f.txt')).toBe(true);
    expect(t.stdin.rawModes).toEqual([]);
  });

  it('asks for reported keys again after the editor, and ignores Ctrl+C while it runs', async () => {
    let t: Tty | undefined;
    t = chat({
      reportsKeys: true,
      env: { VISUAL: 'vi' },
      runEditor: async () => {
        t?.events.emit('SIGINT');
        return true;
      },
    });
    await t.waitFor(async () => (await t!.keyReports()).on === 1);
    let interrupts = 0;
    t.term.onInterrupt = () => interrupts++;
    expect(await t.term.openInEditor('f.txt')).toBe(true);
    expect(await t.keyReports()).toMatchObject({ on: 2, off: 1 });
    expect(interrupts).toBe(0);
  });
});
