import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ToolSet } from 'ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/approval.js';
import { attachMentions, describeAttachment } from '../src/mentions.js';
import { applyEdit, clip, EditError, globToRegExp, listFiles, walk } from '../src/tools/files.js';
import { createTools, isNetworkPath, READ_ONLY_TOOLS, renderDiff, SANDBOX_HINT, type ToolContext } from '../src/tools/index.js';
import { createSessionTools, renderProblems, type LanguageServers, type SessionToolHost } from '../src/tools/session.js';
import { BackgroundShells } from '../src/tools/shell.js';
import { nodeCommand, removeDir } from './helpers.js';

/** The tools the model works with, the files helpers behind them, the session tools, and what "@" in a message attaches. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-core-tools-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await removeDir(dir);
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const NOTEBOOK = JSON.stringify({ cells: [{ cell_type: 'code', id: 'c1', source: ['print(1)'], metadata: {}, outputs: [], execution_count: null }], metadata: {}, nbformat: 4, nbformat_minor: 5 });

interface Made {
  tools: ToolSet;
  ctx: ToolContext;
  requests: ApprovalRequest[];
  backups: Array<[string, string | null]>;
  todos: unknown[];
  busy: string[];
}

/** The tools on a folder of their own. `deny` decides which requests are refused (and with what). */
function make(over: Partial<ToolContext> = {}, deny: (request: ApprovalRequest) => string | null = () => null): Made {
  const requests: ApprovalRequest[] = [];
  const backups: Array<[string, string | null]> = [];
  const todos: unknown[] = [];
  const busy: string[] = [];
  const ctx: ToolContext = {
    cwd: dir,
    approver: { request: async (request) => (requests.push(request), deny(request)) },
    seen: new Map(),
    backup: (file, before) => backups.push([file, before]),
    background: new BackgroundShells(),
    todos: (items) => todos.push(items),
    busy: (label) => busy.push(label),
    ...over,
  };
  return { tools: createTools(ctx), ctx, requests, backups, todos, busy };
}

/** Calls a tool the way the SDK does. */
async function call(tools: ToolSet, name: string, input: object, abortSignal?: AbortSignal): Promise<string> {
  const definition = tools[name];
  if (!definition?.execute) throw new Error(`no tool ${name}`);
  return String(await definition.execute(input as never, { toolCallId: 'call1', messages: [], abortSignal, context: undefined }));
}

const write = (path: string, content: string | Buffer) => {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};

describe('files helpers', () => {
  it('turns globs into patterns', () => {
    expect(globToRegExp('src/**/*.ts').test('src/a/b/c.ts')).toBe(true);
    expect(globToRegExp('src/**').test('src/a/b')).toBe(true);
    expect(globToRegExp('a?.{js,ts}').test('ab.ts')).toBe(true);
    expect(globToRegExp('a}b').test('a}b')).toBe(true);
    expect(globToRegExp('x,y').test('x,y')).toBe(true);
  });

  it('walks a folder without the folders that are never worth it, and stops at the limit', async () => {
    write('a.txt', '');
    write('node_modules/x/y.js', '');
    write('src/b.ts', '');
    write('src/deep/c.ts', '');
    const all: string[] = [];
    for await (const file of walk(dir)) all.push(file);
    expect(all).toEqual(['a.txt', 'src/b.ts', 'src/deep/c.ts']);
    const two: string[] = [];
    for await (const file of walk(dir, 2)) two.push(file);
    expect(two).toEqual(['a.txt', 'src/b.ts']);
    const none: string[] = [];
    for await (const file of walk(join(dir, 'missing'))) none.push(file);
    expect(none).toEqual([]);
    // A link to a folder is not followed: it could lead in a circle.
    symlinkSync(join(dir, 'src'), join(dir, 'link'), 'junction');
    const linked: string[] = [];
    for await (const file of walk(dir)) linked.push(file);
    expect(linked).toEqual(all);
  });

  it('lists the files of a repository as Git sees them, and walks an empty one', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
    write('.gitignore', 'ignored.txt\n');
    write('kept.txt', '');
    write('ignored.txt', '');
    expect((await listFiles(dir)).sort()).toEqual(['.gitignore', 'kept.txt']);
    expect(await listFiles(dir, 1)).toHaveLength(1);
    const empty = join(dir, 'empty-repo');
    mkdirSync(empty);
    execFileSync('git', ['init', '-q'], { cwd: empty, windowsHide: true });
    expect(await listFiles(empty)).toEqual([]);
  });

  it('clips long output and explains edits that cannot be made', () => {
    expect(clip('abcdef', 3)).toBe('abc\n… [truncated, 3 more characters]');
    expect(() => applyEdit('a', 'a', 'a')).toThrow(new EditError('old_string and new_string are identical.'));
    expect(() => applyEdit('a', '', 'b')).toThrow('must not be empty');
    expect(() => applyEdit('a\r\nb\r\n', 'a\nb', 'x\ny')).not.toThrow();
    expect(applyEdit('a\r\nb\r\n', 'a\nb', 'x\ny')).toBe('x\r\ny\r\n');
    expect(() => applyEdit('ab ab', 'ab', 'c')).toThrow('occurs 2 times');
    expect(applyEdit('ab ab', 'ab', 'c', true)).toBe('c c');
    expect(() => applyEdit('abc', 'x', 'y')).toThrow('was not found');
  });
});

describe('renderDiff', () => {
  it('numbers lines, separates hunks and stops after 60 rows', () => {
    const before = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 5', 'five').replace('line 150', 'one fifty');
    const diff = renderDiff(before, after, 100);
    expect(diff).toContain('⋮');
    expect(diff).toMatch(/\+2 -2/);
    const many = renderDiff('', Array.from({ length: 80 }, (_, i) => `n${i}\tx`).join('\n'));
    expect(many).toContain('… +20 more lines');
    expect(many).toContain('n0  x');
    expect(renderDiff('same', 'same')).toContain('no changes');
    expect(renderDiff('a', 'b', 30)).toMatch(/\+1 -1 .*lines/);
    expect(renderDiff('', 'a\n')).toMatch(/\+1 .*line(?!s)/);
    expect(renderDiff('a\n', '')).toMatch(/-1 /);
  });

  it('takes the width of the terminal when none is given', () => {
    const saved = process.stderr.columns;
    process.stderr.columns = 50;
    try {
      expect(renderDiff('a', 'b')).toContain('a');
    } finally {
      process.stderr.columns = saved;
    }
  });
});

