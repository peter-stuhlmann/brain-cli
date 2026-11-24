import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pageLayout, type TextRun } from './pdf-layout.js';
import { errorMessage } from './text.js';

/**
 * PDF files for the model. Not every model can be handed a PDF, so the text of the pages
 * is read out here, on this machine: whole for a short document, by page range for a long
 * one. A page that is a scan has no text; `renderPdfPages` turns such pages into images.
 *
 * The reading is done by PDF.js in the package `unpdf`. It is loaded with the first PDF,
 * not when brain starts.
 */

export class PdfError extends Error {}

/** More pages than this need a page range. */
export const MAX_PAGES_WITHOUT_RANGE = 10;
/** At most this many pages per call. */
export const MAX_PAGES_PER_READ = 20;

/** The resolution of the images `renderPdfPages` makes, in dots per inch. */
const RENDER_DPI = 120;

export interface PdfPage {
  page: number;
  /** The text of the page in reading order, lines separated by "\n"; empty for a page without text (a scan). */
  text: string;
}

/** True when the file name ends in ".pdf" (any case). */
export function isPdf(file: string): boolean {
  return file.toLowerCase().endsWith('.pdf');
}

function countPages(total: number): string {
  return total === 1 ? '1 page' : `${total} pages`;
}

function noSuchPage(page: number, total: number): PdfError {
  return new PdfError(`Page ${page} does not exist: this PDF has ${countPages(total)}, numbered from 1.`);
}

/**
 * Reads a page range as a model writes it: "3", "1-5", "2,4-6", with spaces allowed. The
 * pages come back 1-based, sorted and without duplicates.
 *
 * Without a range (or with an empty one) these are all pages, but a document with more
 * than MAX_PAGES_WITHOUT_RANGE pages is refused: it has to be read in parts. Also refused
 * are pages that do not exist, a reversed or malformed range, and more than
 * MAX_PAGES_PER_READ pages.
 */
export function parsePages(range: string | undefined, total: number): number[] {
  if (range === undefined || range.trim() === '') {
    if (total > MAX_PAGES_WITHOUT_RANGE) {
      throw new PdfError(`This PDF has ${total} pages. Read it in parts: pass pages, e.g. "1-${MAX_PAGES_WITHOUT_RANGE}" (at most ${MAX_PAGES_PER_READ} pages per call).`);
    }
    return Array.from({ length: total }, (_, index) => index + 1);
  }
  const pages = new Set<number>();
  for (const part of range.split(',')) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!match) throw new PdfError(`"${range}" is not a page range. Write it like "3", "1-5" or "2,4-6".`);
    const [, firstText, lastText] = match;
    const first = Number(firstText);
    const last = lastText === undefined ? first : Number(lastText);
    if (first > last) throw new PdfError(`The page range "${part.trim()}" is reversed. Write the lower page first: "${last}-${first}".`);
    if (first < 1) throw noSuchPage(first, total);
    if (last > total) throw noSuchPage(last, total);
    for (let page = first; page <= last; page++) pages.add(page);
  }
  if (pages.size > MAX_PAGES_PER_READ) {
    throw new PdfError(`"${range.trim()}" names ${pages.size} pages, but at most ${MAX_PAGES_PER_READ} can be read per call. Read them in several calls.`);
  }
  return [...pages].sort((a, b) => a - b);
}

/** The document as PDF.js hands it over. */
type PdfDocument = Awaited<ReturnType<(typeof import('unpdf'))['getDocumentProxy']>>;

/** What went wrong, to be put in brackets after a sentence: without a full stop of its own. */
function reason(error: unknown): string {
  return errorMessage(error).replace(/\.$/, '');
}

async function readBytes(file: string): Promise<Uint8Array> {
  try {
    const buffer = await readFile(file);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } catch (error) {
    // readFile throws only errors of Node, which carry a code.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new PdfError(`${file} does not exist.`);
    if (code === 'EISDIR') throw new PdfError(`${file} is a folder, not a PDF file.`);
    throw new PdfError(`${file} cannot be read (${reason(error)}).`);
  }
}

/**
 * Refuses what is plainly no PDF, or only the beginning of one, before PDF.js is loaded
 * for it. Where a file was cut off, PDF.js may still find an earlier state of the document
 * in it and open that without a word; pages that are silently missing are worse than an error.
 */
function checkBytes(bytes: Uint8Array, shownAs: string): void {
  if (bytes.length === 0) throw new PdfError(`${shownAs} is empty (0 bytes): there is nothing to read.`);
  const start = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  if (!start.includes('%PDF-')) throw new PdfError(`${shownAs} is not a PDF file: it does not start with "%PDF-".`);
  const end = Buffer.from(bytes.subarray(-1024)).toString('latin1');
  if (!end.includes('%%EOF') && !end.includes('startxref')) {
    throw new PdfError(`${shownAs} is incomplete: it does not end the way a PDF does ("%%EOF" is missing). It was probably cut off while it was downloaded or copied; get the file again.`);
  }
}

