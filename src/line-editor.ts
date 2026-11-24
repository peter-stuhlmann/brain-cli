import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import readline from 'node:readline';
import { width } from './text.js';

/**
 * Node's line editor (readline), with the parts of it that are used here beyond what its types
 * show, and the history of lines entered, which it keeps and which is saved across sessions.
 */

/** A place on the screen, counted from where the input begins. */
export interface Position {
  rows: number;
  cols: number;
}

/** The line editor, with the parts of it that are used here beyond what its types show. */
export type LineEditor = readline.Interface & {
  line: string;
  cursor: number;
  /** The lines entered earlier, newest first. */
  history: string[];
  /** Which line of the history is shown, -1 for none. */
  historyIndex: number;
  /** The row of the cursor within the input, as the editor believes it to be. */
  prevRows?: number;
  _getDisplayPos?: (text: string) => Position;
};

/** How many lines the history keeps. */
export const HISTORY_SIZE = 500;

/**
 * A line editor on the keys of `input`, drawing on `output`. With `historyFile` the lines entered
 * are read from that file and saved to it.
 */
export function createLineEditor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, historyFile: string | undefined): LineEditor {
  // The type of readline's interface leaves out the fields this program uses; `LineEditor` names them.
  const editor = readline.createInterface({
    input,
    output,
    terminal: true,
    history: historyFile ? readHistory(historyFile) : [],
    historySize: HISTORY_SIZE,
    removeHistoryDuplicates: true,
    // Key sequences arrive in one piece here, so a lone Esc need not wait long to be told apart from one.
    escapeCodeTimeout: 50,
  }) as LineEditor;
  if (historyFile) editor.on('history', (lines: string[]) => writeHistory(historyFile, lines));
  return editor;
}

/** Where the cursor ends up after `text` was written from column 0, as the line editor counts it. */
export function endPosition(editor: LineEditor, text: string, columns: number): Position {
  const builtin = editor._getDisplayPos;
  if (typeof builtin === 'function') return builtin.call(editor, text);
  const total = width(text);
  return { rows: Math.floor(total / columns), cols: total % columns };
}

/** Adds a line to the history the way the line editor does when a line is entered: newest first, each line once. */
export function remember(editor: LineEditor, line: string): void {
  const history = editor.history;
  if (!line.trim() || history[0] === line) return;
  const earlier = history.indexOf(line);
  if (earlier >= 0) history.splice(earlier, 1);
  history.unshift(line);
  if (history.length > HISTORY_SIZE) history.pop();
  editor.emit('history', history);
}

/** The lines saved in a history file; none when it cannot be read. */
export function readHistory(file: string): string[] {
  try {
    const lines = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(lines) ? lines.filter((line): line is string => typeof line === 'string').slice(0, HISTORY_SIZE) : [];
  } catch {
    return [];
  }
}

/** Saves the history. A placeholder for pasted text or a pasted image means nothing in a later session, so such lines are not kept. */
export function writeHistory(file: string, lines: string[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const kept = lines.filter((line) => !/\[Pasted text #\d+ |\[Image #\d+\]/.test(line)).slice(0, HISTORY_SIZE);
    writeFileSync(file, JSON.stringify(kept), { mode: 0o600 });
  } catch {
    // remembering input is a convenience; never fail over it
  }
}