describe('read_file', () => {
  it('numbers lines, cuts long ones, and continues with offset', async () => {
    const lines = Array.from({ length: 2500 }, (_, i) => (i === 1 ? 'x'.repeat(2100) : `line ${i + 1}`));
    write('big.txt', `${lines.join('\n')}\n`);
    const { tools, ctx } = make();
    const first = await call(tools, 'read_file', { path: 'big.txt' });
    expect(first.startsWith('1\tline 1\n2\txxx')).toBe(true);
    expect(first).toContain('… [line cut off]');
    expect(first.endsWith('… [500 more lines, use offset to continue]')).toBe(true);
    expect(await call(tools, 'read_file', { path: 'big.txt', offset: 2499, limit: 5 })).toBe('2499\tline 2499\n2500\tline 2500');
    expect(await call(tools, 'read_file', { path: 'big.txt', offset: 3000 })).toBe('The file has only 2500 lines.');
    expect(ctx.seen.has(join(dir, 'big.txt'))).toBe(true);
    write('empty.txt', '');
    expect(await call(tools, 'read_file', { path: 'empty.txt' })).toBe('(empty file)');
    write('one.txt', 'only\n');
    expect(await call(tools, 'read_file', { path: 'one.txt', offset: 2 })).toBe('The file has only 1 line.');
  });

  it('refuses folders, files too large and binary files', async () => {
    mkdirSync(join(dir, 'folder'));
    write('large.txt', Buffer.alloc(2_000_001, 'a'));
    write('binary.bin', Buffer.from([1, 0, 2]));
    const { tools } = make();
    await expect(call(tools, 'read_file', { path: 'folder' })).rejects.toThrow('That path is a directory. Use list_dir.');
    await expect(call(tools, 'read_file', { path: 'large.txt' })).rejects.toThrow('File is too large (2000001 bytes).');
    await expect(call(tools, 'read_file', { path: 'binary.bin' })).rejects.toThrow('File looks binary');
  });

  it('asks before reading outside the project, but not in further folders of it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'brain-core-outside-'));
    const extra = mkdtempSync(join(tmpdir(), 'brain-core-extra-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'secret');
      writeFileSync(join(extra, 'shared.txt'), 'shared');
      const { tools, requests } = make({ directories: () => [extra] }, (request) => (request.kind === 'read' ? 'NOT ALLOWED' : null));
      expect(await call(tools, 'read_file', { path: join(outside, 'secret.txt') })).toBe('NOT ALLOWED');
      // Asked about where it really is: by the long name, also where the temp folder has the short 8.3 name of Windows.
      expect(requests).toEqual([{ kind: 'read', subject: realpathSync.native(outside) }]);
      expect(await call(tools, 'read_file', { path: join(extra, 'shared.txt') })).toBe('1\tshared');
      expect(await call(tools, 'list_dir', { path: outside })).toBe('NOT ALLOWED');
      expect(requests.at(-1)).toEqual({ kind: 'read', subject: realpathSync.native(outside) });
    } finally {
      await removeDir(outside);
      await removeDir(extra);
    }
  });

  it('sends images to view_image, and shows notebooks as their cells', async () => {
    write('shot.png', PNG);
    write('book.ipynb', NOTEBOOK);
    const shown: string[] = [];
    const { tools, ctx } = make({ showImage: async (_file, as) => (shown.push(as), `showing ${as}`) });
    expect(await call(tools, 'read_file', { path: 'shot.png' })).toBe('shot.png is an image. Use view_image to look at it.');
    expect(await call(tools, 'view_image', { path: 'shot.png' })).toBe('showing shot.png');
    expect(await call(tools, 'read_file', { path: 'book.ipynb' })).toContain('print(1)');
    expect(ctx.seen.has(join(dir, 'book.ipynb'))).toBe(true);
    expect(shown).toEqual(['shot.png']);
    expect(make().tools.view_image).toBeUndefined();
    // Without a way to show images, the model cannot look at one: read_file says so instead of giving the bytes.
    expect(await call(make().tools, 'read_file', { path: 'shot.png' })).toBe('shot.png is an image, and the model in use cannot look at images.');
    const denied = make({ showImage: async () => 'never' }, () => 'NO');
    expect(await call(denied.tools, 'view_image', { path: join(tmpdir(), 'x.png') })).toBe('NO');
  });
});

