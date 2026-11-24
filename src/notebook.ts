import { randomBytes } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { errorMessage } from './text.js';

/**
 * A Jupyter notebook (.ipynb) is JSON: hard for a model to read, and easy to break when it is
 * edited as text. Here a notebook becomes plain text with one block per cell, and changes are made
 * to whole cells, so that the file stays one that Jupyter opens. Everything works on the text of
 * the file: reading and writing the file is up to the caller.
 */

const DEFAULT_MAX_OUTPUT_CHARS = 4000;
/** How many cell ids an error message names at most. */
const MAX_LISTED_IDS = 20;

export class NotebookError extends Error {}

export interface NotebookCell {
  /** The id of the cell. Notebooks older than format 4.5 have none: then it is "cell-1", "cell-2", … by position. */
  id: string;
  type: 'code' | 'markdown' | 'raw';
  source: string;
  /** What running the cell printed, as text: one entry per output, without the line break at its end. Images and other rich data are named, not included. */
  outputs: string[];
  executionCount: number | null;
}

export interface NotebookEdit {
  /** The cell to replace or delete, or the cell after which to insert. Without it, an insert goes to the top. */
  cellId?: string;
  /** Default 'replace'. */
  mode?: 'replace' | 'insert' | 'delete';
  /** For insert: required. For replace: optional, changes the kind of the cell. */
  cellType?: 'code' | 'markdown';
  /** The new source. Required for replace and insert. */
  source?: string;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Runs `work` so that whatever goes wrong in it reaches the caller as a NotebookError. */
function guarded<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    if (err instanceof NotebookError) throw err;
    throw new NotebookError(`The notebook could not be processed: ${errorMessage(err)}`);
  }
}

/** The parsed file, checked as far as needed to work on its cells. `cells` is the list inside `notebook`. */
function parse(json: string): { notebook: Json; cells: Json[] } {
  if (typeof json !== 'string') throw new NotebookError('Not a Jupyter notebook: there is no text to read.');
  let notebook: unknown;
  try {
    // Some editors put a byte order mark in front, which JSON.parse does not accept.
    notebook = JSON.parse(json.charCodeAt(0) === 0xfeff ? json.slice(1) : json);
  } catch (err) {
    throw new NotebookError(`The notebook is not valid JSON: ${errorMessage(err)}`);
  }
  if (isObject(notebook) && typeof notebook.nbformat === 'number' && notebook.nbformat !== 4) {
    throw new NotebookError(`Notebook format ${notebook.nbformat} is not supported, only format 4.`);
  }
  const cells = isObject(notebook) && notebook.nbformat === 4 ? notebook.cells : undefined;
  if (!isObject(notebook) || !Array.isArray(cells)) {
    throw new NotebookError('Not a Jupyter notebook: the JSON is not an object with "nbformat": 4 and a list of "cells".');
  }
  const broken = cells.findIndex((cell) => !isObject(cell));
  if (broken >= 0) throw new NotebookError(`Not a Jupyter notebook: cell ${broken + 1} is not an object.`);
  return { notebook, cells };
}

/** Text that the format stores either in one piece or as a list of lines. */
function joined(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.filter((part) => typeof part === 'string').join('') : '';
}

/** Output as a model should see it: without colour codes, and without the line break at its end. */
function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/[\r\n]+$/, '');
}

/** One output of a code cell as text. Empty when it shows nothing. */
function outputText(output: unknown): string {
  if (!isObject(output)) return '';
  if (output.output_type === 'error') {
    const name = [output.ename, output.evalue].filter((part) => typeof part === 'string' && part).join(': ');
    const trace = (Array.isArray(output.traceback) ? output.traceback : [output.traceback]).filter((line) => typeof line === 'string');
    return plain([...(name ? [name] : []), ...trace].join('\n'));
  }
  if (isObject(output.data)) {
    const text = plain(joined(output.data['text/plain']));
    // A plot or a widget has no text form: say that it is there. HTML next to plain text is the same thing twice.
    const notes = Object.keys(output.data)
      .filter((mime) => mime !== 'text/plain' && !(mime === 'text/html' && text))
      .map((mime) => `[${mime} output, not shown]`);
    return [text, ...notes].filter(Boolean).join('\n');
  }
  return plain(joined(output.text));
}

