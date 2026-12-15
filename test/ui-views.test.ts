import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SPINNER_INTERVAL_MS } from '../src/spinner.js';
import { GLYPH } from '../src/theme.js';
import { footerRows, inputRows } from './support/ui-screen.js';
import { openTty, type Tty, type TtyOptions } from './support/ui-tty.js';

let tty: Tty | undefined;
afterEach(() => {
  tty?.close();
  tty = undefined;
});

const P = GLYPH.prompt;

function chat(options: TtyOptions = {}): Tty {
  tty = openTty(options);
  tty.term.chat = true;
  return tty;
}

async function prompt(t: Tty, status = 'status'): Promise<{ answer: Promise<string | null> }> {
  const answer = t.term.prompt({ status: () => status });
  await t.waitFor(status);
  return { answer };
}

describe('the transcript view (Ctrl+O)', () => {
  it('shows what was printed and the detail, on a screen of its own, and goes back with Ctrl+O', async () => {
    const t = chat({ rows: 10 });
    for (let i = 1; i <= 20; i++) t.term.log(`line ${i}`);
    t.term.detail('hidden detail');
    const { answer } = await prompt(t);
    await t.type('draft');
    await t.press('ctrl+o');
    await t.waitFor('Transcript ·');
    expect(await t.alternate()).toBe(true);
    let view = await t.view();
    expect(view).toContain('hidden detail');
    expect(view).not.toContain('line 10\n');
    await t.press('g');
    await t.waitFor((screen) => screen.startsWith('line 1\n'), 5000, () => t.view());
    await t.press('/');
    await t.type('line 15');
    await t.press('enter');
    view = await t.waitFor('"line 15": 1 of 1 found', 5000, () => t.view());
    t.resize(60, 12);
    await t.waitFor((screen) => screen.split('\n').length === 12, 5000, () => t.view());
    await t.press('ctrl+o');
    await t.waitFor(`${P} draft`);
    expect(await t.alternate()).toBe(false);
    await t.press('enter');
    expect(await answer).toBe('draft');
  });

  it('shows lines given to it, lets output wait meanwhile, and closes with q', async () => {
    const t = chat();
    const shown = t.term.page('Numbers', ['one\ntwo', 'three'], { start: 'top' });
    await t.waitFor('Numbers · 1-3 of 3');
    t.term.log('arrived meanwhile');
    expect(await t.screen()).not.toContain('arrived meanwhile');
    await t.press('down');
    await t.press('q');
    await shown;
    expect(await t.alternate()).toBe(false);
    await t.waitFor('arrived meanwhile');
  });

  it('makes room for a question and a menu, but lets another view wait behind a menu', async () => {
    const t = chat();
    let shown = t.term.page('View', ['text']);
    await t.waitFor('View ·');
    const answer = t.term.question('Name? ');
    await shown;
    await t.waitFor('Name?');
    await t.type('x');
    await t.press('enter');
    expect(await answer).toBe('x');

    shown = t.term.page('View', ['text']);
    await t.waitFor('View ·');
    const picked = t.term.select('Pick', [{ label: 'a', value: 1 }]);
    await shown;
    await t.waitFor('Pick');
    const later = t.term.page('Later', ['text']);
    await t.press('enter');
    expect(await picked).toBe(1);
    await t.waitFor('Later ·');
    await t.press('escape');
    await later;
  });

  it('leaves its screen when the terminal closes', async () => {
    const t = chat();
    void t.term.page('View', ['text']);
    await t.waitFor('View ·');
    t.term.close();
    expect(await t.alternate()).toBe(false);
    expect(t.stdin.rawMode).toBe(false);
  });
});

