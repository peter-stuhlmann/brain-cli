import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { QUIET_GIT, repositoryRunsPrograms } from './git-config.js';

/**
 * Git worktrees: a second copy of the repository on a branch of its own, so that work
 * can go on there without touching the files of the project. A session can run in one
 * (`brain --worktree name`), and a sub-agent can be given one for its task.
 *
 * They live in `.brain/worktrees/<name>` of the repository, on the branch `worktree-<name>`.
 */

export interface Worktree {
  name: string;
  path: string;
  branch: string;
  /** The top folder of the repository it belongs to. */
  repo: string;
  /** The commit it was started from. */
  base: string;
  /** It existed already and was taken up again. */
  reused: boolean;
}

/** Git failed or is missing; the message is what Git said. */
export class WorktreeError extends Error {}

/** Runs Git with these arguments in a folder and resolves to what it printed, trimmed. Fails with a WorktreeError. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

/**
 * A GitRunner that starts `program`, which is Git unless a test says otherwise, with `options`
 * first. By default its `status` and `ls-files` start no file system monitor the repository's
 * config names: they run without a question.
 */
export function gitRunner(program = 'git', options: string[] = QUIET_GIT): GitRunner {
  return (args, cwd) =>
    new Promise((done, fail) => {
      execFile(program, [...options, ...args], { cwd, windowsHide: true, timeout: 120_000, maxBuffer: 20_000_000 }, (error, stdout, stderr) => {
        if (!error) return done(String(stdout).trim());
        // A program that cannot be started at all: Git is missing, or the folder to run it in.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(new WorktreeError(existsSync(cwd) ? 'Git is not installed.' : `The folder ${cwd} does not exist.`));
        // Git says what went wrong on the last line of what it prints to stderr.
        fail(new WorktreeError(String(stderr).trim().split('\n').pop() || error.message));
      });
    });
}

const git = gitRunner();

/** The top folder of the Git repository `cwd` is in, or undefined when it is in none. */
export async function repositoryRoot(cwd: string, run: GitRunner = git): Promise<string | undefined> {
  try {
    return (await run(['rev-parse', '--show-toplevel'], cwd)) || undefined;
  } catch {
    return undefined;
  }
}

const WORDS = [
  ['bright', 'calm', 'clever', 'eager', 'gentle', 'keen', 'lively', 'quiet', 'swift', 'warm'],
  ['running', 'drifting', 'flying', 'humming', 'leaping', 'roaming', 'sailing', 'singing', 'wading', 'waking'],
  ['fox', 'heron', 'otter', 'lynx', 'finch', 'badger', 'marten', 'wren', 'hare', 'owl'],
];

/** A name for a worktree when the user gave none, like "bright-running-fox". */
export function randomName(random: () => number = Math.random): string {
  return WORDS.map((list) => list[Math.floor(random() * list.length)]).join('-');
}

/**
 * What a new worktree starts from. "fresh" is the main branch as the remote has it (as far
 * as it is known locally; nothing is fetched), so that the work starts from the common
 * state; "head" is the commit the project folder is on. Without a remote both are the same.
 */
async function baseCommit(repo: string, baseRef: 'fresh' | 'head', run: GitRunner): Promise<string> {
  if (baseRef === 'fresh') {
    try {
      const remoteHead = await run(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], repo);
      return await run(['rev-parse', remoteHead], repo);
    } catch {
      // no remote, or its main branch is not known here
    }
  }
  try {
    return await run(['rev-parse', 'HEAD'], repo);
  } catch {
    throw new WorktreeError('The repository has no commit yet. A worktree needs one to start from.');
  }
}

/** Copies the files named in `.worktreeinclude` that Git ignores, such as a `.env`, into a new worktree. */
async function copyIncluded(repo: string, path: string, run: GitRunner): Promise<void> {
  const file = join(repo, '.worktreeinclude');
  if (!existsSync(file)) return;
  const patterns = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  for (const pattern of patterns) {
    let listed: string;
    try {
      listed = await run(['ls-files', '--others', '--ignored', '--exclude-standard', '--', pattern], repo);
    } catch {
      continue; // a pattern Git does not understand
    }
    for (const name of listed.split('\n').filter(Boolean)) {
      if (name.startsWith('.brain/worktrees/')) continue;
      try {
        mkdirSync(dirname(join(path, name)), { recursive: true });
        cpSync(join(repo, name), join(path, name));
      } catch {
        // a file that cannot be copied is left out
      }
    }
  }
}

/**
 * Asked with the command that checks a worktree out, where the repository's own config names
 * programs that the checkout starts (its filters): throws to refuse. Hooks never run, see QUIET_GIT.
 */
export type CheckoutApproval = (command: string) => Promise<void>;

/**
 * Makes the worktree `name` for the repository `cwd` is in, or takes it up again when it
 * exists. Its folder is kept out of version control. With `approve` (a worktree the model asked
 * for) a checkout that starts programs of the repository is asked about first.
 */
export async function createWorktree(
  cwd: string,
  name: string,
  baseRef: 'fresh' | 'head' = 'fresh',
  run: GitRunner = git,
  approve?: CheckoutApproval,
  runsPrograms: (cwd: string) => boolean = repositoryRunsPrograms,
): Promise<Worktree> {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new WorktreeError(`The worktree name "${name}" may only contain letters, digits, "-", "_" and ".".`);
  const repo = await repositoryRoot(cwd, run);
  if (!repo) throw new WorktreeError('A worktree needs a Git repository, and this folder is not in one.');
  const folder = join(repo, '.brain', 'worktrees');
  const path = join(folder, name);
  const branch = `worktree-${name}`;
  if (existsSync(path)) {
    // Taken up again: it started where its branch and the base meet, or else at its own commit.
    const base = await run(['merge-base', 'HEAD', await baseCommit(repo, baseRef, run)], path).catch(() => run(['rev-parse', 'HEAD'], path));
    return { name, path, branch, repo, base, reused: true };
  }
  const base = await baseCommit(repo, baseRef, run);
  const branches = await run(['branch', '--list', branch], repo);
  // A branch of that name left from before is taken up; otherwise a new one starts at the base.
  const add = branches ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, base];
  // Asked before anything is made, so that a refusal leaves nothing behind.
  if (approve && runsPrograms(repo)) await approve(`git ${add.join(' ')}`);
  mkdirSync(folder, { recursive: true });
  // Everything in this folder is another copy of the repository: Git must not list it as new files.
  if (!existsSync(join(folder, '.gitignore'))) writeFileSync(join(folder, '.gitignore'), '*\n');
  await run(add, repo);
  await copyIncluded(repo, path, run);
  return { name, path, branch, repo, base, reused: false };
}

/** True when there is something in the worktree that would be lost with it: changed files, or commits of its own. */
export async function worktreeHasWork(tree: Worktree, run: GitRunner = git): Promise<boolean> {
  try {
    if (await run(['status', '--porcelain'], tree.path)) return true;
    return Number(await run(['rev-list', '--count', `${tree.base}..HEAD`], tree.path)) > 0;
  } catch {
    return true; // when in doubt nothing is thrown away
  }
}

/** Removes a worktree and its branch, with everything in it. */
export async function removeWorktree(tree: Worktree, run: GitRunner = git): Promise<void> {
  await run(['worktree', 'remove', '--force', tree.path], tree.repo);
  // A branch that is gone already is no problem.
  await run(['branch', '-D', tree.branch], tree.repo).catch(() => undefined);
}
