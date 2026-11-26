import { describe, expect, it, vi } from 'vitest';
import { editNotebook, NotebookError, readNotebook, renderNotebook } from '../src/notebook.js';

/** Ids that the next inserted cells get instead of random ones, to provoke a collision. */
const forcedIds = vi.hoisted(() => [] as string[]);

vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return {
    ...real,
    randomBytes: (size: number) => {
      const id = forcedIds.shift();
      return id ? Buffer.from(id, 'hex') : real.randomBytes(size);
    },
  };
});

type Obj = Record<string, unknown>;

/** A notebook the way Jupyter saves it. */
const saved = (notebook: Obj) => `${JSON.stringify(notebook, null, 1)}\n`;

/** The text of a notebook with these cells, on one line. `minor` 5 is the first format with cell ids. */
function notebook(cells: unknown[], minor = 5, metadata: Obj = {}): string {
  return JSON.stringify({ cells, metadata, nbformat: 4, nbformat_minor: minor });
}

function code(id: string | undefined, source: string | string[], outputs: Obj[] = [], count: number | null = null): Obj {
  return { cell_type: 'code', execution_count: count, ...(id ? { id } : {}), metadata: {}, outputs, source };
}

function markdown(id: string | undefined, source: string | string[]): Obj {
  return { cell_type: 'markdown', ...(id ? { id } : {}), metadata: {}, source };
}

const stream = (text: string | string[], name = 'stdout'): Obj => ({ output_type: 'stream', name, text });

const cellsOf = (text: string) => (JSON.parse(text) as { cells: Obj[] }).cells;

/** The message of the NotebookError that `run` throws. */
function failure(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(NotebookError);
    return (err as Error).message;
  }
  throw new Error('nothing was thrown');
}

describe('reading a notebook', () => {
  it('reads sources given as a string and as a list of lines', () => {
    const { cells } = readNotebook(notebook([code('a', 'x = 1\ny = 2'), code('b', ['x = 1\n', 'y = 2']), markdown('c', ['# Title\n', '\n', 'Text']), code('d', [])]));
    expect(cells.map((cell) => cell.source)).toEqual(['x = 1\ny = 2', 'x = 1\ny = 2', '# Title\n\nText', '']);
  });

  it('tells the kind, id and execution count of each cell', () => {
    const raw = { cell_type: 'raw', id: 'r', metadata: {}, source: 'as is' };
    const { cells } = readNotebook(notebook([code('a', 'x', [], 7), markdown('b', 'text'), raw, code('d', 'y')]));
    expect(cells).toEqual([
      { id: 'a', type: 'code', source: 'x', outputs: [], executionCount: 7 },
      { id: 'b', type: 'markdown', source: 'text', outputs: [], executionCount: null },
      { id: 'r', type: 'raw', source: 'as is', outputs: [], executionCount: null },
      { id: 'd', type: 'code', source: 'y', outputs: [], executionCount: null },
    ]);
  });

  it('numbers the cells of a notebook without ids', () => {
    const { cells } = readNotebook(notebook([code(undefined, 'a'), markdown(undefined, 'b'), code(undefined, 'c')], 4));
    expect(cells.map((cell) => cell.id)).toEqual(['cell-1', 'cell-2', 'cell-3']);
  });

  it('numbers only the cells that have no id of their own', () => {
    const { cells } = readNotebook(notebook([code('first', 'a'), code(undefined, 'b'), { ...code(undefined, 'c'), id: '' }]));
    expect(cells.map((cell) => cell.id)).toEqual(['first', 'cell-2', 'cell-3']);
  });

  it('takes the language from the kernel, then from the language info, then assumes python', () => {
    const kernelspec = { display_name: 'R', language: 'R', name: 'ir' };
    const language_info = { name: 'julia', version: '1.10' };
    expect(readNotebook(notebook([], 5, { kernelspec, language_info })).language).toBe('R');
    expect(readNotebook(notebook([], 5, { kernelspec: { name: 'x' }, language_info })).language).toBe('julia');
    expect(readNotebook(notebook([], 5, { language_info })).language).toBe('julia');
    expect(readNotebook(notebook([])).language).toBe('python');
    expect(readNotebook(JSON.stringify({ cells: [], nbformat: 4, nbformat_minor: 2 })).language).toBe('python');
  });

  it('reads a file that starts with a byte order mark', () => {
    expect(readNotebook(`\uFEFF${notebook([code('a', 'x')])}`).cells).toHaveLength(1);
  });
});

