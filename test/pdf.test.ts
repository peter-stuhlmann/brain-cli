import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isPdf, MAX_PAGES_PER_READ, MAX_PAGES_WITHOUT_RANGE, parsePages, PdfError, readPdf, renderPdf, renderPdfPages } from '../src/pdf.js';

/**
 * A line of a test page: its text, starting at the left margin, or pieces placed freely
 * as [x, text], [x, text, rise] or [x, text, rise, size]: x in points from the left edge
 * of the page (the margin is at 72), rise in points above the line, size the font size.
 * The font is Helvetica, at 12 points unless a piece says otherwise, and the lines are
 * 16 points apart.
 */
type Line = string | Array<[x: number, text: string, rise?: number, size?: number]>;

/** The drawing commands of a page. On a turned page the text is written sideways, so that it stands upright once the page is turned. */
function contentStream(lines: Line[], turned: boolean): string {
  const operators = ['BT'];
  lines.forEach((line, row) => {
    const pieces = typeof line === 'string' ? ([[72, line]] as Exclude<Line, string>) : line;
    for (const [x, text, rise = 0, size = 12] of pieces) {
      const position = turned ? `0 1 -1 0 ${72 + row * 16 - rise} ${x}` : `1 0 0 1 ${x} ${720 - row * 16 + rise}`;
      operators.push(`/F1 ${size} Tf ${position} Tm (${text.replace(/[\\()]/g, (character) => `\\${character}`)}) Tj`);
    }
  });
  return [...operators, 'ET'].join('\n');
}

const md5 = (...parts: Uint8Array[]) => createHash('md5').update(Buffer.concat(parts)).digest();
const PASSWORD_PADDING = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
const padded = (password: string) => Buffer.concat([Buffer.from(password, 'latin1'), PASSWORD_PADDING]).subarray(0, 32);

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const state = Array.from({ length: 256 }, (_, index) => index);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + state[i]! + key[i % key.length]!) & 255;
    [state[i], state[j]] = [state[j]!, state[i]!];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + state[i]!) & 255;
    [state[i], state[j]] = [state[j]!, state[i]!];
    out[n] = data[n]! ^ state[(state[i]! + state[j]!) & 255]!;
  }
  return out;
}

/** The oldest encryption a PDF can have (RC4 with a 40-bit key): what it takes to lock the pages with a user password. */
function encryption(userPassword: string) {
  const id = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const owner = rc4(md5(padded('owner')).subarray(0, 5), padded(userPassword));
  const key = md5(padded(userPassword), owner, Buffer.from([0xfc, 0xff, 0xff, 0xff]), id).subarray(0, 5);
  return {
    id: id.toString('hex'),
    dictionary: `<< /Filter /Standard /V 1 /R 2 /O <${owner.toString('hex')}> /U <${rc4(key, PASSWORD_PADDING).toString('hex')}> /P -4 >>`,
    lock: (objectNumber: number, data: Uint8Array) => rc4(md5(key, Buffer.from([objectNumber & 255, objectNumber >> 8, 0, 0, 0])).subarray(0, 10), data),
  };
}

/**
 * A valid PDF with these pages: plain objects, one standard font, a cross-reference table
 * and a trailer. `compress` deflates the content of the pages; `password` encrypts it with
 * that user password ("" is the password every reader tries by itself); `turned` makes
 * pages that a reader shows turned by 90 degrees.
 */
