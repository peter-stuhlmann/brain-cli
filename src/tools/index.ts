import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { isNetworkPath, realPath, shellRequest, type Approval } from '../approval.js';
import { showable, width } from '../text.js';
import { pc, theme } from '../ui.js';
import { applyEdit, clip, globMatcher, listFiles, looksBinary, ToolError } from './files.js';
import { formatBytes, imageType } from '../images.js';
import type { ImageMaker } from '../media.js';
import { editNotebook, renderNotebook } from '../notebook.js';
import { isPdf, parsePages, readPdf, renderPdf, renderPdfPages } from '../pdf.js';
import { runShell, SHELL_NAME, type BackgroundShells, type ShellOptions } from './shell.js';
import type { TaskList } from '../tasks.js';
import { taskTools, type TaskHook } from './tasks.js';
import { fetchPage, hostOf, searchWeb, type SearchConfig } from './web.js';

export { DENIED } from '../approval.js';

export interface Todo {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/**
 * The tool that makes an image from a description and saves it as a new file. Like a change of
 * a file it is asked about; an existing file is not replaced, so going back (/rewind) only has
 * to remove it.
 */
function createImageTool(ctx: ToolContext, makeImage: ImageMaker, abs: (path: string) => string, rel: (file: string) => string): ToolSet[string] {
  return tool({
    description:
      'Create an image from a description and save it as a new file, e.g. a logo, an icon or an illustration. Describe it fully: subject, style, colours, background. ' +
      'The file must not exist yet; its name should end in .png.',
    inputSchema: z.object({
      prompt: z.string().describe('What the image shows, in detail'),
      path: z.string().describe('Where to save it: a new file, e.g. assets/logo.png'),
      size: z.string().regex(/^\d+x\d+$/).optional().describe('Width x height in pixels, e.g. 1024x1024, if the model offers sizes'),
    }),
    execute: async ({ prompt, path, size }, { abortSignal }) => {
      const file = abs(path);
      if (existsSync(file)) throw new ToolError(`${rel(file)} exists already. Choose a new path; an existing file is not replaced.`);
      const denial = await ctx.approver.request({ kind: 'edit', subject: file, details: `A new image, ${rel(file)}:\n${showable(prompt)}`, showAlways: true });
      if (denial) return denial;
      ctx.busy?.('Creating the image');
      const image = await makeImage(prompt, size as `${number}x${number}` | undefined, abortSignal);
      ctx.backup(file, null);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, image.data);
      return `Created ${rel(file)} (${image.mediaType}, ${formatBytes(image.data.length)}).`;
    },
  });
}

export interface ToolContext {
  cwd: string;
  approver: Approval;
  /** Shows that something slow is running, e.g. a shell command. */
  busy?: (label: string) => void;
  /**
   * Files the model has seen, with their modification time at that moment. A file must
   * be read before it is changed, and must not have changed on disk in between.
   */
  seen: Map<string, number>;
  /** Called with a file's content before it is changed (null if it did not exist), for undo. */
  backup: (file: string, before: string | null) => void;
  background: BackgroundShells;
  /** Called when the model updates its task list (todo_write). Without it, and without `tasks`, there is no task list. */
  todos?: (items: Todo[]) => void;
  /** The task list of the session and the hooks for it: then the model has task_create, task_update, task_get and task_list instead of todo_write. */
  tasks?: { list: TaskList; hook: TaskHook };
  search?: SearchConfig;
  /** Passes an image to the model with the next message. Returns what to tell the model. */
  showImage?: (file: string, shownAs: string) => Promise<string>;
  /** Makes an image from a description; without it there is no create_image tool (see media.ts). */
  makeImage?: ImageMaker;
  /** Set when shell commands run inside an operating system sandbox. */
  sandbox?: { wrap: NonNullable<ShellOptions['wrap']>; network: boolean };
  /**
   * For work in a copy of the repository (a Git worktree): a path that points into the
   * original (`from`) means the same file in the copy (`to`). So the original stays
   * untouched even when the model names it by its full path.
   */
  remap?: { from: string; to: string };
  /** What counts as a path on another computer, which is not looked at before the user agrees: `isNetworkPath` unless a test says otherwise. */
  onAnotherComputer?: (path: string) => boolean;
  /**
   * Announces something that runs in the foreground and can be moved to the background by the
   * user (Ctrl+B). `move` does that and returns what was moved, or undefined if it has ended.
   * The returned function takes the announcement back.
   */
  detachable?: (move: () => string | undefined) => () => void;
  /** Further folders that count as part of the project: reading there needs no approval. */
  directories?: () => string[];
  /**
   * Called after a file was written, e.g. to ask the language server about it. What it returns
   * is added to the result of the tool, so that the model learns of problems right away.
   */
  afterChange?: (file: string) => Promise<string | undefined>;
  /** Turns pages of a PDF without text into images in `dir`; by default with pdftoppm, see `renderPdfPages`. */
  pdfImages?: (file: string, pages: number[], dir: string) => Promise<string[] | undefined>;
  /** Whether the repository's config names programs that reading Git commands start; see git-config.ts. */
  repositoryRunsPrograms?: (cwd: string) => boolean;
}