describe('outputs as text', () => {
  const outputsOf = (...outputs: unknown[]) => readNotebook(notebook([{ ...code('a', 'run()'), outputs }])).cells[0]!.outputs;

  it('takes the text of a stream, given as a string or as a list', () => {
    expect(outputsOf(stream('hello\nworld\n'), stream(['a\n', 'b\n'], 'stderr'), stream('no line break'))).toEqual(['hello\nworld', 'a\nb', 'no line break']);
  });

  it('takes the plain text of a result', () => {
    const result = { output_type: 'execute_result', execution_count: 1, metadata: {}, data: { 'text/plain': ['[1,\n', ' 2]'] } };
    const shown = { output_type: 'display_data', metadata: {}, data: { 'text/plain': 'shown' } };
    expect(outputsOf(result, shown)).toEqual(['[1,\n 2]', 'shown']);
  });

  it('names an image instead of including it', () => {
    const image = { output_type: 'display_data', metadata: {}, data: { 'image/png': 'iVBORw0KGgoAAAANSUhEUg==' } };
    expect(outputsOf(image)).toEqual(['[image/png output, not shown]']);
  });

  it('shows the text of a figure and names its image', () => {
    const figure = { output_type: 'display_data', metadata: {}, data: { 'text/plain': '<Figure size 640x480 with 1 Axes>', 'image/png': 'AAAA', 'image/svg+xml': '<svg/>' } };
    expect(outputsOf(figure)).toEqual(['<Figure size 640x480 with 1 Axes>\n[image/png output, not shown]\n[image/svg+xml output, not shown]']);
  });

  it('leaves out html when there is plain text, and names it when there is none', () => {
    const table = { output_type: 'execute_result', execution_count: 2, metadata: {}, data: { 'text/html': ['<table>', '</table>'], 'text/plain': '   a  b\n0  1  2' } };
    const page = { output_type: 'display_data', metadata: {}, data: { 'text/html': '<b>bold</b>' } };
    const blank = { output_type: 'display_data', metadata: {}, data: { 'text/html': '<b>bold</b>', 'text/plain': '' } };
    expect(outputsOf(table, page, blank)).toEqual(['   a  b\n0  1  2', '[text/html output, not shown]', '[text/html output, not shown]']);
  });

  it('shows an error with its traceback, without colour codes', () => {
    const error = {
      output_type: 'error',
      ename: 'ZeroDivisionError',
      evalue: 'division by zero',
      traceback: [
        '\u001b[0;31m----------\u001b[0m',
        '\u001b[0;31mZeroDivisionError\u001b[0m    Traceback (most recent call last)',
        'Cell \u001b[0;32mIn[2], line 1\u001b[0m\n\u001b[0;32m----> 1\u001b[0m \u001b[38;5;241;43m1\u001b[39;49m\u001b[38;5;241;43m/\u001b[39;49m\u001b[38;5;241;43m0\u001b[39;49m',
        '\u001b[0;31mZeroDivisionError\u001b[0m: division by zero',
      ],
    };
    expect(outputsOf(error)).toEqual([
      'ZeroDivisionError: division by zero\n----------\nZeroDivisionError    Traceback (most recent call last)\nCell In[2], line 1\n----> 1 1/0\nZeroDivisionError: division by zero',
    ]);
  });

  it('shows an error that has only a name', () => {
    expect(outputsOf({ output_type: 'error', ename: 'KeyboardInterrupt', evalue: '', traceback: [] })).toEqual(['KeyboardInterrupt']);
  });

  it('removes colour codes from printed text too', () => {
    expect(outputsOf(stream('\u001b[32mok\u001b[0m\n'))).toEqual(['ok']);
  });

  it('keeps the outputs in order and leaves out the ones that show nothing', () => {
    const empty = { output_type: 'display_data', metadata: {}, data: {} };
    expect(outputsOf(stream('one\n'), stream(''), empty, 42, null, { output_type: 'stream' }, stream('two\n'))).toEqual(['one', 'two']);
  });

  it('does not report outputs for cells that are not code', () => {
    const cell = { ...markdown('m', 'text'), outputs: [stream('stray\n')], execution_count: 3 };
    expect(readNotebook(notebook([cell])).cells[0]).toEqual({ id: 'm', type: 'markdown', source: 'text', outputs: [], executionCount: null });
  });
});

