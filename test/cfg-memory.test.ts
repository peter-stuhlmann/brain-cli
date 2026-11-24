import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { folderOf, MEMORY_BYTES, MEMORY_LINES, memoryDirFor, StandingInstructions, trustImports } from '../src/memory.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-memory-');

/** A repository below the test folder. */
function project(): string {
  const root = scratch.folder('project');
  mkdirSync(join(root, '.git'));
  return root;
}

describe('memoryDirFor', () => {
  it('names a folder after the project below the given base', () => {
    const drive = process.platform === 'win32' ? `${resolve('/').slice(0, 1)}-` : '';
    expect(memoryDirFor('/work/my app', '/base')).toBe(join('/base', `${drive}work-my app`, 'memory'));
  });

  it('gives a worktree of brain the notes of its repository', () => {
    const repository = join(scratch.root, 'repo');
    expect(memoryDirFor(join(repository, '.brain', 'worktrees', 'feature'), '/base')).toBe(memoryDirFor(repository, '/base'));
    expect(memoryDirFor(join(repository, '.brain', 'worktrees', 'feature', 'src'), '/base')).toBe(memoryDirFor(repository, '/base'));
  });

  it('calls the root of the disk "root", and is below the config folder by default', () => {
    // On Windows the root of a disk keeps the letter of the drive.
    expect(memoryDirFor('/', '/base')).toBe(join('/base', process.platform === 'win32' ? resolve('/').slice(0, 1) : 'root', 'memory'));
    expect(memoryDirFor('/work/app')).toBe(memoryDirFor('/work/app', join(scratch.config, 'projects')));
  });
});

describe('folderOf', () => {
  it('is the folder of a file, or the folder itself when the path ends with a separator', () => {
    expect(folderOf(join('a', 'b', 'c.ts'))).toBe(join('a', 'b'));
    expect(folderOf('a/b/')).toBe('a/b/');
    expect(folderOf('a\\b\\')).toBe('a\\b\\');
  });
});