describe('read_file on PDFs', () => {
  /** A PDF whose pages say the given texts; an empty text makes a page without text, like a scan. */
  const pdf = (texts: string[]) => {
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${texts.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] /Count ${texts.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    texts.forEach((text, i) => {
      objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
      const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : '';
      objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    });
    let body = '%PDF-1.4\n';
    const offsets: number[] = [];
    objects.forEach((object, i) => {
      offsets.push(body.length);
      body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    });
    const table = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ', ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)].join('\n');
    return Buffer.from(`${body}${table}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`, 'latin1');
  };

  it('shows pages without text as images where they can be made, and says so where not', async () => {
    write('doc.pdf', pdf(['Hello PDF', '', '']));
    const shown: string[] = [];
    const showImage = async (_file: string, as: string) => (shown.push(as), 'shown');
    const made = make({ showImage, pdfImages: async (_file, pages, out) => pages.map((page) => join(out, `page-${page}.png`)) });
    const text = await call(made.tools, 'read_file', { path: 'doc.pdf' });
    expect(text).toContain('Hello PDF');
    expect(text).toContain('it is shown to you as an image');
    expect(shown).toEqual(['doc.pdf page 2', 'doc.pdf page 3']);

    write('scans.pdf', pdf(['', '', '', '', '', '', 'end']));
    const many = make({ showImage, pdfImages: async (_file, pages, out) => pages.map((page) => join(out, `page-${page}.png`)) });
    expect(await call(many.tools, 'read_file', { path: 'scans.pdf' })).toContain('the first 5 such pages are shown to you as images');

    const none = make({ showImage, pdfImages: async () => undefined });
    expect(await call(none.tools, 'read_file', { path: 'doc.pdf' })).toContain('pdftoppm is not installed');
    const empty = make({ showImage, pdfImages: async () => [] });
    expect(await call(empty.tools, 'read_file', { path: 'doc.pdf' })).toContain('pdftoppm is not installed');
    // By default pdftoppm makes the images: on a PATH without programs it is not there, whatever the machine has.
    const real = make({ showImage });
    const noPrograms = join(dir, 'no-programs');
    mkdirSync(noPrograms);
    vi.stubEnv('PATH', noPrograms);
    try {
      expect(await call(real.tools, 'read_file', { path: 'doc.pdf' })).toContain('pdftoppm is not installed');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await call(make().tools, 'read_file', { path: 'doc.pdf', pages: '1' })).not.toContain('pdftoppm');
  });
});

describe('list_dir, glob and grep', () => {
  it('lists a folder, with folders marked', async () => {
    write('b.txt', '');
    mkdirSync(join(dir, 'a'));
    const { tools } = make();
    expect(await call(tools, 'list_dir', {})).toBe('a/\nb.txt');
    expect(await call(tools, 'list_dir', { path: 'a' })).toBe('(empty directory)');
  });

  it('finds files by pattern, newest first, and says when there are too many', async () => {
    const old = write('src/old.ts', '');
    write('src/new.ts', '');
    utimesSync(old, new Date(2000, 0, 1), new Date(2000, 0, 1));
    const { tools } = make();
    expect(await call(tools, 'glob', { pattern: '*.ts' })).toBe('src/new.ts\nsrc/old.ts');
    expect(await call(tools, 'glob', { pattern: '*.md', path: 'src' })).toBe('No files matched.');
    for (let i = 0; i < 505; i++) write(`many/f${i}.txt`, '');
    const listed = await call(tools, 'glob', { pattern: 'many/*.txt' });
    expect(listed.split('\n')).toHaveLength(501);
    expect(listed.endsWith('… [5 more matches, narrow the pattern]')).toBe(true);
    const denied = make({}, () => 'NO');
    expect(await call(denied.tools, 'glob', { pattern: '*', path: tmpdir() })).toBe('NO');
  });

  it('lists a file Git knows that is gone as the oldest', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
    write('here.txt', '');
    const gone = write('gone.txt', '');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    rmSync(gone);
    expect(await call(make().tools, 'glob', { pattern: '*.txt' })).toBe('here.txt\ngone.txt');
  });

  it('searches contents with context, in one file, by glob, and only for paths', async () => {
    write('a.ts', 'one\ntwo match\nthree\nfour\nfive\nsix\nseven match\neight');
    write('b.md', 'Match here');
    write('bin.dat', Buffer.from([0, 1, 2]));
    const { tools } = make();
    expect(await call(tools, 'grep', { pattern: 'match', context: 1 })).toBe('a.ts-1-one\na.ts:2:two match\na.ts-3-three\n--\na.ts-6-six\na.ts:7:seven match\na.ts-8-eight');
    expect(await call(tools, 'grep', { pattern: 'match', ignore_case: true, files_only: true })).toBe('a.ts\nb.md');
    expect(await call(tools, 'grep', { pattern: 'match', glob: '*.md', ignore_case: true })).toBe('b.md:1:Match here');
    expect(await call(tools, 'grep', { pattern: 'two', path: 'a.ts' })).toBe('a.ts:2:two match');
    expect(await call(tools, 'grep', { pattern: 'nothing' })).toBe('No matches.');
    expect(await call(tools, 'grep', { pattern: 'o', context: 2 })).toContain('a.ts:1:one');
    const denied = make({}, () => 'NO');
    expect(await call(denied.tools, 'grep', { pattern: 'x', path: tmpdir() })).toBe('NO');
  });

  it('searches only files that really lie in the folder searched, not those behind a link out of it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'brain-core-outside-'));
    try {
      writeFileSync(join(outside, 'key.txt'), 'token: secret');
      write('a.txt', 'token: here');
      // A junction on Windows (Git lists the files behind it), a link to the folder elsewhere.
      symlinkSync(outside, join(dir, 'link'), 'junction');
      execFileSync('git', ['init', '-q'], { cwd: dir });
      const { tools, requests } = make({}, (request) => (request.kind === 'read' ? 'NOT ALLOWED' : null));
      expect(await call(tools, 'grep', { pattern: 'token' })).toBe('a.txt:1:token: here');
      expect(await call(tools, 'grep', { pattern: 'token', glob: '**/*.txt', files_only: true })).toBe('a.txt');
      expect(requests).toEqual([]);
      // Named itself, the folder behind the link is outside the project: that is asked about.
      expect(await call(tools, 'grep', { pattern: 'token', path: 'link' })).toBe('NOT ALLOWED');
      expect(await call(tools, 'grep', { pattern: 'token', path: 'link/key.txt' })).toBe('NOT ALLOWED');
      expect(requests).toEqual([
        { kind: 'read', subject: realpathSync.native(outside) },
        { kind: 'read', subject: realpathSync.native(outside) },
      ]);
      // Once the user agrees, the file found there is searched.
      const allowed = make();
      expect(await call(allowed.tools, 'grep', { pattern: 'token', path: 'link/key.txt' })).toBe('link/key.txt:1:token: secret');
    } finally {
      await removeDir(outside);
    }
  });

  it('asks before it looks at a path on another computer, also before writing there', async () => {
    expect(isNetworkPath('\\\\host\\share\\a.txt', 'win32')).toBe(true);
    expect(isNetworkPath('//host/share', 'win32')).toBe(true);
    expect(isNetworkPath('//host/share', 'linux')).toBe(false);
    expect(isNetworkPath('C:\\a.txt', 'win32')).toBe(false);
    expect(isNetworkPath('/a.txt', 'win32')).toBe(false);
    // Only Windows logs on to another computer when its path is looked at.
    if (process.platform !== 'win32') return;
    const share = '\\\\brain-test.invalid\\share';
    const file = `${share}\\a.txt`;
    const { tools, requests } = make({}, (request) => (request.kind === 'read' ? 'NOT ALLOWED' : null));
    expect(await call(tools, 'read_file', { path: file })).toBe('NOT ALLOWED');
    expect(await call(tools, 'grep', { pattern: 'x', path: share })).toBe('NOT ALLOWED');
    expect(await call(tools, 'list_dir', { path: share })).toBe('NOT ALLOWED');
    expect(await call(tools, 'write_file', { path: file, content: 'x' })).toBe('NOT ALLOWED');
    expect(await call(tools, 'edit_file', { path: file, old_string: 'a', new_string: 'b' })).toBe('NOT ALLOWED');
    expect(await call(tools, 'notebook_edit', { notebook_path: `${share}\\b.ipynb`, cell_id: 'c1', new_source: 'x' })).toBe('NOT ALLOWED');
    expect(requests.map((request) => request.subject)).toEqual([file, `${share}\\`, `${share}\\`, file, file, `${share}\\b.ipynb`]);
  });

  it('asks about a path on another computer as such on every system, and does not move it into the copy of a worktree', async () => {
    // What counts as on another computer is given, so that this runs where Windows paths cannot be written.
    const remote = join(dirname(dir), `another-computer-${process.pid}`);
    const onAnotherComputer = (path: string) => path.startsWith(remote);
    const file = join(remote, 'a.txt');
    const { tools, requests } = make({ onAnotherComputer, remap: { from: dir, to: join(dir, 'copy') } }, (request) => (request.kind === 'read' ? 'NOT ALLOWED' : null));
    expect(await call(tools, 'read_file', { path: file })).toBe('NOT ALLOWED');
    expect(await call(tools, 'write_file', { path: file, content: 'x' })).toBe('NOT ALLOWED');
    expect(await call(tools, 'edit_file', { path: file, old_string: 'a', new_string: 'b' })).toBe('NOT ALLOWED');
    expect(await call(tools, 'notebook_edit', { notebook_path: join(remote, 'b.ipynb'), cell_id: 'c1', new_source: 'x' })).toBe('NOT ALLOWED');
    // Asked about by the name it was given: nothing was looked up on that computer to find another.
    expect(requests).toEqual([file, file, file, join(remote, 'b.ipynb')].map((subject) => ({ kind: 'read', subject })));
    expect(existsSync(remote)).toBe(false);
  });

  it('stops after 200 matches', async () => {
    write('many.txt', Array.from({ length: 250 }, () => 'hit').join('\n'));
    write('more.txt', 'hit');
    const out = await call(make().tools, 'grep', { pattern: 'hit' });
    expect(out.split('\n')).toHaveLength(201);
    expect(out.endsWith('… [stopped at 200 matches, narrow the search]')).toBe(true);
  });
});

