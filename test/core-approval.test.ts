import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Approver, callScope, commandPrefix, commandPrefixes, DENIED, DONT_ASK_DENIED, forbiddenBy, isReadOnlyCommand, linkedAway, PLAN_DENIED, realPath, STOPPED, type ApprovalRequest, type ApproverOptions } from '../src/approval.js';
import type { Choice } from '../src/ui.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** Who decides about an action, and what the user is asked. */

const make = (options: ApproverOptions = {}, interactive = true) => {
  const term = new ScriptedTerminal(interactive);
  const approver = new Approver(term.term, options);
  const denied: string[] = [];
  approver.onDenied = (_request, why) => denied.push(why);
  return { term, approver, denied };
};
/** The labels and keys the last question offered. */
const offered = (choices: Array<Choice<unknown>>) => choices.map((choice) => `${choice.key}:${choice.label}`);

describe('commands', () => {
  it('finds the part of a command that says what it does', () => {
    expect(commandPrefix('git status --short')).toBe('git status');
    expect(commandPrefix('git --version')).toBe('git');
    expect(commandPrefix('ls -la')).toBe('ls');
    expect(commandPrefix('  ')).toBeUndefined();
    expect(commandPrefix('a && b')).toBeUndefined();
    expect(commandPrefixes('FOO=1 sudo git push -f; cd x | env LANG=C npm test $(rm -rf /)')).toEqual(['sudo', 'git', 'git push', 'cd', 'cd x', 'env', 'npm', 'npm test', 'rm', 'rm -rf']);
    expect(commandPrefixes('time   ')).toEqual(['time']);
  });

  it('knows commands that only look', () => {
    expect(isReadOnlyCommand('git log -3')).toBe(true);
    expect(isReadOnlyCommand('git diff --output=x')).toBe(false);
    expect(isReadOnlyCommand('git branch')).toBe(true);
    expect(isReadOnlyCommand('git branch -D x')).toBe(false);
    expect(isReadOnlyCommand('ls; rm x')).toBe(false);
    // PowerShell ends a statement at a carriage return: no control character makes a command simple.
    for (const hidden of ['git status\rRemove-Item -Recurse x', 'pwd\u000bcalc', 'ls\u0085rm x', 'ls\u2028rm x', 'ls\0rm']) expect(isReadOnlyCommand(hidden)).toBe(false);
    expect(isReadOnlyCommand('git\tstatus')).toBe(true);
    // Looking commands that do more: another computer, the environment with its keys, a file written.
    for (const more of ['test-path \\\\x.example\\s', 'dir //host/share', 'gci env:', 'Get-ChildItem "Env:"', 'ls variable:', 'tree -a -o out.txt', 'file -C x', 'git blame --contents secret.txt a.ts']) {
      expect(isReadOnlyCommand(more)).toBe(false);
    }
    expect(isReadOnlyCommand('tree src')).toBe(true);
    // Another computer wherever its address stands, also where PowerShell reads it.
    for (const more of ['ls "\\\\host\\share"', 'gci -Path:\\\\host\\share', 'Get-ChildItem FileSystem::\\\\host\\share', "dir '//host/share'"]) {
      expect(isReadOnlyCommand(more), more).toBe(false);
    }
  });

  it('counts a reading Git command as such only while it stays in the folder and uses no option that does more', () => {
    // Given a path outside the repository, `git diff` compares files there and prints them.
    for (const outside of ['git diff ../../.ssh/id_rsa README.md', 'git diff /etc/passwd /dev/null', 'git diff C:\\Users\\me\\.ssh\\id_rsa a', 'git diff ~/.netrc a', 'git log -- ..', 'git show "../x"', 'git blame src/../../x']) {
      expect(isReadOnlyCommand(outside), outside).toBe(false);
    }
    // Git takes the beginning of a long option, so these are --contents, --output, --no-index and --ext-diff.
    for (const shortened of ['git blame --conte=/etc/passwd a.txt', 'git blame --cont /etc/passwd a', 'git log --outp=x', 'git diff --no-ind a b', 'git diff --ext', "git diff '--textconv'"]) {
      expect(isReadOnlyCommand(shortened), shortened).toBe(false);
    }
    // Ranges, options that switch something off, and paths inside stay reading.
    for (const reading of ['git diff head..main', 'git log head...main --stat', 'git diff --no-ext-diff --no-textconv', 'git diff -- src/a.ts', 'git log --format=%h -- .', 'git status --']) {
      expect(isReadOnlyCommand(reading), reading).toBe(true);
    }
    // Looking anywhere outside asks, as the read tools do: names, sizes and counts are read there too.
    for (const outside of ['ls ~/.ssh', 'ls -la /', 'dir C:\\Users\\me', 'gci -Path:C:\\Users', "Get-ChildItem -Path '..\\..'", 'stat ../.env', 'wc -l ../secrets.txt', 'du --max-depth=1 ~', 'tree --fromfile=/etc/x', 'ls "~/x"']) {
      expect(isReadOnlyCommand(outside), outside).toBe(false);
    }
    for (const inside of ['ls -la', 'ls src', 'dir .\\src', 'gci -Recurse -Filter *.ts', 'du -sh -- .', 'wc -l src/a.ts', 'ls --color=auto', 'which node', 'stat ./a..b']) {
      expect(isReadOnlyCommand(inside), inside).toBe(true);
    }
    // Forbidding rules see the program however it is written, and the commands that others run.
    expect(commandPrefixes('\\rm -rf x; "rm" y; /bin/rm z; C:\\tools\\rm.exe w')).toEqual(['rm', 'rm -rf', 'rm y', 'rm z', 'rm w']);
    expect(commandPrefixes("xargs -n 1 rm < list; timeout 5 rm a; sudo -n rm b; sh -c 'rm -rf c'")).toEqual(['xargs', 'xargs -n', 'rm', 'rm <', 'timeout', 'timeout 5', 'rm a', 'sudo', 'sudo -n', 'rm b', 'sh', 'sh -c', 'rm -rf']);
    expect(commandPrefixes('/ x')).toEqual([]);
    expect(commandPrefixes('git status\rRemove-Item -Recurse x')).toEqual(['git', 'git status', 'remove-item', 'remove-item -recurse']);
  });

  it('finds a forbidden command behind the options of Git, of a wrapper, and behind a shell', async () => {
    const { approver } = make({ deny: ['shell:git push', 'shell:rm', 'shell:del', 'shell:remove-item', 'shell:sudo'] }, false);
    const hidden: Array<[string, string]> = [
      ['git -C . push --force', 'shell:git push'],
      ['git -c core.editor=x --no-pager push', 'shell:git push'],
      ['timeout -s KILL 5 rm -rf x', 'shell:rm'],
      ['xargs -I % rm % < list', 'shell:rm'],
      ['cmd /c del x', 'shell:del'],
      ['cmd.exe /d /c del x', 'shell:del'],
      ['cmd /cdel x', 'shell:del'],
      ['powershell -NoProfile -Command Remove-Item x', 'shell:remove-item'],
      ['pwsh -comm Remove-Item x', 'shell:remove-item'],
      ['bash -lc rm x', 'shell:rm'],
      ['/usr/bin/env bash -c rm x', 'shell:rm'],
      ['sudo -u root ls', 'shell:sudo'],
    ];
    for (const [command, rule] of hidden) expect(await approver.request({ kind: 'shell', subject: command }), command).toBe(forbiddenBy(rule));
    // The value of an option is not the command: `sudo -u rm ls` runs ls as the user "rm".
    expect(commandPrefixes('sudo -u rm ls')).toEqual(['sudo', 'sudo -u', 'ls']);
    expect(commandPrefixes('env -- rm x')).toEqual(['env', 'env --', 'rm', 'rm x']);
    expect(commandPrefixes('git --git-dir')).toEqual(['git']);
    // A shell given no command after its flag, or something else before it, runs a script: that is the command.
    expect(commandPrefixes('sh script.sh -c x')).toEqual(['sh', 'sh script.sh']);
    expect(commandPrefixes('bash -x')).toEqual(['bash', 'bash -x']);
  });
});

