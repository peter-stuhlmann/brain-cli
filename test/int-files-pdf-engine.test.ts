import { describe, expect, it, vi } from 'vitest';
import { PdfError, readPdf } from '../src/pdf.js';

/**
 * readPdf when PDF.js itself fails in ways no test document makes it fail: a page that
 * cannot be read, something thrown that is no Error, a document that cannot be closed.
 * PDF.js is replaced by a stand-in here; test/pdf.test.ts reads real documents.
 */

interface FakePage {
  getTextContent: () => Promise<{ items: object[] }>;
  getViewport: () => { transform: number[] };
  cleanup: () => void;
}

const engine = vi.hoisted(() => ({
  /** The pages of the document that is opened next, by number. */
  pages: new Map<number, () => Promise<FakePage>>(),
  /** What closing the document does. */
  destroy: (): Promise<void> => Promise.resolve(),
  closed: 0,
}));

vi.mock('unpdf', () => ({
  getDocumentProxy: async () => ({
    numPages: engine.pages.size,
    getPage: (number: number) => engine.pages.get(number)?.(),
    loadingTask: {
      destroy: () => {
        engine.closed++;
        return engine.destroy();
      },
    },
  }),
}));

/** Bytes that pass for a PDF until PDF.js is asked about them. */
const BYTES = Buffer.from('%PDF-1.7\n(the stand-in reads nothing of this)\n%%EOF\n');

/** A page with these runs of text, one under the other. */
function page(...lines: string[]): () => Promise<FakePage> {
  const items: object[] = [{ type: 'beginMarkedContent' }];
  lines.forEach((str, row) => items.push({ str, dir: 'ltr', transform: [12, 0, 0, 12, 72, 720 - 16 * row], width: 6 * str.length, height: 12 }));
  items.push({ type: 'endMarkedContent' });
  return async () => ({ getTextContent: async () => ({ items }), getViewport: () => ({ transform: [1, 0, 0, -1, 0, 792] }), cleanup: () => undefined });
}

function documentOf(pages: Array<() => Promise<FakePage>>, destroy = () => Promise.resolve()): void {
  engine.pages = new Map(pages.map((read, index) => [index + 1, read]));
  engine.destroy = destroy;
  engine.closed = 0;
}

describe('readPdf with a PDF engine that fails', () => {
  it('reads the text runs of a page and passes over the marks of tagged content', async () => {
    documentOf([page('First line', 'Second line')]);
    expect(await readPdf(BYTES)).toEqual({ total: 1, pages: [{ page: 1, text: 'First line\nSecond line' }] });
    expect(engine.closed).toBe(1);
  });

  it('names the page that cannot be read, also when what was thrown is no Error, and closes the document', async () => {
    documentOf([page('Fine'), () => Promise.reject('the content stream ends too early.')]);
    const reading = readPdf(BYTES);
    await expect(reading).rejects.toBeInstanceOf(PdfError);
    await expect(reading).rejects.toThrow('The document is damaged at page 2: that page cannot be read (the content stream ends too early).');
    expect(engine.closed).toBe(1);
  });

  it('gives what it read when the document cannot be closed afterwards', async () => {
    documentOf([page('Still read')], () => Promise.reject(new Error('the worker is gone')));
    expect(await readPdf(BYTES)).toEqual({ total: 1, pages: [{ page: 1, text: 'Still read' }] });
    expect(engine.closed).toBe(1);
  });
});