describe('StandingInstructions', () => {
  it('gives the instruction files of the computer, the user and the project, each with where it is from', () => {
    const root = project();
    scratch.write('managed/AGENTS.md', 'Company rules.');
    scratch.write('config/AGENTS.md', 'My rules.');
    scratch.write('project/AGENTS.md', 'Project rules.');
    scratch.write('project/CLAUDE.local.md', 'Local notes.');
    scratch.write('project/.brain/rules/style.md', 'Style rule.');
    const loaded: string[] = [];
    const standing = new StandingInstructions(root, { managedDir: scratch.at('managed'), onLoaded: (item, reason) => void loaded.push(`${item.scope}:${reason}`) });
    expect(standing.prompt()).toEqual([
      `Instructions of the administrator of this computer, which apply to every session (from ${scratch.at('managed', 'AGENTS.md')}):\nCompany rules.`,
      `Instructions from the user that apply to every project (from ${scratch.at('config', 'AGENTS.md')}):\nMy rules.`,
      'Instructions for this project (from AGENTS.md):\nProject rules.',
      'Personal instructions of the user for this project (from CLAUDE.local.md):\nLocal notes.',
      'A rule (from .brain/rules/style.md):\nStyle rule.',
    ]);
    expect(standing.files.map((item) => item.scope)).toEqual(['managed', 'user', 'project', 'local', 'rule']);
    expect(loaded).toEqual(['managed:session_start', 'user:session_start', 'project:session_start', 'local:session_start', 'rule:session_start']);
    expect(standing.memoryDir).toBeUndefined();
  });

  it('adds the files of folders below and the rules for paths once, as the model works with files', () => {
    const root = project();
    scratch.write('project/src/AGENTS.md', 'Source rules.');
    scratch.write('project/.brain/rules/tests.md', '---\npaths: ["**/*.test.ts"]\n---\nTest rule.');
    const loaded: string[] = [];
    const standing = new StandingInstructions(root, { onLoaded: (item, reason) => void loaded.push(`${item.scope}:${reason}`) });
    expect(standing.prompt()).toEqual([]);
    expect(standing.forFile(join(root, 'src', 'a.test.ts'))).toBe(
      'Instructions for the files in this folder (from src/AGENTS.md):\nSource rules.\n\nA rule for the files **/*.test.ts (from .brain/rules/tests.md):\nTest rule.',
    );
    expect(loaded).toEqual(['nested:nested_traversal', 'rule:path_glob_match']);
    expect(standing.forFile(join(root, 'src', 'b.test.ts'))).toBeUndefined();
    standing.forget();
    expect(standing.forFile(join(root, 'src', 'b.test.ts'))).toContain('Source rules.');
  });

  it('reads the files again, also for another folder', () => {
    const root = project();
    scratch.write('project/AGENTS.md', 'First.');
    const standing = new StandingInstructions(root);
    expect(standing.prompt()).toEqual(['Instructions for this project (from AGENTS.md):\nFirst.']);
    scratch.write('project/AGENTS.md', 'Second.');
    standing.reload();
    expect(standing.prompt()).toEqual(['Instructions for this project (from AGENTS.md):\nSecond.']);
    const other = scratch.folder('other');
    scratch.write('other/CLAUDE.md', 'Other.');
    standing.reload(other);
    expect(standing.prompt()).toEqual(['Instructions for this project (from CLAUDE.md):\nOther.']);
  });

  it('leaves out imports from outside the project until the user agrees to them, and remembers that', () => {
    const root = project();
    const outside = scratch.write('shared/team.md', 'Team rules.');
    scratch.write('project/AGENTS.md', `Read @${outside.replace(/\\/g, '/')}`);
    const before = new StandingInstructions(root);
    expect(before.outsideImports).toEqual([{ file: outside, importedBy: join(root, 'AGENTS.md'), reason: 'outside the project and not allowed' }]);
    trustImports([outside]);
    trustImports([outside]);
    expect(JSON.parse(readFileSync(join(scratch.config, 'trusted-imports.json'), 'utf8'))).toEqual([outside]);
    const after = new StandingInstructions(root);
    expect(after.outsideImports).toEqual([]);
    expect(after.prompt()).toEqual(['Instructions for this project (from AGENTS.md):\nRead Team rules.']);
  });

  it('ignores a list of trusted imports that cannot be used, and carries on when it cannot be written', () => {
    const root = project();
    scratch.write('config/trusted-imports.json', '{"not":"a list"}');
    expect(new StandingInstructions(root).outsideImports).toEqual([]);
    scratch.write('config/trusted-imports.json', '["/a", 7]');
    trustImports(['/b']);
    expect(JSON.parse(readFileSync(join(scratch.config, 'trusted-imports.json'), 'utf8'))).toEqual(['/a', '/b']);
    scratch.write('blocker', 'a file');
    vi.stubEnv('BRAIN_CONFIG_DIR', scratch.at('blocker', 'config'));
    expect(() => trustImports(['/c'])).not.toThrow();
  });

  it('tells the model about its notes, with the start of MEMORY.md', () => {
    const root = project();
    const memoryDir = scratch.folder('memory');
    const empty = new StandingInstructions(root, { memoryDir });
    expect(empty.memoryDir).toBe(memoryDir);
    const [noNotes] = empty.prompt();
    expect(noNotes).toContain(`You keep notes about this project for later sessions in the folder ${memoryDir}.`);
    expect(noNotes).toContain(`(its first ${MEMORY_LINES} lines)`);
    expect(noNotes).toMatch(/There are no notes yet\.$/);

    const lines = Array.from({ length: MEMORY_LINES + 50 }, (_, i) => `line ${i}`);
    scratch.write('memory/MEMORY.md', lines.join('\n'));
    const [notes] = new StandingInstructions(root, { memoryDir }).prompt();
    expect(notes).toContain(`Your notes so far (MEMORY.md):\nline 0\n`);
    expect(notes).toMatch(new RegExp(`line ${MEMORY_LINES - 1}$`));

    scratch.write('memory/MEMORY.md', 'x'.repeat(MEMORY_BYTES + 100));
    const [long] = new StandingInstructions(root, { memoryDir }).prompt();
    expect(long).toMatch(new RegExp(`\\n${'x'.repeat(MEMORY_BYTES)}$`));
  });
});