describe('what is granted for a while', () => {
  const mkdir = { kind: 'shell' as const, subject: 'mkdir x' };

  it('holds for the work that it was granted to, not for other work at the same time', async () => {
    const { approver } = make({}, false);
    // A sub-agent in the background, granted what its skill allows, waits while the conversation goes on.
    let goOn!: () => void;
    const waiting = new Promise<void>((resolve) => (goOn = resolve));
    const background = approver.withGrants(['shell:mkdir'], async () => (await waiting, approver.request(mkdir)), false);
    expect(await approver.request(mkdir)).toBe(DENIED);
    expect(approver.precheck(mkdir)).toBe('it needs your approval');
    goOn();
    expect(await background).toBeNull();
    // Nested work sees what was granted around it too.
    expect(approver.withGrants(['shell:mkdir'], () => approver.withGrants(['web:example.com'], () => approver.precheck(mkdir)))).toBeNull();
  });

  it('gives what the conversation is granted to work that inherits it, while it does', async () => {
    const { approver } = make({}, false);
    const release = approver.grant(['shell:mkdir']);
    expect(await approver.request(mkdir)).toBeNull();
    expect(await approver.withGrants([], () => approver.request(mkdir))).toBeNull();
    expect(await approver.withGrants([], () => approver.request(mkdir), false)).toBe(DENIED);
    // A sub-agent moved to the background stops inheriting.
    let attached = true;
    const ask = () => approver.withGrants([], () => approver.precheck(mkdir), () => attached);
    expect(ask()).toBeNull();
    attached = false;
    expect(ask()).toBe('it needs your approval');
    release();
    expect(await approver.request(mkdir)).toBe(DENIED);
  });
});

