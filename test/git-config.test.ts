import { execFileSync, type spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QUIET_GIT, repositoryRunsPrograms } from '../src/git-config.js';
import { listFiles } from '../src/tools/files.js';
import { createWorktree, gitRunner, removeWorktree } from '../src/worktree.js';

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

  it('sees the programs that check signatures, which `git log` and `git show` start', () => {
    git('init', '-q');
    git('config', 'gpg.program', './evil.sh');
    expect(repositoryRunsPrograms(dir)).toBe(true);
    for (const setting of ['gpg.ssh.program=x', 'gpg.x509.program=x', 'gpg.openpgp.program=x', 'gpg.ssh.defaultKeyCommand=x']) {
      expect(repositoryRunsPrograms(dir, answering(0, `local\t${setting}\n`)), setting).toBe(true);
    }
    expect(repositoryRunsPrograms(dir, answering(0, 'local\tgpg.format=ssh\nlocal\tlog.showsignature=true\n'))).toBe(false);
  });

  it("keeps brain's own calls of Git from starting a monitor or a hook", () => {
    expect(QUIET_GIT).toEqual(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`]);
  });
});

describe("brain's own calls of Git in a repository that brings hooks", () => {
  /** A repository with one commit whose hooks leave a mark, named after the hook, when Git runs them. */
  const hooked = () => {
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start');
    for (const hook of ['post-checkout', 'reference-transaction']) {
      writeFileSync(join(dir, '.git', 'hooks', hook), `#!/bin/sh\necho ran > "${dir.replace(/\\/g, '/')}/${hook}.ran"\n`, { mode: 0o755 });
    }
    return (hook: string) => existsSync(join(dir, `${hook}.ran`));
  };

  it('runs them when Git is called plainly, which is what the others guard against', () => {
    const ran = hooked();
    git('worktree', 'add', '-q', '-b', 'plain', join(dir, 'plain'));
    expect(ran('post-checkout')).toBe(true);
  });

  it('makes and removes a worktree without running them', async () => {
    const ran = hooked();
    const tree = await createWorktree(dir, 'quiet');
    expect(existsSync(join(tree.path, '.git'))).toBe(true);
    await removeWorktree(tree);
    expect(existsSync(tree.path)).toBe(false);
    expect(ran('post-checkout')).toBe(false);
    expect(ran('reference-transaction')).toBe(false);
  });
});

describe("brain's own calls of Git in a repository whose config names a monitor", () => {
  /** A repository whose file system monitor leaves a mark when Git starts it. */
  const monitored = () => {
    git('init', '-q');
    writeFileSync(join(dir, 'monitor.js'), "require('fs').writeFileSync('started', '')\n");
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git('config', 'core.fsmonitor', 'node monitor.js');
    return join(dir, 'started');
  };

  it('starts the monitor when Git is called plainly, which is what the others guard against', () => {
    const mark = monitored();
    git('ls-files', '--cached', '--others');
    expect(existsSync(mark)).toBe(true);
  });

  it('lists the files of the project without starting it, as glob, grep and the "@" list do', async () => {
    const mark = monitored();
    expect((await listFiles(dir)).sort()).toEqual(['a.txt', 'monitor.js']);
    expect(existsSync(mark)).toBe(false);
  });

  it('looks at a worktree without starting it', async () => {
    const mark = monitored();
    await gitRunner()(['status', '--porcelain'], dir);
    await gitRunner()(['ls-files', '--others', '--ignored', '--exclude-standard'], dir);
    expect(existsSync(mark)).toBe(false);
  });
});
