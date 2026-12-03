import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';

/**
 * What a repository can make Git run. Commands that only read, such as `git status` or `git diff`,
 * still start programs that the repository's own config names: a file system monitor, an external
 * diff, a text converter or a filter. A repository that came as an archive, with its `.git` folder,
 * brings that config along. The user's own config (global, system) is the user's and counts as safe.
 */

/**
 * Settings that make reading commands of Git start a program. The programs of `gpg` check the
 * signatures that `git log` and `git show` print (with `log.showSignature`, or as asked).
 */
const RUNS_PROGRAM =
  /^(core\.fsmonitor|core\.pager|core\.sshcommand|diff\.external|diff\..+\.(textconv|command)|filter\..+\.(clean|smudge|process)|pager\..+|interactive\.difffilter|gpg\.(.+\.)?program|gpg\.ssh\.defaultkeycommand)=/;

/**
 * Options that keep brain's own calls of Git from starting what the repository names: the file
 * system monitor of its config, and its hooks, which a folder that holds none stands in for. Making
 * a worktree runs the hook `post-checkout`, removing one `reference-transaction`.
 */
export const QUIET_GIT = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`];

/**
 * Whether the config of the repository in `cwd` (its local and worktree config, with what they
 * include) names a program that reading commands start. True as well when Git cannot say.
 */
export function repositoryRunsPrograms(cwd: string, run: typeof spawnSync = spawnSync): boolean {
  const result = run('git', [...QUIET_GIT, 'config', '--list', '--show-scope', '--includes'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (result.status !== 0) return true;
  return String(result.stdout)
    .split('\n')
    .some((line) => {
      const [scope, setting = ''] = line.split('\t');
      return (scope === 'local' || scope === 'worktree') && RUNS_PROGRAM.test(setting.toLowerCase());
    });
}