describe('write_file, edit_file and notebook_edit', () => {
  it('creates files, keeps a backup and reports problems after a change', async () => {
    const problems = ['the language server reports a problem', undefined];
    const { tools, backups, requests } = make({ afterChange: async () => problems.shift() });
    expect(await call(tools, 'write_file', { path: 'new/a.txt', content: 'one\ntwo\n' })).toBe('Created new/a.txt (2 lines).\n\nthe language server reports a problem');
    expect(backups).toEqual([[join(dir, 'new', 'a.txt'), null]]);
    expect(requests[0]).toMatchObject({ kind: 'edit', subject: join(dir, 'new', 'a.txt'), showAlways: true, proposed: 'one\ntwo\n' });
    expect(await call(tools, 'write_file', { path: 'new/a.txt', content: 'one' })).toBe('Overwrote new/a.txt (1 line).');
    expect(await call(tools, 'write_file', { path: 'new/a.txt', content: 'one' })).toBe('File already has exactly this content; nothing written.');
  });

  it('refuses to change a file that was not read, or that changed since', async () => {
    const file = write('a.txt', 'a');
    const { tools, ctx } = make({ afterChange: async () => Promise.reject(new Error('server down')) });
    await expect(call(tools, 'write_file', { path: 'a.txt', content: 'b' })).rejects.toThrow('Read a.txt with read_file before changing it.');
    await expect(call(tools, 'write_file', { path: '.', content: 'b' })).rejects.toThrow('Read . with read_file before changing it.');
    await call(tools, 'read_file', { path: 'a.txt' });
    utimesSync(file, new Date(2001, 0, 1), new Date(2001, 0, 1));
    await expect(call(tools, 'edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' })).rejects.toThrow('a.txt has changed on disk since you read it.');
    ctx.seen.set(file, statSync(file).mtimeMs);
    expect(await call(tools, 'edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' })).toBe('Edited a.txt.');
    await expect(call(tools, 'edit_file', { path: 'missing.txt', old_string: 'a', new_string: 'b' })).rejects.toThrow('missing.txt does not exist. Use write_file to create it.');
    // A path the file system refuses is reported as it is, not taken for a new file.
    await expect(call(tools, 'write_file', { path: 'a\u0000b', content: 'x' })).rejects.toThrow(/null bytes|must be a string/i);
  });

  it('returns the denial when the user does not agree', async () => {
    write('a.txt', 'a');
    const { tools, backups } = make({}, (request) => (request.kind === 'edit' ? 'DENIED' : null));
    expect(await call(tools, 'write_file', { path: 'b.txt', content: 'x' })).toBe('DENIED');
    await call(tools, 'read_file', { path: 'a.txt' });
    expect(await call(tools, 'edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' })).toBe('DENIED');
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a');
    expect(backups).toEqual([]);
  });

  it('writes nothing when the turn stopped while the question was open, nor over what changed meanwhile', async () => {
    const file = write('a.txt', 'a');
    const stop = new AbortController();
    // What happens while the user is being asked.
    let meanwhile = () => {};
    const { tools, backups } = make({}, () => (meanwhile(), null));
    meanwhile = () => stop.abort();
    await expect(call(tools, 'write_file', { path: 'new.txt', content: 'x' }, stop.signal)).rejects.toThrow('The turn was stopped before new.txt was written; nothing was written.');
    expect(existsSync(join(dir, 'new.txt'))).toBe(false);
    // Another program makes the file while the question is open.
    meanwhile = () => writeFileSync(join(dir, 'b.txt'), 'theirs');
    await expect(call(tools, 'write_file', { path: 'b.txt', content: 'mine' })).rejects.toThrow('b.txt was changed on disk while the change waited for approval, so it was not written. Read it again before changing it.');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('theirs');
    // The user saves the file in the editor while the question is open.
    await call(tools, 'read_file', { path: 'a.txt' });
    meanwhile = () => {
      writeFileSync(file, 'saved');
      utimesSync(file, new Date(2001, 0, 1), new Date(2001, 0, 1));
    };
    await expect(call(tools, 'edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' })).rejects.toThrow('a.txt was changed on disk while the change waited');
    expect(readFileSync(file, 'utf8')).toBe('saved');
    // Or deletes it.
    await call(tools, 'read_file', { path: 'a.txt' });
    meanwhile = () => rmSync(file);
    await expect(call(tools, 'write_file', { path: 'a.txt', content: 'b' })).rejects.toThrow('a.txt was changed on disk while the change waited');
    expect(existsSync(file)).toBe(false);
    expect(backups).toEqual([]);
  });

  it('changes notebooks cell by cell and shows the change as cells', async () => {
    write('book.ipynb', NOTEBOOK);
    const { tools, requests } = make();
    await expect(call(tools, 'notebook_edit', { notebook_path: 'a.txt', new_source: 'x' })).rejects.toThrow('notebook_edit is for .ipynb files.');
    await expect(call(tools, 'notebook_edit', { notebook_path: 'missing.ipynb', new_source: 'x' })).rejects.toThrow('missing.ipynb does not exist.');
    await call(tools, 'read_file', { path: 'book.ipynb' });
    expect(await call(tools, 'notebook_edit', { notebook_path: 'book.ipynb', cell_id: 'c1', new_source: 'print(2)' })).toBe('Changed the cell in book.ipynb.');
    expect(requests.at(-1)!.details).toContain('print(2)');
    expect(await call(tools, 'notebook_edit', { notebook_path: 'book.ipynb', cell_id: 'c1', new_source: 'print(2)' })).toBe('The notebook already has exactly this content; nothing written.');
    expect(await call(tools, 'notebook_edit', { notebook_path: 'book.ipynb', new_source: '# title', cell_type: 'markdown', edit_mode: 'insert' })).toBe('Inserted a cell in book.ipynb.');
    expect(await call(tools, 'notebook_edit', { notebook_path: 'book.ipynb', cell_id: 'c1', edit_mode: 'delete' })).toBe('Deleted the cell in book.ipynb.');
    expect(await call(tools, 'write_file', { path: 'broken.ipynb', content: '{ not json' })).toBe('Created broken.ipynb (1 line).');
    expect(requests.at(-1)!.details).toContain('{ not json');
  });

  it('writes into the copy of a worktree when the model names the original', async () => {
    const repo = join(dir, 'repo');
    const copy = join(dir, 'copy');
    mkdirSync(repo);
    mkdirSync(copy);
    const { tools } = make({ cwd: copy, remap: { from: repo, to: copy } });
    expect(await call(tools, 'write_file', { path: join(repo, 'a.txt'), content: 'x' })).toBe('Created a.txt (1 line).');
    expect(readFileSync(join(copy, 'a.txt'), 'utf8')).toBe('x');
    expect(await call(tools, 'write_file', { path: join(copy, 'b.txt'), content: 'y' })).toBe('Created b.txt (1 line).');
    expect(await call(tools, 'write_file', { path: join(dir, 'c.txt'), content: 'z' })).toBe('Created ../c.txt (1 line).');
  });

  it('writes into the copy also when the model names the original by another spelling, as a link or a short name', async () => {
    // Git names the repository by where it really is; the model may name it as the session does,
    // through a link, or (on Windows) by the short 8.3 name of a folder: C:\Users\RUNNER~1.
    const repo = join(dir, 'repo');
    const copy = join(repo, '.brain', 'worktrees', 'task');
    mkdirSync(copy, { recursive: true });
    const other = join(dir, 'other-name');
    symlinkSync(repo, other, 'junction');
    const { tools } = make({ cwd: copy, remap: { from: repo, to: copy } });
    expect(await call(tools, 'write_file', { path: join(other, 'a.txt'), content: 'x' })).toBe('Created a.txt (1 line).');
    expect(readFileSync(join(copy, 'a.txt'), 'utf8')).toBe('x');
    expect(existsSync(join(repo, 'a.txt'))).toBe(false);
    // The copy named by that spelling stays the copy, not a copy within the copy.
    expect(await call(tools, 'write_file', { path: join(other, '.brain', 'worktrees', 'task', 'b.txt'), content: 'y' })).toBe('Created b.txt (1 line).');
    expect(readFileSync(join(copy, 'b.txt'), 'utf8')).toBe('y');
  });
});

