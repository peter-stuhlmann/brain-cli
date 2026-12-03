import { existsSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { realPath, type Approval } from '../approval.js';
import { pc } from '../ui.js';
import { createWorktree, randomName, removeWorktree, worktreeHasWork, WorktreeError, type CheckoutApproval, type Worktree } from '../worktree.js';
import { AgentError } from './errors.js';
import type { AgentOptions } from './options.js';
import type { SessionHooks } from './session-hooks.js';

/** What making and removing worktrees needs of the session: the hooks of the user may do it in place of Git. */
export interface WorktreeMaker {
  readonly opts: Pick<AgentOptions, 'cwd' | 'worktreeBase'>;
  readonly hooks: Pick<SessionHooks, 'inForce' | 'run'>;
}

/**
 * Makes a worktree. Hooks for "WorktreeCreate" take that over when there are any (for other
 * version control than Git, say): the last line a hook prints is the folder it made.
 */
export async function createWorktreeWithHooks({ opts, hooks }: WorktreeMaker, name: string, approve?: CheckoutApproval): Promise<Worktree> {
  if (!hooks.inForce()?.WorktreeCreate?.length) return createWorktree(opts.cwd, name, opts.worktreeBase, undefined, approve);
  const made = await hooks.run('WorktreeCreate', { name });
  if (made.blocked) throw new AgentError(`a hook refused: ${made.reason}`);
  const path = made.output.trim().split(/\r?\n/).pop()?.trim();
  if (!path || !existsSync(path)) throw new AgentError(`the hook for WorktreeCreate did not print the folder it made${path ? ` (it printed "${path}", which does not exist)` : ''}`);
  return { name, path, branch: '', repo: opts.cwd, base: '', reused: false };
}

/**
 * The folder of the copy that stands where `folder` stands in the original, or the top of the copy
 * when it has none. Git names the repository where it really is, the session its folder perhaps
 * through a link or by the short 8.3 name of Windows: both are compared where they really are, and
 * the way never leads out of the copy.
 */
export function folderInCopy(tree: Pick<Worktree, 'path' | 'repo'>, folder: string): string {
  const way = relative(realPath(tree.repo), realPath(folder));
  if (way.startsWith('..') || isAbsolute(way)) return tree.path;
  const inCopy = join(tree.path, way);
  return existsSync(inCopy) ? inCopy : tree.path;
}

/** Asks the user before a worktree the model wants is checked out with programs of the repository's own. */
export function checkoutApproval(approver: Approval): CheckoutApproval {
  return async (command) => {
    const denial = await approver.request({ kind: 'shell', subject: command, details: `  ${pc.dim("checking it out starts programs that the repository's own Git config names (filters)")}` });
    if (denial) throw new WorktreeError(denial);
  };
}

/** Removes a worktree; hooks for "WorktreeRemove" do it in place of Git when there are any. */
export async function removeWorktreeWithHooks({ hooks }: WorktreeMaker, tree: Worktree): Promise<void> {
  if (!hooks.inForce()?.WorktreeRemove?.length) return removeWorktree(tree);
  await hooks.run('WorktreeRemove', { worktree_path: tree.path, name: tree.name });
}

/** What moving the session into a worktree of its own (enter_worktree, exit_worktree) needs of the session. */
export interface WorktreeHost {
  /** The folder the session works in. */
  cwd(): string;
  changeDirectory(dir: string): Promise<void>;
  makeWorktree(name: string): Promise<Worktree>;
  dropWorktree(tree: Worktree): Promise<void>;
  approver: Approval;
}

/** The worktree the session moved into, and the folder it came from. */
export class SessionWorktree {
  private entered?: { tree: Worktree; from: string };

  constructor(private host: WorktreeHost) {}

  /** Moves the session into a new worktree, into the same folder of the copy where there is one. Returns what the model is told. */
  async enter(name: string | undefined): Promise<string> {
    if (this.entered) return `The session is in the worktree ${this.entered.tree.path} already.`;
    const tree = await this.host.makeWorktree(name?.replace(/[^\w.-]/g, '-') || randomName());
    const from = this.host.cwd();
    this.entered = { tree, from };
    await this.host.changeDirectory(folderInCopy(tree, from));
    return `The session works in the worktree ${tree.path}${tree.branch ? ` on the branch ${tree.branch}` : ''} now. exit_worktree goes back.`;
  }

  /**
   * Goes back to the folder the session came from, and keeps the worktree or removes it. Changes in
   * it are only thrown away when the model says so, and the user agrees.
   */
  async exit(action: 'keep' | 'remove', discard: boolean): Promise<string> {
    const entered = this.entered;
    if (!entered) return 'The session did not enter a worktree with enter_worktree, so there is nothing to leave.';
    const { tree, from } = entered;
    if (action === 'remove' && (await worktreeHasWork(tree))) {
      if (!discard) throw new AgentError(`The worktree ${tree.path} holds changes. Keep it, or pass discard_changes to throw them away.`);
      const denial = await this.host.approver.request({ kind: 'shell', subject: `git worktree remove --force ${tree.path}`, details: `  ${pc.dim('removes the worktree with its changes:')} ${tree.path}` });
      if (denial) return denial;
    }
    this.entered = undefined;
    await this.host.changeDirectory(from);
    if (action === 'keep') return `Back in ${from}. The worktree stays in ${tree.path}${tree.branch ? ` (branch ${tree.branch})` : ''}.`;
    await this.host.dropWorktree(tree);
    return `Back in ${from}. The worktree was removed.`;
  }
}
