import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorktree, gitRunner, randomName, removeWorktree, repositoryRoot, worktreeHasWork, WorktreeError, type GitRunner } from '../src/worktree.js';
import { checkoutApproval, folderInCopy } from '../src/agent/session-worktree.js';
import type { ApprovalRequest } from '../src/approval.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-worktree-');
const realGit = gitRunner();

/** Runs Git for the test itself, as a user with a name. */
function sh(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A repository with one commit, and its folder. */
function repository(name = 'repo'): string {
  const dir = scratch.folder(name);
  sh(['init', '-q'], dir);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  sh(['add', '.'], dir);
  sh(['commit', '-q', '-m', 'first'], dir);
  return dir;
}

/** Real Git, except for the calls `replace` answers. */
function gitExcept(replace: (args: string[]) => Promise<string> | undefined): GitRunner {
  return (args, cwd) => replace(args) ?? realGit(args, cwd);
}

/** The same folder, whatever the spelling: Git gives the long name where the temp folder may have the short 8.3 name of Windows. */
const same = (a: string, b: string) => expect(realpathSync.native(resolve(a)).toLowerCase()).toBe(realpathSync.native(resolve(b)).toLowerCase());

describe('gitRunner', () => {
  it('says so when Git is not installed', async () => {
    await expect(gitRunner('brain-no-such-git-for-tests')(['status'], scratch.root)).rejects.toThrow(new WorktreeError('Git is not installed.'));
  });

  it('says so when the folder to run Git in does not exist', async () => {
    const gone = scratch.at('gone');
    await expect(realGit(['status'], gone)).rejects.toThrow(new WorktreeError(`The folder ${gone} does not exist.`));
  });

  it('fails with the last line Git printed to stderr', async () => {
    await expect(realGit(['rev-parse', '--no-such-option-for-tests'], scratch.root)).rejects.toThrow(WorktreeError);
    const node = gitRunner(process.execPath, []);
    await expect(node(['-e', 'console.error("first\\nlast line");process.exit(2)'], scratch.root)).rejects.toThrow(/^last line$/);
    await expect(node(['-e', 'process.exit(3)'], scratch.root)).rejects.toThrow(/^Command failed/);
    expect(await node(['-e', 'console.log("  out  ")'], scratch.root)).toBe('out');
  });
});

describe('repositoryRoot', () => {
  it('is the top folder of the repository, also from a folder inside it', async () => {
    const repo = repository();
    const inner = scratch.folder('repo', 'src', 'deep');
    same((await repositoryRoot(inner)) ?? '', repo);
  });

  it('is undefined outside a repository, and when Git names none', async () => {
    const failing: GitRunner = () => Promise.reject(new WorktreeError('not a git repository'));
    expect(await repositoryRoot(scratch.root, failing)).toBeUndefined();
    expect(await repositoryRoot(scratch.root, () => Promise.resolve(''))).toBeUndefined();
  });
});

describe('randomName', () => {
  it('puts three words together', () => {
    expect(randomName(() => 0)).toBe('bright-running-fox');
    expect(randomName(() => 0.99)).toBe('warm-waking-owl');
    expect(randomName()).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
  });
});

describe('createWorktree', () => {
  it('refuses names that are no folder names, and folders outside a repository', async () => {
    await expect(createWorktree(scratch.root, '-bad')).rejects.toThrow('The worktree name "-bad" may only contain letters, digits, "-", "_" and ".".');
    await expect(createWorktree(scratch.root, 'a/b')).rejects.toThrow(WorktreeError);
    const outside: GitRunner = () => Promise.reject(new WorktreeError('not a git repository'));
    await expect(createWorktree(scratch.root, 'ok', 'fresh', outside)).rejects.toThrow('A worktree needs a Git repository, and this folder is not in one.');
  });

  it("asks before checking out a worktree for the model where that starts the repository's own programs, and makes nothing when refused", async () => {
    const repo = repository();
    const asked: string[] = [];
    const refuse = async (command: string) => {
      asked.push(command);
      throw new WorktreeError('The user said no.');
    };
    await expect(createWorktree(repo, 'filtered', 'head', realGit, refuse, () => true)).rejects.toThrow('The user said no.');
    const [command = ''] = asked;
    expect(command.startsWith('git worktree add -b worktree-filtered ')).toBe(true);
    expect(command).toContain(join('.brain', 'worktrees', 'filtered'));
    expect(command.endsWith(` ${sh(['rev-parse', 'HEAD'], repo)}`)).toBe(true);
    expect(existsSync(join(repo, '.brain'))).toBe(false);
    // Nothing of the repository runs: nobody is asked.
    const tree = await createWorktree(repo, 'plain', 'head', realGit, refuse, () => false);
    expect(asked).toHaveLength(1);
    expect(existsSync(tree.path)).toBe(true);
  });

  it("runs a filter of the repository's own config only once the user agreed to the worktree", async () => {
    const repo = repository();
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=mark\n');
    sh(['add', '.gitattributes'], repo);
    sh(['commit', '-q', '-m', 'attributes'], repo);
    const mark = join(repo, 'smudged').replace(/\\/g, '/');
    sh(['config', 'filter.mark.smudge', `${JSON.stringify(process.execPath.replace(/\\/g, '/'))} -e "require('fs').writeFileSync('${mark}', ''); process.stdin.pipe(process.stdout)"`], repo);
    let agreed = false;
    const agree = async () => {
      expect(existsSync(mark)).toBe(false);
      agreed = true;
    };
    await createWorktree(repo, 'filtered', 'head', realGit, agree);
    expect(agreed).toBe(true);
    expect(existsSync(mark)).toBe(true);
  });

  it('asks the user as for a shell command, and refuses with what the approver says', async () => {
    const requests: ApprovalRequest[] = [];
    const answering = (answer: string | null) => checkoutApproval({ request: async (request) => (requests.push(request), answer) });
    await expect(answering('The user denied this action.')('git worktree add x')).rejects.toThrow(new WorktreeError('The user denied this action.'));
    await expect(answering(null)('git worktree add y')).resolves.toBeUndefined();
    expect(requests.map((request) => [request.kind, request.subject])).toEqual([
      ['shell', 'git worktree add x'],
      ['shell', 'git worktree add y'],
    ]);
    expect(requests[0]?.details).toContain("the repository's own Git config names (filters)");
  });

  it('finds the folder of the copy that stands where the session stands, whatever the spelling, and never one outside the copy', () => {
    const repo = scratch.folder('spelled', 'repo');
    scratch.folder('spelled', 'repo', 'src', 'deep');
    const copy = scratch.folder('spelled', 'repo', '.brain', 'worktrees', 'w');
    scratch.folder('spelled', 'repo', '.brain', 'worktrees', 'w', 'src');
    const tree = { path: copy, repo };
    // Git names the repository where it really is; the session may stand in it by a link, or by the short 8.3 name of Windows.
    const other = scratch.at('spelled', 'other-name');
    symlinkSync(repo, other, 'junction');
    expect(folderInCopy(tree, join(other, 'src'))).toBe(join(copy, 'src'));
    expect(folderInCopy(tree, repo)).toBe(copy);
    // A folder the copy does not have, and one outside the repository, lead to the top of the copy.
    expect(folderInCopy(tree, join(repo, 'src', 'deep'))).toBe(copy);
    expect(folderInCopy(tree, scratch.folder('spelled', 'elsewhere'))).toBe(copy);
  });

  it('needs a commit to start from', async () => {
    const dir = scratch.folder('empty-repo');
    sh(['init', '-q'], dir);
    await expect(createWorktree(dir, 'first')).rejects.toThrow('The repository has no commit yet. A worktree needs one to start from.');
  });

  it('makes a worktree on a branch of its own, kept out of version control, with the ignored files it is told to copy', async () => {
    const repo = repository();
    writeFileSync(join(repo, '.gitignore'), '.env\nlocal/\n');
    writeFileSync(join(repo, '.env'), 'SECRET=1\n');
    scratch.write('repo/local/settings.txt', 'mine');
    writeFileSync(join(repo, '.worktreeinclude'), '# copied into new worktrees\n\n.env\nlocal\n:(no-such-magic)x\n.brain\n');
    sh(['add', '.gitignore', '.worktreeinclude'], repo);
    sh(['commit', '-q', '-m', 'ignore'], repo);
    const head = sh(['rev-parse', 'HEAD'], repo);

    const tree = await createWorktree(repo, 'feature', 'head');
    expect(tree).toMatchObject({ name: 'feature', branch: 'worktree-feature', base: head, reused: false });
    same(tree.repo, repo);
    expect(tree.path).toBe(join(tree.repo, '.brain', 'worktrees', 'feature'));
    expect(readFileSync(join(tree.repo, '.brain', 'worktrees', '.gitignore'), 'utf8')).toBe('*\n');
    expect(readFileSync(join(tree.path, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(readFileSync(join(tree.path, 'local', 'settings.txt'), 'utf8')).toBe('mine');
    expect(sh(['branch', '--show-current'], tree.path)).toBe('worktree-feature');
    expect(sh(['status', '--porcelain'], repo)).toBe('');

    // A second one: the folder of worktrees is there already, and so is its .gitignore.
    const second = await createWorktree(repo, 'second', 'head');
    expect(existsSync(join(second.path, '.brain', 'worktrees'))).toBe(false);
  });

  it('takes a worktree up again, and a branch that is left from before', async () => {
    const repo = repository();
    const tree = await createWorktree(repo, 'again', 'head');
    writeFileSync(join(tree.path, 'b.txt'), 'two\n');
    sh(['add', '.'], tree.path);
    sh(['commit', '-q', '-m', 'work'], tree.path);
    const reused = await createWorktree(repo, 'again', 'head');
    expect(reused).toMatchObject({ reused: true, base: tree.base, path: tree.path });

    // Without a common commit to find, it starts from its own.
    const lost = gitExcept((args) => (args[0] === 'merge-base' ? Promise.reject(new WorktreeError('no merge base')) : undefined));
    expect((await createWorktree(repo, 'again', 'head', lost)).base).toBe(sh(['rev-parse', 'HEAD'], tree.path));

    sh(['worktree', 'remove', '--force', tree.path], repo);
    const back = await createWorktree(repo, 'again', 'head');
    expect(back.reused).toBe(false);
    // Git may write the line ends of the system on checkout.
    expect(readFileSync(join(back.path, 'b.txt'), 'utf8').trimEnd()).toBe('two');
  });

  it('starts fresh from the main branch of the remote, as far as it is known here', async () => {
    const remote = scratch.folder('remote.git');
    sh(['init', '-q', '--bare'], remote);
    const repo = repository();
    sh(['remote', 'add', 'origin', remote], repo);
    sh(['push', '-q', 'origin', 'HEAD:main'], repo);
    sh(['fetch', '-q', 'origin'], repo);
    sh(['remote', 'set-head', 'origin', 'main'], repo);
    const shared = sh(['rev-parse', 'HEAD'], repo);
    writeFileSync(join(repo, 'a.txt'), 'local change\n');
    sh(['commit', '-q', '-am', 'local'], repo);
    expect((await createWorktree(repo, 'fresh')).base).toBe(shared);
    expect((await createWorktree(repo, 'current', 'head')).base).toBe(sh(['rev-parse', 'HEAD'], repo));
    // Without a remote, fresh is the current commit.
    const plain = repository('plain');
    expect((await createWorktree(plain, 'fresh')).base).toBe(sh(['rev-parse', 'HEAD'], plain));
  });

  it('leaves out files it cannot copy', async () => {
    const repo = repository();
    writeFileSync(join(repo, '.worktreeinclude'), 'anything\n');
    const listing = gitExcept((args) => (args[0] === 'ls-files' ? Promise.resolve('missing.txt\n') : undefined));
    const tree = await createWorktree(repo, 'copy', 'head', listing);
    expect(existsSync(join(tree.path, 'missing.txt'))).toBe(false);
  });
});

describe('worktreeHasWork and removeWorktree', () => {
  it('tells changed files and own commits apart from a clean worktree', async () => {
    const repo = repository();
    const tree = await createWorktree(repo, 'work', 'head');
    expect(await worktreeHasWork(tree)).toBe(false);
    writeFileSync(join(tree.path, 'a.txt'), 'changed\n');
    expect(await worktreeHasWork(tree)).toBe(true);
    sh(['commit', '-q', '-am', 'change'], tree.path);
    expect(await worktreeHasWork(tree)).toBe(true);
    expect(await worktreeHasWork({ ...tree, path: scratch.at('gone') })).toBe(true);
  });

  it('removes the worktree with its branch, also when the branch is gone already', async () => {
    const repo = repository();
    const tree = await createWorktree(repo, 'gone', 'head');
    await removeWorktree(tree);
    expect(existsSync(tree.path)).toBe(false);
    expect(sh(['branch', '--list', 'worktree-gone'], repo)).toBe('');
    const other = await createWorktree(repo, 'other', 'head');
    sh(['worktree', 'remove', '--force', other.path], repo);
    sh(['worktree', 'add', '-q', other.path, other.branch], repo);
    const noBranch = gitExcept((args) => (args[0] === 'branch' ? Promise.reject(new WorktreeError('not found')) : undefined));
    await expect(removeWorktree(other, noBranch)).resolves.toBeUndefined();
    expect(existsSync(other.path)).toBe(false);
  });
});