describe('shell', () => {
  /** A sandbox that runs Node with the given script, whatever the command. */
  const sandbox = (code: string, network = false) => ({ wrap: () => ({ file: process.execPath, args: ['-e', code] }), network });

  it('runs a command and reports its exit code; long ones are shown in full', async () => {
    const { tools, requests, busy } = make();
    expect(await call(tools, 'shell', { command: 'echo hi; exit 3' })).toMatch(/^hi\nExit code: 3$/);
    expect(requests[0]).toMatchObject({ kind: 'shell', details: undefined, sandboxed: false });
    expect(busy).toEqual(['Running']);
    const long = nodeCommand('0', '#'.repeat(100));
    expect(await call(tools, 'shell', { command: long })).toBe('(no output)\nExit code: 0');
    expect(requests[1]!.details).toContain(long);
    expect(await call(tools, 'shell', { command: 'echo a\necho b' })).toMatch(/^a\r?\nb\nExit code: 0$/);
    expect(requests[2]!.details).toContain('\n    echo b');
  });

  it("asks about a reading Git command where the repository's config names programs for it to start", async () => {
    const asked: string[] = [];
    const named = make({ repositoryRunsPrograms: (cwd) => (asked.push(cwd), true) }, () => 'NO');
    expect(await call(named.tools, 'shell', { command: 'git status' })).toBe('NO');
    expect(named.requests[0]).toMatchObject({ kind: 'shell', subject: 'git status', notReadOnly: true });
    expect(await call(named.tools, 'shell', { command: 'git push' })).toBe('NO');
    expect(named.requests[1]!.notReadOnly).toBeUndefined();
    expect(asked).toEqual([dir]);
    // Without a stand-in the repository itself is looked at: this folder is none, so nothing is named.
    const plain = make({}, () => 'NO');
    await call(plain.tools, 'shell', { command: 'git log -1' });
    expect(plain.requests[0]!.notReadOnly).toBeUndefined();
  });

  it('runs in the sandbox and hints at it when a command fails there', async () => {
    const closed = make({ sandbox: sandbox('process.exit(1)') });
    expect(closed.tools.shell!.description).toContain('and have no network');
    expect(await call(closed.tools, 'shell', { command: 'npm install' })).toBe(`(no output)\n${SANDBOX_HINT.replace('%NETWORK%', ' and has no network')}\nExit code: 1`);
    expect(closed.requests[0]).toMatchObject({ sandboxed: true });
    const open = make({ sandbox: sandbox("console.log('ok')", true) });
    expect(open.tools.shell!.description).not.toContain('no network');
    expect(await call(open.tools, 'shell', { command: 'x' })).toBe('ok\nExit code: 0');
    const failing = make({ sandbox: sandbox('process.exit(2)', true) });
    expect(await call(failing.tools, 'shell', { command: 'x' })).toContain(SANDBOX_HINT.replace('%NETWORK%', ''));
    expect(await call(failing.tools, 'shell', { command: nodeCommand('process.exit(2)'), unsandboxed: true })).toBe('(no output)\nExit code: 2');
    expect(failing.requests.at(-1)).toMatchObject({ sandboxed: false });
  });

  it('starts commands in the background, reads and stops them', async () => {
    const { tools } = make({ sandbox: sandbox("console.log('serving'); setTimeout(() => {}, 30000)") });
    expect(await call(tools, 'shell', { command: 'serve', background: true })).toBe('Started in the background as bg1. Read its output with shell_output, stop it with shell_stop.');
    let output = '';
    for (let i = 0; i < 100 && !output.includes('serving'); i++) {
      output = await call(tools, 'shell_output', { id: 'bg1' });
      await new Promise((wait) => setTimeout(wait, 50));
    }
    expect(output).toBe('serving\nStatus: still running');
    expect(await call(tools, 'shell_output', { id: 'bg1' })).toBe('(no new output)\nStatus: still running');
    expect(await call(tools, 'shell_output', { id: 'bg9' })).toBe('There is no background command "bg9".');
    expect(await call(tools, 'shell_stop', { id: 'bg1' })).toBe('Stopped bg1.');
    expect(await call(tools, 'shell_stop', { id: 'bg9' })).toBe('There is no background command "bg9".');
  });

  it('lets the user move a running command to the background', async () => {
    let move: (() => string | undefined) | undefined;
    let withdrawn = 0;
    const { tools, ctx } = make({
      sandbox: sandbox("console.log('working'); setTimeout(() => {}, 30000)"),
      detachable: (moveIt) => {
        move = moveIt;
        return () => withdrawn++;
      },
    });
    const running = call(tools, 'shell', { command: 'build' });
    await new Promise((wait) => setTimeout(wait, 500));
    expect(move!()).toBe('the command bg1');
    expect(await running).toBe('The user moved this command to the background as bg1, where it keeps running. Read its output with shell_output, stop it with shell_stop.');
    expect(withdrawn).toBe(1);
    expect(move!()).toBeUndefined(); // it has been let go of already
    ctx.background.stopAll();
  });

  it('returns the denial, and says when a command could not start', async () => {
    expect(await call(make({}, () => 'NO').tools, 'shell', { command: 'ls' })).toBe('NO');
    const broken = make({ sandbox: { wrap: () => ({ file: 'no-such-program-brain-test', args: [] }), network: true } });
    expect(await call(broken.tools, 'shell', { command: 'x' })).toMatch(/^Failed to start: .*\n\(This command ran in a sandbox.*\nExit code: unknown$/s);
  });

  it('kills a command that takes too long', async () => {
    const { tools } = make({ sandbox: sandbox('setTimeout(() => {}, 30000)') });
    expect(await call(tools, 'shell', { command: 'x', timeout_ms: 1000 })).toMatch(/Timed out and was killed\.$/);
  });
});

describe('todo_write, web_fetch and web_search', () => {
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/moved') res.writeHead(302, { location: 'https://elsewhere.example/page' }).end();
      else res.writeHead(200, { 'content-type': 'text/plain' }).end(req.url === '/empty' ? '' : 'x'.repeat(35_000));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((done) => server.close(done)));

  it('offers no task list where nobody keeps one', () => {
    expect(make({ todos: undefined }).tools.todo_write).toBeUndefined();
  });

  it('keeps the task list', async () => {
    const { tools, todos } = make();
    expect(await call(tools, 'todo_write', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }] })).toBe('Task list updated, 1 still open.');
    expect(await call(tools, 'todo_write', { todos: [{ content: 'a', status: 'completed' }] })).toBe('Task list updated, everything is done.');
    expect(todos).toHaveLength(2);
  });

  it('fetches a page in pieces after asking for its host', async () => {
    const { tools, requests, busy } = make();
    const first = await call(tools, 'web_fetch', { url: `${base}/page` });
    expect(first.startsWith(`${base}/page (status 200)\n\n${'x'.repeat(100)}`)).toBe(true);
    expect(first.endsWith('… [5000 more characters, continue with start=30000]')).toBe(true);
    expect(await call(tools, 'web_fetch', { url: `${base}/page`, start: 30_000 })).toBe(`${base}/page (status 200)\n\n${'x'.repeat(5000)}`);
    expect(await call(tools, 'web_fetch', { url: `${base}/page`, start: 40_000 })).toBe(`${base}/page (status 200)\n(no text at this position)`);
    expect(await call(tools, 'web_fetch', { url: `${base}/empty` })).toBe(`${base}/empty (status 200)\n(no text)`);
    // A redirect to another host is not followed: fetching it asks for that host first.
    expect(await call(tools, 'web_fetch', { url: `${base}/moved` })).toBe(`${base}/moved redirects to https://elsewhere.example/page, on another host. To read it, call web_fetch with that URL.`);
    expect(requests[0]).toEqual({ kind: 'web', subject: new URL(base).host });
    expect(busy[0]).toBe('Fetching');
    const denied = make({}, () => 'NO WEB');
    expect(await call(denied.tools, 'web_fetch', { url: 'example.com' })).toBe('NO WEB');
    expect(denied.requests[0]).toEqual({ kind: 'web', subject: 'example.com' });
  });

  it('searches after asking', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://t', content: 'about t' }, { title: 'U', url: 'https://u', content: '' }] })));
    const { tools, requests } = make({ search: { provider: 'searxng', url: 'https://searx.test' } });
    expect(await call(tools, 'web_search', { query: 'q' })).toBe('1. T\n   https://t\n   about t\n2. U\n   https://u');
    expect(requests[0]).toEqual({ kind: 'web', subject: 'web search' });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] })));
    expect(await call(tools, 'web_search', { query: 'q', max_results: 3 })).toBe('No results.');
    expect(await call(make({}, () => 'NO').tools, 'web_search', { query: 'q' })).toBe('NO');
  });

  it('names the tools that change nothing', () => {
    expect(READ_ONLY_TOOLS).toContain('read_file');
    expect(READ_ONLY_TOOLS).not.toContain('write_file');
  });
});