describe('Approver settings', () => {
  it('lets an administrator switch off --yes', () => {
    const { approver } = make({ yes: true, noYes: true });
    expect(approver.autoApprove).toBe(false);
    approver.autoApprove = true;
    expect(approver.autoApprove).toBe(false);
    const free = make().approver;
    free.autoApprove = true;
    expect(free.autoApprove).toBe(true);
  });

  it('adds rules of each kind and shows them', () => {
    const { approver } = make({ allow: [' Web ', 'edit'] });
    approver.add('allow', ['shell:git status']);
    approver.add('ask', ['Web:Example.com']);
    approver.add('deny', ['shell:rm', '']);
    expect(approver.rules).toEqual(['edit', 'shell:git status', 'web']);
    expect(approver.limits).toEqual({ deny: ['shell:rm'], ask: ['web:example.com'] });
  });

  it('says without asking whether something may happen now', () => {
    const { approver } = make({ allow: ['shell:npm test'], deny: ['web:evil.com'], ask: ['shell:npm publish'] });
    expect(approver.precheck({ kind: 'web', subject: 'api.evil.com' })).toBe('the rule "web:evil.com" forbids it');
    expect(approver.precheck({ kind: 'shell', subject: 'npm test' })).toBeNull();
    expect(approver.precheck({ kind: 'shell', subject: 'npm publish' })).toBe('it needs your approval');
    expect(approver.precheck({ kind: 'edit', subject: 'a' })).toBe('it needs your approval');
    approver.mode = 'plan';
    expect(approver.precheck({ kind: 'shell', subject: 'npm test' })).toBe('plan mode is on');
    expect(approver.precheck({ kind: 'web', subject: 'example.com' })).toBe('it needs your approval');
  });

  it('grants rules for a while, also the same rule twice', async () => {
    const { approver } = make({}, false);
    const one = approver.grant(['shell:npm test']);
    const two = approver.grant(['shell:npm test']);
    expect(await approver.request({ kind: 'shell', subject: 'npm test -- -u' })).toBeNull();
    one();
    expect(await approver.request({ kind: 'shell', subject: 'npm test' })).toBeNull();
    two();
    two(); // taking back twice changes nothing
    expect(await approver.request({ kind: 'shell', subject: 'npm test' })).toBe(DENIED);
  });

  it('lets files in a free folder change without asking, unless a rule forbids it', async () => {
    const { approver } = make({ deny: ['edit'] }, false);
    approver.allowFolder('C:\\notes');
    approver.allowFolder('C:\\notes');
    expect(await approver.request({ kind: 'edit', subject: 'c:/Notes/MEMORY.md' })).toBe(forbiddenBy('edit'));
    const free = make({}, false).approver;
    free.allowFolder('C:\\notes');
    expect(await free.request({ kind: 'edit', subject: 'C:\\notes\\a.md' })).toBeNull();
    expect(await free.request({ kind: 'edit', subject: 'C:\\notesX\\a.md' })).toBe(DENIED);
  });

  it('handles one request at a time, and goes on after one that failed', async () => {
    const { approver } = make({ yes: true });
    const failing = approver.exclusive(async () => {
      throw new Error('question failed');
    });
    const after = approver.exclusive(async () => 'asked');
    await expect(failing).rejects.toThrow('question failed');
    expect(await after).toBe('asked');
    // A hook that fails leaves the question to the user; a question that fails does not block the next one.
    const asking = make();
    asking.approver.onPermissionRequest = async () => {
      throw new Error('hook broke');
    };
    asking.term.answers = [() => {
      throw new Error('terminal gone');
    }, 'yes'];
    await expect(asking.approver.request({ kind: 'edit', subject: 'x' })).rejects.toThrow('terminal gone');
    expect(await asking.approver.request({ kind: 'edit', subject: 'x' })).toBeNull();
  });
});