describe('rendering for the model', () => {
  it('renders a small notebook exactly like this', () => {
    const text = renderNotebook(
      notebook([
        markdown('intro', ['# Title\n', 'Some text']),
        code('abc123', 'print("hi")', [stream('hi\n')], 3),
        code('empty1', []),
        { cell_type: 'raw', id: 'raw1', metadata: {}, source: 'as is' },
      ]),
    );
    expect(text).toBe(
      [
        'Jupyter notebook, language: python, 4 cells',
        '<cell id="intro" type="markdown">',
        '# Title',
        'Some text',
        '</cell>',
        '<cell id="abc123" type="code" execution_count="3">',
        'print("hi")',
        '</cell>',
        '<output>',
        'hi',
        '</output>',
        '<cell id="empty1" type="code">',
        '',
        '</cell>',
        '<cell id="raw1" type="raw">',
        'as is',
        '</cell>',
      ].join('\n'),
    );
  });

  it('puts all outputs of a cell into one block, each on its own lines', () => {
    const image = { output_type: 'display_data', metadata: {}, data: { 'image/png': 'AAAA' } };
    const text = renderNotebook(notebook([code('a', 'run()', [stream('step 1\n'), stream('warning', 'stderr'), image], 1)], 5, { language_info: { name: 'julia' } }));
    expect(text).toBe('Jupyter notebook, language: julia, 1 cell\n<cell id="a" type="code" execution_count="1">\nrun()\n</cell>\n<output>\nstep 1\nwarning\n[image/png output, not shown]\n</output>');
  });

  it('uses the position as id when the cells have none', () => {
    const text = renderNotebook(notebook([code(undefined, 'a = 1'), markdown(undefined, 'note')], 2));
    expect(text).toBe('Jupyter notebook, language: python, 2 cells\n<cell id="cell-1" type="code">\na = 1\n</cell>\n<cell id="cell-2" type="markdown">\nnote\n</cell>');
  });

  it('says that an empty notebook has no cells', () => {
    expect(renderNotebook(notebook([]))).toBe('Jupyter notebook, language: python, 0 cells\n(the notebook has no cells)');
  });

  it('cuts the output of a cell after 4000 characters and says so', () => {
    const text = renderNotebook(notebook([code('a', 'spam()', [stream('x'.repeat(5000))], 1)]));
    expect(text).toContain(`<output>\n${'x'.repeat(4000)}\n… [output cut: 1000 more characters not shown]\n</output>`);
    expect(text).not.toContain('x'.repeat(4001));
  });

  it('does not cut an output that just fits', () => {
    const text = renderNotebook(notebook([code('a', 'spam()', [stream('x'.repeat(4000))], 1)]));
    expect(text).toContain(`<output>\n${'x'.repeat(4000)}\n</output>`);
  });

  it('cuts at the length asked for, counted over all outputs of the cell', () => {
    const cells = [code('a', 'spam()', [stream('aaaaaa\n'), stream('bbbbbb\n')], 1), code('b', 'more()', [stream('cccc\n')], 2)];
    const text = renderNotebook(notebook(cells), { maxOutputChars: 10 });
    expect(text).toContain('<output>\naaaaaa\nbbb\n… [output cut: 3 more characters not shown]\n</output>');
    expect(text).toContain('<output>\ncccc\n</output>');
  });

  it('adds no empty line where the cut is right after a line break, and cuts all of it at 0', () => {
    const cells = [code('a', 'spam()', [stream('aaa\nbbb')], 1)];
    expect(renderNotebook(notebook(cells), { maxOutputChars: 4 })).toContain('<output>\naaa\n… [output cut: 3 more characters not shown]\n</output>');
    expect(renderNotebook(notebook(cells), { maxOutputChars: 0 })).toContain('<output>\n… [output cut: 7 more characters not shown]\n</output>');
  });

  it('does not cut a character in half', () => {
    const text = renderNotebook(notebook([code('a', 'smile()', [stream('😀😀')], 1)]), { maxOutputChars: 3 });
    expect(text).toContain('<output>\n😀\n… [output cut: 2 more characters not shown]\n</output>');
  });
});