describe('session tools', () => {
  const run = (tools: ToolSet, name: string, input: object) => call(tools, name, input);

  it('offers only what the session provides', () => {
    expect(Object.keys(createSessionTools({ cwd: () => dir }))).toEqual([]);
  });

  it('puts questions to the user and passes the answers on', async () => {
    const answers: Array<string[] | undefined> = [['Postgres'], undefined];
    const tools = createSessionTools({ cwd: () => dir, ask: async () => answers.shift() });
    const questions = [
      { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'Mongo' }] },
      { question: 'Which port?', options: [{ label: '80' }, { label: '8080' }] },
    ];
    expect(await run(tools, 'ask_user', { questions })).toBe('Which database?\n→ Postgres\n\nWhich port?\n→ (no answer)');
    expect(await run(tools, 'ask_user', { questions })).toContain('The user cannot be asked here');
  });

  it('passes plan mode, worktrees, monitors, schedules, notifications and messages on', async () => {
    const said: string[] = [];
    const host: SessionToolHost = {
      cwd: () => dir,
      plan: { enter: async (reason) => `enter ${reason}`, exit: async (plan) => `exit ${plan}` },
      worktree: { enter: async (name) => `in ${name}`, exit: async (action, discard) => `out ${action} ${discard}` },
      monitor: async (command, description, timeout) => `watch ${command} ${description} ${timeout}`,
      schedule: { create: (cron, prompt, recurring, durable) => `${cron} ${prompt} ${recurring} ${durable}`, list: () => 'list', remove: (id) => `rm ${id}`, wakeup: (seconds, prompt, reason) => `${seconds} ${prompt} ${reason}` },
      notify: (message) => (said.push(message), 'notified'),
      sendMessage: async (to, message) => `${to}: ${message}`,
    };
    const tools = createSessionTools(host);
    expect(await run(tools, 'enter_plan_mode', { reason: 'big' })).toBe('enter big');
    expect(await run(tools, 'exit_plan_mode', { plan: 'p' })).toBe('exit p');
    expect(await run(tools, 'enter_worktree', {})).toBe('in undefined');
    expect(await run(tools, 'exit_worktree', { action: 'remove', discard_changes: true })).toBe('out remove true');
    expect(await run(tools, 'exit_worktree', { action: 'keep' })).toBe('out keep false');
    expect(await run(tools, 'monitor', { command: 'tail', description: 'log' })).toBe('watch tail log undefined');
    expect(await run(tools, 'cron_create', { cron: '* * * * *', prompt: 'p' })).toBe('* * * * * p true false');
    expect(await run(tools, 'cron_create', { cron: '* * * * *', prompt: 'p', recurring: false, durable: true })).toBe('* * * * * p false true');
    expect(await run(tools, 'cron_list', {})).toBe('list');
    expect(await run(tools, 'cron_delete', { id: 'job1' })).toBe('rm job1');
    expect(await run(tools, 'schedule_wakeup', { delay_seconds: 60, prompt: 'p', reason: 'r' })).toBe('60 p r');
    expect(await run(tools, 'notify', { message: 'done' })).toBe('notified');
    expect(await run(tools, 'send_message', { to: 'agent1', message: 'more' })).toBe('agent1: more');
    expect(said).toEqual(['done']);
  });

  it('asks the language servers', async () => {
    const located = (file: string, line: number) => ({ file, line, column: 2, endLine: line, endColumn: 3 });
    const lsp: LanguageServers = {
      names: ['ts'],
      handles: (file) => file.endsWith('.ts'),
      workspaceSymbols: async (query) => (query ? [{ name: 'Agent', kind: 'class', file: join(dir, 'a.ts'), line: 1, column: 1 }] : []),
      documentSymbols: async () => [{ name: 'run', kind: 'method', file: join(dir, 'a.ts'), line: 3, column: 3, container: 'Agent' }],
      diagnostics: async () => [],
      definition: async () => [located(join(dir, 'a.ts'), 5)],
      references: async () => [],
      hover: async (_file, line) => (line === 1 ? 'const x: number' : ''),
    };
    const tools = createSessionTools({ cwd: () => dir, lsp });
    expect(tools.lsp!.description).toContain('(ts)');
    expect(await run(tools, 'lsp', { operation: 'workspace_symbols', query: 'Ag' })).toBe('class Agent  a.ts:1:1');
    expect(await run(tools, 'lsp', { operation: 'workspace_symbols' })).toBe('No symbols.');
    await expect(run(tools, 'lsp', { operation: 'hover' })).rejects.toThrow('hover needs path.');
    await expect(run(tools, 'lsp', { operation: 'hover', path: 'a.py' })).rejects.toThrow('No language server handles a.py. The servers: ts.');
    // The server would read a file outside the project without the question read_file asks.
    await expect(run(tools, 'lsp', { operation: 'symbols', path: '../elsewhere/secret.ts' })).rejects.toThrow('../elsewhere/secret.ts is outside the project; the lsp tool works on the files of the project only.');
    expect(await run(tools, 'lsp', { operation: 'symbols', path: 'a.ts' })).toBe('method run (in Agent)  a.ts:3:3');
    expect(await run(tools, 'lsp', { operation: 'diagnostics', path: 'a.ts' })).toBe('No problems.');
    await expect(run(tools, 'lsp', { operation: 'definition', path: 'a.ts', line: 1 })).rejects.toThrow('definition needs line and column.');
    expect(await run(tools, 'lsp', { operation: 'definition', path: 'a.ts', line: 1, column: 1 })).toBe('a.ts:5:2');
    expect(await run(tools, 'lsp', { operation: 'references', path: 'a.ts', line: 1, column: 1 })).toBe('Nothing found.');
    expect(await run(tools, 'lsp', { operation: 'hover', path: 'a.ts', line: 1, column: 1 })).toBe('const x: number');
    expect(await run(tools, 'lsp', { operation: 'hover', path: 'a.ts', line: 2, column: 1 })).toBe('Nothing to show there.');
  });

  it('lists problems errors first, by file and line, with their source', () => {
    const outside = join(tmpdir(), 'elsewhere', 'z.ts');
    const problems = [
      { file: join(dir, 'b.ts'), line: 2, column: 1, severity: 'warning' as const, message: 'unused\n  variable' },
      { file: join(dir, 'b.ts'), line: 1, column: 1, severity: 'error' as const, message: 'second error', code: '2304' },
      { file: join(dir, 'b.ts'), line: 1, column: 5, severity: 'warning' as const, message: 'earlier' },
      { file: join(dir, 'a.ts'), line: 9, column: 4, severity: 'error' as const, message: 'first error', source: 'ts', code: '2322' },
      { file: outside, line: 1, column: 1, severity: 'hint' as const, message: 'hint', source: 'eslint' },
      { file: dir, line: 1, column: 1, severity: 'info' as const, message: 'the folder itself' },
    ];
    expect(renderProblems(problems, dir).split('\n')).toEqual([
      'a.ts:9:4 error: first error [ts 2322]',
      'b.ts:1:1 error: second error [2304]',
      'b.ts:1:5 warning: earlier',
      'b.ts:2:1 warning: unused variable',
      `${dir}:1:1 info: the folder itself`,
      `${outside}:1:1 hint: hint [eslint]`,
    ]);
  });
});

