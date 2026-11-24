import { fileURLToPath } from 'node:url';
import type { LspDiagnostic, LspLocation, LspSymbol } from './lsp-types.js';

/**
 * What brain makes of the answers of language servers. A server may shape an answer in
 * several ways the protocol allows, and a broken one may send anything: what cannot be
 * understood is left out rather than trusted.
 */

/** The kinds of symbols in the order of the protocol, whose numbers count from 1. */
export const SYMBOL_KINDS = [
  'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable',
  'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enummember', 'struct', 'event', 'operator', 'typeparameter',
];
const SEVERITIES = ['error', 'warning', 'info', 'hint'] as const;

/** A range as the protocol has it: lines and characters counted from 0. */
interface WireRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One field of a JSON object; undefined when the value is no object or does not have it. */
export const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

/** The file a URI of a server means. A URI that is not a file is kept as it is. */
export function uriToPath(uri: string): string {
  if (!uri.startsWith('file:')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}

/** A line or column counted from 1, as the protocol wants it: counted from 0. */
export function zeroBased(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value) - 1) : 0;
}

/** A line or character of the protocol, counted from 1 as an editor shows it; the first one when the server named none. */
function oneBased(value: unknown): number {
  return typeof value === 'number' ? value + 1 : 1;
}

function isRange(value: unknown): value is WireRange {
  const start = field(value, 'start');
  const end = field(value, 'end');
  return typeof field(start, 'line') === 'number' && typeof field(start, 'character') === 'number' && typeof field(end, 'line') === 'number' && typeof field(end, 'character') === 'number';
}

function toLocation(uri: unknown, range: unknown): LspLocation | undefined {
  if (typeof uri !== 'string' || !isRange(range)) return undefined;
  return { file: uriToPath(uri), line: range.start.line + 1, column: range.start.character + 1, endLine: range.end.line + 1, endColumn: range.end.character + 1 };
}

/** The places in an answer that is a Location, a list of them, or a list of LocationLinks. */
export function toLocations(result: unknown): LspLocation[] {
  const items: unknown[] = Array.isArray(result) ? result : result ? [result] : [];
  return items.flatMap((item) => {
    const target = field(item, 'targetUri');
    // Of a link, the name of the target is the place to go to, not the whole of its declaration.
    const location = target !== undefined ? toLocation(target, field(item, 'targetSelectionRange') ?? field(item, 'targetRange')) : toLocation(field(item, 'uri'), field(item, 'range'));
    return location ? [location] : [];
  });
}

/**
 * The symbols in an answer, as one flat list. A tree of DocumentSymbols is walked from the
 * top, and each child names its parent as its container. A SymbolInformation or a
 * WorkspaceSymbol says where it is with a location; `file` is where symbols are that do not
 * say so themselves.
 */
export function toSymbols(result: unknown, file: string): LspSymbol[] {
  const found: LspSymbol[] = [];
  const add = (items: unknown, parent?: string): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const name = field(item, 'name');
      if (typeof name !== 'string') continue;
      const location = field(item, 'location');
      const uri = field(location, 'uri');
      const start = field(isRecord(location) ? location.range : (field(item, 'selectionRange') ?? field(item, 'range')), 'start');
      const containerName = field(item, 'containerName');
      const container = parent ?? (typeof containerName === 'string' && containerName ? containerName : undefined);
      found.push({
        name,
        kind: SYMBOL_KINDS[Number(field(item, 'kind')) - 1] ?? 'unknown',
        file: typeof uri === 'string' ? uriToPath(uri) : file,
        line: oneBased(field(start, 'line')),
        column: oneBased(field(start, 'character')),
        ...(container ? { container } : {}),
      });
      add(field(item, 'children'), name);
    }
  };
  add(result);
  return found;
}

/** The problems a server reported for `file`, as brain tells them. */
export function toDiagnostics(file: string, items: unknown): LspDiagnostic[] {
  if (!Array.isArray(items)) return [];
  return items.filter(isRecord).map((item): LspDiagnostic => {
    const start = field(item.range, 'start');
    const { severity, message, source, code } = item;
    return {
      file,
      line: oneBased(field(start, 'line')),
      column: oneBased(field(start, 'character')),
      // A problem without a severity is for the client to rate: take it seriously.
      severity: SEVERITIES[(typeof severity === 'number' ? severity : 1) - 1] ?? 'error',
      message: typeof message === 'string' ? message : String(message ?? ''),
      ...(typeof source === 'string' && source ? { source } : {}),
      ...(typeof code === 'string' || typeof code === 'number' ? { code: String(code) } : {}),
    };
  });
}

/** Markdown without the fence lines around its code, which only a renderer needs. */
function withoutFences(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .filter((line) => !/^\s*(```|~~~)/.test(line))
    .join('\n')
    .trim();
}

/** The text of a hover: MarkupContent, a MarkedString, or a list of MarkedStrings. */
export function hoverText(contents: unknown): string {
  if (Array.isArray(contents)) return contents.map(hoverText).filter(Boolean).join('\n\n');
  if (typeof contents === 'string') return withoutFences(contents);
  const value = field(contents, 'value');
  if (typeof value !== 'string') return '';
  // Plain text and a piece of code ({ language, value }) are taken as they are.
  return field(contents, 'kind') === 'plaintext' || field(contents, 'language') !== undefined ? value.trim() : withoutFences(value);
}