async function openDocument(bytes: Uint8Array, shownAs: string): Promise<PdfDocument> {
  const { getDocumentProxy } = await import('unpdf');
  try {
    // Verbosity 0: PDF.js keeps its warnings about oddities of the file to itself instead of printing them.
    return await getDocumentProxy(bytes, { verbosity: 0 });
  } catch (error) {
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new PdfError(`${shownAs} is protected with a password and cannot be read without it. Ask the user for a copy without the password.`);
    }
    throw new PdfError(`${shownAs} is damaged and cannot be read as a PDF (${reason(error)}).`);
  }
}

async function pageText(document: PdfDocument, number: number, shownAs: string): Promise<string> {
  try {
    const page = await document.getPage(number);
    const content = await page.getTextContent();
    // The other items mark where tagged content begins and ends; they hold no text.
    const runs = content.items.filter((item): item is typeof item & TextRun => 'str' in item);
    const text = pageLayout(runs, page.getViewport({ scale: 1 }).transform);
    page.cleanup();
    return text;
  } catch (error) {
    throw new PdfError(`${shownAs} is damaged at page ${number}: that page cannot be read (${reason(error)}).`);
  }
}

/**
 * Reads the text of the given pages (1-based; default: the result of
 * parsePages(undefined, total), so a long document is refused without them). `file` is a
 * path or the bytes. An empty list of pages reads none: that is the way to learn `total`,
 * which parsePages needs, before a range is read.
 *
 * Throws PdfError for a file that is not a PDF, is damaged, or needs a password.
 */
export async function readPdf(file: string | Uint8Array, pages?: number[]): Promise<{ total: number; pages: PdfPage[] }> {
  const shownAs = typeof file === 'string' ? file : 'The document';
  // PDF.js keeps the bytes it is given for itself and leaves the caller an empty array, so it gets a copy of them.
  const bytes = typeof file === 'string' ? await readBytes(file) : new Uint8Array(file);
  checkBytes(bytes, shownAs);
  const document = await openDocument(bytes, shownAs);
  try {
    const total = document.numPages;
    const read: PdfPage[] = [];
    for (const page of pages ?? parsePages(undefined, total)) {
      if (!Number.isInteger(page) || page < 1 || page > total) throw noSuchPage(page, total);
      read.push({ page, text: await pageText(document, page, shownAs) });
    }
    return { total, pages: read };
  } finally {
    await document.loadingTask.destroy().catch(() => undefined);
  }
}

/** Pages the way a range names them: [1, 2, 3, 5] becomes "1-3,5". */
function formatPages(pages: number[]): string {
  const runs: Array<[first: number, last: number]> = [];
  for (const page of pages) {
    const run = runs.at(-1);
    if (run && page === run[1] + 1) run[1] = page;
    else runs.push([page, page]);
  }
  return runs.map(([first, last]) => (first === last ? String(first) : `${first}-${last}`)).join(',');
}

/**
 * What the model is given for a PDF: a first line "PDF, <total> pages; showing pages
 * <range>", then per page a line "--- page <n> ---" followed by its text, or by
 * "(this page has no text: it is probably a scan)" where the text is empty. `hint` is
 * appended to that note, e.g. "; use view_image on an image of it".
 */
export function renderPdf(result: { total: number; pages: PdfPage[] }, hint = ''): string {
  const shown = result.pages.map((page) => page.page);
  const showing = shown.length === 0 ? 'no pages' : `${shown.length === 1 ? 'page' : 'pages'} ${formatPages(shown)}`;
  const lines = [`PDF, ${countPages(result.total)}; showing ${showing}`];
  for (const page of result.pages) {
    lines.push(`--- page ${page.page} ---`, page.text || `(this page has no text: it is probably a scan${hint})`);
  }
  return lines.join('\n');
}

/** Runs a program to its end and resolves to whether it succeeded. */
type RunProgram = (program: string, args: string[]) => Promise<boolean>;

/** Runs a program for at most a minute, without a window on Windows. */
const runProgram: RunProgram = (program, args) =>
  new Promise((resolve) => {
    execFile(program, args, { timeout: 60_000, windowsHide: true }, (error) => resolve(!error));
  });

/**
 * Turns pages into PNG files with the program `pdftoppm` (poppler), for pages that are
 * scans: resolves to the files written into `outDir` (one per page, "page-<n>.png", in
 * page order), or undefined when pdftoppm is not installed or fails. 120 dpi. Never
 * throws. `program` is the name or path of pdftoppm, for a copy that is not on the PATH;
 * `run` is what runs it.
 */
export async function renderPdfPages(file: string, pages: number[], outDir: string, program = 'pdftoppm', run: RunProgram = runProgram): Promise<string[] | undefined> {
  try {
    mkdirSync(outDir, { recursive: true });
    const written: string[] = [];
    for (const page of pages) {
      const image = join(outDir, `page-${page}`);
      rmSync(`${image}.png`, { force: true }); // an image left from an earlier document must not pass for this page
      // "-singlefile" makes pdftoppm write exactly <image>.png; otherwise it adds the page number with a varying number of zeros.
      const done = await run(program, ['-png', '-r', String(RENDER_DPI), '-f', String(page), '-l', String(page), '-singlefile', file, image]);
      if (!done || !existsSync(`${image}.png`)) return undefined;
      written.push(`${image}.png`);
    }
    return written;
  } catch {
    return undefined;
  }
}
