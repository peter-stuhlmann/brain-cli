import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instructionsFor, loadInstructions, matchesPaths, type InstructionFile, type InstructionOptions } from '../src/instructions.js';

/**
 * Every test gets a folder of its own with real files in it: `project` (a repository where a
 * test makes it one), `home/.brain` for the user, `managed` for the administrator.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-instructions-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const at = (...parts: string[]) => join(dir, ...parts);
const options = (more: Partial<InstructionOptions> = {}): InstructionOptions => ({ userDir: at('home', '.brain'), ...more });

/** Writes a file below the test folder, with the folders it needs, and gives its full path. */
function write(path: string, content: string | Buffer): string {
  const file = at(path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

/** Makes a folder the root of a repository. */
function repository(path = 'project'): string {
  mkdirSync(at(path, '.git'), { recursive: true });
  writeFileSync(at(path, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return at(path);
}

/** True when a folder or one above it is a repository: "outside a repository" cannot be tested below it. */
function insideRepository(folder: string): boolean {
  return existsSync(join(folder, '.git')) || (dirname(folder) !== folder && insideRepository(dirname(folder)));
}

/** Scope, path below the test folder and content of each file: what was found, and in which order. */
const brief = (files: InstructionFile[]) => files.map((item) => [item.scope, relative(dir, item.file).replace(/\\/g, '/'), item.content]);

/** What the model is given for a project whose AGENTS.md holds `text`. */
function projectContent(text: string, more: Partial<InstructionOptions> = {}): string {
  repository();
  write('project/AGENTS.md', text);
  return loadInstructions(at('project'), options(more)).always[0]!.content;
}

/** An import of a file by its full path, with the spaces in it escaped. */
const importOf = (file: string) => `@${file.replace(/ /g, '\\ ')}`;

describe('where instructions are looked for', () => {
  it('gives every place, in the order the model should read them', () => {
    write('managed/AGENTS.md', 'managed');
    write('home/.brain/AGENTS.md', 'user');
    write('home/.brain/rules/b.md', 'user rule b');
    write('home/.brain/rules/a/deep.md', 'user rule a/deep');
    write('home/.brain/rules/notes.txt', 'not a rule');
    repository();
    write('project/AGENTS.md', 'root');
    write('project/AGENTS.local.md', 'root local');
    write('project/pkg/AGENTS.md', 'pkg');
    write('project/pkg/app/AGENTS.md', 'app');
    write('project/pkg/app/AGENTS.local.md', 'app local');
    write('project/.brain/rules/style.md', 'root rule');
    write('project/pkg/app/.brain/rules/tests.md', 'app rule');
    write('project/pkg/app/src/AGENTS.md', 'below the working folder');

    const found = loadInstructions(at('project', 'pkg', 'app'), options({ managedDir: at('managed') }));

    expect(brief(found.always)).toEqual([
      ['managed', 'managed/AGENTS.md', 'managed'],
      ['user', 'home/.brain/AGENTS.md', 'user'],
      ['rule', 'home/.brain/rules/a/deep.md', 'user rule a/deep'],
      ['rule', 'home/.brain/rules/b.md', 'user rule b'],
      ['project', 'project/AGENTS.md', 'root'],
      ['local', 'project/AGENTS.local.md', 'root local'],
      ['project', 'project/pkg/AGENTS.md', 'pkg'],
      ['project', 'project/pkg/app/AGENTS.md', 'app'],
      ['local', 'project/pkg/app/AGENTS.local.md', 'app local'],
      ['rule', 'project/.brain/rules/style.md', 'root rule'],
      ['rule', 'project/pkg/app/.brain/rules/tests.md', 'app rule'],
    ]);
    expect(found.conditional).toEqual([]);
    expect(found.skipped).toEqual([]);
  });

  it('takes the root of the repository as Git does: an empty .git (as the sandbox makes) is none, a .git file is one', () => {
    repository();
    write('project/AGENTS.md', 'root');
    mkdirSync(at('project', 'sub', '.git'), { recursive: true });
    expect(brief(loadInstructions(at('project', 'sub'), options()).always)).toEqual([['project', 'project/AGENTS.md', 'root']]);
    write('project/sub/tree/.git', 'gitdir: ../../.git/worktrees/tree');
    expect(loadInstructions(at('project', 'sub', 'tree'), options()).always).toEqual([]);
  });

  it('finds nothing where there is nothing', () => {
    repository();
    expect(loadInstructions(at('project'), options({ managedDir: at('managed') }))).toEqual({ always: [], conditional: [], skipped: [] });
  });

  it('reads the file of the administrator only when told where it is', () => {
    write('managed/AGENTS.md', 'managed');
    repository();
    expect(loadInstructions(at('project'), options()).always).toEqual([]);
    expect(brief(loadInstructions(at('project'), options({ managedDir: at('managed') })).always)).toEqual([['managed', 'managed/AGENTS.md', 'managed']]);
  });

  it('reads the file and the rules of the user', () => {
    write('home/.brain/AGENTS.md', 'user');
    write('home/.brain/rules/rule.md', 'user rule');
    repository();
    expect(brief(loadInstructions(at('project'), options()).always)).toEqual([
      ['user', 'home/.brain/AGENTS.md', 'user'],
      ['rule', 'home/.brain/rules/rule.md', 'user rule'],
    ]);
  });

  it('reads the local file of a folder after its main file', () => {
    repository();
    write('project/AGENTS.local.md', 'root local');
    write('project/AGENTS.md', 'root');
    write('project/sub/AGENTS.local.md', 'sub local, without a main file');
    expect(brief(loadInstructions(at('project', 'sub'), options()).always)).toEqual([
      ['project', 'project/AGENTS.md', 'root'],
      ['local', 'project/AGENTS.local.md', 'root local'],
      ['local', 'project/sub/AGENTS.local.md', 'sub local, without a main file'],
    ]);
  });

  it('gives a file its full path, the files it imported, and no paths unless it is a rule with some', () => {
    repository();
    const file = write('project/AGENTS.md', '\n\nroot\n\n');
    expect(loadInstructions(at('project'), options()).always).toEqual([{ file, scope: 'project', content: 'root', imports: [] }]);
  });
});

describe('CLAUDE.md as a stand-in', () => {
  it('is read where there is no AGENTS.md', () => {
    write('managed/CLAUDE.md', 'managed');
    repository();
    write('project/CLAUDE.md', 'root');
    write('project/CLAUDE.local.md', 'root local');
    write('project/sub/.claude/CLAUDE.md', 'sub');
    expect(brief(loadInstructions(at('project', 'sub'), options({ managedDir: at('managed') })).always)).toEqual([
      ['managed', 'managed/CLAUDE.md', 'managed'],
      ['project', 'project/CLAUDE.md', 'root'],
      ['local', 'project/CLAUDE.local.md', 'root local'],
      ['project', 'project/sub/.claude/CLAUDE.md', 'sub'],
    ]);
  });

  it('is not read next to an AGENTS.md', () => {
    write('managed/AGENTS.md', 'managed agents');
    write('managed/CLAUDE.md', 'managed claude');
    repository();
    write('project/AGENTS.md', 'agents');
    write('project/CLAUDE.md', 'claude');
    write('project/.claude/CLAUDE.md', 'claude in its folder');
    write('project/AGENTS.local.md', 'local agents');
    write('project/CLAUDE.local.md', 'local claude');
    expect(brief(loadInstructions(at('project'), options({ managedDir: at('managed') })).always)).toEqual([
      ['managed', 'managed/AGENTS.md', 'managed agents'],
      ['project', 'project/AGENTS.md', 'agents'],
      ['local', 'project/AGENTS.local.md', 'local agents'],
    ]);
  });

  it('is decided for every folder on its own', () => {
    repository();
    write('project/AGENTS.md', 'root agents');
    write('project/sub/CLAUDE.md', 'sub claude');
    expect(brief(loadInstructions(at('project', 'sub'), options()).always)).toEqual([
      ['project', 'project/AGENTS.md', 'root agents'],
      ['project', 'project/sub/CLAUDE.md', 'sub claude'],
    ]);
  });

  it('comes after both places of AGENTS.md in a project folder', () => {
    repository();
    // From the last name tried to the first: each new file takes over.
    for (const name of ['.claude/CLAUDE.md', 'CLAUDE.md', '.brain/AGENTS.md', 'AGENTS.md']) {
      write(`project/${name}`, name);
      expect(brief(loadInstructions(at('project'), options()).always)).toEqual([['project', `project/${name}`, name]]);
    }
  });

  it('is not looked for in the folder of the user', () => {
    write('home/.brain/CLAUDE.md', 'user claude');
    repository();
    expect(loadInstructions(at('project'), options()).always).toEqual([]);
  });
});

describe('the project root', () => {
  it('is the nearest folder above that holds a .git folder', () => {
    repository('outer');
    write('outer/AGENTS.md', 'outer');
    repository('outer/project');
    write('outer/project/AGENTS.md', 'root');
    write('outer/project/a/AGENTS.md', 'a');
    write('outer/project/a/b/AGENTS.md', 'b');
    expect(brief(loadInstructions(at('outer', 'project', 'a', 'b'), options()).always)).toEqual([
      ['project', 'outer/project/AGENTS.md', 'root'],
      ['project', 'outer/project/a/AGENTS.md', 'a'],
      ['project', 'outer/project/a/b/AGENTS.md', 'b'],
    ]);
  });

  it('is also marked by a .git file, as in a worktree', () => {
    write('project/.git', 'gitdir: somewhere else');
    write('project/AGENTS.md', 'root');
    write('project/sub/AGENTS.md', 'sub');
    expect(brief(loadInstructions(at('project', 'sub'), options()).always)).toEqual([
      ['project', 'project/AGENTS.md', 'root'],
      ['project', 'project/sub/AGENTS.md', 'sub'],
    ]);
  });

  it.skipIf(insideRepository(tmpdir()))('is the working folder alone where there is no repository', () => {
    write('plain/AGENTS.md', 'above');
    write('plain/.brain/rules/rule.md', 'rule above');
    write('plain/sub/AGENTS.md', 'here');
    write('plain/sub/AGENTS.local.md', 'here local');
    write('plain/sub/.brain/rules/rule.md', 'rule here');
    expect(brief(loadInstructions(at('plain', 'sub'), options()).always)).toEqual([
      ['project', 'plain/sub/AGENTS.md', 'here'],
      ['local', 'plain/sub/AGENTS.local.md', 'here local'],
      ['rule', 'plain/sub/.brain/rules/rule.md', 'rule here'],
    ]);
  });
});

describe('rules', () => {
  it('apply from the start without paths, and to certain files with them', () => {
    repository();
    write('project/.brain/rules/always.md', 'Always.');
    write('project/.brain/rules/described.md', '---\ndescription: a head without paths\n---\nDescribed.');
    const conditional = write('project/.brain/rules/typescript.md', '---\npaths: src/**/*.ts\n---\n\nFor TypeScript.\n');

    const found = loadInstructions(at('project'), options());

    expect(brief(found.always)).toEqual([
      ['rule', 'project/.brain/rules/always.md', 'Always.'],
      ['rule', 'project/.brain/rules/described.md', 'Described.'],
    ]);
    expect(found.conditional).toEqual([{ file: conditional, scope: 'rule', content: 'For TypeScript.', paths: ['src/**/*.ts'], imports: [] }]);
  });

  const notations: Array<[name: string, head: string, paths: string[]]> = [
    ['a text with commas', 'paths: src/**/*.ts, lib/**', ['src/**/*.ts', 'lib/**']],
    ['a quoted text with commas', 'paths: "*.ts, *.tsx"', ['*.ts', '*.tsx']],
    ['a list in brackets', 'paths: [src/**, "docs/*.md", \'*.txt\']', ['src/**', 'docs/*.md', '*.txt']],
    ['a list of lines', 'paths:\n  - "src/**/*.{ts,tsx}"\n  # a note\n  - lib/**\n\n  - \'*.md\' # another', ['src/**/*.{ts,tsx}', 'lib/**', '*.md']],
    ['patterns with commas of their own', 'paths: src/*.{ts,tsx}, {a,b}/**', ['src/*.{ts,tsx}', '{a,b}/**']],
    ['one field among others', 'description: x\npaths:\n- a/**\n- b/**\nalwaysApply: false', ['a/**', 'b/**']],
  ];

  it.each(notations)('read paths written as %s', (_name, head, paths) => {
    repository();
    write('project/.brain/rules/rule.md', `---\n${head}\n---\nBody`);
    const found = loadInstructions(at('project'), options());
    expect(found.conditional.map((rule) => [rule.paths, rule.content])).toEqual([[paths, 'Body']]);
    expect(found.always).toEqual([]);
  });

  it('apply from the start when their paths are empty', () => {
    repository();
    write('project/.brain/rules/a.md', '---\npaths:\n---\nA');
    write('project/.brain/rules/b.md', '---\npaths: []\n---\nB');
    const found = loadInstructions(at('project'), options());
    expect(found.always.map((rule) => rule.content)).toEqual(['A', 'B']);
    expect(found.always[0]).not.toHaveProperty('paths');
    expect(found.conditional).toEqual([]);
  });

  it('are read with Windows line ends and a byte order mark too', () => {
    repository();
    write('project/.brain/rules/rule.md', `${String.fromCharCode(0xfeff)}---\r\npaths:\r\n  - a/**\r\n---\r\nLine one\r\nLine two\r\n`);
    expect(loadInstructions(at('project'), options()).conditional.map((rule) => [rule.paths, rule.content])).toEqual([[['a/**'], 'Line one\nLine two']]);
  });

  it('are the only files with a head', () => {
    repository();
    write('project/AGENTS.md', '---\npaths: src/**\n---\nBody');
    const found = loadInstructions(at('project'), options());
    expect(brief(found.always)).toEqual([['project', 'project/AGENTS.md', '---\npaths: src/**\n---\nBody']]);
    expect(found.conditional).toEqual([]);
  });

  it('may import files, from their own folder', () => {
    repository();
    write('project/.brain/rules/rule.md', '---\npaths: src/**\n---\nSee @more/detail.txt');
    const detail = write('project/.brain/rules/more/detail.txt', 'the detail');
    const found = loadInstructions(at('project'), options());
    expect(found.conditional.map((rule) => [rule.content, rule.imports])).toEqual([['See the detail', [detail]]]);
    expect(found.always).toEqual([]);
  });

  it('are found through links, without going round in a folder that links back', () => {
    repository();
    write('shared/team.md', 'team rule');
    write('project/.brain/rules/own.md', 'own rule');
    symlinkSync(at('shared'), at('project', '.brain', 'rules', 'shared'), 'junction');
    symlinkSync(at('project', '.brain', 'rules'), at('project', '.brain', 'rules', 'again'), 'junction');
    expect(brief(loadInstructions(at('project'), options()).always)).toEqual([
      ['rule', 'project/.brain/rules/own.md', 'own rule'],
      ['rule', 'project/.brain/rules/shared/team.md', 'team rule'],
    ]);
  });
});

describe('the same file', () => {
  it('is listed once when two places are one folder', () => {
    repository();
    write('project/.brain/AGENTS.md', 'shared');
    write('project/.brain/rules/rule.md', 'rule');
    const found = loadInstructions(at('project'), { userDir: at('project', '.brain'), managedDir: at('project', '.brain') });
    expect(brief(found.always)).toEqual([
      ['managed', 'project/.brain/AGENTS.md', 'shared'],
      ['rule', 'project/.brain/rules/rule.md', 'rule'],
    ]);
  });

  it.runIf(process.platform === 'win32')('is recognised on Windows however its path is written', () => {
    repository();
    write('project/.brain/AGENTS.md', 'shared');
    write('project/.brain/rules/rule.md', 'rule');
    const found = loadInstructions(at('project'), { userDir: at('project', '.brain').toUpperCase() });
    expect(found.always.map((item) => [item.scope, item.content])).toEqual([
      ['user', 'shared'],
      ['rule', 'rule'],
    ]);
  });
});

describe('imports', () => {
  it('are put in the place of the @path, from the folder of the importing file', () => {
    repository();
    write('project/AGENTS.md', 'Start @docs/a.md end');
    const a = write('project/docs/a.md', 'A with @b.md\n');
    const b = write('project/docs/b.md', '\nB\n');
    const [file] = loadInstructions(at('project'), options()).always;
    expect(file!.content).toBe('Start A with B end');
    expect(file!.imports).toEqual([a, b]);
  });

  it('may name a file more than once', () => {
    repository();
    write('project/AGENTS.md', '@n.md and @n.md');
    const n = write('project/n.md', 'N');
    const [file] = loadInstructions(at('project'), options()).always;
    expect(file!.content).toBe('N and N');
    expect(file!.imports).toEqual([n]);
  });

  it('take ~/ as the home folder', () => {
    vi.stubEnv('HOME', at('home'));
    vi.stubEnv('USERPROFILE', at('home'));
    write('home/.brain/shared.md', 'shared');
    expect(projectContent('Mine: @~/.brain/shared.md')).toBe('Mine: shared');
  });

  it('take a full path', () => {
    const file = write('home/.brain/shared.md', 'shared');
    expect(projectContent(`Mine: ${importOf(file)} here`)).toBe('Mine: shared here');
  });

  it('leave the punctuation after a path to the sentence', () => {
    write('project/notes.md', 'N');
    expect(projectContent('(see @notes.md). Then @notes.md, @notes.md; @notes.md: [@notes.md]')).toBe('(see N). Then N, N; N: [N]');
  });

  it('keep punctuation that belongs to the name of a file', () => {
    write('project/notes', 'plain');
    write('project/notes)', 'with a bracket');
    expect(projectContent('Read @notes) and @notes.')).toBe('Read with a bracket and plain.');
  });

  it('take "\\ " as a space in the path', () => {
    write('project/my notes.md', 'spaced');
    expect(projectContent('Read @my\\ notes.md now')).toBe('Read spaced now');
  });

  it('are not looked for inside code', () => {
    write('project/notes.md', 'N');
    const text = [
      'Use `@notes.md` and ``a ` @notes.md`` here.',
      '```sh',
      'cat @notes.md',
      '```',
      '~~~',
      '@notes.md',
      '~~~',
      '- a step',
      '    ```',
      '    @notes.md',
      '    ```',
      'A ` alone starts no code: @notes.md',
    ].join('\n');
    expect(projectContent(text)).toBe(text.replace(/@notes\.md$/, 'N'));
  });

  it('take a fence that is never closed as code to the end', () => {
    write('project/notes.md', 'N');
    expect(projectContent('@notes.md\n```\n@notes.md')).toBe('N\n```\n@notes.md');
  });

  it('are not seen in an e-mail address', () => {
    write('project/example.md', 'E');
    const text = 'Mail me@example.md, a_@example.md, a.@example.md, a-@example.md or 9@example.md';
    expect(projectContent(text)).toBe(text);
  });

  it('are not seen in a quoted path', () => {
    write('project/notes.md', 'N');
    expect(projectContent('See @"notes.md" there')).toBe('See @"notes.md" there');
  });

  it('stay as they are when they name no file', () => {
    repository();
    mkdirSync(at('project', 'docs'));
    write('project/AGENTS.md', 'See @missing.md, @docs and @docs/ for more');
    const found = loadInstructions(at('project'), options());
    expect(brief(found.always)).toEqual([['project', 'project/AGENTS.md', 'See @missing.md, @docs and @docs/ for more']]);
    expect(found.always[0]!.imports).toEqual([]);
    expect(found.skipped).toEqual([]);
  });

  it('go four levels deep and no further', () => {
    repository();
    write('project/AGENTS.md', '0 @l1.md');
    for (let level = 1; level <= 5; level++) write(`project/l${level}.md`, level < 5 ? `${level} @l${level + 1}.md` : '5');
    const found = loadInstructions(at('project'), options());
    expect(found.always[0]!.content).toBe('0 1 2 3 4 @l5.md');
    expect(found.always[0]!.imports).toEqual([1, 2, 3, 4].map((level) => at('project', `l${level}.md`)));
    expect(found.skipped).toEqual([]);
  });

  it('do not go in circles', () => {
    write('project/b.md', 'B @c.md');
    write('project/c.md', 'C @b.md @AGENTS.md');
    expect(projectContent('A @b.md')).toBe('A B C @b.md @AGENTS.md');
  });

  describe('of files outside the project', () => {
    it('are left out and noted when nobody is asked', () => {
      const outside = write('outside/x.md', 'secret');
      repository();
      const importedBy = write('project/AGENTS.md', 'Has @../outside/x.md here');
      const found = loadInstructions(at('project'), options());
      expect(found.always[0]!.content).toBe('Has @../outside/x.md here');
      expect(found.always[0]!.imports).toEqual([]);
      expect(found.skipped).toEqual([{ file: outside, importedBy, reason: 'outside the project and not allowed' }]);
    });

    it('are put in when allowed', () => {
      const outside = write('outside/x.md', 'secret');
      repository();
      const importedBy = write('project/AGENTS.md', 'Has @../outside/x.md here');
      const allowImport = vi.fn((_file: string, _importedBy: string) => true);
      const found = loadInstructions(at('project'), options({ allowImport }));
      expect(found.always[0]!.content).toBe('Has secret here');
      expect(found.always[0]!.imports).toEqual([outside]);
      expect(found.skipped).toEqual([]);
      expect(allowImport.mock.calls).toEqual([[outside, importedBy]]);
    });

    it('are left out and noted when refused', () => {
      const outside = write('outside/x.md', 'secret');
      repository();
      const importedBy = write('project/AGENTS.md', 'Has @../outside/x.md here, and again: @../outside/x.md');
      const found = loadInstructions(at('project'), options({ allowImport: () => false }));
      expect(found.always[0]!.content).toBe('Has @../outside/x.md here, and again: @../outside/x.md');
      expect(found.skipped).toEqual([{ file: outside, importedBy, reason: 'outside the project and not allowed' }]);
    });

    it('name the file that holds the import, also when that was imported itself', () => {
      const outside = write('outside/x.md', 'secret');
      repository();
      write('project/AGENTS.md', '@docs/inner.md');
      const inner = write('project/docs/inner.md', '@../../outside/x.md');
      expect(loadInstructions(at('project'), options()).skipped).toEqual([{ file: outside, importedBy: inner, reason: 'outside the project and not allowed' }]);
    });

    it('need no permission inside the project or the folder of the user', () => {
      repository();
      write('project/shared.md', 'from the root');
      const mine = write('home/.brain/mine.md', 'from the user');
      write('project/pkg/AGENTS.md', `@../shared.md and ${importOf(mine)}`);
      const allowImport = vi.fn(() => false);
      const found = loadInstructions(at('project', 'pkg'), options({ allowImport }));
      expect(found.always[0]!.content).toBe('from the root and from the user');
      expect(allowImport).not.toHaveBeenCalled();
    });

    it.skipIf(insideRepository(tmpdir()))('count from the working folder where there is no repository', () => {
      const above = write('plain/above.md', 'above');
      const importedBy = write('plain/sub/AGENTS.md', '@../above.md');
      const found = loadInstructions(at('plain', 'sub'), options());
      expect(found.always[0]!.content).toBe('@../above.md');
      expect(found.skipped).toEqual([{ file: above, importedBy, reason: 'outside the project and not allowed' }]);
    });

    it('are judged by where a link leads', () => {
      write('outside/x.md', 'secret');
      repository();
      symlinkSync(at('outside'), at('project', 'linked'), 'junction');
      const importedBy = write('project/AGENTS.md', 'Has @linked/x.md here');
      const found = loadInstructions(at('project'), options());
      expect(found.always[0]!.content).toBe('Has @linked/x.md here');
      expect(found.skipped).toEqual([{ file: at('project', 'linked', 'x.md'), importedBy, reason: 'outside the project and not allowed' }]);
    });

    it.runIf(process.platform === 'win32')('do not even look at another computer on Windows', () => {
      repository();
      const importedBy = write('project/AGENTS.md', 'Has @//brain-test.invalid/share/x.md here');
      const allowImport = vi.fn((_file: string, _importedBy: string) => false);
      const found = loadInstructions(at('project'), options({ allowImport }));
      expect(found.always[0]!.content).toBe('Has @//brain-test.invalid/share/x.md here');
      expect(allowImport.mock.calls).toEqual([['\\\\brain-test.invalid\\share\\x.md', importedBy]]);
      expect(found.skipped).toEqual([{ file: '\\\\brain-test.invalid\\share\\x.md', importedBy, reason: 'on another computer and not allowed' }]);
    });
  });

  it('leave out a file that is too large, and note it', () => {
    repository();
    const big = write('project/big.md', 'x'.repeat(50));
    const importedBy = write('project/AGENTS.md', 'Has @big.md here');
    const found = loadInstructions(at('project'), options({ maxFileBytes: 49 }));
    expect(found.always[0]!.content).toBe('Has @big.md here');
    expect(found.skipped).toEqual([{ file: big, importedBy, reason: 'larger than 49 bytes' }]);
  });

  it('leave out a file that looks binary, and note it', () => {
    repository();
    const binary = write('project/data.md', Buffer.from([0x61, 0x00, 0x62]));
    const importedBy = write('project/AGENTS.md', 'Has @data.md here');
    const found = loadInstructions(at('project'), options());
    expect(found.always[0]!.content).toBe('Has @data.md here');
    expect(found.skipped).toEqual([{ file: binary, importedBy, reason: 'looks like a binary file' }]);
  });
});

describe('a file that cannot be given to the model', () => {
  it('is left out: too large, binary or empty', () => {
    repository();
    write('project/AGENTS.md', 'x'.repeat(50));
    write('project/CLAUDE.md', 'does not stand in for an AGENTS.md that is there');
    write('project/AGENTS.local.md', Buffer.from([0x61, 0x00, 0x62]));
    write('project/.brain/rules/blank.md', '  \n<!-- only a comment -->\n');
    write('project/.brain/rules/head.md', '---\npaths: a/**\n---\n');
    expect(loadInstructions(at('project'), options({ maxFileBytes: 49 }))).toEqual({ always: [], conditional: [], skipped: [] });
  });

  it('is read when it is just small enough', () => {
    expect(projectContent('x'.repeat(49), { maxFileBytes: 49 })).toBe('x'.repeat(49));
  });
});

describe('HTML comments', () => {
  it('are taken out where they start a line, with their lines when nothing else stands on them', () => {
    const text = ['# Title', '<!-- for maintainers -->', 'Text', '  <!--', 'over several', 'lines -->', '<!-- a note --> and more', 'End'].join('\n');
    expect(projectContent(text)).toBe('# Title\nText\n and more\nEnd');
  });

  it('stay inside a sentence, inside code, and when they are never closed', () => {
    const text = 'Mark such parts with <!-- generated --> in the file.\nA `<!-- span -->` here\n```html\n<!-- fence -->\n```\nEnd\n<!-- open';
    expect(projectContent(text)).toBe(text);
  });

  it('are taken out of imported files, and hide the imports inside them', () => {
    write('outside/x.md', 'secret');
    write('project/notes.md', '<!-- hidden -->\nN');
    const allowImport = vi.fn(() => true);
    expect(projectContent('<!-- @../outside/x.md -->\nSee @notes.md.', { allowImport })).toBe('See N.');
    expect(allowImport).not.toHaveBeenCalled();
  });
});

describe('a long file', () => {
  const note = (max: number) => `\n… [cut off: this file is longer than ${max} characters]`;

  it('is cut with a note', () => {
    expect(projectContent('abcdefghijklmnop', { maxChars: 10 })).toBe(`abcdefghij${note(10)}`);
  });

  it('is left alone when it just fits', () => {
    expect(projectContent('abcdefghij', { maxChars: 10 })).toBe('abcdefghij');
  });

  it('is measured with what it imports', () => {
    write('project/n.md', 'defghijklmnop');
    expect(projectContent('ab @n.md', { maxChars: 10 })).toBe(`ab defghij${note(10)}`);
  });

  it('is cut at 40 000 characters unless told otherwise', () => {
    expect(projectContent('x'.repeat(40_000))).toBe('x'.repeat(40_000));
    expect(projectContent('x'.repeat(40_001))).toBe(`${'x'.repeat(40_000)}${note(40_000)}`);
  });

  it('imports nothing behind the cut', () => {
    write('outside/x.md', 'secret');
    const allowImport = vi.fn(() => true);
    expect(projectContent(`${'x'.repeat(20)} @../outside/x.md`, { maxChars: 10, allowImport })).toBe(`${'x'.repeat(10)}${note(10)}`);
    expect(allowImport).not.toHaveBeenCalled();
  });
});

describe('instructionsFor', () => {
  /** A project with instruction files in folders below the working folder, loaded for its root. */
  function nestedProject() {
    repository();
    write('project/AGENTS.md', 'root');
    write('project/src/AGENTS.md', 'src');
    write('project/src/AGENTS.local.md', 'src local');
    write('project/src/deep/CLAUDE.md', 'deep');
    write('project/src/deep/more/.brain/AGENTS.md', 'more');
    const instructions = loadInstructions(at('project'), options());
    return { instructions, loaded: new Set(instructions.always.map((item) => item.file)) };
  }

  it('gives the files of the folders down to the touched file, top down', () => {
    const { instructions, loaded } = nestedProject();
    const found = instructionsFor(at('project', 'src', 'deep', 'more', 'x.ts'), at('project'), instructions, loaded, options());
    expect(brief(found)).toEqual([
      ['nested', 'project/src/AGENTS.md', 'src'],
      ['nested', 'project/src/AGENTS.local.md', 'src local'],
      ['nested', 'project/src/deep/CLAUDE.md', 'deep'],
      ['nested', 'project/src/deep/more/.brain/AGENTS.md', 'more'],
    ]);
    expect([...loaded]).toEqual([at('project', 'AGENTS.md'), ...found.map((item) => item.file)]);
  });

  it('gives nothing twice', () => {
    const { instructions, loaded } = nestedProject();
    const paths = (touched: string) => brief(instructionsFor(touched, at('project'), instructions, loaded, options())).map(([, path]) => path);
    expect(paths('src/a.ts')).toEqual(['project/src/AGENTS.md', 'project/src/AGENTS.local.md']);
    expect(paths('src/b.ts')).toEqual([]);
    expect(paths('src/deep/c.ts')).toEqual(['project/src/deep/CLAUDE.md']);
    expect(paths('src/deep/c.ts')).toEqual([]);
  });

  it('gives nothing for a file in the working folder itself', () => {
    const { instructions } = nestedProject();
    expect(instructionsFor('README.md', at('project'), instructions, new Set(), options())).toEqual([]);
  });

  it('gives nothing nested for a file outside the working folder', () => {
    repository();
    write('project/packages/AGENTS.md', 'packages');
    write('project/packages/b/AGENTS.md', 'b');
    const cwd = at('project', 'packages', 'a');
    mkdirSync(cwd);
    const instructions = loadInstructions(cwd, options());
    const loaded = new Set(instructions.always.map((item) => item.file));
    expect(instructionsFor(at('project', 'packages', 'b', 'x.ts'), cwd, instructions, loaded, options())).toEqual([]);
    expect(instructionsFor(at('project', 'x.ts'), cwd, instructions, loaded, options())).toEqual([]);
    expect(instructionsFor(at('elsewhere', 'x.ts'), cwd, instructions, loaded, options())).toEqual([]);
  });

  it('gives the rules whose paths match, after the nested files, and each once', () => {
    repository();
    write('project/.brain/rules/docs.md', '---\npaths: "*.md"\n---\nFor documents');
    write('project/.brain/rules/ts.md', '---\npaths: src/**/*.ts\n---\nFor TypeScript');
    write('project/src/AGENTS.md', 'src');
    const instructions = loadInstructions(at('project'), options());
    const loaded = new Set<string>();
    const found = (touched: string) => brief(instructionsFor(touched, at('project'), instructions, loaded, options()));
    expect(found('package.json')).toEqual([]);
    expect(found('src/a/b.ts')).toEqual([
      ['nested', 'project/src/AGENTS.md', 'src'],
      ['rule', 'project/.brain/rules/ts.md', 'For TypeScript'],
    ]);
    expect(found('src/c.ts')).toEqual([]);
    expect(found('src/notes.md')).toEqual([['rule', 'project/.brain/rules/docs.md', 'For documents']]);
    expect(loaded.size).toBe(3);
  });

  it('takes the patterns of a rule from the folder its .brain is in, those of the user from the working folder', () => {
    repository();
    write('home/.brain/rules/user.md', '---\npaths: lib/*.ts\n---\nuser');
    write('project/.brain/rules/root.md', '---\npaths: lib/*.ts\n---\nroot');
    write('project/packages/a/.brain/rules/package.md', '---\npaths: src/*.ts\n---\npackage');
    const cwd = at('project', 'packages', 'a');
    const instructions = loadInstructions(cwd, options());
    const rulesFor = (touched: string) => instructionsFor(touched, cwd, instructions, new Set(), options()).map((item) => item.content);
    expect(rulesFor(at('project', 'lib', 'x.ts'))).toEqual(['root']);
    expect(rulesFor(at('project', 'packages', 'a', 'lib', 'x.ts'))).toEqual(['user']);
    expect(rulesFor('src/y.ts')).toEqual(['package']);
    expect(rulesFor(at('project', 'src', 'y.ts'))).toEqual([]);
  });

  it('notes the imports it had to leave out', () => {
    repository();
    const outside = write('outside/x.md', 'secret');
    const importedBy = write('project/src/AGENTS.md', 'See @../../outside/x.md');
    const instructions = loadInstructions(at('project'), options());
    expect(instructions.skipped).toEqual([]);
    const found = instructionsFor('src/a.ts', at('project'), instructions, new Set(), options());
    expect(found.map((item) => item.content)).toEqual(['See @../../outside/x.md']);
    expect(instructions.skipped).toEqual([{ file: outside, importedBy, reason: 'outside the project and not allowed' }]);
  });
});

describe('matchesPaths', () => {
  const cases: Array<[pattern: string, file: string, matches: boolean]> = [
    // * stays inside one folder
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['src/*', 'src/a.ts', true],
    ['src/*', 'lib/a.ts', false],
    // ** stands for any number of folders, also none
    ['src/**', 'src/a/b/c.ts', true],
    ['src/**', 'lib/a.ts', false],
    ['src/**/*.ts', 'src/a.ts', true],
    ['src/**/*.ts', 'src/a/b/c.ts', true],
    ['src/**/*.ts', 'lib/a.ts', false],
    ['**/test/*.ts', 'test/a.ts', true],
    ['**/test/*.ts', 'pkg/x/test/a.ts', true],
    ['**/test/*.ts', 'pkg/contest/a.ts', false],
    ['a/**/b.ts', 'a/b.ts', true],
    ['a/**/b.ts', 'a/x/y/b.ts', true],
    ['a/**/b.ts', 'a/xb.ts', false],
    // ? is one character, but no slash
    ['src/file?.ts', 'src/file1.ts', true],
    ['src/file?.ts', 'src/file12.ts', false],
    ['src/a?b.ts', 'src/a/b.ts', false],
    // classes
    ['src/file[12].ts', 'src/file2.ts', true],
    ['src/file[12].ts', 'src/file3.ts', false],
    ['src/file[a-c].ts', 'src/fileb.ts', true],
    ['src/file[a-c].ts', 'src/filed.ts', false],
    ['src/file[!a-c].ts', 'src/filed.ts', true],
    ['src/file[!a-c].ts', 'src/fileb.ts', false],
    ['pages/[[]id].tsx', 'pages/[id].tsx', true],
    ['src/[ab', 'src/[ab', true],
    // brace lists, also inside each other
    ['src/*.{ts,tsx}', 'src/a.tsx', true],
    ['src/*.{ts,tsx}', 'src/a.js', false],
    ['{src,lib}/**/*.{ts,js}', 'lib/x/y.js', true],
    ['{src,lib}/**/*.{ts,js}', 'app/x/y.js', false],
    ['src/{a,b{c,d}}/x.ts', 'src/a/x.ts', true],
    ['src/{a,b{c,d}}/x.ts', 'src/bd/x.ts', true],
    ['src/{a,b{c,d}}/x.ts', 'src/b/x.ts', false],
    ['src/{a}.ts', 'src/{a}.ts', true],
    ['src/{a}.ts', 'src/a.ts', false],
    // without a slash: the name of the file, at any depth
    ['*.ts', 'a.ts', true],
    ['*.ts', 'src/a/b.ts', true],
    ['*.ts', 'src/a/b.tsx', false],
    ['*.{ts,tsx}', 'src/a/b.tsx', true],
    ['Makefile', 'tools/Makefile', true],
    ['Makefile', 'tools/Makefile.in', false],
    ['file?.[jt]s', 'src/file1.js', true],
    ['{src/*.ts,*.md}', 'docs/deep/a.md', true],
    ['{src/*.ts,*.md}', 'lib/a.ts', false],
    // a slash in front ties a pattern to the base folder; one at the end takes everything below
    ['/*.ts', 'a.ts', true],
    ['/*.ts', 'src/a.ts', false],
    ['./src/*.ts', 'src/a.ts', true],
    ['docs/', 'docs/a/b.md', true],
    // patterns may be written with backslashes
    ['src\\**\\*.ts', 'src/a/b.ts', true],
  ];

  it.each(cases)('%s against %s: %s', (pattern, file, matches) => {
    expect(matchesPaths([pattern], file, at('base'))).toBe(matches);
  });

  it('takes a full path, and any of several patterns', () => {
    expect(matchesPaths(['*.md', 'src/**'], at('base', 'src', 'a.ts'), at('base'))).toBe(true);
    expect(matchesPaths(['*.md', 'lib/**'], at('base', 'src', 'a.ts'), at('base'))).toBe(false);
    expect(matchesPaths([], 'src/a.ts', at('base'))).toBe(false);
  });

  it('matches nothing outside the base folder', () => {
    expect(matchesPaths(['**', '*', '../other/*'], at('other', 'a.ts'), at('base'))).toBe(false);
    expect(matchesPaths(['**', '*', '../other/*'], '../other/a.ts', at('base'))).toBe(false);
    expect(matchesPaths(['**', '*'], at('base'), at('base'))).toBe(false);
  });

  it('minds upper and lower case, except on Windows', () => {
    expect(matchesPaths(['SRC/*.TS'], 'src/a.ts', at('base'))).toBe(process.platform === 'win32');
    expect(matchesPaths(['src/[A-Z].ts'], 'src/a.ts', at('base'))).toBe(process.platform === 'win32');
  });

  it('gives up on a pattern that stands for more than 1000', () => {
    expect(matchesPaths(['{a,b}'.repeat(9)], 'a'.repeat(9), at('base'))).toBe(true);
    expect(matchesPaths(['{a,b}'.repeat(10)], 'a'.repeat(10), at('base'))).toBe(false);
    expect(matchesPaths([`{${Array.from({ length: 1000 }, (_, n) => `f${n}`).join(',')}}.ts`], 'src/f999.ts', at('base'))).toBe(true);
    expect(matchesPaths([`{${Array.from({ length: 1001 }, (_, n) => `f${n}`).join(',')}}.ts`], 'src/f999.ts', at('base'))).toBe(false);
  });

  it('gives up on a pattern of more than 64 KiB', () => {
    expect(matchesPaths(['*'.repeat(65_536)], 'a.ts', at('base'))).toBe(true);
    expect(matchesPaths(['*'.repeat(65_537)], 'a.ts', at('base'))).toBe(false);
  });

  it('does not take long over many wildcards', () => {
    const started = Date.now();
    expect(matchesPaths([`${'*a'.repeat(30)}b`], 'a'.repeat(60), at('base'))).toBe(false);
    expect(matchesPaths([`${'*a'.repeat(30)}*`], 'a'.repeat(60), at('base'))).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