describe("the user's editor", () => {
  /** An editor that writes `text` into the file it gets, or fails. */
  function editor(text: string | Error, seen: string[] = []): TtyOptions['runEditor'] {
    return async (command, file) => {
      seen.push(`${command}|${readFileSync(file, 'utf8')}`);
      if (text instanceof Error) return false;
      writeFileSync(file, text);
      return true;
    };
  }

  it('takes the draft with Ctrl+G and puts back what was saved, without the final line break', async () => {
    const seen: string[] = [];
    const t = chat({ env: { VISUAL: 'my-editor' }, runEditor: editor('edited\nsecond\n', seen) });
    const { answer } = await prompt(t);
    await t.paste('pasted\ntext');
    await t.press('ctrl+g');
    await t.waitFor(`${GLYPH.more} second`);
    expect(seen).toEqual(['my-editor|pasted\ntext']);
    await t.press('enter');
    expect(await answer).toBe('edited\nsecond');
  });

  it('keeps what the prompt cannot show line by line behind a placeholder, also with Ctrl+X Ctrl+E', async () => {
    const t = chat({ env: { EDITOR: 'ed' }, runEditor: editor('a\tb\n') });
    const { answer } = await prompt(t);
    await t.press('ctrl+x', 'ctrl+e');
    await t.waitFor('[Pasted text #1 3 chars]');
    await t.press('enter');
    expect(t.term.expandPastes((await answer)!)).toBe('a\tb');
  });

  it('says so when there is no editor or it failed, and leaves the draft alone when the prompt closed meanwhile', async () => {
    let t = chat();
    let { answer } = await prompt(t);
    await t.press('ctrl+g');
    await t.waitFor('No editor is set');
    t.term.cancelQuestion();
    await answer;
    t.close();

    t = chat({ env: { VISUAL: 'vi' }, runEditor: editor(new Error('failed')) });
    ({ answer } = await prompt(t));
    await t.type('kept');
    await t.press('ctrl+g');
    await t.waitFor('The editor ended with an error');
    expect(t.term.currentLine).toBe('kept');
    t.term.cancelQuestion();
    await answer;
    t.close();

    let finish: (ok: boolean) => void = () => undefined;
    t = chat({ env: { VISUAL: 'vi' }, runEditor: () => new Promise((resolve) => (finish = resolve)) });
    ({ answer } = await prompt(t));
    await t.press('ctrl+g');
    await t.waitFor(() => t.stdin.rawMode === false);
    t.term.cancelQuestion();
    expect(await answer).toBeNull();
    finish(true);
    ({ answer } = await prompt(t, 'next'));
    expect(t.term.currentLine).toBe('');
    t.term.cancelQuestion();
    await answer;
  });

  it('gives the editor the keyboard, ignores Ctrl+C meanwhile, and draws the screen again afterwards', async () => {
    let during: { raw: boolean; sigint: number } | undefined;
    const t = chat({
      env: { VISUAL: 'vi' },
      runEditor: async () => {
        during = { raw: t.stdin.rawMode, sigint: t.events.listenerCount('SIGINT') };
        return true;
      },
    });
    t.term.log('printed before');
    const { answer } = await prompt(t);
    expect(await t.term.openInEditor('some-file.txt')).toBe(true);
    expect(during).toEqual({ raw: false, sigint: 1 });
    expect(t.events.listenerCount('SIGINT')).toBe(0);
    expect(t.stdin.rawMode).toBe(true);
    await t.waitFor('printed before');
    expect(footerRows(await t.screen())).toEqual(['  status']);
    t.term.cancelQuestion();
    await answer;
  });

  it('keeps a turning spinner off the screen while the editor has it, and lets it turn again afterwards', async () => {
    let closeEditor: (done: boolean) => void = () => undefined;
    const t = chat({ env: { VISUAL: 'vi' }, runEditor: () => new Promise<boolean>((resolve) => (closeEditor = resolve)) });
    t.term.startSpinner('Working');
    await t.waitFor(`${GLYPH.spinner[0]} Working`);
    const opened = t.term.openInEditor('f.txt');
    const taken = await t.waitFor((screen) => !screen.includes('Working'));
    // Several turns pass while the editor has the terminal: none of them draws.
    await new Promise((resolve) => setTimeout(resolve, SPINNER_INTERVAL_MS * 5));
    expect(await t.screen()).toBe(taken);
    closeEditor(true);
    expect(await opened).toBe(true);
    await t.waitFor('Working');
    t.term.stopSpinner();
  });

  it('waits behind a menu, and is not run without a command', async () => {
    const t = chat({ env: { VISUAL: 'vi' }, runEditor: async () => true });
    const picked = t.term.select('Pick', [{ label: 'a', value: 1 }]);
    await t.waitFor('Pick');
    const opened = t.term.openInEditor('f.txt');
    await t.press('enter');
    expect(await picked).toBe(1);
    expect(await opened).toBe(true);
    const plain = openTty();
    try {
      expect(await plain.term.openInEditor('f.txt')).toBe(false);
      expect(await plain.term.editExternally('text')).toBeUndefined();
    } finally {
      plain.close();
    }
  });
});