describe('replacing a cell', () => {
  it('sets the new source as a list of lines', () => {
    const cells = cellsOf(editNotebook(notebook([markdown('a', 'old'), markdown('b', 'keep')]), { cellId: 'a', source: '# New\n\nText' }));
    expect(cells).toEqual([markdown('a', ['# New\n', '\n', 'Text']), markdown('b', 'keep')]);
  });

  it('replaces by default, and when the mode says so', () => {
    const text = notebook([markdown('a', 'old')]);
    expect(editNotebook(text, { cellId: 'a', mode: 'replace', source: 'new' })).toBe(editNotebook(text, { cellId: 'a', source: 'new' }));
  });

  it('clears the outputs and the execution count of a code cell', () => {
    const cells = cellsOf(editNotebook(notebook([code('a', 'print(1)', [stream('1\n')], 5), code('b', 'print(2)', [stream('2\n')], 6)]), { cellId: 'a', source: 'print(3)' }));
    expect(cells[0]).toEqual({ cell_type: 'code', execution_count: null, id: 'a', metadata: {}, outputs: [], source: ['print(3)'] });
    expect(cells[1]).toEqual(code('b', 'print(2)', [stream('2\n')], 6));
  });

  it('stores an empty source as an empty list', () => {
    expect(cellsOf(editNotebook(notebook([code('a', 'x')]), { cellId: 'a', source: '' }))[0]!.source).toEqual([]);
  });

  it('keeps the line break at the end of each line but the last', () => {
    const lines = (source: string) => cellsOf(editNotebook(notebook([code('a', 'x')]), { cellId: 'a', source }))[0]!.source;
    expect(lines('a\nb')).toEqual(['a\n', 'b']);
    expect(lines('a\nb\n')).toEqual(['a\n', 'b\n']);
    expect(lines('\n\nc')).toEqual(['\n', '\n', 'c']);
    expect(lines('a\r\nb')).toEqual(['a\n', 'b']);
  });

  it('turns a markdown cell into a code cell', () => {
    const cell = { ...markdown('a', 'text'), attachments: { 'plot.png': { 'image/png': 'AAAA' } }, metadata: { tags: ['keep'] } };
    const text = editNotebook(notebook([cell]), { cellId: 'a', cellType: 'code', source: 'x = 1' });
    expect(cellsOf(text)[0]).toEqual({ cell_type: 'code', execution_count: null, id: 'a', metadata: { tags: ['keep'] }, outputs: [], source: ['x = 1'] });
    expect(Object.keys(cellsOf(text)[0]!)).toEqual(['cell_type', 'execution_count', 'id', 'metadata', 'outputs', 'source']);
  });

  it('turns a code cell into a markdown cell', () => {
    const text = editNotebook(notebook([code('a', 'x = 1', [stream('1\n')], 4)]), { cellId: 'a', cellType: 'markdown', source: '# Notes' });
    expect(cellsOf(text)[0]).toEqual({ cell_type: 'markdown', id: 'a', metadata: {}, source: ['# Notes'] });
    expect(cellsOf(text)[0]).not.toHaveProperty('outputs');
    expect(cellsOf(text)[0]).not.toHaveProperty('execution_count');
  });

  it('keeps the kind when the given one is the one the cell has', () => {
    const cell = { ...markdown('a', 'text'), attachments: { 'plot.png': { 'image/png': 'AAAA' } } };
    expect(cellsOf(editNotebook(notebook([cell]), { cellId: 'a', cellType: 'markdown', source: 'new' }))[0]).toEqual({ ...cell, source: ['new'] });
    expect(cellsOf(editNotebook(notebook([code('c', 'x', [stream('x\n')], 1)]), { cellId: 'c', cellType: 'code', source: 'y' }))[0]).toEqual(code('c', ['y']));
  });

  it('adds new keys at the end of a cell whose keys are not in the order of Jupyter', () => {
    const cell = { source: 'text', cell_type: 'markdown', metadata: {} };
    const text = editNotebook(notebook([cell], 4), { cellId: 'cell-1', cellType: 'code', source: 'x' });
    expect(Object.keys(cellsOf(text)[0]!)).toEqual(['source', 'cell_type', 'metadata', 'execution_count', 'outputs']);
  });

  it('replaces the source of a raw cell and leaves its kind', () => {
    const raw = { cell_type: 'raw', id: 'r', metadata: { format: 'text/latex' }, source: 'old' };
    expect(cellsOf(editNotebook(notebook([raw]), { cellId: 'r', source: 'new' }))[0]).toEqual({ ...raw, source: ['new'] });
  });
});

