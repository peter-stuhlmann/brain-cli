import { isAbsolute, relative, sep } from 'node:path';
import type { RangeLike } from './editor-api.js';

/**
 * The lines a selection covers, counted from 1. A selection that ends at the very start
 * of a line does not take that line in: whole lines selected with the mouse end there.
 */
export function lineRange(selection: RangeLike): { startLine: number; endLine: number } {
  const endsBeforeLine = selection.end.character === 0 && selection.end.line > selection.start.line;
  return { startLine: selection.start.line + 1, endLine: selection.end.line + (endsBeforeLine ? 0 : 1) };
}

/** A file as it is named in a reference: relative to its workspace folder with forward slashes, or in full when it is in none. */
export function referencePath(file: string, folders: readonly string[]): string {
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    const inside = relative(folder, file);
    if (inside && !inside.startsWith('..') && !isAbsolute(inside)) return inside.split(sep).join('/');
  }
  return file;
}

/** What "Insert file reference" types: "@src/app.ts#L10-20", with quotes when the path has blanks. */
export function fileReference(file: string, folders: readonly string[], selection: RangeLike): string {
  let lines = '';
  if (!selection.isEmpty) {
    const { startLine, endLine } = lineRange(selection);
    lines = startLine === endLine ? `#L${startLine}` : `#L${startLine}-${endLine}`;
  }
  const reference = `${referencePath(file, folders)}${lines}`;
  return /\s/.test(reference) ? `@"${reference}"` : `@${reference}`;
}
