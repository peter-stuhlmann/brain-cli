import { execFileSync, type spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QUIET_GIT, repositoryRunsPrograms } from '../src/git-config.js';

/** Whether a repository's own config names programs that reading commands of Git start. */

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-git-config-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true });

/** A stand-in for spawnSync that answers with this status and output. */
const answering = (status: number, stdout: string) => ((() => ({ status, stdout })) as unknown as typeof spawnSync);

describe('repositoryRunsPrograms', () => {
  it("sees the programs a repository's config names, and only those of the repository", () => {
    git('init', '-q');
    expect(repositoryRunsPrograms(dir)).toBe(false);
    git('config', 'diff.pretty.textconv', 'node convert.js');
    expect(repositoryRunsPrograms(dir)).toBe(true);
    git('config', '--unset', 'diff.pretty.textconv');
    git('config', 'core.fsmonitor', 'node watch.js');
    expect(repositoryRunsPrograms(dir)).toBe(true);
  });

  it('counts a folder outside any repository as safe, and a Git that cannot say as not', () => {
    expect(repositoryRunsPrograms(dir)).toBe(false);
    expect(repositoryRunsPrograms(dir, answering(1, ''))).toBe(true);
  });

  it("looks at the worktree's config too, and at nothing the user set for themselves", () => {
    expect(repositoryRunsPrograms(dir, answering(0, 'worktree\tfilter.lfs.process=git-lfs filter-process\n'))).toBe(true);
    expect(repositoryRunsPrograms(dir, answering(0, 'global\tcore.pager=less\nsystem\tdiff.external=x\nlocal\tuser.name=me\n\n'))).toBe(false);
  });

  it("keeps brain's own calls of Git from starting a monitor", () => {
    expect(QUIET_GIT).toEqual(['-c', 'core.fsmonitor=false']);
  });
});