describe('finding a cell', () => {
  it('finds cells without ids by their position', () => {
    const text = editNotebook(notebook([code(undefined, 'a'), code(undefined, 'b'), code(undefined, 'c')], 4), { cellId: 'cell-2', source: 'B' });
    expect(cellsOf(text).map((cell) => cell.source)).toEqual(['a', ['B'], 'c']);
    expect(cellsOf(text)[1]).not.toHaveProperty('id');
  });

  it('accepts a position also when the cells have ids', () => {
    const text = editNotebook(notebook([code('x1', 'a'), code('x2', 'b'), code('x3', 'c')]), { cellId: 'cell-3', source: 'C' });
    expect(cellsOf(text).map((cell) => cell.source)).toEqual(['a', 'b', ['C']]);
  });

  it('prefers a real id over a position', () => {
    const text = editNotebook(notebook([code('x1', 'a'), code('cell-1', 'b')]), { cellId: 'cell-1', source: 'B' });
    expect(cellsOf(text).map((cell) => cell.source)).toEqual(['a', ['B']]);
  });

  it('refuses an id that two cells share, and names their positions', () => {
    const text = notebook([code('dup', 'a'), code('other', 'b'), code('dup', 'c')]);
    expect(failure(() => editNotebook(text, { cellId: 'dup', source: 'x' }))).toBe('2 cells have the id "dup". Name the one you mean by its position: cell-1, cell-3.');
    expect(cellsOf(editNotebook(text, { cellId: 'cell-3', source: 'x' })).map((cell) => cell.source)).toEqual(['a', 'b', ['x']]);
  });
});

describe('inserting a cell', () => {
  it('puts the cell at the top when no cell is named', () => {
    const text = editNotebook(notebook([code('a', 'x'), code('b', 'y')]), { mode: 'insert', cellType: 'markdown', source: '# First' });
    const cells = cellsOf(text);
    expect(cells.map((cell) => cell.source)).toEqual([['# First'], 'x', 'y']);
    expect(cells[0]).toEqual({ cell_type: 'markdown', id: cells[0]!.id, metadata: {}, source: ['# First'] });
    expect(Object.keys(cells[0]!)).toEqual(['cell_type', 'id', 'metadata', 'source']);
  });

  it('puts the cell after the named one', () => {
    const text = notebook([code('a', 'x'), code('b', 'y')]);
    expect(cellsOf(editNotebook(text, { mode: 'insert', cellId: 'a', cellType: 'code', source: 'new' })).map((cell) => cell.source)).toEqual(['x', ['new'], 'y']);
    expect(cellsOf(editNotebook(text, { mode: 'insert', cellId: 'b', cellType: 'code', source: 'new' })).map((cell) => cell.source)).toEqual(['x', 'y', ['new']]);
    expect(cellsOf(editNotebook(text, { mode: 'insert', cellId: '', cellType: 'code', source: 'new' })).map((cell) => cell.source)).toEqual([['new'], 'x', 'y']);
  });

  it('gives a new code cell empty outputs, no execution count and a fresh id', () => {
    const cell = cellsOf(editNotebook(notebook([code('a', 'x')]), { mode: 'insert', cellId: 'a', cellType: 'code', source: 'y = 2\nz = 3' }))[1]!;
    expect(cell).toEqual({ cell_type: 'code', execution_count: null, id: cell.id, metadata: {}, outputs: [], source: ['y = 2\n', 'z = 3'] });
    expect(Object.keys(cell)).toEqual(['cell_type', 'execution_count', 'id', 'metadata', 'outputs', 'source']);
    expect(cell.id).toMatch(/^[0-9a-f]{8,}$/);
  });

  it('writes no id into a notebook of a format before 4.5', () => {
    const text = editNotebook(notebook([code(undefined, 'x')], 4), { mode: 'insert', cellId: 'cell-1', cellType: 'code', source: 'y' });
    expect(cellsOf(text)[1]).toEqual({ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: ['y'] });
    const top = editNotebook(JSON.stringify({ cells: [], metadata: {}, nbformat: 4 }), { mode: 'insert', cellType: 'markdown', source: 'note' });
    expect(cellsOf(top)).toEqual([{ cell_type: 'markdown', metadata: {}, source: ['note'] }]);
  });

  it('inserts the first cell into an empty notebook', () => {
    const cells = cellsOf(editNotebook(notebook([]), { mode: 'insert', cellType: 'code', source: 'x = 1' }));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.id).toMatch(/^[0-9a-f]{8,}$/);
  });

  it('draws another id when the first one is taken', () => {
    forcedIds.push('aaaaaaaa', 'bbbbbbbb', 'cccccccc');
    try {
      const text = editNotebook(notebook([code('aaaaaaaa', 'x'), code('bbbbbbbb', 'y')]), { mode: 'insert', cellType: 'code', source: 'z' });
      expect(cellsOf(text).map((cell) => cell.id)).toEqual(['cccccccc', 'aaaaaaaa', 'bbbbbbbb']);
    } finally {
      forcedIds.length = 0;
    }
  });

  it('gives every inserted cell an id of its own', () => {
    let text = notebook([]);
    for (let i = 0; i < 50; i++) text = editNotebook(text, { mode: 'insert', cellType: i % 2 ? 'code' : 'markdown', source: `cell ${i}` });
    const ids = cellsOf(text).map((cell) => cell.id as string);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8,}$/);
  });
});