describe('what "@" attaches', () => {
  it('attaches images once each, at most five, and names those it cannot', async () => {
    for (let i = 1; i <= 6; i++) write(`p${i}.png`, PNG);
    const text = 'look @p1.png @p2.png @p3.png @p4.png @p5.png @p6.png';
    const result = await attachMentions(text, dir, new Map(), [{ label: '[Image #1]', file: join(dir, 'p1.png') }, { label: 'p1.png', file: join(dir, 'p1.png') }]);
    expect(result.images.map((image) => image.path)).toEqual(['p1.png', 'p2.png', 'p3.png', 'p4.png', 'p5.png']);
    expect(result.problems).toEqual(['p6.png was not attached: at most 5 images per message.', '[Image #1] was not attached: at most 5 images per message.']);
    expect(describeAttachment(result.attached[0]!)).toBe(`p1.png (image, ${PNG.length} B)`);
  });

  it('attaches an image dropped by its full path, one pasted as data, and says what is wrong with others', async () => {
    const dropped = write('drop me.png', PNG);
    const result = await attachMentions(`see "${dropped}"`, dir, new Map(), [{ label: '[Image #2]', image: { mediaType: 'image/bmp', data: 'AA==' } }, { label: '[Image #3]', image: { mediaType: 'image/png', data: PNG.toString('base64') } }]);
    expect(result.images.map((image) => image.path)).toEqual([dropped, '[Image #3]']);
    expect(result.problems).toEqual(['[Image #2] is not an image that can be shown (image/bmp; png, jpg, gif and webp can).']);
  });

  it('reads resources of MCP servers, and says when one cannot be read', async () => {
    const resources = {
      hasResources: (server: string) => server === 'docs',
      readResource: async (_server: string, uri: string) => {
        if (uri === 'broken') throw 'just text';
        if (uri === 'error') throw new Error('gone');
        return { text: uri === 'empty' ? '' : 'one\ntwo', images: [{ name: 'diagram', image: { mediaType: 'image/png', data: PNG.toString('base64') } }] };
      },
    };
    const result = await attachMentions('@docs:guide @docs:empty @docs:broken @docs:error @other:x', dir, new Map(), [], resources);
    expect(result.attached.map(describeAttachment)).toEqual(['docs:guide (resource, 2 lines)', 'diagram (image, 11 B)', 'docs:empty (resource, 0 lines)']);
    expect(result.problems).toEqual(['docs:broken could not be read: just text', 'docs:error could not be read: gone']);
    expect(result.text).toContain('<resource server="docs" uri="guide">\none\ntwo\n</resource>');
  });

  it('lists folders, at most eight files and folders, and leaves big and binary files out', async () => {
    mkdirSync(join(dir, 'folder', 'sub'), { recursive: true });
    for (let i = 0; i < 205; i++) write(`folder/f${String(i).padStart(3, '0')}.txt`, '');
    write('big.txt', 'x'.repeat(60_001));
    write('bin.dat', Buffer.from([0, 1]));
    for (let i = 1; i <= 9; i++) write(`n${i}.txt`, `${i}`);
    const seen = new Map<string, number>();
    const folder = await attachMentions('@folder @big.txt @bin.dat', dir, seen);
    expect(folder.text).toContain('<folder path="folder">\nf000.txt');
    expect(folder.text).toContain('… (6 more)');
    expect(folder.text).toContain('(60001 bytes: too large to attach, read the parts you need with read_file)');
    expect(folder.attached).toEqual([{ path: 'folder', kind: 'folder', count: 206 }]);
    expect(describeAttachment(folder.attached[0]!)).toBe('folder (206 entries)');
    const files = await attachMentions('@n1.txt @n2.txt @n3.txt @n4.txt @n5.txt @n6.txt @n7.txt @n8.txt @n9.txt', dir, seen);
    expect(files.attached).toHaveLength(8);
    expect(describeAttachment(files.attached[0]!)).toBe('n1.txt (1 line)');
    expect(seen.size).toBe(8);
  });

  it('takes a quoted path with spaces, a path named twice once, and leaves devices alone', async () => {
    write('my notes.md', 'a\nb\n');
    const device = process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null';
    const result = await attachMentions(`@"my notes.md" and @"my notes.md" again, @${device}`, dir, new Map());
    expect(result.attached).toEqual([{ path: 'my notes.md', kind: 'file', count: 2 }]);
    expect(result.text).toContain('<file path="my notes.md">\n1\ta\n2\tb\n</file>');
  });

  it('attaches lines of a file, and the folder of the project as "."', async () => {
    write('a.ts', 'one\ntwo\nthree');
    const ranged = await attachMentions('@a.ts#L2 @a.ts#L1-L2 @./', dir, new Map());
    expect(ranged.attached.map((item) => item.path)).toEqual(['a.ts#L2', 'a.ts#L1-2', '.']);
    expect(ranged.text).toContain('<file path="a.ts" lines="2-2">\n2\ttwo\n</file>');
    expect(describeAttachment({ path: 'one', kind: 'folder', count: 1 })).toBe('one (1 entry)');
    expect(describeAttachment({ path: 'r', kind: 'resource', count: 1 })).toBe('r (resource, 1 line)');
  });
});