/** Appended to a sandboxed command that failed, so the model knows what may be the cause. */
export const SANDBOX_HINT =
  '(This command ran in a sandbox: it can write only inside the project and the temp folder%NETWORK%. ' +
  'If that is why it failed, run it again with "unsandboxed" set; the user is then asked first.)';

const MAX_READ_LINES = 2000;
const MAX_LINE_LENGTH = 2000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_DIFF_ROWS = 60;

/** The width of the terminal brain writes to; 80 where it is not a terminal. */
const terminalColumns = () => process.stderr.columns || 80;

/** A diff with line numbers; added and removed lines are highlighted as blocks. */
export function renderDiff(before: string, after: string, columns = terminalColumns()): string {
  const { hunks } = structuredPatch('', '', before, after, '', '', { context: 3 });
  const lastLine = Math.max(...hunks.map((h) => Math.max(h.oldStart + h.oldLines, h.newStart + h.newLines)), 1);
  const numberWidth = String(lastLine).length;
  const rows: Array<{ kind: '+' | '-' | ' ' | 'gap'; text: string }> = [];
  let added = 0;
  let removed = 0;

  hunks.forEach((hunk, i) => {
    if (i > 0) rows.push({ kind: 'gap', text: '' });
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    for (const line of hunk.lines) {
      const kind = line[0];
      // The lines are the model's: what they hold is shown, not obeyed, so a line cannot hide another.
      const text = showable(line.slice(1).replace(/\r$/, '')).replace(/\t/g, '  ');
      const number = (n: number) => String(n).padStart(numberWidth);
      if (kind === '+') {
        rows.push({ kind, text: `${number(newNo++)} + ${text}` });
        added++;
      } else if (kind === '-') {
        rows.push({ kind, text: `${number(oldNo++)} - ${text}` });
        removed++;
      } else if (kind === ' ') {
        rows.push({ kind, text: `${number(newNo++)}   ${text}` });
        oldNo++;
      } // "\ No newline at end of file" is not shown
    }
  });

  const shown = rows.slice(0, MAX_DIFF_ROWS);
  // Pad changed lines to one width so the highlight forms a block.
  const block = Math.min(Math.max(...shown.map((row) => width(row.text)), 0) + 1, Math.max(20, columns - 3));
  const body = shown.map((row) => {
    if (row.kind === 'gap') return pc.dim(`  ${' '.repeat(numberWidth)} ⋮`);
    if (row.kind === ' ') return pc.dim(`  ${row.text}`);
    const padded = `${row.text}${' '.repeat(Math.max(0, block - width(row.text)))}`;
    return `  ${row.kind === '+' ? theme.added(padded) : theme.removed(padded)}`;
  });
  if (rows.length > shown.length) body.push(pc.dim(`  … +${rows.length - shown.length} more lines`));
  const summary = [added ? pc.green(`+${added}`) : '', removed ? pc.red(`-${removed}`) : ''].filter(Boolean).join(' ');
  return [`  ${summary ? `${summary} ${pc.dim(added + removed === 1 ? 'line' : 'lines')}` : pc.dim('no changes')}`, ...body].join('\n');
}

