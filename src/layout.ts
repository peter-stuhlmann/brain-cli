import { truncate, width } from './text.js';
import { GLYPH, pc } from './theme.js';

/** Small pieces of layout for text on the terminal. */

/** Frames lines with a border. Lines must already fit into `columns - 4`. */
export function box(lines: string[], columns: number, minInner = 0): string[] {
  const inner = Math.min(Math.max(minInner, ...lines.map(width)), Math.max(1, columns - 5));
  const [topLeft, topRight, bottomLeft, bottomRight] = GLYPH.box;
  const edge = (left: string, right: string) => pc.dim(left + GLYPH.line.repeat(inner + 2) + right);
  const side = pc.dim(GLYPH.bar);
  return [
    edge(topLeft, topRight),
    ...lines.map((line) => `${side} ${line}${' '.repeat(Math.max(0, inner - width(line)))} ${side}`),
    edge(bottomLeft, bottomRight),
  ];
}

/** Shortens long text for display, keeping the first lines. */
export function preview(text: string, maxLines = 3, maxWidth = 110): string {
  const lines = text.replace(/\s+$/, '').split(/\r?\n/);
  const shown = lines.slice(0, maxLines).map((line) => truncate(line.replace(/\t/g, '  '), maxWidth));
  if (lines.length > maxLines) shown.push(`… +${lines.length - maxLines} lines`);
  return shown.join('\n');
}
