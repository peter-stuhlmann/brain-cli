import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PLAN_DENIED } from '../src/approval.js';
import { describeCall, describeNestedCall, renderError, renderResult, renderTodos, summarize as summarizeResult } from '../src/display.js';
import { MarkdownStream } from '../src/markdown.js';
import { showable, truncate, width, wrapPlain } from '../src/text.js';
import { GLYPH } from '../src/theme.js';
import { DENIED, renderDiff } from '../src/tools/index.js';

/** Renders Markdown, feeding it in pieces of `step` characters, and returns the plain text. */
function render(source: string, columns = 80, step = source.length, options: { indent?: string; first?: string } = {}): string {
  let out = '';
  const stream = new MarkdownStream({ write: (text) => (out += text), width: () => columns, ...options });
  for (let i = 0; i < source.length; i += step) stream.push(source.slice(i, i + step));
  stream.end();
  return stripVTControlCharacters(out);
}

describe('MarkdownStream', () => {
  it('removes inline markers and keeps the text', () => {
    expect(render('This is **bold**, *italic*, ~~gone~~ and `code`.')).toBe('This is bold, italic, gone and code.\n');
  });

  it('leaves things alone that only look like markup', () => {
    expect(render('snake_case_name and 2 * 3 * 4 and a_b')).toBe('snake_case_name and 2 * 3 * 4 and a_b\n');
    expect(render('C:\\Users\\info and \\*literal\\*')).toBe('C:\\Users\\info and *literal*\n');
    expect(render('array[0] and [1] and [not a link] end')).toBe('array[0] and [1] and [not a link] end\n');
    expect(render('`a * b` and `x_y_z`')).toBe('a * b and x_y_z\n');
  });

  it('shows links with their address', () => {
    expect(render('See [the docs](https://example.com/x) now')).toBe('See the docs (https://example.com/x) now\n');
    expect(render('[https://a.b](https://a.b)')).toBe('https://a.b\n');
  });

  it('renders headings, lists and quotes', () => {
    const text = render('# Title\n\n- one\n- two\n  - nested\n1. first\n\n> quoted');
    expect(text).toBe(
      ['Title', '', `${GLYPH.dot} one`, `${GLYPH.dot} two`, `  ${GLYPH.dot} nested`, '1. first', '', `${GLYPH.quote} quoted`, ''].join('\n'),
    );
  });

  it('renders code blocks verbatim behind a gutter', () => {
    const text = render('Before\n\n```js\nconst a = **b**;\n  indented_name\n```\n\nAfter');
    expect(text).toBe(
      ['Before', '', `${GLYPH.bar} const a = **b**;`, `${GLYPH.bar}   indented_name`, '', 'After', ''].join('\n'),
    );
  });

  it('draws tables and falls back to text when they do not fit', () => {
    const table = '| Name | Value |\n|------|-------|\n| `a` | **1** |\n| long name | 2 |';
    expect(render(table)).toBe(
      [
        '┌───────────┬───────┐',
        '│ Name      │ Value │',
        '├───────────┼───────┤',
        '│ a         │ 1     │',
        '│ long name │ 2     │',
        '└───────────┴───────┘',
        '',
      ].join('\n'),
    );
    expect(render(table, 20)).toContain('| Name | Value |');
  });

  it('wraps at word boundaries and indents wrapped rows of a list item', () => {
    const text = render('- alpha beta gamma delta epsilon zeta eta theta', 24);
    const rows = text.trimEnd().split('\n');
    expect(rows).toEqual([`${GLYPH.dot} alpha beta gamma`, '  delta epsilon zeta', '  eta theta']);
    for (const row of rows) expect(width(row)).toBeLessThan(24);
  });

  it('adds the bullet to the first line and the indent to all others', () => {
    const text = render('One\n\n- two\n\n```\ncode\n```', 80, 3, { first: '* ', indent: '  ' });
    expect(text).toBe(['* One', '', `  ${GLYPH.dot} two`, '', `  ${GLYPH.bar} code`, ''].join('\n'));
  });

  it('gives the same result however the stream is cut into pieces', () => {
    const source = [
      '# Heading with `code`',
      '',
      'A paragraph with **bold text**, a [link](https://example.com) and a long tail that needs to wrap around the edge.',
      '',
      '- item **one**',
      '- item two',
      '12. numbered',
      '---',
      '```ts',
      'const x: number = 1; // **not bold**',
      '```',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '> a quote *with* emphasis',
      '***',
      'last line without newline',
    ].join('\n');
    const whole = render(source, 50);
    for (const step of [1, 2, 3, 7, 13]) expect(render(source, 50, step)).toBe(whole);
    expect(whole).toContain('const x: number = 1; // **not bold**');
    expect(whole).toContain('Heading with code');
  });

  it('shows the control characters of the answer instead of obeying them, in text, code and tables', () => {
    let out = '';
    const stream = new MarkdownStream({ write: (text) => (out += text), width: () => 80 });
    // Cut in pieces, so that an Esc and what follows it, and a "\r\n", arrive apart.
    const source = 'safe\x1b[2K\x1b\r\n**x**\x1b]52;c;aGk=\x07\n```\ncode\x1b[1A\u202E\n```\n| a\x08 |\n|---|\n| 1 |\n';
    for (const ch of source) stream.push(ch);
    stream.end();
    // Only the codes of brain's own styling are left.
    expect(out.replace(/\x1b\[[\d;]*m/g, '')).not.toContain('\x1b');
    expect(stripVTControlCharacters(out)).toBe(
      ['safe^[[2K^[', 'x^[]52;c;aGk=^G', `${GLYPH.bar} code^[[1A<U+202E>`, '┌─────┐', '│ a^H │', '├─────┤', '│ 1   │', '└─────┘', ''].join('\n'),
    );
  });

  it('starts a fresh answer after end()', () => {
    let out = '';
    const stream = new MarkdownStream({ write: (text) => (out += text), width: () => 80, first: '* ', indent: '  ' });
    stream.push('```\nunclosed');
    stream.end();
    stream.push('**next**');
    stream.end();
    expect(stripVTControlCharacters(out)).toBe(`* ${GLYPH.bar} unclosed\n* next\n`);
  });
});

describe('text helpers', () => {
  it('measures wide and combining characters', () => {
    expect(width('abc')).toBe(3);
    expect(width('日本')).toBe(4);
    expect(width('e\u0301')).toBe(1);
    expect(width('\x1b[1mbold\x1b[0m')).toBe(4);
  });

  it('truncates and wraps', () => {
    expect(truncate('hello world', 8)).toBe('hello w…');
    expect(truncate('short', 8)).toBe('short');
    expect(wrapPlain('one two three four', 9)).toEqual(['one two', 'three', 'four']);
    expect(wrapPlain('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrapPlain('', 10)).toEqual(['']);
  });
});

describe('tool display', () => {
  const plain = (text: string) => stripVTControlCharacters(text);

  it('describes calls in plain words', () => {
    expect(plain(describeCall('read_file', { path: 'src/a.ts' }))).toBe(`${GLYPH.bullet} Read src/a.ts`);
    expect(plain(describeCall('grep', { pattern: 'TODO', path: 'src', glob: '*.ts' }))).toBe(`${GLYPH.bullet} Search "TODO" in src (*.ts)`);
    expect(plain(describeCall('shell', { command: 'npm\n  test' }))).toBe(`${GLYPH.bullet} Run npm test`);
    expect(width(describeCall('shell', { command: 'x'.repeat(500) }, 60))).toBeLessThan(60);
    // Absolute paths inside the working directory are shown the short way; others stay as they are.
    expect(plain(describeCall('write_file', { path: join(process.cwd(), 'src', 'new.ts') }))).toBe(`${GLYPH.bullet} Write src/new.ts`);
    expect(plain(describeCall('list_dir', { path: process.cwd() }))).toBe(`${GLYPH.bullet} List .`);
    const outside = join(process.cwd(), '..', 'elsewhere.txt');
    expect(plain(describeCall('read_file', { path: outside }, 300))).toBe(`${GLYPH.bullet} Read ${outside}`);
  });

  it('summarizes results', () => {
    expect(plain(summarizeResult('read_file', '1\ta\n2\tb\n… [3 more lines, use offset to continue]'))).toBe('2 lines');
    expect(plain(summarizeResult('glob', 'a.ts'))).toBe('1 file');
    expect(plain(summarizeResult('grep', 'No matches.'))).toBe('no matches');
    expect(plain(summarizeResult('list_dir', 'a\nb/'))).toBe('2 entries');
    expect(plain(summarizeResult('shell', 'hello\nExit code: 0'))).toBe('hello');
    expect(plain(summarizeResult('shell', '(no output)\nExit code: 0'))).toBe('done');
    expect(plain(summarizeResult('shell', 'boom\nExit code: 2'))).toBe('boom\nExit code: 2');
    expect(plain(summarizeResult('write_file', DENIED))).toBe('Denied');
    expect(plain(summarizeResult('shell', PLAN_DENIED))).toBe('Not done: plan mode is on');
    expect(plain(summarizeResult('grep', 'a.ts:3:x\na.ts-4-y\nb.ts:9:x'))).toBe('2 matches');
    expect(plain(summarizeResult('grep', 'a.ts\nb.ts'))).toBe('2 files');
    expect(plain(summarizeResult('web_fetch', 'https://example.com/ (status 200)\n\nHello'))).toBe('status 200, 5 characters');
    expect(plain(summarizeResult('web_search', '1. A\n   https://a\n2. B\n   https://b'))).toBe('2 results');
    expect(plain(summarizeResult('shell', 'Started in the background as bg1. Read its output with shell_output, stop it with shell_stop.'))).toContain('bg1');
  });

  it('shows the control characters in a call and its result instead of obeying them', () => {
    const hostile = 'echo hi\x1b[2K\x1b[1Gls';
    // A command that hides something is shown whole, however long it is.
    const long = `${hostile} ${'x'.repeat(200)}`;
    expect(plain(describeCall('shell', { command: long }, 60))).toBe(`${GLYPH.bullet} Run ${showable(long)}`);
    expect(plain(describeCall('shell', { command: 'a\rb' }))).toBe(`${GLYPH.bullet} Run a^Mb`);
    expect(plain(describeCall('mcp__srv__t\x1b[1A', {}))).toBe(`${GLYPH.bullet} srv · t^[[1A`);
    // A "\r\n" is no more than a line break, which is shown as a space: the command is shortened as usual.
    expect(width(describeCall('shell', { command: `a\r\n${'x'.repeat(500)}` }, 60))).toBeLessThan(60);
    expect(plain(describeNestedCall('shell', { command: 'ls' }, 'job\x1b[2K', 1, 30))).toBe(`  ${GLYPH.bar} job^[[2K: Run ls`);
    expect(plain(describeNestedCall('shell', { command: `ls ${'x'.repeat(50)}` }, 'job', 1, 30))).toContain('…');

    const shown = (text: string) => expect(text.replace(/\x1b\[[\d;]*m/g, '')).not.toContain('\x1b');
    shown(summarizeResult('shell', `out\x1b]52;c;aGk=\x07\nExit code: 0`));
    expect(plain(summarizeResult('shell', `out\x1b]52;c;aGk=\x07\nExit code: 0`))).toBe('out^[]52;c;aGk=^G');
    expect(plain(summarizeResult('mcp__srv__t', 'result\x1b[2K'))).toBe('result^[[2K');
    expect(plain(renderResult('shell', {}, 'verbose\x1b[2K\nExit code: 0', true))).toBe(`  ${GLYPH.corner} verbose^[[2K\n    Exit code: 0`);
    expect(plain(renderError('failed\x1b[2K'))).toBe(`  ${GLYPH.corner} failed^[[2K`);
    expect(plain(renderTodos([{ content: 'task\x1b[2K', status: 'pending' }]))).toBe(`  ${GLYPH.todo} task^[[2K`);
  });

  it('describes the newer tools and MCP tools', () => {
    expect(plain(describeCall('web_search', { query: 'wetter berlin' }))).toBe(`${GLYPH.bullet} Search the web for "wetter berlin"`);
    expect(plain(describeCall('web_fetch', { url: 'https://example.com' }))).toBe(`${GLYPH.bullet} Fetch https://example.com`);
    expect(plain(describeCall('shell', { command: 'npm run dev', background: true }))).toBe(`${GLYPH.bullet} Run in background npm run dev`);
    expect(plain(describeCall('todo_write', { todos: [] }))).toBe(`${GLYPH.bullet} Tasks`);
    expect(plain(describeCall('mcp__github__search_issues', { q: 'bug' }))).toBe(`${GLYPH.bullet} github · search_issues {"q":"bug"}`);
  });

  it('shows the task list as a checklist', () => {
    const todos = [
      { content: 'read the code', status: 'completed' },
      { content: 'fix the bug', status: 'in_progress' },
      { content: 'run the tests', status: 'pending' },
    ];
    const rows = plain(renderResult('todo_write', { todos }, 'Task list updated, 2 still open.')).split('\n');
    expect(rows).toEqual([`  ${GLYPH.done} read the code`, `  ${GLYPH.doing} fix the bug`, `  ${GLYPH.todo} run the tests`]);
  });

  it('renders a diff with line numbers', () => {
    const rows = plain(renderDiff('a\nb\nc\n', 'a\nB\nc\nd\n', 80)).split('\n').map((row) => row.trimEnd());
    expect(rows).toEqual(['  +2 -1 lines', '  1   a', '  2 - b', '  2 + B', '  3   c', '  4 + d']);
    expect(plain(renderDiff('', 'x\n', 80)).split('\n')[0]).toBe('  +1 line');
  });
});