async function readText(file: string): Promise<string> {
  const info = await stat(file);
  if (info.isDirectory()) throw new ToolError('That path is a directory. Use list_dir.');
  if (info.size > MAX_FILE_BYTES) throw new ToolError(`File is too large (${info.size} bytes).`);
  const buf = await readFile(file);
  if (looksBinary(buf)) throw new ToolError('File looks binary; it cannot be read as text.');
  return buf.toString('utf8');
}

const modified = async (file: string) => (await stat(file)).mtimeMs;

/** A notebook as text for a diff; the raw text when it cannot be read as one. */
function safeNotebook(json: string): string {
  if (!json) return '';
  try {
    return renderNotebook(json);
  } catch {
    return json;
  }
}

/** At most this many pages without text are shown to the model as images in one call. */
const MAX_SCANNED_PAGES = 5;

/**
 * The text of a PDF, page by page. Pages without text (scans) are turned into images and shown
 * to the model where that is possible (it needs pdftoppm); otherwise the model is told.
 */
async function readPdfFile(file: string, shown: string, range: string | undefined, ctx: ToolContext): Promise<string> {
  const { total } = await readPdf(file, []);
  const result = await readPdf(file, parsePages(range, total));
  const scanned = result.pages.filter((page) => !page.text.trim()).map((page) => page.page);
  let hint = ctx.showImage ? '; it could not be turned into an image here (pdftoppm is not installed)' : '';
  if (scanned.length && ctx.showImage) {
    const dir = await mkdtemp(join(tmpdir(), 'brain-pdf-'));
    const images = await (ctx.pdfImages ?? renderPdfPages)(file, scanned.slice(0, MAX_SCANNED_PAGES), dir);
    if (images?.length) {
      for (const [i, image] of images.entries()) await ctx.showImage(image, `${shown} page ${scanned[i]}`);
      hint = scanned.length > MAX_SCANNED_PAGES ? `; the first ${MAX_SCANNED_PAGES} such pages are shown to you as images` : '; it is shown to you as an image';
    }
  }
  return clip(renderPdf(result, hint), 100_000);
}

/** What the language server (or whatever looks at changed files) says, added to the result of a change. */
async function withProblems(ctx: ToolContext, file: string, result: string): Promise<string> {
  const problems = await ctx.afterChange?.(file).catch(() => undefined);
  return problems ? `${result}\n\n${problems}` : result;
}

export { isNetworkPath } from '../approval.js';

/** True for the error of a file that does not exist. */
const isMissing = (err: unknown) => err instanceof Error && 'code' in err && err.code === 'ENOENT';

