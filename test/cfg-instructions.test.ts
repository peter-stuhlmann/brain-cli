import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { instructionsFor, loadInstructions, matchesPaths, type InstructionOptions, type Instructions } from '../src/instructions.js';
import { failReading, healAll } from './support/cfg-faulty-fs.js';
import { useScratch } from './support/cfg-files.js';

vi.mock('node:fs', async (original) => (await import('./support/cfg-faulty-fs.js')).withFaults(await original()));

const scratch = useScratch('brain-cfg-instructions-');

afterEach(() => healAll());

/** A repository below the test folder, with the user's folder next to it. */
function project(): { root: string; options: (more?: Partial<InstructionOptions>) => InstructionOptions } {
  const root = scratch.folder('project');
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return { root, options: (more = {}) => ({ userDir: scratch.folder('home', '.brain'), ...more }) };
}

describe('the rules of the system for paths', () => {
  it('on Windows makes no difference between upper and lower case', () => {
    expect(matchesPaths(['SRC/*.TS'], 'src/a.ts', scratch.root, 'win32')).toBe(true);
    expect(matchesPaths(['SRC/*.TS'], 'src/a.ts', scratch.root, 'linux')).toBe(false);
    expect(matchesPaths(['src/*.ts'], 'src/a.ts', scratch.root, 'linux')).toBe(true);
  });

  it('finds the files the same way on every system', () => {
    const { root, options } = project();
    scratch.write('project/AGENTS.md', 'Main with @notes.md');
    scratch.write('project/notes.md', 'notes');
    scratch.write('project/.brain/rules/src.md', '---\npaths: src/**\n---\nFor src.');
    for (const platform of ['linux', 'win32'] as const) {
      const found = loadInstructions(root, options({ platform }));
      expect(found.always.map((item) => item.content)).toEqual(['Main with notes']);
      expect(instructionsFor('src/a.ts', root, found, new Set(), options({ platform })).map((item) => item.content)).toEqual(['For src.']);
    }
  });

  it('on Windows asks before an import from another computer, written with backslashes or slashes', () => {
    // The project by where it really is: on macOS the temp folder lies behind a link, and a path that
    // Windows would send to another computer is judged as it is written, never looked up.
    const { root: written, options } = project();
    const root = realpathSync.native(written);
    scratch.write('project/AGENTS.md', 'See @\\\\server\\share\\notes.md and @//server/share/more.md please.');
    const main = join(root, 'AGENTS.md');
    const windows = loadInstructions(root, options({ platform: 'win32' }));
    const reason = 'on another computer and not allowed';
    // Paths are read the way this machine reads them: only on Windows is a backslash a separator, so
    // elsewhere `\\server\share\notes.md` is the name of a file in the project, which is not there.
    const backslashes = process.platform === 'win32' ? [{ file: resolve(root, '\\\\server\\share\\notes.md'), importedBy: main, reason }] : [];
    expect(windows.skipped).toEqual([...backslashes, { file: resolve(root, '//server/share/more.md'), importedBy: main, reason }]);
    expect(windows.always[0]?.content).toBe('See @\\\\server\\share\\notes.md and @//server/share/more.md please.');
  });
});

describe('imports that name no file', () => {
  it('stay as they are when they name a device', () => {
    const { root, options } = project();
    const device = process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null';
    scratch.write('project/AGENTS.md', `Device @${device}`);
    const found = loadInstructions(root, options({ allowImport: () => true }));
    expect(found.always[0]?.content).toBe(`Device @${device}`);
    expect(found.always[0]?.imports).toEqual([]);
  });
});

describe('files that cannot be read', () => {
  it('are left out, and an import that cannot be read is noted with the reason', () => {
    const { root, options } = project();
    const notes = scratch.write('project/notes.md', 'Notes.');
    const main = scratch.write('project/AGENTS.md', 'Main with @notes.md');
    failReading(notes);
    const found = loadInstructions(root, options());
    expect(found.always[0]?.content).toBe('Main with @notes.md');
    expect(found.skipped).toEqual([{ file: notes, importedBy: main, reason: `cannot be read: EBUSY: resource busy or locked, open '${notes}'` }]);
    failReading(main);
    expect(loadInstructions(root, options()).always).toEqual([]);
  });
});

describe('instructionsFor', () => {
  it('gives nothing for an empty instruction file in a folder below', () => {
    const { root, options } = project();
    scratch.write('project/sub/AGENTS.md', '  \n');
    scratch.write('project/sub/CLAUDE.local.md', 'Local below.');
    const found = instructionsFor(join(root, 'sub', 'a.ts'), root, loadInstructions(root, options()), new Set(), options());
    expect(found.map((item) => [item.scope, item.content])).toEqual([['nested', 'Local below.']]);
  });

  it('gives a rule without patterns never, and takes the patterns of a rule from elsewhere from the working folder', () => {
    const { root, options } = project();
    const elsewhere = scratch.write('rules-elsewhere/r.md', 'x');
    const instructions: Instructions = {
      always: [],
      conditional: [
        { file: scratch.write('rules-elsewhere/none.md', 'x'), scope: 'rule', content: 'No patterns.', imports: [] },
        { file: elsewhere, scope: 'rule', content: 'From elsewhere.', paths: ['lib/*.ts'], imports: [] },
      ],
      skipped: [],
    };
    const loaded = new Set<string>();
    expect(instructionsFor('lib/a.ts', root, instructions, loaded, options()).map((item) => item.content)).toEqual(['From elsewhere.']);
    expect([...loaded]).toEqual([elsewhere]);
  });
});

describe('the head of a rule', () => {
  it('may be empty, and a list item may be empty', () => {
    const { root, options } = project();
    scratch.write('project/.brain/rules/empty-head.md', '---\n---\nAlways.');
    scratch.write('project/.brain/rules/items.md', '---\npaths:\n  -\n  - "src/**"\n---\nFor src.');
    const found = loadInstructions(root, options());
    expect(found.always.map((item) => item.content)).toEqual(['Always.']);
    expect(found.conditional.map((item) => item.paths)).toEqual([['src/**']]);
  });
});

describe('cutting long files', () => {
  it('does not cut through a character that takes two places', () => {
    const { root, options } = project();
    scratch.write('project/AGENTS.md', `abc\u{1F600}def`);
    expect(loadInstructions(root, options({ maxChars: 4 })).always[0]?.content).toBe('abc\n… [cut off: this file is longer than 4 characters]');
    expect(loadInstructions(root, options({ maxChars: 5 })).always[0]?.content).toBe('abc\u{1F600}\n… [cut off: this file is longer than 5 characters]');
  });
});

describe('HTML comments', () => {
  it('stay inside a sentence, also when another one opens before the first is closed', () => {
    const { root, options } = project();
    scratch.write('project/AGENTS.md', 'Text <!-- a <!-- b --> more');
    expect(loadInstructions(root, options()).always[0]?.content).toBe('Text <!-- a <!-- b --> more');
  });
});

describe('globs', () => {
  it('read three or four stars as two', () => {
    expect(matchesPaths(['src/***'], 'src/a/b.ts', scratch.root)).toBe(true);
    expect(matchesPaths(['src/****.ts'], 'src/a/b.ts', scratch.root)).toBe(true);
  });

  it('let "**" in a name match nothing at the end of the path', () => {
    expect(matchesPaths(['src/**x'], 'src/ax', scratch.root)).toBe(true);
    expect(matchesPaths(['src/**x'], 'src/a', scratch.root)).toBe(false);
  });
});
