import { parse as parseYaml } from 'yaml';
import { isRecord, isScalar } from './values.js';

/**
 * The head of a Markdown file: the lines between two lines of "---" at the very top, as
 * skills, sub-agents and output styles have it. It is YAML, but one that YAML cannot read
 * is read line by line, the way people often write it.
 */

/** The simple fields of a head: texts and lists of texts. */
export type Fields = Record<string, string | string[]>;

export interface Frontmatter {
  /** The simple fields: texts and lists of texts. Numbers and true/false come as text. */
  fields: Fields;
  /** Every field as YAML reads it, including nested ones such as hooks. */
  raw: Record<string, unknown>;
  /** What stands after each "key:" on its line, untouched, e.g. "[name]" for an argument hint. */
  lines: Record<string, string>;
  /** The text below the head. */
  body: string;
}

const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, '$2');

/** Reads a head line by line: "key: value", "key: [a, b]" and lists of "- item". Used where the head is not valid YAML. */
function lenientFields(head: string): { fields: Fields; lines: Record<string, string> } {
  const fields: Fields = {};
  const lines: Record<string, string> = {};
  let list: string[] | undefined;
  for (const line of head.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && list) {
      list.push(unquote(item[1]!));
      continue;
    }
    const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    // Both groups take part in every match.
    const key = pair[1]!;
    const value = pair[2]!.trim();
    list = undefined;
    lines[key] = value;
    if (!value) fields[key] = list = []; // a list on the following lines
    else if (/^\[.*\]$/.test(value)) fields[key] = value.slice(1, -1).split(',').map(unquote).filter(Boolean);
    else fields[key] = unquote(value);
  }
  return { fields, lines };
}

/**
 * Splits a file into its head (between two lines of "---") and the text below. The head is
 * YAML; one that YAML cannot read (a colon in a description, say) is read line by line instead.
 */
export function parseFrontmatter(text: string): Frontmatter | undefined {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  // Both groups take part in every match.
  const head = match[1]!;
  const body = match[2]!.trim();
  const lenient = lenientFields(head);
  let raw: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = parseYaml(head);
    if (isRecord(parsed)) raw = parsed;
  } catch {
    // not valid YAML: the line by line reading stands
  }
  if (!raw) return { fields: lenient.fields, raw: lenient.fields, lines: lenient.lines, body };

  const fields: Fields = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) fields[key] = [];
    else if (isScalar(value)) fields[key] = String(value).trim();
    else if (Array.isArray(value) && value.every(isScalar)) fields[key] = value.map((item) => String(item).trim());
  }
  return { fields, raw, lines: lenient.lines, body };
}
