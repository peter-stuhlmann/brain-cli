/**
 * The text of a PDF page as lines, made from the runs of text PDF.js finds on it. PDF.js
 * reports where each run stands, not where the lines are: that is worked out here from the
 * positions, the way a reader looks at the page.
 */

/** A piece of text is on the line of a bigger one when it stands at most this part of the bigger font size above its baseline, like a superscript, */
const RAISED = 0.6;
/** or at most this part below it, like a subscript. A small line right under a big one is further down than that. */
const LOWERED = 0.3;
/** A gap wider than this part of the font size is a space between words. */
const WORD_GAP = 0.15;
/** A gap wider than this many font sizes is the gap between two columns of a table. */
const COLUMN_GAP = 1;
/** What is put between two columns, so that the cells of a table stay apart. */
const COLUMN_SEPARATOR = '\t';

/**
 * A run of text as PDF.js reports it. `transform` is the matrix of the text, [a, b, c, d, e, f]:
 * (c, d) points up along the letters and (e, f) is where its baseline starts.
 */
export interface TextRun {
  str: string;
  /** "ltr", "rtl" or "ttb". */
  dir: string;
  transform: readonly number[];
  width: number;
  /** The font size; 0 where PDF.js does not know it. */
  height: number;
}

/** A piece of text placed on the page as it is looked at: x runs to the right, y runs down, both in points. */
interface Piece {
  text: string;
  /** Where its baseline starts. */
  x: number;
  y: number;
  width: number;
  /** The font size. */
  size: number;
  rightToLeft: boolean;
  /** The document has a space between this piece and the one before it. */
  spaceBefore: boolean;
}

/** The pieces that stand on one line, in the order the document holds them. A line has at least one. */
type Line = [Piece, ...Piece[]];

/**
 * Places the text of a page as the page is looked at. `toPage` is the matrix from the
 * coordinates of the document to those of the page as it is shown, which also turns a page
 * that is rotated. A matrix with fewer than six numbers is filled up from the one that
 * changes nothing.
 */
function placePieces(runs: readonly TextRun[], toPage: readonly number[]): Piece[] {
  const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = toPage;
  const pieces: Piece[] = [];
  let spaceBefore = false;
  for (const run of runs) {
    if (run.str.trim() === '') {
      // A space of its own is no text: it says that the next piece does not touch the one before it.
      spaceBefore ||= run.str !== '';
      continue;
    }
    const [, , upX = 0, upY = 0, x = 0, y = 0] = run.transform;
    pieces.push({
      text: run.str,
      x: a * x + c * y + e,
      y: b * x + d * y + f,
      width: run.width,
      size: run.height || Math.hypot(upX, upY) || 1,
      rightToLeft: run.dir === 'rtl',
      spaceBefore,
    });
    spaceBefore = false;
  }
  return pieces;
}

/** What belongs between two neighbouring pieces of a line: nothing where they touch, a space between words, a tab between columns. */
function separator(previous: Piece, piece: Piece): string {
  // The distance between the two, whichever of them is on the left; negative when they overlap.
  const distance = Math.max(piece.x - (previous.x + previous.width), previous.x - (piece.x + piece.width));
  const gap = distance / Math.max(previous.size, piece.size);
  if (gap > COLUMN_GAP) return COLUMN_SEPARATOR;
  const spaced = /\s$/.test(previous.text) || /^\s/.test(piece.text);
  return (gap > WORD_GAP || piece.spaceBefore) && !spaced ? ' ' : '';
}

/** The text of one line: its pieces from left to right with what belongs between them. */
function lineText(line: Line): string {
  // Text written from right to left comes in the order it is read in; sorting it by position would turn it around.
  const ordered = line.some((piece) => piece.rightToLeft) ? line : [...line].sort((one, other) => one.x - other.x);
  let text = '';
  let previous: Piece | undefined;
  for (const piece of ordered) {
    text += (previous ? separator(previous, piece) : '') + piece.text;
    previous = piece;
  }
  // Spaces next to a column separator say nothing.
  return text.split(COLUMN_SEPARATOR).map((cell) => cell.trim()).join(COLUMN_SEPARATOR);
}

/** True when two pieces stand on the same line of text, also when one of them is raised or lowered a little. */
function onSameLine(one: Piece, other: Piece): boolean {
  const [small, big] = one.size <= other.size ? [one, other] : [other, one];
  const raised = (big.y - small.y) / big.size;
  return raised <= RAISED && raised >= -LOWERED;
}

/**
 * The text of a page in reading order, lines separated by "\n"; empty for a page without text.
 * The runs stay in the order the document holds them in, which as a rule is the order they
 * are read in, also where a page has several columns of text; runs that follow each other on
 * the same line form a line.
 */
export function pageLayout(runs: readonly TextRun[], toPage: readonly number[]): string {
  const lines: Line[] = [];
  for (const piece of placePieces(runs, toPage)) {
    const line = lines.at(-1);
    if (line && onSameLine(line[0], piece)) line.push(piece);
    else lines.push([piece]);
  }
  return lines.map(lineText).join('\n');
}
