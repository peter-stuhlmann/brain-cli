import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt } from '../src/agent.js';
import { describeNow, snapshotEnvironment, withContext, withoutContext } from '../src/context.js';
import { tokenize, type HighlightState, type Token } from '../src/highlight.js';
import { PASTE_GAP_MS, PasteFilter } from '../src/input.js';

describe('what the model is told', () => {
  it('formats the local time with weekday and zone', () => {
    const text = describeNow(new Date(2026, 10, 22, 9, 5));
    expect(text).toMatch(/^Sunday, 2026-11-22 09:05 \(.+, UTC[+-]\d\d:\d\d\)$/);
  });

  it('puts the time in front of the user message', () => {
    const text = withContext('wie spät ist es?', { now: new Date(2026, 0, 2, 15, 30) });
    expect(text).toMatch(/^<context>\nCurrent local time: Friday, 2026-01-02 15:30 .*\n<\/context>\n\nwie spät ist es\?$/);
    expect(withoutContext(text)).toBe('wie spät ist es?');
  });

  it('adds plan mode and notes to the context, and takes it all off again', () => {
    const text = withContext('do it', { now: new Date(2026, 0, 2, 15, 30), plan: true, notes: ['the user undid your changes'] });
    expect(text).toContain('\nPlan mode is on: do not change files or run commands.');
    expect(text).toContain('\nNote: the user undid your changes\n</context>');
    expect(withoutContext(text)).toBe('do it');
    expect(withoutContext('no context here')).toBe('no context here');
  });

  it('describes the project directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-ctx-'));
    try {
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'README.md'), '');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { build: 'x', test: 'y' } }));
      const facts = new Map(snapshotEnvironment(dir));
      expect(facts.get('Working directory')).toBe(dir);
      expect(facts.get('Files in the working directory')).toBe('README.md, package.json, src/');
      expect(facts.get('Project')).toBe('Node.js package "demo", npm scripts: build, test');
      expect(facts.get('Operating system')).toBeTruthy();
      expect(facts.get('Shell for commands')).toMatch(/PowerShell|sh/);
      expect(facts.has('Git')).toBe(false); // a fresh temp directory is not a repository
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds instructions that do not change between messages', () => {
    const input = {
      cwd: tmpdir(),
      tools: true,
      profile: { model: 'm1', provider: 'openai-compatible' as const },
      environment: [['Operating system', 'TestOS']] as Array<[string, string]>,
    };
    const prompt = buildSystemPrompt(input);
    expect(buildSystemPrompt(input)).toBe(prompt);
    expect(prompt).toContain('- Operating system: TestOS');
    expect(prompt).toContain('never say that you cannot know the time');
    expect(prompt).toContain('Never tell the user to run a');
    expect(prompt).not.toMatch(/\d{4}-\d\d-\d\d/); // no clock in here: it travels with each message
    expect(buildSystemPrompt({ ...input, tools: false })).toContain('You have no tools in this session');
  });
});

describe('PasteFilter', () => {
  let seen: string[];
  let filter: PasteFilter;
  const wait = () => vi.advanceTimersByTime(PASTE_GAP_MS + 1);

  beforeEach(() => {
    vi.useFakeTimers();
    seen = [];
    filter = new PasteFilter((text) => {
      if (text) seen.push(text);
    });
  });
  afterEach(() => vi.useRealTimers());

  it('passes typing through and Enter after a short moment', () => {
    for (const key of ['h', 'i', '\x1b[A', '\x03']) filter.feed(key);
    expect(seen).toEqual(['h', 'i', '\x1b[A', '\x03']);
    filter.feed('\r');
    expect(seen).toHaveLength(4);
    wait();
    expect(seen.at(-1)).toBe('\r');
  });

  it('sends a line that arrives together with its Enter', () => {
    filter.feed('hello\r');
    wait();
    expect(seen).toEqual(['hello', '\r']);
  });

  it('replaces a bracketed multi-line paste by a placeholder and never sends it by itself', () => {
    filter.feed('\x1b[200~first\r\nsecond\rthird\n\x1b[201~');
    wait();
    expect(seen).toEqual(['[Pasted text #1 +3 lines]']);
    expect(filter.expand('look: [Pasted text #1 +3 lines] ok?')).toBe('look: first\nsecond\nthird ok?');
  });

  it('handles paste marks that are split across chunks', () => {
    filter.feed('a\x1b[200~one\rtw');
    filter.feed('o\x1b[20');
    filter.feed('1~b');
    wait();
    expect(seen).toEqual(['a', '[Pasted text #1 +2 lines]', 'b']);
    expect(filter.expand(seen[1]!)).toBe('one\ntwo');
  });

  it('inserts a pasted single line as if it was typed', () => {
    filter.feed('\x1b[200~npm run build\n\x1b[201~');
    expect(seen).toEqual(['npm run build']);
  });

  it('detects a paste without marks by its speed', () => {
    filter.feed('alpha\rbeta\rgamma\r');
    wait();
    expect(seen).toEqual(['[Pasted text #1 +3 lines]']);
    expect(filter.expand(seen[0]!)).toBe('alpha\nbeta\ngamma');
  });

  it('detects a paste that arrives in pieces right after a line break', () => {
    filter.feed('alpha\r');
    vi.advanceTimersByTime(3);
    filter.feed('beta\r');
    vi.advanceTimersByTime(3);
    filter.feed('gamma');
    wait();
    expect(seen).toHaveLength(2);
    expect(filter.expand(seen.join(''))).toBe('alpha\nbeta\ngamma');
  });

  it('keeps tabs and long lines out of the line editor', () => {
    filter.feed('\x1b[200~a\tb\x1b[201~');
    filter.feed(`\x1b[200~${'x'.repeat(1500)}\x1b[201~`);
    expect(seen).toEqual(['[Pasted text #1 3 chars]', '[Pasted text #2 1500 chars]']);
    expect(filter.expand(seen[0]!)).toBe('a\tb');
  });

  it('strips control characters from pasted text', () => {
    filter.feed('\x1b[200~rm -rf\x03 \x1b[31mx\x1b[201~');
    expect(seen).toEqual(['rm -rf [31mx']);
  });
});