describe('Ctrl+Z', () => {
  it('gives the terminal back and stops; when the shell continues it, the input area is drawn again', async () => {
    const t = chat();
    const { answer } = await prompt(t);
    await t.type('draft');
    await t.press('ctrl+z');
    expect(t.suspends).toBe(1);
    expect(t.stdin.rawMode).toBe(false);
    await t.waitFor((screen) => !screen.includes('draft'));
    t.events.emit('SIGCONT');
    await t.waitFor(`${P} draft`);
    expect(t.stdin.rawMode).toBe(true);
    await t.press('enter');
    expect(await answer).toBe('draft');
  });

  it('goes on by itself where nothing stops it, and also between two prompts', async () => {
    const t = chat();
    t.term.startSpinner('Working');
    await t.press('ctrl+z');
    expect(t.suspends).toBe(1);
    await t.waitFor(() => t.stdin.rawMode === true, 3000);
    t.term.stopSpinner();
  });

  it('copes with a shell that continues it at once', async () => {
    let t: Tty | undefined;
    t = chat({ suspend: () => t?.events.emit('SIGCONT') });
    const { answer } = await prompt(t);
    await t.press('ctrl+z');
    expect(t.stdin.rawMode).toBe(true);
    await t.waitFor(`${P}`);
    t.term.cancelQuestion();
    await answer;
  });

  it('waits while a menu is open, and is an ordinary key on Windows', async () => {
    let t = chat();
    const picked = t.term.select('Pick', [{ label: 'a', value: 1 }]);
    await t.waitFor('Pick');
    await t.press('ctrl+z');
    expect(t.suspends).toBe(0);
    await t.press('enter');
    await picked;
    t.close();
    t = chat({ platform: 'win32' });
    const { answer } = await prompt(t);
    await t.press('ctrl+z');
    expect(t.suspends).toBe(0);
    t.term.cancelQuestion();
    await answer;
  });
});

describe('keys reported with their modifiers', () => {
  it('asks a terminal that can, and takes the request back at the end', async () => {
    const t = chat({ reportsKeys: true });
    await t.waitFor(async () => (await t.keyReports()).on === 1);
    await t.send('\x1b[?0u'); // a second answer asks nothing more
    const { answer } = await prompt(t);
    await t.type('a');
    await t.send('\x1b[13;2u'); // Shift+Enter
    await t.type('b');
    await t.send('\x1b[99;5u'); // Ctrl+C, reported the new way, is still Ctrl+C
    await t.send('\x1b[27;2;13~'); // Shift+Enter as xterm reports it
    await t.press('enter');
    expect(await answer).toBe('a\nb\n');
    t.term.close();
    expect(await t.keyReports()).toEqual({ asked: 1, on: 1, off: 1 });
  });

  it('does not ask on Windows, inside tmux or screen, or when told not to', async () => {
    for (const options of [{ platform: 'win32' as const }, { env: { TMUX: '1' } }, { env: { STY: '1' } }, { env: { BRAIN_KEY_REPORTING: 'off' } }]) {
      const t = chat({ ...options, reportsKeys: true });
      await t.send('\x1b[?0u'); // an answer nobody asked for
      expect(await t.keyReports()).toEqual({ asked: 0, on: 0, off: 0 });
      t.close();
    }
  });
});

describe('the end of the program', () => {
  it('gives the terminal back as the shell expects it, once', async () => {
    const t = chat();
    const answer = t.term.question('? ');
    await t.waitFor('?');
    t.events.emit('exit');
    expect(t.stdin.rawMode).toBe(false);
    expect(t.output()).toContain('\x1b[?2004l');
    expect(t.events.listenerCount('exit')).toBe(0);
    // Nothing more is asked once the terminal was given back.
    expect(await t.term.prompt({ status: () => '' })).toBeNull();
    expect(await t.term.select('x', [{ label: 'a', value: 1 }])).toBeNull();
    expect(await t.term.multiSelect('x', [{ label: 'a', value: 1 }])).toBeNull();
    await t.paste('ignored');
    t.term.cancelQuestion();
    expect(await answer).toBeNull();
  });

  it('opens only once, and drops a lone Esc that comes after the end', async () => {
    const t = chat();
    t.term.open();
    expect(t.events.listenerCount('exit')).toBe(1);
    t.stdin.write('\x1b');
    t.term.close();
    await new Promise((done) => setTimeout(done, 80));
    expect(inputRows(await t.screen())).toEqual([]);
  });
});