function buildPdf(pages: Line[][], options: { compress?: boolean; password?: string; turned?: boolean } = {}): Uint8Array {
  const locked = options.password === undefined ? undefined : encryption(options.password);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + 2 * index} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ].map((text) => Buffer.from(text, 'latin1'));
  pages.forEach((lines, index) => {
    const contents = 5 + 2 * index;
    const page = `/Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${options.turned ? ' /Rotate 90' : ''} /Resources << /Font << /F1 3 0 R >> >>`;
    objects.push(Buffer.from(`<< ${page} /Contents ${contents} 0 R >>`, 'latin1'));
    const plain = Buffer.from(contentStream(lines, options.turned === true), 'latin1');
    const packed = options.compress ? deflateSync(plain) : plain;
    const data = locked ? locked.lock(contents, packed) : packed;
    const dictionary = `<< /Length ${data.length}${options.compress ? ' /Filter /FlateDecode' : ''} >>`;
    objects.push(Buffer.concat([Buffer.from(`${dictionary}\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]));
  });
  if (locked) objects.push(Buffer.from(locked.dictionary, 'latin1'));

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let position = chunks[0]!.length;
  objects.forEach((body, index) => {
    offsets.push(position);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
    chunks.push(chunk);
    position += chunk.length;
  });
  // Every entry of the table is exactly 20 bytes long: ten digits, five digits, a letter, a space and the line end.
  const table = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ', ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)].join('\n');
  const trailer = `<< /Size ${objects.length + 1} /Root 1 0 R${locked ? ` /Encrypt ${objects.length} 0 R /ID [<${locked.id}> <${locked.id}>]` : ''} >>`;
  chunks.push(Buffer.from(`${table}\ntrailer\n${trailer}\nstartxref\n${position}\n%%EOF\n`, 'latin1'));
  return new Uint8Array(Buffer.concat(chunks));
}

/** A document of 25 pages that each say which one they are. */
const longDocument = () => buildPdf(Array.from({ length: 25 }, (_, index) => [`Page ${index + 1} of 25`]));

/** The message of the PdfError that `run` throws. */
function failure(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(PdfError);
    return (err as Error).message;
  }
  throw new Error('nothing was thrown');
}

/** The message of the PdfError that `promise` is rejected with. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(PdfError);
    return (err as Error).message;
  }
  throw new Error('nothing was thrown');
}

const folder = mkdtempSync(join(tmpdir(), 'brain-pdf-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** Saves bytes as a file of the test folder and returns its path. */
function saved(name: string, bytes: Uint8Array | string): string {
  const file = join(folder, name);
  writeFileSync(file, bytes);
  return file;
}

describe('isPdf', () => {
  it('goes by the end of the file name, in any case', () => {
    for (const name of ['report.pdf', 'REPORT.PDF', 'Report.Pdf', 'docs/a b.pdf', 'C:\\docs\\report.pdf', '.pdf']) expect(isPdf(name), name).toBe(true);
    for (const name of ['report.pdf.txt', 'report.pdfx', 'pdf', 'report', 'notes.md', 'report.pdf/', '']) expect(isPdf(name), name).toBe(false);
  });
});

describe('parsePages', () => {
  it('has the limits brain promises the model', () => {
    expect(MAX_PAGES_WITHOUT_RANGE).toBe(10);
    expect(MAX_PAGES_PER_READ).toBe(20);
  });

  it('takes all pages of a short document when there is no range', () => {
    expect(parsePages(undefined, 1)).toEqual([1]);
    expect(parsePages(undefined, 3)).toEqual([1, 2, 3]);
    expect(parsePages(undefined, 10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(parsePages('', 2)).toEqual([1, 2]);
    expect(parsePages('  ', 2)).toEqual([1, 2]);
  });

  it('refuses a long document without a range and says how to read it', () => {
    expect(failure(() => parsePages(undefined, 11))).toBe('This PDF has 11 pages. Read it in parts: pass pages, e.g. "1-10" (at most 20 pages per call).');
    expect(failure(() => parsePages(undefined, 42))).toBe('This PDF has 42 pages. Read it in parts: pass pages, e.g. "1-10" (at most 20 pages per call).');
    expect(failure(() => parsePages(' ', 42))).toContain('This PDF has 42 pages.');
  });

  it('reads a page, a range and a list of both', () => {
    expect(parsePages('3', 25)).toEqual([3]);
    expect(parsePages('25', 25)).toEqual([25]);
    expect(parsePages('1-5', 25)).toEqual([1, 2, 3, 4, 5]);
    expect(parsePages('7-7', 25)).toEqual([7]);
    expect(parsePages('2,4-6', 25)).toEqual([2, 4, 5, 6]);
    expect(parsePages('1', 1)).toEqual([1]);
  });

  it('allows spaces', () => {
    expect(parsePages(' 2 , 4 - 6 ', 25)).toEqual([2, 4, 5, 6]);
    expect(parsePages('1 -3', 25)).toEqual([1, 2, 3]);
  });

  it('sorts the pages and drops duplicates', () => {
    expect(parsePages('5,1-3,2,3-4', 25)).toEqual([1, 2, 3, 4, 5]);
    expect(parsePages('9,9,9', 25)).toEqual([9]);
  });

  it('gives up to 20 pages per call and not one more', () => {
    expect(parsePages('1-20', 25)).toHaveLength(20);
    expect(parsePages('6-25', 25)).toHaveLength(20);
    expect(parsePages('1-20,5-10', 25)).toHaveLength(20); // 20 different pages, some named twice
    expect(failure(() => parsePages('1-21', 25))).toBe('"1-21" names 21 pages, but at most 20 can be read per call. Read them in several calls.');
    expect(failure(() => parsePages('1-10,12-22', 25))).toBe('"1-10,12-22" names 21 pages, but at most 20 can be read per call. Read them in several calls.');
  });

  it('allows a range to name more than 10 pages: that limit is for reading without one', () => {
    expect(parsePages('1-11', 11)).toHaveLength(11);
  });

  it('refuses pages that do not exist', () => {
    expect(failure(() => parsePages('26', 25))).toBe('Page 26 does not exist: this PDF has 25 pages, numbered from 1.');
    expect(failure(() => parsePages('24-26', 25))).toBe('Page 26 does not exist: this PDF has 25 pages, numbered from 1.');
    expect(failure(() => parsePages('1,30', 25))).toBe('Page 30 does not exist: this PDF has 25 pages, numbered from 1.');
    expect(failure(() => parsePages('0', 25))).toBe('Page 0 does not exist: this PDF has 25 pages, numbered from 1.');
    expect(failure(() => parsePages('0-2', 25))).toBe('Page 0 does not exist: this PDF has 25 pages, numbered from 1.');
    expect(failure(() => parsePages('2', 1))).toBe('Page 2 does not exist: this PDF has 1 page, numbered from 1.');
    expect(failure(() => parsePages('1-99999999999999999999', 25))).toContain('does not exist');
  });

  it('refuses a reversed range and shows it the right way round', () => {
    expect(failure(() => parsePages('5-2', 25))).toBe('The page range "5-2" is reversed. Write the lower page first: "2-5".');
    expect(failure(() => parsePages('1, 9 - 8', 25))).toBe('The page range "9 - 8" is reversed. Write the lower page first: "8-9".');
  });

  it('refuses what is not a range', () => {
    for (const range of ['abc', '1-', '-3', '1,,2', '1,', ',', '1-2-3', '1.5', '1;2', '1 2', 'all', '1–5', '+1', '-']) {
      expect(failure(() => parsePages(range, 25)), range).toBe(`"${range}" is not a page range. Write it like "3", "1-5" or "2,4-6".`);
    }
  });
});

describe('readPdf', () => {
  it('reads the lines of a page', async () => {
    expect(await readPdf(buildPdf([['Hello World', 'Second line', 'Third line']]))).toEqual({
      total: 1,
      pages: [{ page: 1, text: 'Hello World\nSecond line\nThird line' }],
    });
  });

  it('reads several pages and numbers them from 1', async () => {
    expect(await readPdf(buildPdf([['First page', 'with two lines'], ['Second page'], ['Third page']]))).toEqual({
      total: 3,
      pages: [
        { page: 1, text: 'First page\nwith two lines' },
        { page: 2, text: 'Second page' },
        { page: 3, text: 'Third page' },
      ],
    });
  });

  it('reads only the pages asked for, in the order asked for', async () => {
    const bytes = buildPdf([['One'], ['Two'], ['Three'], ['Four']]);
    expect(await readPdf(bytes, [3])).toEqual({ total: 4, pages: [{ page: 3, text: 'Three' }] });
    expect(await readPdf(bytes, [4, 2])).toEqual({ total: 4, pages: [{ page: 4, text: 'Four' }, { page: 2, text: 'Two' }] });
  });

  it('reads no page for an empty list, which tells the number of pages', async () => {
    expect(await readPdf(longDocument(), [])).toEqual({ total: 25, pages: [] });
  });

  it('puts a space between words that are apart and none between pieces that touch', async () => {
    // "Hello" is 27.3 points wide, so "World" starts 3.7 points after it; "Hel" is exactly 18 points wide.
    const { pages } = await readPdf(buildPdf([[[[72, 'Hello'], [103, 'World']], [[72, 'Hel'], [90, 'lo']]]]));
    expect(pages[0]!.text).toBe('Hello World\nHello');
  });

  it('keeps a space that the document has between two words that nearly touch', async () => {
    // "foo" ends at 88.68; the space is drawn there and "bar" starts less than a point later.
    const { pages } = await readPdf(buildPdf([[[[72, 'foo'], [88.68, ' '], [89.5, 'bar']]]]));
    expect(pages[0]!.text).toBe('foo bar');
  });

  it('does not keep the indentation of a line', async () => {
    // PDF.js drops spaces at the start of a line, so a line that is indented by spaces or by its position starts at the margin.
    const { pages } = await readPdf(buildPdf([['if (ready) {', '    start();', [[98, 'stop();']], '}']]));
    expect(pages[0]!.text).toBe('if (ready) {\nstart();\nstop();\n}');
  });

  it('keeps the columns of a table apart with a tab', async () => {
    const table: Line[] = [
      [[72, 'Name'], [222, 'Qty'], [372, 'Price']],
      [[72, 'Widget (large)'], [222, '3'], [372, '4.50']],
      [[72, 'Nut'], [222, '12'], [372, '0.10']],
    ];
    const { pages } = await readPdf(buildPdf([table]));
    expect(pages[0]!.text).toBe('Name\tQty\tPrice\nWidget (large)\t3\t4.50\nNut\t12\t0.10');
  });

  it('orders the pieces of a line from left to right', async () => {
    const { pages } = await readPdf(buildPdf([[[[372, 'right'], [72, 'left'], [222, 'middle']]]]));
    expect(pages[0]!.text).toBe('left\tmiddle\tright');
  });

  it('keeps a raised or lowered piece of text, like a superscript or a subscript, on its line', async () => {
    const lines: Line[] = [[[72, 'E = mc'], [110, '2', 4, 8]], [[72, 'H'], [81, '2', -2, 8], [86, 'O']], [[72, '1', 4, 8], [77, 'a footnote']], 'next line'];
    const { pages } = await readPdf(buildPdf([lines]));
    expect(pages[0]!.text).toBe('E = mc2\nH2O\n1a footnote\nnext line');
  });

  it('takes a small line right under a big one as a line of its own', async () => {
    // The label stands 12 points under the baseline of a number of 36 points: lower than a subscript would.
    const { pages } = await readPdf(buildPdf([[[[72, '42', 0, 36]], [[72, 'answers', 4, 9], [200, 'in total', 4, 9]], [[72, 'TOTAL', 0, 8]], [[72, '1,324.50', -12, 24]]]]));
    expect(pages[0]!.text).toBe('42\nanswers\tin total\nTOTAL\n1,324.50');
  });

  it('keeps the order of the document where a page has two columns of text', async () => {
    // The right column is written after the left one, on the same two baselines.
    const { pages } = await readPdf(buildPdf([['Left one', 'Left two', [[320, 'Right one', 32]], [[320, 'Right two', 32]]]]));
    expect(pages[0]!.text).toBe('Left one\nLeft two\nRight one\nRight two');
  });

  it('reads a page that is turned by 90 degrees the way it is looked at', async () => {
    const lines: Line[] = ['Turned page', [[72, 'Name'], [222, 'Qty'], [372, 'Price']], [[372, '4.50'], [72, 'Widget'], [222, '3']], 'last line'];
    const turned = buildPdf([lines, ['Second turned page']], { turned: true });
    expect(Buffer.from(turned).includes('/Rotate 90')).toBe(true);
    expect(await readPdf(turned)).toEqual({
      total: 2,
      pages: [
        { page: 1, text: 'Turned page\nName\tQty\tPrice\nWidget\t3\t4.50\nlast line' },
        { page: 2, text: 'Second turned page' },
      ],
    });
    expect(await readPdf(turned)).toEqual(await readPdf(buildPdf([lines, ['Second turned page']])));
  });

  it('reads brackets, backslashes and letters outside ASCII', async () => {
    const { pages } = await readPdf(buildPdf([['f(x) = (a + b) \\ c', 'Gr\u00fc\u00dfe aus dem Caf\u00e9']]));
    expect(pages[0]!.text).toBe('f(x) = (a + b) \\ c\nGr\u00fc\u00dfe aus dem Caf\u00e9');
  });

  it('reads pages whose content is compressed', async () => {
    const pages: Line[][] = [['Compressed page', 'with two lines'], [[[72, 'a'], [222, 'b']]]];
    const compressed = buildPdf(pages, { compress: true });
    expect(Buffer.from(compressed).includes('/FlateDecode')).toBe(true);
    expect(Buffer.from(compressed).includes('Compressed page')).toBe(false);
    expect(await readPdf(compressed)).toEqual(await readPdf(buildPdf(pages)));
    expect((await readPdf(compressed)).pages.map((page) => page.text)).toEqual(['Compressed page\nwith two lines', 'a\tb']);
  });

  it('gives a page without text an empty text', async () => {
    expect(await readPdf(buildPdf([['Before'], [], ['After']]))).toEqual({
      total: 3,
      pages: [
        { page: 1, text: 'Before' },
        { page: 2, text: '' },
        { page: 3, text: 'After' },
      ],
    });
    expect(await readPdf(buildPdf([[]]))).toEqual({ total: 1, pages: [{ page: 1, text: '' }] });
  });

  it('reads a file by its path and gives the same as for its bytes', async () => {
    const bytes = buildPdf([['From a file'], ['Page two']]);
    const file = saved('by-path.pdf', bytes);
    const read = await readPdf(file);
    expect(read).toEqual({ total: 2, pages: [{ page: 1, text: 'From a file' }, { page: 2, text: 'Page two' }] });
    expect(await readPdf(bytes)).toEqual(read);
    expect(await readPdf(file, [2])).toEqual({ total: 2, pages: [{ page: 2, text: 'Page two' }] });
  });

  it('reads bytes given as a Buffer and leaves the bytes of the caller as they were', async () => {
    const bytes = buildPdf([['Still here']]);
    const copy = Uint8Array.from(bytes);
    expect((await readPdf(bytes)).pages[0]!.text).toBe('Still here');
    expect(bytes).toEqual(copy);
    expect((await readPdf(bytes)).pages[0]!.text).toBe('Still here');
    expect((await readPdf(Buffer.from(bytes))).pages[0]!.text).toBe('Still here');
    expect((await readPdf(readFileSync(saved('buffer.pdf', bytes)))).pages[0]!.text).toBe('Still here');
  });

  it('refuses a document of 25 pages without a range and reads it by range', async () => {
    const bytes = longDocument();
    expect(await rejection(readPdf(bytes))).toBe('This PDF has 25 pages. Read it in parts: pass pages, e.g. "1-10" (at most 20 pages per call).');
    expect(await rejection(readPdf(saved('long.pdf', bytes)))).toBe('This PDF has 25 pages. Read it in parts: pass pages, e.g. "1-10" (at most 20 pages per call).');

    const { total } = await readPdf(bytes, []);
    const last = await readPdf(bytes, parsePages('21-25', total));
    expect(last.total).toBe(25);
    expect(last.pages).toEqual([21, 22, 23, 24, 25].map((page) => ({ page, text: `Page ${page} of 25` })));

    const most = await readPdf(bytes, parsePages('1-20', total));
    expect(most.pages).toHaveLength(20);
    expect(most.pages[19]).toEqual({ page: 20, text: 'Page 20 of 25' });
    expect((await readPdf(bytes, parsePages('3, 10-11', total))).pages.map((page) => page.text)).toEqual(['Page 3 of 25', 'Page 10 of 25', 'Page 11 of 25']);
  });

  it('reads a document of 10 pages whole', async () => {
    const { total, pages } = await readPdf(buildPdf(Array.from({ length: 10 }, (_, index) => [`Page ${index + 1}`])));
    expect(total).toBe(10);
    expect(pages.map((page) => page.text)).toEqual(Array.from({ length: 10 }, (_, index) => `Page ${index + 1}`));
  });

  it('refuses a page that the document does not have', async () => {
    const bytes = buildPdf([['One'], ['Two'], ['Three']]);
    expect(await rejection(readPdf(bytes, [4]))).toBe('Page 4 does not exist: this PDF has 3 pages, numbered from 1.');
    expect(await rejection(readPdf(bytes, [1, 0]))).toBe('Page 0 does not exist: this PDF has 3 pages, numbered from 1.');
    expect(await rejection(readPdf(bytes, [1.5]))).toBe('Page 1.5 does not exist: this PDF has 3 pages, numbered from 1.');
  });

  it('reads a document that is encrypted with the empty password', async () => {
    const pages: Line[][] = [['Locked, but open to everyone']];
    const locked = buildPdf(pages, { password: '' });
    expect(Buffer.from(locked).includes('/Encrypt')).toBe(true);
    expect(Buffer.from(locked).includes('Locked, but open')).toBe(false);
    expect(await readPdf(locked)).toEqual({ total: 1, pages: [{ page: 1, text: 'Locked, but open to everyone' }] });
    expect(await readPdf(buildPdf(pages, { password: '', compress: true }))).toEqual(await readPdf(locked));
  });

  it('says that a document needs a password', async () => {
    const locked = buildPdf([['Secret']], { password: 'secret' });
    expect(await rejection(readPdf(locked))).toBe('The document is protected with a password and cannot be read without it. Ask the user for a copy without the password.');
    const file = saved('locked.pdf', locked);
    expect(await rejection(readPdf(file))).toBe(`${file} is protected with a password and cannot be read without it. Ask the user for a copy without the password.`);
  });

  it('refuses what is not a PDF', async () => {
    expect(await rejection(readPdf(Buffer.from('this is not a pdf')))).toBe('The document is not a PDF file: it does not start with "%PDF-".');
    expect(await rejection(readPdf(Uint8Array.from({ length: 4000 }, (_, index) => (index * 31) % 251)))).toBe('The document is not a PDF file: it does not start with "%PDF-".');
    const page = saved('page.pdf', '<!doctype html><html><body>Not found</body></html>');
    expect(await rejection(readPdf(page))).toBe(`${page} is not a PDF file: it does not start with "%PDF-".`);
  });

  it('refuses an empty file', async () => {
    expect(await rejection(readPdf(new Uint8Array(0)))).toBe('The document is empty (0 bytes): there is nothing to read.');
    const empty = saved('empty.pdf', '');
    expect(await rejection(readPdf(empty))).toBe(`${empty} is empty (0 bytes): there is nothing to read.`);
  });

  it('refuses a PDF that was cut off', async () => {
    const whole = buildPdf([['One'], ['Two'], ['Three']]);
    const message = 'is incomplete: it does not end the way a PDF does ("%%EOF" is missing). It was probably cut off while it was downloaded or copied; get the file again.';
    expect(await rejection(readPdf(whole.subarray(0, whole.length >> 1)))).toBe(`The document ${message}`);
    expect(await rejection(readPdf(whole.subarray(0, 20)))).toBe(`The document ${message}`);
    const cut = saved('cut.pdf', whole.subarray(0, whole.length - 60));
    expect(await rejection(readPdf(cut))).toBe(`${cut} ${message}`);
    // The same for a long document, where the end is far from the beginning.
    const long = longDocument();
    expect(await rejection(readPdf(long.subarray(0, long.length >> 1), [1]))).toBe(`The document ${message}`);
    // A document that was saved a second time, with that second part cut off. The library alone would
    // open the first part and show the document as it was before, without a word.
    const unfinished = Buffer.concat([whole, Buffer.from(`12 0 obj\n<< /Length 5000 >>\nstream\n${'x'.repeat(2000)}`)]);
    expect(await rejection(readPdf(unfinished))).toBe(`The document ${message}`);
  });

  it('refuses a PDF that is damaged inside', async () => {
    const whole = buildPdf([['One'], ['Two'], ['Three']]);
    const damaged = Buffer.concat([whole.subarray(0, whole.length >> 1), Buffer.from('\n%%EOF\n')]);
    expect(await rejection(readPdf(damaged))).toBe('The document is damaged and cannot be read as a PDF (Invalid PDF structure).');
    const hollow = saved('hollow.pdf', '%PDF-1.4\nnothing in between\n%%EOF\n');
    expect(await rejection(readPdf(hollow))).toBe(`${hollow} is damaged and cannot be read as a PDF (Invalid PDF structure).`);
  });

  it('refuses a path that is no file', async () => {
    const missing = join(folder, 'missing.pdf');
    expect(await rejection(readPdf(missing))).toBe(`${missing} does not exist.`);
    expect(await rejection(readPdf(folder))).toBe(`${folder} is a folder, not a PDF file.`);
  });

  it('says why a file cannot be read for any other reason', async () => {
    const message = await rejection(readPdf('bad\0name.pdf'));
    expect(message).toMatch(/^bad\0name\.pdf cannot be read \(.*null bytes.*\)\.$/s);
  });

  it('repairs a wrong cross-reference table without printing the warnings of the library', async () => {
    const whole = Buffer.from(buildPdf([['Found again'], ['Second page']])).toString('latin1');
    const broken = Buffer.from(whole.replace(/startxref\n\d+/, 'startxref\n7'), 'latin1');
    expect(broken.equals(Buffer.from(whole, 'latin1'))).toBe(false);
    const printed = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    try {
      expect(await readPdf(broken)).toEqual({ total: 2, pages: [{ page: 1, text: 'Found again' }, { page: 2, text: 'Second page' }] });
      await rejection(readPdf(Buffer.from('%PDF-1.4\nnothing in between\n%%EOF\n')));
      for (const spy of printed) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of printed) spy.mockRestore();
    }
  });
});

describe('renderPdf', () => {
  const result = {
    total: 3,
    pages: [
      { page: 1, text: 'Hello World\nSecond line' },
      { page: 2, text: '' },
      { page: 3, text: 'Name\tQty' },
    ],
  };

  it('shows the pages under a line each, and says which ones they are', () => {
    expect(renderPdf(result)).toBe(
      ['PDF, 3 pages; showing pages 1-3', '--- page 1 ---', 'Hello World', 'Second line', '--- page 2 ---', '(this page has no text: it is probably a scan)', '--- page 3 ---', 'Name\tQty'].join('\n'),
    );
  });

  it('appends the hint to the note about a page without text', () => {
    expect(renderPdf(result, '; use view_image on an image of it')).toBe(
      [
        'PDF, 3 pages; showing pages 1-3',
        '--- page 1 ---',
        'Hello World',
        'Second line',
        '--- page 2 ---',
        '(this page has no text: it is probably a scan; use view_image on an image of it)',
        '--- page 3 ---',
        'Name\tQty',
      ].join('\n'),
    );
  });

  it('speaks of one page as one page', () => {
    expect(renderPdf({ total: 1, pages: [{ page: 1, text: 'Only page' }] })).toBe('PDF, 1 page; showing page 1\n--- page 1 ---\nOnly page');
    expect(renderPdf({ total: 25, pages: [{ page: 7, text: 'Seven' }] })).toBe('PDF, 25 pages; showing page 7\n--- page 7 ---\nSeven');
  });

  it('names the pages shown the way a range is written', () => {
    const pages = [1, 2, 3, 5, 7, 8, 25].map((page) => ({ page, text: `p${page}` }));
    expect(renderPdf({ total: 25, pages }).split('\n')[0]).toBe('PDF, 25 pages; showing pages 1-3,5,7-8,25');
    expect(parsePages('1-3,5,7-8,25', 25)).toEqual(pages.map((page) => page.page));
    expect(renderPdf({ total: 25, pages: [] })).toBe('PDF, 25 pages; showing no pages');
  });

  it('renders what was read from a document', async () => {
    const read = await readPdf(buildPdf([['Title', [[72, 'Name'], [222, 'Qty']]], [], ['The end']]));
    expect(renderPdf(read, '; ask for an image')).toBe(
      'PDF, 3 pages; showing pages 1-3\n--- page 1 ---\nTitle\nName\tQty\n--- page 2 ---\n(this page has no text: it is probably a scan; ask for an image)\n--- page 3 ---\nThe end',
    );
    const part = await readPdf(longDocument(), parsePages('24-25', 25));
    expect(renderPdf(part)).toBe('PDF, 25 pages; showing pages 24-25\n--- page 24 ---\nPage 24 of 25\n--- page 25 ---\nPage 25 of 25');
  });
});

describe('renderPdfPages', () => {
  const file = saved('scan.pdf', buildPdf([['One'], ['Two'], ['Three']]));
  const pdftoppmInstalled = !spawnSync('pdftoppm', ['-v'], { windowsHide: true }).error;

  it('gives undefined when pdftoppm is not installed', async () => {
    // The fourth argument names the program to run, so this does not depend on what the machine has installed.
    const outDir = join(folder, 'no-program');
    expect(await renderPdfPages(file, [1, 2], outDir, 'pdftoppm-that-is-not-installed')).toBeUndefined();
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([]);
  });

  it('gives undefined when the program fails', async () => {
    // Node itself stands in for a pdftoppm that exits with an error: it does not know the option "-png".
    expect(await renderPdfPages(file, [1], join(folder, 'failing-program'), process.execPath)).toBeUndefined();
  });

  it('runs pdftoppm once per page and gives the images it wrote, in page order', async () => {
    const outDir = join(folder, 'fake-images');
    const calls: Array<{ program: string; args: string[] }> = [];
    const fakePdftoppm = async (program: string, args: string[]) => {
      calls.push({ program, args });
      writeFileSync(`${args.at(-1)}.png`, `image of page ${args[args.indexOf('-f') + 1]}`);
      return true;
    };
    const files = await renderPdfPages(file, [3, 1], outDir, '/opt/poppler/pdftoppm', fakePdftoppm);
    expect(files).toEqual([join(outDir, 'page-3.png'), join(outDir, 'page-1.png')]);
    expect(files?.map((image) => readFileSync(image, 'utf8'))).toEqual(['image of page 3', 'image of page 1']);
    expect(calls).toEqual([
      { program: '/opt/poppler/pdftoppm', args: ['-png', '-r', '120', '-f', '3', '-l', '3', '-singlefile', file, join(outDir, 'page-3')] },
      { program: '/opt/poppler/pdftoppm', args: ['-png', '-r', '120', '-f', '1', '-l', '1', '-singlefile', file, join(outDir, 'page-1')] },
    ]);
  });

  it('gives undefined when pdftoppm succeeds without writing the image, and does not pass an old image off as new', async () => {
    const outDir = join(folder, 'old-images');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'page-1.png'), 'an image of another document');
    expect(await renderPdfPages(file, [1], outDir, 'pdftoppm', async () => true)).toBeUndefined();
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('gives undefined instead of throwing when the folder cannot be made', async () => {
    expect(await renderPdfPages(file, [1], join(file, 'inside-a-file'), 'pdftoppm-that-is-not-installed')).toBeUndefined();
    expect(await renderPdfPages(file, [1], join(file, 'inside-a-file'))).toBeUndefined();
  });

  it.runIf(pdftoppmInstalled)('writes one PNG file per page, in page order', async () => {
    const outDir = join(folder, 'images');
    const files = await renderPdfPages(file, [1, 3], outDir);
    expect(files).toEqual([join(outDir, 'page-1.png'), join(outDir, 'page-3.png')]);
    for (const image of files!) expect(readFileSync(image).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(readdirSync(outDir).sort()).toEqual(['page-1.png', 'page-3.png']);
    // A page the document does not have makes pdftoppm fail.
    expect(await renderPdfPages(file, [9], outDir)).toBeUndefined();
  });
});
