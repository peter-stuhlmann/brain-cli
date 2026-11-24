import { describe, expect, it } from 'vitest';
import { pageLayout, type TextRun } from '../src/pdf-layout.js';

/** The matrix of a page as PDF.js shows it at scale 1: the y axis turned to run down from the top of a page 792 points high. */
const UPRIGHT = [1, 0, 0, -1, 0, 792];

/** A run of text at 12 points, `width` points wide, its baseline starting at (x, y) in the coordinates of the document. */
function run(str: string, x: number, y: number, width: number, more: Partial<TextRun> = {}): TextRun {
  return { str, dir: 'ltr', transform: [12, 0, 0, 12, x, y], width, height: 12, ...more };
}

describe('pageLayout', () => {
  it('makes lines of the runs that stand on the same baseline', () => {
    const runs = [run('Hello', 72, 720, 27), run('World', 103, 720, 30), run('Next line', 72, 704, 50)];
    expect(pageLayout(runs, UPRIGHT)).toBe('Hello World\nNext line');
  });

  it('gives an empty text for a page without runs, and for runs that are only spaces', () => {
    expect(pageLayout([], UPRIGHT)).toBe('');
    expect(pageLayout([run(' ', 72, 720, 3), run('', 80, 720, 0)], UPRIGHT)).toBe('');
  });

  it('keeps runs written from right to left in the order they are read in', () => {
    // Hebrew is read from the right: the first word stands right of the second one.
    const runs = [run('שלום', 300, 720, 30, { dir: 'rtl' }), run('עולם', 260, 720, 30, { dir: 'rtl' })];
    expect(pageLayout(runs, UPRIGHT)).toBe('שלום עולם');
    // Left to right, the same positions are sorted.
    expect(pageLayout([run('second', 300, 720, 30), run('first', 260, 720, 30)], UPRIGHT)).toBe('first second');
  });

  it('takes the font size from the matrix of a run when PDF.js gives none', () => {
    // At 40 points a gap of 4 points is no space between words; at 12 points it would be one.
    const big = (str: string, x: number, width: number) => run(str, x, 720, width, { height: 0, transform: [40, 0, 0, 40, x, 720] });
    expect(pageLayout([big('Big', 72, 60), big('ger', 136, 50)], UPRIGHT)).toBe('Bigger');
    expect(pageLayout([run('Big', 72, 720, 60), run('ger', 136, 720, 50)], UPRIGHT)).toBe('Big ger');
    // Without a size and without a matrix that says one, a run counts as 1 point high: a gap of 6 points is then a column.
    const none = { height: 0 };
    expect(pageLayout([run('a', 72, 720, 6, { ...none, transform: [0, 0, 0, 0, 72, 720] }), run('b', 84, 720, 6, { ...none, transform: [0, 0, 0, 0, 84, 720] })], UPRIGHT)).toBe('a\tb');
  });

  it('fills up a matrix that has fewer than six numbers from the one that changes nothing', () => {
    const runs = [run('top', 72, 720, 20), run('bottom', 72, 100, 40)];
    expect(pageLayout(runs, [])).toBe(pageLayout(runs, [1, 0, 0, 1, 0, 0]));
    expect(pageLayout(runs, [])).toBe('top\nbottom');
    // A run without a position stands at the origin.
    expect(pageLayout([{ str: 'nowhere', dir: 'ltr', transform: [], width: 30, height: 12 }], UPRIGHT)).toBe('nowhere');
  });
});