describe('tokenize', () => {
  const types = (tokens: Token[]) => tokens.map((token) => `${token.type}:${token.text}`);
  const joined = (line: string, lang: string, state: HighlightState = {}) =>
    tokenize(line, lang, state)
      .map((token) => token.text)
      .join('');

  it('finds keywords, strings, numbers, calls and comments', () => {
    expect(types(tokenize('const n = add(1, "a // b"); // sum', 'ts'))).toEqual([
      'keyword:const',
      'plain: n = ',
      'function:add',
      'plain:(',
      'number:1',
      'plain:, ',
      'string:"a // b"',
      'plain:); ',
      'comment:// sum',
    ]);
  });

  it('carries comments and strings across lines', () => {
    const state: HighlightState = {};
    expect(types(tokenize('x = 1 /* start', 'js', state))).toEqual(['plain:x = ', 'number:1', 'plain: ', 'comment:/* start']);
    expect(types(tokenize('still comment', 'js', state))).toEqual(['comment:still comment']);
    expect(types(tokenize('end */ return x', 'js', state))).toEqual(['comment:end */', 'plain: ', 'keyword:return', 'plain: x']);

    const py: HighlightState = {};
    expect(types(tokenize('doc = """one', 'python', py))).toEqual(['plain:doc = ', 'string:"""one']);
    expect(types(tokenize('two""" # done', 'python', py))).toEqual(['string:two"""', 'plain: ', 'comment:# done']);
  });

  it('does not mistake URLs, apostrophes or "$#" for comments and strings', () => {
    expect(types(tokenize('url = http://example.com/a', 'js'))).toEqual(['plain:url = http://example.com/a']);
    expect(types(tokenize("fn f<'a>(x: &'a str)", 'rust')).filter((t) => t.startsWith('string'))).toEqual([]);
    expect(types(tokenize('echo "$HOME" $# # note', 'bash'))).toEqual([
      'plain:echo ',
      'string:"$HOME"',
      'plain: ',
      'variable:$#',
      'plain: ',
      'comment:# note',
    ]);
  });

  it('marks keys in JSON and YAML', () => {
    expect(types(tokenize('  "name": "brain", "n": 2', 'json'))).toEqual([
      'plain:  ',
      'key:"name"',
      'plain:: ',
      'string:"brain"',
      'plain:, ',
      'key:"n"',
      'plain:: ',
      'number:2',
    ]);
    expect(types(tokenize('  - image: node:22 # tag', 'yaml'))).toEqual(['plain:  - ', 'key:image', 'plain:: node:', 'number:22', 'plain: ', 'comment:# tag']);
  });

  it('colors diffs by line and ignores case in SQL', () => {
    expect(types(tokenize('+added', 'diff'))).toEqual(['added:+added']);
    expect(types(tokenize('-removed', 'diff'))).toEqual(['removed:-removed']);
    expect(types(tokenize('@@ -1 +1 @@', 'diff'))).toEqual(['meta:@@ -1 +1 @@']);
    expect(types(tokenize('SELECT id FROM t', 'sql'))).toEqual(['keyword:SELECT', 'plain: id ', 'keyword:FROM', 'plain: t']);
  });

  it('never changes the text', () => {
    const lines = ['', '   ', 'a "unterminated', "it's", '`tpl ${x}`', '<div class="a">text</div> <!-- c', '0x1F + 1_000.5e3', 'ünïcödé = "日本"', '$', '/*/', '"""'];
    for (const lang of ['js', 'python', 'bash', 'json', 'yaml', 'html', 'sql', 'powershell', 'css', 'diff', 'unknown']) {
      const state: HighlightState = {};
      for (const line of lines) expect(joined(line, lang, state)).toBe(line);
    }
  });
});