describe('deleting a cell', () => {
  it('removes the named cell and nothing else', () => {
    const text = editNotebook(notebook([code('a', 'x'), markdown('b', 'y'), code('c', 'z', [stream('z\n')], 2)]), { mode: 'delete', cellId: 'b' });
    expect(cellsOf(text)).toEqual([code('a', 'x'), code('c', 'z', [stream('z\n')], 2)]);
  });

  it('removes a cell named by its position', () => {
    const text = editNotebook(notebook([code(undefined, 'x'), code(undefined, 'y')], 3), { mode: 'delete', cellId: 'cell-1' });
    expect(cellsOf(text)).toEqual([code(undefined, 'y')]);
  });

  it('can remove the last cell', () => {
    expect(cellsOf(editNotebook(notebook([code('a', 'x')]), { mode: 'delete', cellId: 'a' }))).toEqual([]);
  });
});

describe('what an edit leaves alone', () => {
  const original = {
    cells: [
      { cell_type: 'markdown', id: 'intro', metadata: { tags: ['title'], custom: { nested: [1, 2.5, { deep: true }] } }, source: ['# Analysis\n', '\n', 'Umlauts äöü, a quote " and a tab\there'] },
      {
        cell_type: 'code',
        execution_count: 12,
        id: 'load',
        metadata: { collapsed: false, scrolled: true },
        outputs: [
          { name: 'stdout', output_type: 'stream', text: ['loaded 3 rows\n'] },
          { data: { 'image/png': 'iVBORw0KGgo=', 'text/plain': ['<Figure size 640x480 with 1 Axes>'] }, metadata: { needs_background: 'light' }, output_type: 'display_data' },
        ],
        source: ['df = load()\n', 'df.plot()'],
        vendor_extension: { anything: null },
      },
      { cell_type: 'code', execution_count: null, id: 'tail', metadata: {}, outputs: [], source: 'kept as one string' },
    ],
    metadata: {
      kernelspec: { display_name: 'Python 3 (ipykernel)', language: 'python', name: 'python3' },
      language_info: { codemirror_mode: { name: 'ipython', version: 3 }, file_extension: '.py', name: 'python', version: '3.12.4' },
      widgets: { state: {}, version_major: 2 },
    },
    nbformat: 4,
    nbformat_minor: 5,
    unknown_top_level: { kept: [true, false, null] },
  };
  const text = saved(original);

  it('returns the same bytes when a cell gets the source it already has', () => {
    expect(editNotebook(text, { cellId: 'intro', source: '# Analysis\n\nUmlauts äöü, a quote " and a tab\there' })).toBe(text);
  });

  it('changes nothing but the deleted cell', () => {
    expect(editNotebook(text, { mode: 'delete', cellId: 'load' })).toBe(saved({ ...original, cells: [original.cells[0], original.cells[2]] }));
  });

  it('changes nothing but the replaced cell', () => {
    const changed = { ...original.cells[1], execution_count: null, outputs: [], source: ['df = load()'] };
    expect(editNotebook(text, { cellId: 'load', source: 'df = load()' })).toBe(saved({ ...original, cells: [original.cells[0], changed, original.cells[2]] }));
  });

  it('changes nothing but the inserted cell', () => {
    const result = editNotebook(text, { mode: 'insert', cellId: 'load', cellType: 'markdown', source: 'Done.' });
    const added = cellsOf(result)[2]!;
    expect(result).toBe(saved({ ...original, cells: [original.cells[0], original.cells[1], added, original.cells[2]] }));
  });

  it('keeps the order of the keys of a notebook that is not sorted like Jupyter does it', () => {
    const unsorted = { nbformat_minor: 5, nbformat: 4, zeta: 1, metadata: { b: 1, a: 2 }, cells: [{ source: 'x', metadata: {}, id: 'a', cell_type: 'markdown' }] };
    const result = editNotebook(JSON.stringify(unsorted), { cellId: 'a', source: 'y' });
    expect(result).toBe(saved({ ...unsorted, cells: [{ ...unsorted.cells[0], source: ['y'] }] }));
  });
});