/** The id a cell is known by: its own, or "cell-N" by position when it has none. */
function idOf(cell: Json, index: number): string {
  return typeof cell.id === 'string' && cell.id ? cell.id : `cell-${index + 1}`;
}

/** The language of the code cells. */
function languageOf(notebook: Json): string {
  const metadata = isObject(notebook.metadata) ? notebook.metadata : {};
  const kernel = isObject(metadata.kernelspec) ? metadata.kernelspec.language : undefined;
  const info = isObject(metadata.language_info) ? metadata.language_info.name : undefined;
  for (const name of [kernel, info]) {
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return 'python';
}

/** Reads a notebook. Throws NotebookError when the text is not a notebook. */
export function readNotebook(json: string): { cells: NotebookCell[]; language: string } {
  return guarded(() => {
    const { notebook, cells } = parse(json);
    return {
      language: languageOf(notebook),
      cells: cells.map((cell, index): NotebookCell => {
        // The format knows no other kinds: whatever else stands there is shown as it is, like a raw cell.
        const type = cell.cell_type === 'code' || cell.cell_type === 'markdown' ? cell.cell_type : 'raw';
        return {
          id: idOf(cell, index),
          type,
          source: joined(cell.source),
          outputs: type === 'code' && Array.isArray(cell.outputs) ? cell.outputs.map(outputText).filter(Boolean) : [],
          executionCount: type === 'code' && typeof cell.execution_count === 'number' ? cell.execution_count : null,
        };
      }),
    };
  });
}

/** Shortens the output of a cell, and says so. A character made of two code units is not split. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  const head = text.slice(0, end);
  return `${head}${head && !head.endsWith('\n') ? '\n' : ''}… [output cut: ${text.length - end} more characters not shown]`;
}

/**
 * The notebook as text for a model: one block per cell with its id, kind and source, followed by its
 * outputs. Long outputs are cut (`maxOutputChars` per cell, default 4000) with a note saying so.
 */
export function renderNotebook(json: string, options: { maxOutputChars?: number } = {}): string {
  return guarded(() => {
    const { cells, language } = readNotebook(json);
    const limit = options?.maxOutputChars;
    const max = typeof limit === 'number' && limit >= 0 ? Math.floor(limit) : DEFAULT_MAX_OUTPUT_CHARS;
    const blocks = [`Jupyter notebook, language: ${language}, ${cells.length} ${cells.length === 1 ? 'cell' : 'cells'}`];
    if (!cells.length) blocks.push('(the notebook has no cells)');
    for (const cell of cells) {
      const count = cell.executionCount === null ? '' : ` execution_count="${cell.executionCount}"`;
      blocks.push(`<cell id="${cell.id}" type="${cell.type}"${count}>\n${cell.source}\n</cell>`);
      if (cell.outputs.length) blocks.push(`<output>\n${cut(cell.outputs.join('\n'), max)}\n</output>`);
    }
    return blocks.join('\n');
  });
}

/** The ids to choose from, for an error message. Not all of them when there are many. */
function listIds(cells: Json[]): string {
  if (!cells.length) return 'The notebook has no cells.';
  const more = cells.length - MAX_LISTED_IDS;
  return `The cells are: ${cells.slice(0, MAX_LISTED_IDS).map(idOf).join(', ')}${more > 0 ? `, … (${more} more)` : ''}.`;
}

/** The cell named `id` and where it stands: found by its own id first, then by position ("cell-3"). */
function findCell(cells: Json[], id: string): { cell: Json; index: number } {
  const own = cells.flatMap((cell, index) => (cell.id === id ? [{ cell, index }] : []));
  if (own.length > 1) {
    // Changing the first of them could change the wrong one.
    throw new NotebookError(`${own.length} cells have the id "${id}". Name the one you mean by its position: ${own.map(({ index }) => `cell-${index + 1}`).join(', ')}.`);
  }
  const [found] = own;
  if (found) return found;
  const index = Number(/^cell-(\d+)$/.exec(id)?.[1]) - 1;
  const cell = cells[index];
  if (cell) return { cell, index };
  throw new NotebookError(`No cell has the id "${id}". ${listIds(cells)}`);
}

/** Source the way Jupyter stores it: a list of lines that keep their line break, and no line for an empty source. */
function toLines(source: string): string[] {
  return source.replace(/\r\n/g, '\n').match(/[^\n]*\n|[^\n]+/g) ?? [];
}

const without = (cell: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(cell).filter(([key]) => !keys.includes(key)));

/**
 * A cell with `values` set. Jupyter writes the keys of a cell in alphabetical order: a cell that
 * is in that order stays in it when it gets a new key, in any other cell new keys go to the end.
 */
function withKeys(cell: Json, values: Json): Json {
  const keys = Object.keys(cell);
  const alphabetical = [...keys].sort();
  const merged = Object.entries({ ...cell, ...values });
  if (keys.some((key, index) => key !== alphabetical[index])) return Object.fromEntries(merged);
  // The keys of an object are never the same twice, so no two of them compare as equal.
  return Object.fromEntries(merged.sort(([one], [other]) => (one < other ? -1 : 1)));
}

/** The cell with a new source, and of the kind `kind` when one is given. */
function replaced(cell: Json, source: string, kind: 'code' | 'markdown' | undefined): Json {
  const converting = kind !== undefined && kind !== cell.cell_type;
  if ((kind ?? cell.cell_type) === 'code') {
    // What the cell printed came from the old source. Attached images belong to markdown: a code cell cannot have them.
    return withKeys(converting ? without(cell, 'attachments') : cell, { cell_type: 'code', execution_count: null, outputs: [], source: toLines(source) });
  }
  if (!converting) return withKeys(cell, { source: toLines(source) });
  return withKeys(without(cell, 'outputs', 'execution_count'), { cell_type: kind, source: toLines(source) });
}

/** An id like the ones Jupyter gives out: 8 hex characters that no cell has yet. */
function freshId(cells: Json[]): string {
  const taken = new Set(cells.map((cell) => cell.id));
  for (;;) {
    const id = randomBytes(4).toString('hex');
    if (!taken.has(id)) return id;
  }
}

/** Applies one edit and returns the new notebook text. Throws NotebookError with a clear message for the model when it cannot. */
export function editNotebook(json: string, edit: NotebookEdit): string {
  return guarded(() => {
    const { notebook, cells } = parse(json);
    const mode = edit.mode ?? 'replace';
    const kind = edit.cellType ?? undefined;
    if (kind !== undefined && kind !== 'code' && kind !== 'markdown') {
      throw new NotebookError(`Unknown cellType "${String(kind)}": use "code" or "markdown".`);
    }
    const id = edit.cellId ? String(edit.cellId) : undefined;
    const source = edit.source;

    if (mode === 'replace') {
      if (!id) throw new NotebookError(`replace needs cellId, the id of the cell to change. ${listIds(cells)}`);
      if (typeof source !== 'string') throw new NotebookError('replace needs source, the new content of the cell.');
      const { cell, index } = findCell(cells, id);
      cells[index] = replaced(cell, source, kind);
    } else if (mode === 'insert') {
      if (!kind) throw new NotebookError('insert needs cellType: "code" or "markdown".');
      if (typeof source !== 'string') throw new NotebookError('insert needs source, the content of the new cell.');
      const at = id ? findCell(cells, id).index + 1 : 0;
      // Cells have ids since format 4.5. An older notebook with an id in it would no longer be valid.
      const hasIds = typeof notebook.nbformat_minor === 'number' && notebook.nbformat_minor >= 5;
      const cell: Json = { cell_type: kind, metadata: {}, source: toLines(source) };
      if (kind === 'code') Object.assign(cell, { execution_count: null, outputs: [] });
      if (hasIds) cell.id = freshId(cells);
      cells.splice(at, 0, withKeys({}, cell));
    } else if (mode === 'delete') {
      if (!cells.length) throw new NotebookError('The notebook has no cells, so there is nothing to delete.');
      if (!id) throw new NotebookError(`delete needs cellId, the id of the cell to remove. ${listIds(cells)}`);
      cells.splice(findCell(cells, id).index, 1);
    } else {
      throw new NotebookError(`Unknown mode "${String(mode)}": use "replace", "insert" or "delete".`);
    }
    return `${JSON.stringify(notebook, null, 1)}\n`;
  });
}