export function createTools(ctx: ToolContext): ToolSet {
  const { showImage, todos: keepTodos, onAnotherComputer = isNetworkPath } = ctx;
  const within = (dir: string, file: string) => {
    const path = relative(dir, file);
    return !path.startsWith('..') && !isAbsolute(path);
  };
  const abs = (p: string) => {
    const file = resolve(ctx.cwd, p);
    if (!ctx.remap || onAnotherComputer(file)) return file;
    // Compared where they really are: the model may name the project by another spelling than Git
    // does, through a link or by the short 8.3 name of Windows, and must not get out of the copy that way.
    const [real, from, to] = [realPath(file), realPath(ctx.remap.from), realPath(ctx.remap.to)];
    if (within(to, real)) return resolve(ctx.remap.to, relative(to, real));
    return within(from, real) ? resolve(ctx.remap.to, relative(from, real)) : file;
  };
  const rel = (p: string) => relative(ctx.cwd, p).replace(/\\/g, '/') || '.';

  /**
   * Reading inside the project needs no approval; reading anywhere else does, so that
   * private files (keys, other projects) are not sent to the model unnoticed.
   * Returns the denial text, or null when the path may be read.
   */
  async function mayRead(path: string, isFolder: boolean | (() => Promise<boolean>)): Promise<string | null> {
    const folders = [ctx.cwd, ...(ctx.directories?.() ?? [])];
    // A network path is not looked at before the question: Windows would connect to that computer and log on there.
    if (onAnotherComputer(path) && !folders.some((dir) => within(dir, path))) return ctx.approver.request({ kind: 'read', subject: path });
    // Where the file really is: a link in the project can point at a key anywhere on the disk.
    const real = realPath(path);
    for (const dir of folders) if (within(realPath(dir), real)) return null;
    const folder = typeof isFolder === 'boolean' ? isFolder : await isFolder();
    return ctx.approver.request({ kind: 'read', subject: folder ? real : dirname(real) });
  }

  /** Asks before a file on another computer is changed, as before it is read: looking at it already logs on there. */
  async function mayChange(file: string): Promise<string | null> {
    return onAnotherComputer(file) ? mayRead(file, false) : null;
  }

  /**
   * The content of a file that is about to be changed; null if it does not exist yet.
   * Refuses when the model has not read the current version, so that it cannot
   * overwrite something it never saw (for instance the user's own edits).
   */
  async function currentContent(file: string): Promise<string | null> {
    let time: number;
    try {
      time = await modified(file);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    const seenAt = ctx.seen.get(file);
    if (seenAt === undefined) throw new ToolError(`Read ${rel(file)} with read_file before changing it.`);
    if (seenAt !== time) throw new ToolError(`${rel(file)} has changed on disk since you read it. Read it again before changing it.`);
    return readText(file);
  }

  /** Whether the file is as it was when the change was made from it: there or not, and not saved since it was read. */
  async function unchanged(file: string, before: string | null): Promise<boolean> {
    // A file that cannot be looked at counts as not there; writing it then says why it cannot be written.
    const time = await modified(file).catch(() => null);
    return time === null ? before === null : before !== null && time === ctx.seen.get(file);
  }

  /**
   * Writes a file after the user agreed. Returns the denial text if they did not. Nothing is
   * written once the turn was stopped, nor over what the user saved while the question was open.
   */
  async function change(file: string, before: string | null, after: string, signal: AbortSignal | undefined): Promise<string | null> {
    const shown = file.toLowerCase().endsWith('.ipynb') ? renderDiff(safeNotebook(before ?? ''), safeNotebook(after)) : renderDiff(before ?? '', after);
    const denial = await ctx.approver.request({ kind: 'edit', subject: file, details: shown, showAlways: true, proposed: after });
    if (denial) return denial;
    if (signal?.aborted) throw new ToolError(`The turn was stopped before ${rel(file)} was written; nothing was written.`);
    if (!(await unchanged(file, before))) throw new ToolError(`${rel(file)} was changed on disk while the change waited for approval, so it was not written. Read it again before changing it.`);
    ctx.backup(file, before);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, after, 'utf8');
    ctx.seen.set(file, await modified(file));
    return null;
  }

  return {
    read_file: tool({
      description:
        'Read a text file, a Jupyter notebook (shown as its cells with their outputs) or a PDF (its text page by page). Text comes with line numbers; use offset/limit for large files (max 2000 lines per call), and pages for long PDFs.',
      inputSchema: z.object({
        path: z.string().describe('File path, absolute or relative to the working directory'),
        offset: z.number().int().min(1).optional().describe('First line to read (1-based)'),
        limit: z.number().int().min(1).optional().describe('Number of lines to read'),
        pages: z.string().optional().describe('For a PDF: the pages to read, e.g. "1-5" or "3,7-9" (at most 20 per call; needed for PDFs of more than 10 pages)'),
      }),
      execute: async ({ path, offset, limit, pages }) => {
        const file = abs(path);
        const denial = await mayRead(file, false);
        if (denial) return denial;
        if (imageType(file)) return ctx.showImage ? `${rel(file)} is an image. Use view_image to look at it.` : `${rel(file)} is an image, and the model in use cannot look at images.`;
        if (isPdf(file)) return readPdfFile(file, rel(file), pages, ctx);
        if (file.toLowerCase().endsWith('.ipynb')) {
          // A notebook is shown as its cells with their outputs, not as JSON.
          const json = await readText(file);
          ctx.seen.set(file, await modified(file));
          return clip(renderNotebook(json), 100_000);
        }
        const text = await readText(file);
        ctx.seen.set(file, await modified(file));
        if (!text) return '(empty file)';
        const lines = text.split(/\r?\n/);
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop(); // the final newline is not a line
        const start = (offset ?? 1) - 1;
        const count = Math.min(limit ?? MAX_READ_LINES, MAX_READ_LINES);
        const slice = lines.slice(start, start + count);
        const body = slice
          .map((line, i) => `${start + i + 1}\t${line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}… [line cut off]` : line}`)
          .join('\n');
        const rest = lines.length - (start + slice.length);
        if (!slice.length) return `The file has only ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}.`;
        return clip(body, 100_000) + (rest > 0 ? `\n… [${rest} more lines, use offset to continue]` : '');
      },
    }),

    list_dir: tool({
      description: 'List the entries of a directory. Directories end with "/".',
      inputSchema: z.object({
        path: z.string().optional().describe('Directory path (default: working directory)'),
      }),
      execute: async ({ path }) => {
        const denial = await mayRead(abs(path ?? '.'), true);
        if (denial) return denial;
        const entries = await readdir(abs(path ?? '.'), { withFileTypes: true });
        if (!entries.length) return '(empty directory)';
        return entries
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort()
          .join('\n');
      },
    }),

    glob: tool({
      description:
        'Find files by glob pattern, e.g. "src/**/*.ts" or "*.json" (a pattern without "/" matches file names at any depth). Newest files first. Files ignored by Git are left out.',
      inputSchema: z.object({
        pattern: z.string(),
        path: z.string().optional().describe('Directory to search in (default: working directory)'),
      }),
      execute: async ({ pattern, path }) => {
        const root = abs(path ?? '.');
        const denial = await mayRead(root, true);
        if (denial) return denial;
        const matches = globMatcher(pattern);
        const found = (await listFiles(root)).filter(matches);
        if (!found.length) return 'No files matched.';
        const dated = await Promise.all(
          found.slice(0, 2000).map(async (file) => ({ file, time: await modified(resolve(root, file)).catch(() => 0) })),
        );
        dated.sort((a, b) => b.time - a.time);
        const lines = dated.slice(0, 500).map(({ file }) => rel(resolve(root, file)));
        if (found.length > 500) lines.push(`… [${found.length - 500} more matches, narrow the pattern]`);
        return lines.join('\n');
      },
    }),

    grep: tool({
      description:
        'Search file contents with a JavaScript regular expression. Returns matching lines as path:line:text. Files ignored by Git and binary files are left out.',
      inputSchema: z.object({
        pattern: z.string().describe('Regular expression'),
        path: z.string().optional().describe('File or directory to search (default: working directory)'),
        glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts"'),
        ignore_case: z.boolean().optional(),
        context: z.number().int().min(0).max(10).optional().describe('Lines to show before and after each match'),
        files_only: z.boolean().optional().describe('Return only the paths of files with a match'),
      }),
      execute: async ({ pattern, path, glob, ignore_case, context, files_only }) => {
        const re = new RegExp(pattern, ignore_case ? 'i' : '');
        const root = abs(path ?? '.');
        const denial = await mayRead(root, async () => (await stat(root)).isDirectory());
        if (denial) return denial;
        const info = await stat(root);
        const wanted = glob ? globMatcher(glob) : () => true;
        const files = info.isFile() ? [root] : (await listFiles(root)).filter(wanted).map((file) => resolve(root, file));
        // Like ripgrep, nothing is read through a link that leads out of the folder searched: Git lists
        // what is behind a link (on Windows even through a folder link), and it can be a key anywhere.
        const top = realPath(root);
        const around = context ?? 0;
        const out: string[] = [];
        let hits = 0;
        const LIMIT = 200;

        for (const file of files) {
          if (hits >= LIMIT) break;
          if (!within(top, realPath(file))) continue;
          let text: string;
          try {
            text = await readText(file);
          } catch {
            continue; // unreadable or binary
          }
          const lines = text.split(/\r?\n/);
          let shownUntil = -1;
          for (let i = 0; i < lines.length && hits < LIMIT; i++) {
            if (!re.test(lines[i]!)) continue;
            hits++;
            if (files_only) {
              out.push(rel(file));
              break;
            }
            const from = Math.max(i - around, shownUntil + 1);
            if (around && shownUntil >= 0 && from > shownUntil + 1) out.push('--');
            for (let j = from; j <= Math.min(i + around, lines.length - 1); j++) {
              // Like grep: ":" marks the matching line, "-" a line of context.
              out.push(`${rel(file)}${j === i ? ':' : '-'}${j + 1}${j === i ? ':' : '-'}${lines[j]!.slice(0, 300)}`);
              shownUntil = j;
            }
          }
        }
        if (!hits) return 'No matches.';
        return clip(out.join('\n')) + (hits >= LIMIT ? `\n… [stopped at ${LIMIT} matches, narrow the search]` : '');
      },
    }),

    write_file: tool({
      description:
        'Create a file or replace its entire content. Parent directories are created. An existing file must have been read first. For small changes prefer edit_file.',
      inputSchema: z.object({ path: z.string(), content: z.string() }),
      execute: async ({ path, content }, { abortSignal }) => {
        const file = abs(path);
        const away = await mayChange(file);
        if (away) return away;
        const before = await currentContent(file);
        if (before === content) return 'File already has exactly this content; nothing written.';
        const denial = await change(file, before, content, abortSignal);
        if (denial) return denial;
        const lineCount = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
        return withProblems(ctx, file, `${before === null ? 'Created' : 'Overwrote'} ${rel(file)} (${lineCount} ${lineCount === 1 ? 'line' : 'lines'}).`);
      },
    }),

    ...(ctx.makeImage ? { create_image: createImageTool(ctx, ctx.makeImage, abs, rel) } : {}),

    edit_file: tool({
      description:
        'Replace an exact piece of text in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all is set. The file must have been read first.',
      inputSchema: z.object({
        path: z.string(),
        old_string: z.string().describe('Exact text to replace'),
        new_string: z.string().describe('Replacement text'),
        replace_all: z.boolean().optional().describe('Replace every occurrence'),
      }),
      execute: async ({ path, old_string, new_string, replace_all }, { abortSignal }) => {
        const file = abs(path);
        const away = await mayChange(file);
        if (away) return away;
        const before = await currentContent(file);
        if (before === null) throw new ToolError(`${rel(file)} does not exist. Use write_file to create it.`);
        const after = applyEdit(before, old_string, new_string, replace_all);
        return (await change(file, before, after, abortSignal)) ?? withProblems(ctx, file, `Edited ${rel(file)}.`);
      },
    }),

    notebook_edit: tool({
      description:
        'Change a Jupyter notebook (.ipynb) cell by cell: replace the source of a cell, insert a new cell after one (or at the top), or delete one. ' +
        'Cells are named by the id read_file shows (<cell id="…">). Read the notebook with read_file first. A replaced code cell loses its outputs.',
      inputSchema: z.object({
        notebook_path: z.string(),
        cell_id: z.string().optional().describe('The cell to change, or for insert the one after which the new cell goes (without: at the top)'),
        new_source: z.string().optional().describe('The new content of the cell (not for delete)'),
        cell_type: z.enum(['code', 'markdown']).optional().describe('For insert (needed) or to change the kind of a cell'),
        edit_mode: z.enum(['replace', 'insert', 'delete']).optional().describe('Default replace'),
      }),
      execute: async ({ notebook_path, cell_id, new_source, cell_type, edit_mode }, { abortSignal }) => {
        const file = abs(notebook_path);
        if (!file.toLowerCase().endsWith('.ipynb')) throw new ToolError('notebook_edit is for .ipynb files. Use edit_file for others.');
        const away = await mayChange(file);
        if (away) return away;
        const before = await currentContent(file);
        if (before === null) throw new ToolError(`${rel(file)} does not exist.`);
        const after = editNotebook(before, { cellId: cell_id, source: new_source, cellType: cell_type, mode: edit_mode });
        if (after === before) return 'The notebook already has exactly this content; nothing written.';
        const what = edit_mode === 'delete' ? 'Deleted the cell' : edit_mode === 'insert' ? 'Inserted a cell' : 'Changed the cell';
        return (await change(file, before, after, abortSignal)) ?? withProblems(ctx, file, `${what} in ${rel(file)}.`);
      },
    }),

    shell: tool({
      description:
        `Run a command in ${SHELL_NAME} in the working directory and return its output and exit code. Not interactive: commands cannot read input. Each call starts a fresh shell, so "cd" does not carry over. Set background for commands that keep running, such as a dev server.` +
        (ctx.sandbox
          ? ` Commands run in a sandbox: they can read files, but write only inside the project and the temp folder${ctx.sandbox.network ? '' : ', and have no network'}. Set unsandboxed only when a command cannot work that way; the user is then asked first.`
          : ''),
      inputSchema: z.object({
        command: z.string().describe(`${SHELL_NAME} command`),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe('Default 120000'),
        background: z.boolean().optional().describe('Start the command and return at once; read it later with shell_output'),
        ...(ctx.sandbox ? { unsandboxed: z.boolean().optional().describe('Run outside the sandbox; needs the approval of the user') } : {}),
      }),
      execute: async (input, { abortSignal }) => {
        const { command, timeout_ms, background } = input;
        // The schema has `unsandboxed` only where there is a sandbox.
        const sandbox = ctx.sandbox && !('unsandboxed' in input && input.unsandboxed) ? ctx.sandbox : undefined;
        const sandboxed = sandbox !== undefined;
        // The call's headline already shows a short command; print it in full only when it was cut off.
        // A command with characters that are not plain text is shown in full as well: they could hide part of it.
        const cutOff = command.includes('\n') || command.length > terminalColumns() - 12 || showable(command) !== command;
        const details = cutOff ? `  ${pc.dim('$')} ${showable(command).split('\n').join('\n    ')}` : undefined;
        const denial = await ctx.approver.request(shellRequest(command, ctx.cwd, { details, sandboxed }, ctx.repositoryRunsPrograms));
        if (denial) return denial;
        const options: ShellOptions = sandbox ? { wrap: sandbox.wrap } : {};
        if (background) {
          const id = ctx.background.start(command, ctx.cwd, options);
          return `Started in the background as ${id}. Read its output with shell_output, stop it with shell_stop.`;
        }
        ctx.busy?.('Running');
        const detachable = ctx.detachable;
        // While it runs, the user can move it to the background; it then goes on like one started there.
        let movedAs: string | undefined;
        let withdraw: (() => void) | undefined;
        const result = await runShell(command, ctx.cwd, timeout_ms ?? 120_000, abortSignal, {
          ...options,
          onStart: detachable
            ? (handle) => {
                withdraw = detachable(() => {
                  const taken = handle.letGo();
                  if (!taken) return undefined;
                  movedAs = ctx.background.adopt(taken.child, command, taken.output);
                  return `the command ${movedAs}`;
                });
              }
            : undefined,
        });
        withdraw?.();
        if (movedAs) return `The user moved this command to the background as ${movedAs}, where it keeps running. Read its output with shell_output, stop it with shell_stop.`;
        const status = result.timedOut ? 'Timed out and was killed.' : `Exit code: ${result.code ?? 'unknown'}`;
        const hint = sandbox && result.code !== 0 ? `\n${SANDBOX_HINT.replace('%NETWORK%', sandbox.network ? '' : ' and has no network')}` : '';
        return `${clip(result.output.trimEnd()) || '(no output)'}${hint}\n${status}`;
      },
    }),

    ...(showImage
      ? {
          view_image: tool({
            description: 'Look at an image file (png, jpg, gif or webp), e.g. a screenshot or a chart. The image is shown to you with the next message.',
            inputSchema: z.object({ path: z.string() }),
            execute: async ({ path }) => {
              const file = abs(path);
              const denial = await mayRead(file, false);
              if (denial) return denial;
              return showImage(file, rel(file));
            },
          }),
        }
      : {}),

    shell_output: tool({
      description: 'Read the new output of a command that was started in the background, and whether it still runs.',
      inputSchema: z.object({ id: z.string().describe('The id returned when the command was started, e.g. "bg1"') }),
      execute: async ({ id }) => {
        const state = ctx.background.read(id);
        if (!state) return `There is no background command "${id}".`;
        return `${clip(state.output.trimEnd()) || '(no new output)'}\nStatus: ${state.status}`;
      },
    }),

    shell_stop: tool({
      description: 'Stop a command that was started in the background.',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => (ctx.background.stop(id) ? `Stopped ${id}.` : `There is no background command "${id}".`),
    }),

    ...(ctx.tasks ? taskTools(ctx.tasks.list, ctx.tasks.hook) : {}),
    ...(keepTodos && !ctx.tasks
      ? {
          todo_write: tool({
            description:
              'Keep a task list for work that takes several steps. Send the whole list every time, with each task as pending, in_progress or completed. Mark a task completed as soon as it is done.',
            inputSchema: z.object({
              todos: z.array(z.object({ content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']) })),
            }),
            execute: async ({ todos }) => {
              keepTodos(todos);
              const open = todos.filter((todo) => todo.status !== 'completed').length;
              return open ? `Task list updated, ${open} still open.` : 'Task list updated, everything is done.';
            },
          }),
        }
      : {}),

    web_fetch: tool({
      description:
        'Fetch a web page or API URL and return its content as text (HTML is converted to readable text). Long pages are returned in pieces; use start to continue.',
      inputSchema: z.object({
        url: z.string().describe('http or https URL'),
        start: z.number().int().min(0).optional().describe('Character position to continue from'),
      }),
      execute: async ({ url, start }, { abortSignal }) => {
        const denial = await ctx.approver.request({ kind: 'web', subject: hostOf(url) });
        if (denial) return denial;
        ctx.busy?.('Fetching');
        const page = await fetchPage(url, abortSignal);
        if (page.redirect) return `${page.url} redirects to ${page.redirect}, on another host. To read it, call web_fetch with that URL.`;
        const from = start ?? 0;
        const PIECE = 30_000;
        const piece = page.text.slice(from, from + PIECE);
        const rest = page.text.length - (from + piece.length);
        const head = `${page.url} (status ${page.status})`;
        if (!piece) return `${head}\n(no text${from ? ' at this position' : ''})`;
        return `${head}\n\n${piece}${rest > 0 ? `\n\n… [${rest} more characters, continue with start=${from + piece.length}]` : ''}`;
      },
    }),

    web_search: tool({
      description: 'Search the web. Returns titles, URLs and short excerpts; read a result with web_fetch.',
      inputSchema: z.object({
        query: z.string(),
        max_results: z.number().int().min(1).max(20).optional().describe('Default 8'),
      }),
      execute: async ({ query, max_results }, { abortSignal }) => {
        const denial = await ctx.approver.request({ kind: 'web', subject: 'web search' });
        if (denial) return denial;
        ctx.busy?.('Searching');
        const results = await searchWeb(query, ctx.search, max_results ?? 8, abortSignal);
        if (!results.length) return 'No results.';
        return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n');
      },
    }),
  };
}

/** The tools that change nothing; the only ones offered when tools are otherwise off. */
export const READ_ONLY_TOOLS = ['read_file', 'list_dir', 'glob', 'grep', 'web_fetch', 'web_search', 'todo_write', 'task_create', 'task_update', 'task_get', 'task_list', 'shell_output'];