describe('a folder free for its asker', () => {
  it('lets changes there pass without a question, also in plan mode, but not past a rule that forbids them', async () => {
    const notes = resolve('/notes/helper');
    const { approver } = make({}, false);
    expect(await approver.request({ kind: 'edit', subject: join(notes, 'MEMORY.md'), freeIn: notes })).toBeNull();
    expect(await approver.request({ kind: 'edit', subject: resolve('/notes/other.md'), freeIn: notes })).toBe(DENIED);
    expect(await approver.request({ kind: 'edit', subject: join(notes, 'MEMORY.md'), freeIn: notes, mode: 'plan' })).toBeNull();
    expect(await approver.request({ kind: 'edit', subject: resolve('/notes/other.md'), freeIn: notes, mode: 'plan' })).toBe(PLAN_DENIED);
    const strict = make({ deny: ['edit'] }, false).approver;
    expect(await strict.request({ kind: 'edit', subject: join(notes, 'MEMORY.md'), freeIn: notes })).toBe(forbiddenBy('edit'));
  });

  it('tells a folder reached through a link that leads elsewhere from one that is not', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'brain-linked-')));
    try {
      mkdirSync(join(base, 'real', 'a'), { recursive: true });
      symlinkSync(join(base, 'real'), join(base, 'link'), 'junction');
      expect(linkedAway(join(base, 'real', 'a', 'not-yet'), base)).toBe(false);
      expect(linkedAway(base, base)).toBe(false);
      expect(linkedAway(join(base, 'link', 'a'), base)).toBe(true);
      expect(linkedAway(join(base, 'link', 'missing'), base)).toBe(true);
      expect(linkedAway(join(base, '..', 'x'), base)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('"accept edits" and where it holds', () => {
  it('changes files of the project without asking, never outside it, in its Git and settings folders, through a link, or in brain\'s own folder', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'brain-edits-')));
    try {
      const project = join(base, 'project');
      const outside = join(base, 'outside');
      const settings = join(project, 'brain-settings');
      for (const dir of [join(project, 'src'), outside, settings]) mkdirSync(dir, { recursive: true });
      symlinkSync(outside, join(project, 'out'), 'junction');
      const { approver } = make({}, false);
      approver.mode = 'edits';
      // Until a limit is set, the mode holds everywhere, also for a change without a path.
      expect(await approver.request({ kind: 'edit' })).toBeNull();
      approver.limitEdits(() => [project], [settings]);
      expect(await approver.request({ kind: 'edit', subject: join(project, 'src', 'new', 'a.ts') })).toBeNull();
      for (const subject of [join(outside, 'x'), join(project, '.git', 'config'), join(project, 'src', '.Claude', 'settings.json'), join(settings, 'config.json'), join(project, 'out', 'x')]) {
        expect(await approver.request({ kind: 'edit', subject })).toBe(DENIED);
      }
      expect(await approver.request({ kind: 'edit' })).toBe(DENIED);
      // A worktree of the session is a copy of the project: its files change as the project's do, its Git and settings folders do not.
      const tree = join(project, '.brain', 'worktrees', 'task-1');
      expect(await approver.request({ kind: 'edit', subject: join(tree, 'src', 'a.ts') })).toBeNull();
      for (const subject of [join(tree, '.git'), join(tree, '.claude', 'settings.json'), join(tree, 'src', '.git', 'hooks', 'x'), tree, join(project, '.brain', 'worktrees', 'x'), join(project, '.brain', 'memory', 'a', 'b')]) {
        expect(await approver.request({ kind: 'edit', subject }), subject).toBe(DENIED);
      }
      // A sub-agent in "acceptEdits" is held to the same places.
      approver.mode = 'ask';
      expect(await approver.request({ kind: 'edit', subject: join(project, 'src', 'b.ts'), mode: 'acceptEdits' })).toBeNull();
      expect(await approver.request({ kind: 'edit', subject: join(outside, 'y'), mode: 'acceptEdits' })).toBe(DENIED);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('finds where a path really is, also on a disk that is not there', () => {
    expect(realPath(join(tmpdir(), 'brain-not-there', 'x'))).toBe(join(realpathSync.native(tmpdir()), 'brain-not-there', 'x'));
    const missing = resolve('/nowhere/at/all');
    expect(realPath(missing, () => { throw new Error('no such disk'); })).toBe(missing);
  });
});

describe('rules that allow', () => {
  it('covers subdomains only for rules that forbid or ask', async () => {
    const { approver } = make({ allow: ['web:example.com'], ask: ['web:secret.org'] }, false);
    expect(await approver.request({ kind: 'web', subject: 'Example.com' })).toBeNull();
    expect(await approver.request({ kind: 'web', subject: 'docs.example.com' })).toBe(DENIED);
    const strict = make({ deny: ['web:example.com'] }, false).approver;
    expect(await strict.request({ kind: 'web', subject: 'docs.example.com' })).toBe(forbiddenBy('web:example.com'));
    expect(await strict.request({ kind: 'web', subject: 'example.com' })).toBe(forbiddenBy('web:example.com'));
    expect(await strict.request({ kind: 'web' })).toBe(DENIED);
    // A port, or the dot that closes a full name, does not make another host for a rule that forbids.
    for (const subject of ['example.com:8443', 'example.com.', 'docs.example.com.:443', 'EXAMPLE.COM..']) {
      expect(await strict.request({ kind: 'web', subject }), subject).toBe(forbiddenBy('web:example.com'));
    }
    expect(await strict.request({ kind: 'web', subject: 'example.community' })).toBe(DENIED);
    const onePort = make({ deny: ['web:example.com:8443', 'web:[::1]'] }, false).approver;
    expect(await onePort.request({ kind: 'web', subject: 'example.com:8443' })).toBe(forbiddenBy('web:example.com:8443'));
    expect(await onePort.request({ kind: 'web', subject: '[::1]:8080' })).toBe(forbiddenBy('web:[::1]'));
    // A rule that allows still names exactly one host.
    expect(await approver.request({ kind: 'web', subject: 'example.com:8443' })).toBe(DENIED);
  });

  it('allows an MCP tool by itself or by its server, and reading by folder', async () => {
    const { approver } = make({ allow: ['mcp:github/search', 'mcp:files', 'read:C:\\shared'] }, false);
    expect(await approver.request({ kind: 'mcp', subject: 'GitHub/Search', group: 'github' })).toBeNull();
    expect(await approver.request({ kind: 'mcp', subject: 'github/create', group: 'github' })).toBe(DENIED);
    expect(await approver.request({ kind: 'mcp', subject: 'files/read', group: 'Files' })).toBeNull();
    expect(await approver.request({ kind: 'mcp', subject: 'other/x' })).toBe(DENIED);
    expect(await approver.request({ kind: 'read', subject: 'c:/shared/deep/file' })).toBeNull();
    expect(await approver.request({ kind: 'read', subject: 'C:\\elsewhere' })).toBe(DENIED);
  });

  it('allows reading a folder that the rule names by another spelling: a link, or the short 8.3 name of Windows', async () => {
    const top = mkdtempSync(join(tmpdir(), 'brain-read-rule-'));
    try {
      const shared = join(top, 'shared');
      mkdirSync(join(shared, 'deep'), { recursive: true });
      symlinkSync(shared, join(top, 'other-name'), 'junction');
      // The tools ask about a file where it really is; the rule names the folder as the user typed it.
      const { approver } = make({ allow: [`read:${join(top, 'other-name')}`, 'read://host/share'] }, false);
      expect(await approver.request({ kind: 'read', subject: join(realpathSync.native(shared), 'deep', 'file') })).toBeNull();
      expect(await approver.request({ kind: 'read', subject: realpathSync.native(top) })).toBe(DENIED);
      // A rule for a folder on another computer is not looked up for that: Windows would log on there.
      expect(await approver.request({ kind: 'read', subject: '//host/share/a' })).toBeNull();
      expect(await approver.request({ kind: 'read', subject: '//host/other' })).toBe(DENIED);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  it('lets sandboxed and read-only commands run, and file changes in "edits" mode', async () => {
    const { approver } = make({}, false);
    expect(await approver.request({ kind: 'shell', subject: 'make all', sandboxed: true })).toBeNull();
    expect(await approver.request({ kind: 'shell', subject: 'git status' })).toBeNull();
    expect(await approver.request({ kind: 'shell' })).toBe(DENIED);
    approver.mode = 'edits';
    expect(await approver.request({ kind: 'edit', subject: 'a' })).toBeNull();
    expect(await approver.request({ kind: 'shell', subject: 'make' })).toBe(DENIED);
  });
});

describe('plan mode and the modes of sub-agents', () => {
  it('allows only what changes nothing in plan mode', async () => {
    const { approver, denied } = make({ yes: true });
    approver.mode = 'plan';
    expect(await approver.request({ kind: 'edit', subject: 'a' })).toBe(PLAN_DENIED);
    expect(await approver.request({ kind: 'shell', subject: 'make' })).toBe(PLAN_DENIED);
    expect(await approver.request({ kind: 'shell' })).toBe(PLAN_DENIED);
    expect(await approver.request({ kind: 'shell', subject: 'git status' })).toBeNull();
    expect(await approver.request({ kind: 'mcp', subject: 's/t' })).toBe(PLAN_DENIED);
    expect(await approver.request({ kind: 'mcp', subject: 's/t', readOnly: true })).toBeNull();
    expect(await approver.request({ kind: 'web', subject: 'x.org' })).toBeNull();
    expect(await approver.request({ kind: 'read', subject: '/x' })).toBeNull();
    expect(denied).toEqual([PLAN_DENIED, PLAN_DENIED, PLAN_DENIED, PLAN_DENIED]);
  });

  it('follows the permission mode of a sub-agent', async () => {
    const { approver } = make({}, false);
    expect(await approver.request({ kind: 'edit', subject: 'a', mode: 'plan' })).toBe(PLAN_DENIED);
    expect(await approver.request({ kind: 'edit', subject: 'a', mode: 'acceptEdits' })).toBeNull();
    expect(await approver.request({ kind: 'shell', subject: 'make', mode: 'acceptEdits' })).toBe(DENIED);
    expect(await approver.request({ kind: 'shell', subject: 'make', mode: 'bypassPermissions' })).toBeNull();
    expect(await approver.request({ kind: 'shell', subject: 'make', mode: 'dontAsk' })).toBe(DONT_ASK_DENIED);
  });

  it('refuses in "don\'t ask" mode what would need a question, and still shows the change', async () => {
    const { approver, term } = make();
    approver.dontAsk = true;
    expect(await approver.request({ kind: 'edit', subject: 'a', details: 'THE DIFF', showAlways: true })).toBe(DONT_ASK_DENIED);
    expect(await approver.request({ kind: 'edit', subject: 'a', details: 'HIDDEN' })).toBe(DONT_ASK_DENIED);
    expect(term.logs).toEqual(['THE DIFF']);
  });
});

describe('hooks, the editor and an approval tool', () => {
  it('follows a hook that decided about the call: allow, or ask in any case', async () => {
    const { approver, term } = make({ yes: true }, false);
    const shown = { kind: 'edit' as const, subject: 'a', details: 'DIFF', showAlways: true };
    expect(await callScope.run({ decision: 'allow' }, () => make({}, false).approver.request({ kind: 'shell', subject: 'make' }))).toBeNull();
    expect(await approver.request(shown)).toBeNull();
    expect(term.logs).toEqual(['DIFF']);
    expect(await callScope.run({ decision: 'ask' }, () => approver.request({ kind: 'shell', subject: 'make' }))).toBe(DENIED);
    expect(term.text).toContain('(the rule "a hook" asks for a question each time)');
  });

  it('lets a PermissionRequest hook allow or deny before the user is asked', async () => {
    const { approver, term } = make({}, false);
    const answers: Array<{ behavior: 'allow' | 'deny'; message?: string } | undefined> = [{ behavior: 'allow' }, { behavior: 'allow' }, { behavior: 'deny', message: 'not now' }, { behavior: 'deny' }];
    const scopes: unknown[] = [];
    approver.onPermissionRequest = async (_request, scope) => {
      scopes.push(scope);
      return answers.shift();
    };
    expect(await callScope.run({ tool: 'write_file', toolUseId: 't1' }, () => approver.request({ kind: 'edit', subject: 'a', details: 'SHOWN' }))).toBeNull();
    expect(await approver.request({ kind: 'edit', subject: 'a' })).toBeNull();
    expect(await approver.request({ kind: 'edit', subject: 'a' })).toBe('A hook of the user denied this: not now Do not retry it; continue differently.');
    expect(await approver.request({ kind: 'edit', subject: 'a' })).toBe('A hook of the user denied this. Do not retry it; continue differently.');
    expect(term.logs).toEqual(['SHOWN']);
    expect(scopes[0]).toEqual({ tool: 'write_file', toolUseId: 't1' });
  });

  it('shows a file change in the editor, and asks in the terminal when that does not work', async () => {
    const { approver, term } = make();
    const verdicts: Array<'accepted' | 'rejected' | undefined | Error> = ['accepted', 'rejected', undefined, new Error('editor gone')];
    approver.reviewInEditor = async () => {
      const next = verdicts.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    const prompts: string[] = [];
    approver.onPrompt = (message) => prompts.push(message);
    const change = { kind: 'edit' as const, subject: 'a.ts', proposed: 'new' };
    expect(await approver.request(change)).toBeNull();
    expect(await approver.request(change)).toBe(DENIED);
    term.answers = ['yes', 'no'];
    expect(await approver.request(change)).toBeNull();
    expect(await approver.request(change)).toBe(DENIED);
    expect(prompts[0]).toBe('brain wants to change a.ts; the change is shown in your editor');
    expect(prompts.at(-1)).toBe('brain needs your approval to change a file: a.ts');
    // A sub-agent in the background, or a change without content, is asked about in the terminal.
    term.answers = ['yes', 'yes'];
    expect(await approver.request({ ...change, asker: 'helper' })).toBeNull();
    expect(await approver.request({ kind: 'edit', subject: 'a.ts' })).toBeNull();
    expect(verdicts).toEqual([]);
  });

  it('decides nothing once the turn was stopped, also while a change was shown in the editor', async () => {
    const { approver, term, denied } = make();
    const stop = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    // The user accepts in the editor only after the turn was stopped there.
    approver.reviewInEditor = async (_file, _proposed, signal) => {
      signals.push(signal);
      stop.abort();
      return 'accepted';
    };
    const change = { kind: 'edit' as const, subject: 'a.ts', proposed: 'new' };
    expect(await callScope.run({ signal: stop.signal }, () => approver.request(change))).toBe(STOPPED);
    expect(signals).toEqual([stop.signal]);
    // Stopped before the question: nobody is asked.
    term.answers = ['yes'];
    expect(await callScope.run({ signal: stop.signal }, () => approver.request({ kind: 'shell', subject: 'npm publish' }))).toBe(STOPPED);
    expect(term.answers).toEqual(['yes']);
    expect(signals).toHaveLength(1);
    expect(denied).toEqual([STOPPED, STOPPED]);
  });

  it('asks an approval tool instead of the user', async () => {
    const { approver } = make();
    const verdicts: Array<{ behavior: 'allow' | 'deny'; message?: string } | Error | string> = [{ behavior: 'allow' }, { behavior: 'deny', message: 'too risky' }, { behavior: 'deny' }, new Error('offline'), 'plain'];
    approver.promptTool = async () => {
      const next = verdicts.shift()!;
      if (next instanceof Error || typeof next === 'string') throw next;
      return next;
    };
    const request: ApprovalRequest = { kind: 'shell', subject: 'make' };
    expect(await approver.request(request)).toBeNull();
    expect(await approver.request(request)).toBe('This was denied: too risky Do not retry it; continue differently.');
    expect(await approver.request(request)).toBe('This was denied. Do not retry it; continue differently.');
    expect(await approver.request(request)).toBe('This was denied: the approval tool failed: offline Do not retry it; continue differently.');
    expect(await approver.request(request)).toBe('This was denied: the approval tool failed: plain Do not retry it; continue differently.');
  });
});

describe('asking the user', () => {
  it('refuses where there is no terminal, and says how to allow it', async () => {
    const { approver, term } = make({ ask: ['web'] }, false);
    expect(await approver.request({ kind: 'shell', subject: 'make' })).toBe(DENIED);
    expect(term.logs.at(-1)).toContain('Denied: shell commands need approval and there is no terminal to ask. Pass --yes or --allow shell.');
    expect(await approver.request({ kind: 'web', subject: 'x.org' })).toBe(DENIED);
    expect(term.logs.at(-1)).toContain('(the rule "web" asks for a question each time)');
  });

  it('offers to allow a command for the session, but never a risky or chained one', async () => {
    const { approver, term } = make();
    let choices: Array<Choice<unknown>> = [];
    term.answers = [
      (offeredChoices: Array<Choice<unknown>>) => ((choices = offeredChoices), 'shell:npm test'),
      (offeredChoices: Array<Choice<unknown>>) => ((choices = offeredChoices), 'yes'),
      (offeredChoices: Array<Choice<unknown>>) => ((choices = offeredChoices), 'yes'),
    ];
    expect(await approver.request({ kind: 'shell', subject: 'npm test', details: 'DETAILS' })).toBeNull();
    expect(offered(choices)).toEqual(['y:Yes', 'a:Yes, and don\'t ask again for "npm test" commands this session', 'n:No']);
    expect(term.logs.slice(0, 2)).toEqual(['DETAILS', '']);
    expect(await approver.request({ kind: 'shell', subject: 'npm test --watch' })).toBeNull(); // allowed from now on
    expect(await approver.request({ kind: 'shell', subject: 'rm -rf build' })).toBeNull();
    expect(offered(choices)).toEqual(['y:Yes', 'n:No']);
    expect(await approver.request({ kind: 'shell', subject: 'a | b' })).toBeNull();
    expect(offered(choices)).toEqual(['y:Yes', 'n:No']);
  });

  it('offers a rule for the tool and one for its server', async () => {
    const { approver, term } = make();
    let choices: Array<Choice<unknown>> = [];
    term.answers = [(offeredChoices: Array<Choice<unknown>>) => ((choices = offeredChoices), 'mcp:github')];
    expect(await approver.request({ kind: 'mcp', subject: 'github/search', group: 'GitHub' })).toBeNull();
    expect(offered(choices)).toEqual(['y:Yes', "a:Yes, and don't ask again for this tool this session", "e:Yes, and don't ask again for any tool of GitHub this session", 'n:No']);
    expect(await approver.request({ kind: 'mcp', subject: 'github/other', group: 'github' })).toBeNull();
    term.answers = [(offeredChoices: Array<Choice<unknown>>) => ((choices = offeredChoices), 'no')];
    expect(await approver.request({ kind: 'mcp', subject: 'lone/tool' })).toBe(DENIED);
    expect(offered(choices)).toEqual(['y:Yes', "a:Yes, and don't ask again for this tool this session", 'n:No']);
  });

  it('offers rules for a folder, a host and every change of a kind', async () => {
    const { approver, term } = make();
    const seen: string[][] = [];
    const record = (answer: unknown) => (offeredChoices: Array<Choice<unknown>>) => (seen.push(offered(offeredChoices)), answer);
    term.answers = [record('read'), record('yes'), record('edit')];
    expect(await approver.request({ kind: 'read', subject: 'C:\\other' })).toBeNull();
    expect(seen[0]).toEqual(['y:Yes', "a:Yes, and don't ask again for anything in C:\\other this session", "e:Yes, and don't ask again for any reads outside the project folder this session", 'n:No']);
    expect(await approver.request({ kind: 'read', subject: 'D:\\x' })).toBeNull(); // every read is allowed now
    expect(await approver.request({ kind: 'web', subject: 'example.com' })).toBeNull();
    expect(seen[1]).toEqual(['y:Yes', "a:Yes, and don't ask again for example.com this session", "e:Yes, and don't ask again for any web requests this session", 'n:No']);
    expect(await approver.request({ kind: 'edit', subject: 'a.ts' })).toBeNull();
    expect(seen[2]).toEqual(['y:Yes', "a:Yes, and don't ask again for any file changes this session", 'n:No']);
    expect(await approver.request({ kind: 'edit', subject: 'b.ts' })).toBeNull();
    expect(seen).toHaveLength(3);
  });

  it('offers only yes and no where a rule asks each time, and takes no answer as no', async () => {
    const { approver, term, denied } = make({ ask: ['web:example.com'] });
    let choices: Array<Choice<unknown>> = [];
    term.answers = [(offeredChoices: Array<Choice<unknown>>) => ((choices = offeredChoices), null)];
    expect(await approver.request({ kind: 'web', subject: 'example.com' })).toBe(DENIED);
    expect(offered(choices)).toEqual(['y:Yes', 'n:No']);
    expect(term.logs.at(-1)).toContain('Allow this web request?');
    expect(denied).toEqual([DENIED]);
  });

  it('names a sub-agent in the background that asks', async () => {
    const { approver, term } = make();
    const prompts: string[] = [];
    approver.onPrompt = (message) => prompts.push(message);
    term.answers = ['yes', 'yes'];
    expect(await approver.request({ kind: 'shell', subject: 'make', asker: 'helper' })).toBeNull();
    expect(term.text).toContain('The sub-agent "helper" in the background wants to run a command');
    expect(term.text).toContain(': make');
    expect(await approver.request({ kind: 'web', asker: 'helper' })).toBeNull();
    expect(term.logs.at(-1)).toMatch(/wants to use the web$/);
    expect(prompts).toEqual(['brain needs your approval to run a command: make', 'brain needs your approval to use the web']);
  });
});