describe('how the result is written', () => {
  it('writes like Jupyter: one space of indentation, a line break at the end, the source as lines', () => {
    const text = editNotebook(JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 4 }), { mode: 'insert', cellType: 'code', source: 'a = 1\nb = "ä"' });
    expect(text).toBe(
      [
        '{',
        ' "cells": [',
        '  {',
        '   "cell_type": "code",',
        '   "execution_count": null,',
        '   "metadata": {},',
        '   "outputs": [],',
        '   "source": [',
        '    "a = 1\\n",',
        '    "b = \\"ä\\""',
        '   ]',
        '  }',
        ' ],',
        ' "metadata": {},',
        ' "nbformat": 4,',
        ' "nbformat_minor": 4',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('writes a notebook that was on one line in the same way', () => {
    const cells = [markdown('a', 'one'), code('b', 'two')];
    const text = editNotebook(notebook(cells), { cellId: 'a', source: 'three' });
    expect(text).toBe(saved({ cells: [markdown('a', ['three']), code('b', 'two')], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('returns a notebook that can be read again', () => {
    const text = editNotebook(notebook([code('a', 'x', [stream('x\n')], 1)]), { mode: 'insert', cellId: 'a', cellType: 'markdown', source: 'line 1\nline 2' });
    const { cells } = readNotebook(text);
    expect(cells.map((cell) => [cell.type, cell.source])).toEqual([['code', 'x'], ['markdown', 'line 1\nline 2']]);
    expect(renderNotebook(text)).toContain(`<cell id="${cells[1]!.id}" type="markdown">\nline 1\nline 2\n</cell>`);
  });
});

describe('what cannot be done', () => {
  const two = notebook([code('a', 'x'), markdown('b', 'y')]);

  it('refuses text that is not JSON', () => {
    for (const run of [() => readNotebook('{ "cells": ['), () => renderNotebook('not json'), () => editNotebook('', { cellId: 'a', source: 'x' })]) {
      expect(failure(run)).toMatch(/^The notebook is not valid JSON: .+/);
    }
  });

  it('refuses JSON that is not a notebook', () => {
    const message = 'Not a Jupyter notebook: the JSON is not an object with "nbformat": 4 and a list of "cells".';
    for (const text of ['[]', 'null', '"text"', '42', '{}', '{"cells": []}', '{"nbformat": 4}', '{"nbformat": 4, "cells": {}}', '{"nbformat": "4", "cells": []}']) {
      expect(failure(() => readNotebook(text))).toBe(message);
      expect(failure(() => renderNotebook(text))).toBe(message);
      expect(failure(() => editNotebook(text, { mode: 'insert', cellType: 'code', source: 'x' }))).toBe(message);
    }
  });

  it('refuses a notebook of another format', () => {
    const old = JSON.stringify({ nbformat: 3, nbformat_minor: 0, metadata: {}, worksheets: [{ cells: [] }] });
    expect(failure(() => readNotebook(old))).toBe('Notebook format 3 is not supported, only format 4.');
    expect(failure(() => editNotebook(old, { cellId: 'cell-1', source: 'x' }))).toBe('Notebook format 3 is not supported, only format 4.');
  });

  it('refuses a notebook with a cell that is not an object', () => {
    expect(failure(() => readNotebook(notebook([code('a', 'x'), null])))).toBe('Not a Jupyter notebook: cell 2 is not an object.');
    expect(failure(() => editNotebook(notebook(['text']), { cellId: 'cell-1', source: 'x' }))).toBe('Not a Jupyter notebook: cell 1 is not an object.');
  });

  it('names the cells that exist when the id is unknown', () => {
    expect(failure(() => editNotebook(two, { cellId: 'zzz', source: 'x' }))).toBe('No cell has the id "zzz". The cells are: a, b.');
    expect(failure(() => editNotebook(two, { mode: 'delete', cellId: 'cell-3' }))).toBe('No cell has the id "cell-3". The cells are: a, b.');
    expect(failure(() => editNotebook(two, { mode: 'insert', cellId: 'cell-0', cellType: 'code', source: 'x' }))).toBe('No cell has the id "cell-0". The cells are: a, b.');
    const numbered = notebook([code(undefined, 'x'), code(undefined, 'y')], 4);
    expect(failure(() => editNotebook(numbered, { cellId: 'a', source: 'x' }))).toBe('No cell has the id "a". The cells are: cell-1, cell-2.');
    expect(failure(() => editNotebook(notebook([]), { cellId: 'a', source: 'x' }))).toBe('No cell has the id "a". The notebook has no cells.');
  });

  it('names at most 20 cells', () => {
    const many = notebook(Array.from({ length: 25 }, (_, i) => code(`id${i + 1}`, 'x')));
    const first20 = Array.from({ length: 20 }, (_, i) => `id${i + 1}`).join(', ');
    expect(failure(() => editNotebook(many, { cellId: 'nope', source: 'x' }))).toBe(`No cell has the id "nope". The cells are: ${first20}, … (5 more).`);
    const twenty = notebook(Array.from({ length: 20 }, (_, i) => code(`id${i + 1}`, 'x')));
    expect(failure(() => editNotebook(twenty, { cellId: 'nope', source: 'x' }))).toBe(`No cell has the id "nope". The cells are: ${first20}.`);
  });

  it('refuses an insert without the kind of the cell', () => {
    expect(failure(() => editNotebook(two, { mode: 'insert', cellId: 'a', source: 'x' }))).toBe('insert needs cellType: "code" or "markdown".');
  });

  it('refuses a replace or an insert without source', () => {
    expect(failure(() => editNotebook(two, { cellId: 'a' }))).toBe('replace needs source, the new content of the cell.');
    expect(failure(() => editNotebook(two, { mode: 'replace', cellId: 'a', cellType: 'markdown' }))).toBe('replace needs source, the new content of the cell.');
    expect(failure(() => editNotebook(two, { mode: 'insert', cellType: 'code' }))).toBe('insert needs source, the content of the new cell.');
  });

  it('refuses a replace that names no cell', () => {
    expect(failure(() => editNotebook(two, { source: 'x' }))).toBe('replace needs cellId, the id of the cell to change. The cells are: a, b.');
  });

  it('refuses a delete with nothing to delete', () => {
    expect(failure(() => editNotebook(two, { mode: 'delete' }))).toBe('delete needs cellId, the id of the cell to remove. The cells are: a, b.');
    expect(failure(() => editNotebook(notebook([]), { mode: 'delete', cellId: 'a' }))).toBe('The notebook has no cells, so there is nothing to delete.');
    expect(failure(() => editNotebook(notebook([]), { mode: 'delete' }))).toBe('The notebook has no cells, so there is nothing to delete.');
  });

  it('refuses a mode or a kind of cell that it does not know', () => {
    expect(failure(() => editNotebook(two, { mode: 'append' as never, cellId: 'a', source: 'x' }))).toBe('Unknown mode "append": use "replace", "insert" or "delete".');
    expect(failure(() => editNotebook(two, { cellId: 'a', cellType: 'raw' as never, source: 'x' }))).toBe('Unknown cellType "raw": use "code" or "markdown".');
  });

  it('throws nothing but a NotebookError, whatever it is given', () => {
    const odd = notebook([{ cell_type: 'code', source: 7, outputs: [null, 3, 'text', { output_type: 'error', traceback: 'flat' }, { output_type: 'display_data', data: [] }, { output_type: 'stream', text: { a: 1 } }] }, { outputs: 'none' }, {}]);
    expect(readNotebook(odd).cells.map((cell) => [cell.id, cell.type, cell.source, cell.outputs])).toEqual([
      ['cell-1', 'code', '', ['flat']],
      ['cell-2', 'raw', '', []],
      ['cell-3', 'raw', '', []],
    ]);
    expect(renderNotebook(odd, { maxOutputChars: Number.NaN })).toContain('<cell id="cell-3" type="raw">');
    expect(cellsOf(editNotebook(odd, { cellId: 'cell-3', source: 'x' }))[2]).toEqual({ source: ['x'] });
    for (const run of [
      () => readNotebook(undefined as never),
      () => renderNotebook(42 as never),
      () => renderNotebook(two, null as never),
      () => editNotebook(two, null as never),
      () => editNotebook(two, { cellId: 7 as never, source: 'x' }),
      () => editNotebook(two, { cellId: 'a', source: 7 as never }),
      () => editNotebook({} as never, { cellId: 'a', source: 'x' }),
    ]) {
      try {
        run();
      } catch (err) {
        expect(err).toBeInstanceOf(NotebookError);
      }
    }
  });
});
