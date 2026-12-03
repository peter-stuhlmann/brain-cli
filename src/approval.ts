import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { errorText } from './agent/errors.js';
import { repositoryRunsPrograms } from './git-config.js';
import { showable } from './text.js';
import { pc, type Choice, type Terminal } from './ui.js';

/**
 * What is known about the tool call during which an approval is asked for. Whoever runs the
 * call sets it around the call, so that it holds for exactly that call and nothing beside it.
 */
export interface CallScope {
  /** The tool that is being called, and with what. */
  tool?: string;
  input?: unknown;
  /** The id of the call, as the model gave it. */
  toolUseId?: string;
  /** What a hook decided about this call: let it happen without a question, or ask in any case. */
  decision?: 'allow' | 'ask';
  /** Stops the call: a request still waiting is then refused, and a change shown in the editor taken back. */
  signal?: AbortSignal;
}
export const callScope = new AsyncLocalStorage<CallScope>();

/** `read` is reading outside the project folder; inside it, reading needs no approval. */
export type ApprovalKind = 'edit' | 'shell' | 'web' | 'mcp' | 'read';

/**
 * How much brain may do without asking:
 * - ask:   asks before file changes, shell commands, web requests and MCP tool calls
 * - edits: file changes are applied without asking; the rest still asks
 * - plan:  nothing is changed and no command runs; the model only investigates and proposes
 */
export type Mode = 'ask' | 'edits' | 'plan';

export const MODES: Mode[] = ['ask', 'edits', 'plan'];
export const MODE_LABEL: Record<Mode, string> = {
  ask: 'asks before changes',
  edits: 'applies edits without asking',
  plan: 'plan mode, read-only',
};

export const DENIED = 'The user denied this action. Do not retry it; ask what to do instead or continue differently.';
export const DONT_ASK_DENIED =
  'This was refused: it would need the approval of the user, and this session does not ask (don\'t-ask mode). Only what the rules allow can be done. Do not retry it; continue differently, or tell the user what you would need.';
export const STOPPED = 'The turn was stopped before this was decided, so it did not happen.';
export const PLAN_DENIED =
  'Plan mode is on: nothing may be changed and no command may be run. Investigate with the read-only tools and present your plan to the user.';
/** What a call is answered with when a rule forbids it; the rule follows. */
export const FORBIDDEN = 'A rule set by the user or an administrator forbids this';
export const forbiddenBy = (rule: string) => `${FORBIDDEN} (${rule}). Do not retry it and do not try to reach the same thing another way; say so if it blocks the task.`;

const LABEL: Record<ApprovalKind, string> = {
  edit: 'file changes',
  shell: 'shell commands',
  web: 'web requests',
  mcp: 'MCP tool calls',
  read: 'reads outside the project folder',
};
const WANTS: Record<ApprovalKind, string> = {
  edit: 'to change a file',
  shell: 'to run a command',
  web: 'to use the web',
  mcp: 'to call a tool',
  read: 'to read outside the project folder',
};
const QUESTION: Record<ApprovalKind, string> = {
  edit: 'Apply this change?',
  shell: 'Run this command?',
  web: 'Allow this web request?',
  mcp: 'Allow this tool call?',
  read: 'Read this, outside the project folder?',
};

/** Programs whose first argument names the actual action, e.g. "git status" or "npm test". */
const TWO_WORD = new Set(
  'git npm pnpm yarn npx bun deno cargo go docker kubectl dotnet pip pip3 python python3 py node make gh brew composer php uv gradle mvn'.split(' '),
);
/**
 * Never offered as a "don't ask again" rule: commands that destroy, and those that run whatever
 * else they are given (a rule for `find` would also allow `find -exec`, one for `sh` any script).
 */
const RISKY = new Set(
  [
    'rm rmdir del erase rd remove-item ri sudo su doas dd mkfs format shutdown reboot chmod chown kill taskkill stop-process',
    'find sed awk gawk xargs sh bash zsh fish dash ksh pwsh powershell cmd env eval exec iex invoke-expression start-process perl ruby',
    'curl wget invoke-webrequest iwr invoke-restmethod irm',
  ]
    .join(' ')
    .split(' '),
);
/**
 * Commands that only look at things. They run without a question, like the read tools do.
 * READ_ONLY matches by the first one or two words, READ_ONLY_EXACT only the whole command
 * (`git branch` lists branches, but `git branch -D x` deletes one).
 *
 * Commands that print file contents (cat, type, Get-Content) are left out on purpose: they
 * would read files outside the project without the question that read_file asks.
 */
const READ_ONLY = new Set([
  ...'ls dir pwd wc which where whoami uname tree file stat df du'.split(' '),
  ...'get-childitem gci get-location gl get-date get-item gi test-path get-command gcm'.split(' '),
  ...['git status', 'git diff', 'git log', 'git show', 'git rev-parse', 'git ls-files', 'git blame', 'git describe'],
]);
/** Git options that write a file, run a program or read files outside the repository. */
const GIT_RISKY_OPTIONS = ['output', 'no-index', 'ext-diff', 'textconv', 'contents'];
/** A place outside the folder: absolute, from the home folder, or up from it. */
const LEAVES_FOLDER = /^([\\/~]|[a-z]:|\.\.([\\/]|$))|[\\/]\.\.([\\/]|$)/;

/**
 * Whether an argument names a place outside the folder, also as the value of an option
 * (`-Path:C:\x`, `--dir=/etc`). Looking there asks, as the read tools do: `ls ~/.ssh` lists what
 * is outside, and given such a path `git diff` compares files outside the repository and prints them.
 */
function leavesFolder(quoted: string): boolean {
  const word = quoted.replace(/^['"]|['"]$/g, '');
  const place = word.startsWith('-') ? /^-+[^:=]*[:=](.+)$/.exec(word)?.[1] : word;
  return place !== undefined && LEAVES_FOLDER.test(place.replace(/^['"]/, ''));
}

/**
 * Whether the options of a reading Git command make it do more: one that writes, runs or reads
 * outside (Git takes any beginning of a long option that names only one, so `--conte` is `--contents`).
 */
function gitDoesMore(words: string[]): boolean {
  return words.slice(2).some((quoted) => {
    const word = quoted.replace(/^['"]|['"]$/g, '');
    if (!word.startsWith('--')) return false;
    const name = word.slice(2).split('=')[0]!;
    return name !== '' && GIT_RISKY_OPTIONS.some((option) => option.startsWith(name));
  });
}
/**
 * What makes a looking command do more: an address of another computer (`\\host\share`, which
 * Windows calls at once, wherever it stands: in quotes, after `-Path:` or `FileSystem::`), the
 * environment variables with their keys (`env:` in PowerShell), and the options of `tree` and
 * `file` that write a file.
 */
const NOT_ONLY_LOOKING = /\\\\|\/\/|(^| )(['"]?)(env|variable):|^tree\b.* -o|^file\b.* -[a-z]*c/;
const READ_ONLY_EXACT = new Set([
  ...['date', 'hostname', 'git branch', 'git branch -a', 'git branch -r', 'git branch --show-current', 'git tag', 'git remote', 'git remote -v', 'git stash list'],
  ...['node --version', 'node -v', 'npm --version', 'npm -v', 'npm ls', 'npm list', 'python --version', 'python3 --version', 'go version', 'cargo --version'],
]);

/**
 * The part of a simple command that identifies what it does: "git status" for
 * `git status --short`, "ls" for `ls -la src`. Undefined for anything that chains,
 * pipes, redirects or nests another command (PowerShell runs what stands in
 * parentheses), because a rule for the first command would let the rest through.
 */
export function commandPrefix(command: string): string | undefined {
  const text = command.trim();
  // Control characters count as chaining too: PowerShell ends a statement at a carriage return.
  if (!text || /[;&|`<>(){}]|[^\P{Cc}\t ]|[\u2028\u2029]/u.test(text)) return undefined;
  const words = text.split(/\s+/);
  const first = words[0]!.toLowerCase();
  const second = words[1];
  return TWO_WORD.has(first) && second && !second.startsWith('-') ? `${first} ${second.toLowerCase()}` : first;
}

/**
 * What every command in a command line starts with, also in a chain or a pipe: "git push"
 * and "git" for `cd repo && git push -f`. Rules that forbid are checked against all of them,
 * so that a forbidden command cannot hide behind another one. Lower case.
 */
export function commandPrefixes(command: string): string[] {
  const found = new Set<string>();
  for (const words of commandParts(command)) {
    found.add(words[0]!);
    if (words[1]) found.add(`${words[0]} ${words[1]}`);
  }
  return [...found];
}

/**
 * Words that only run the command after them, with their own options: `sudo -n rm` runs rm. Each
 * with the options of its own that take a value (`sudo -u root rm`, `timeout -s KILL 5 rm`).
 */
const WRAPPERS: Record<string, string[]> = {
  // In lower case, as the command line is read: `-D dir` of sudo is "-d". Numbers are passed over anyway.
  sudo: ['-u', '-g', '-h', '-p', '-d', '-r', '-t', '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user'],
  doas: ['-u', '-c'],
  env: ['-u', '-c', '-s', '--unset', '--chdir', '--split-string'],
  command: [],
  exec: ['-a'],
  nohup: [],
  time: ['-f', '-o', '--format', '--output'],
  nice: [],
  xargs: ['-i', '-d', '-e', '-a', '--replace', '--delimiter', '--eof', '--arg-file'],
  timeout: ['-s', '--signal'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  builtin: [],
};
/**
 * Shells that run the command after a flag, and that flag: `cmd /c del x` (also `/cdel x`),
 * `powershell -Command Remove-Item x` (PowerShell takes the beginning of a name, `-Comm`),
 * `sh -c rm` (also among other letters, `bash -lc rm`).
 */
const POSIX_FLAG = /^-[a-z]*c[a-z]*$/;
const POWERSHELL_FLAG = /^[-/]c(o(m(m(a(n(d)?)?)?)?)?)?$/;
const SHELL_FLAGS: Record<string, RegExp> = {
  cmd: /^\/[ckr]/,
  powershell: POWERSHELL_FLAG,
  pwsh: POWERSHELL_FLAG,
  sh: POSIX_FLAG,
  bash: POSIX_FLAG,
  zsh: POSIX_FLAG,
  dash: POSIX_FLAG,
  ksh: POSIX_FLAG,
  fish: POSIX_FLAG,
};
/** Options Git takes before the command it runs, and those of them that take a value: `git -C repo push`. */
const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path', '--super-prefix'].map((option) => option.toLowerCase()));

/**
 * Takes away from the front of `words` what only runs what follows: a wrapper with its options,
 * or a shell with its options up to the flag before its command. Returns what it took, which is
 * a command of its own as well (a rule can forbid `sudo`); undefined when there is nothing to take.
 */
function unwrap(words: string[]): string[] | undefined {
  const program = programName(words[0]!);
  const valued = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : undefined;
  if (valued) {
    const taken = [program];
    words.shift();
    // The options of the wrapper, with their values, and the time of `timeout 5`, are not the command.
    while (words.length && (words[0]!.startsWith('-') || /^\d/.test(words[0]!))) {
      const option = words.shift()!;
      taken.push(option);
      if (option === '--') break;
      if (valued.includes(option) && words.length) taken.push(words.shift()!);
    }
    return taken;
  }
  const flag = Object.hasOwn(SHELL_FLAGS, program) ? SHELL_FLAGS[program] : undefined;
  const at = flag ? words.findIndex((word, i) => i > 0 && flag.test(word)) : -1;
  // Only the shell's own options may stand before the flag.
  if (at < 0 || words.slice(1, at).some((word) => !/^[-/]/.test(word))) return undefined;
  // cmd reads its command also right after the flag: `/cdel x`.
  const glued = program === 'cmd' ? words[at]!.slice(2) : '';
  const taken = [program, ...words.splice(0, at + 1).slice(1)];
  if (glued) {
    taken[taken.length - 1] = taken.at(-1)!.slice(0, 2);
    words.unshift(glued);
  }
  return taken;
}

/** Leaves out the options Git takes before its command, so that `git -C . push` is `git push`. */
function withoutGitOptions(words: string[]): string[] {
  if (words[0] !== 'git') return words;
  let i = 1;
  while (i < words.length && words[i]!.startsWith('-')) i += GIT_VALUE_OPTIONS.has(words[i]!) ? 2 : 1;
  return [words[0], ...words.slice(i)];
}

/** A program as it is called, however it is written: `\rm`, `/bin/rm` and `rm.exe` are all `rm`. */
const programName = (word: string) => word.replace(/^\\+/, '').split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat|com)$/, '');

/**
 * Each command of a command line as its words, in lower case: also those in a chain, a pipe,
 * `$(\u2026)`, and in quotes (`sh -c 'rm -rf x'` holds `rm -rf x`). Leading variable assignments and
 * words that only run what follows them are left out, and the program is named plainly.
 */
function commandParts(command: string): string[][] {
  const parts: string[][] = [];
  const text = command.toLowerCase();
  // The line without its quotes ("rm" is rm), and what each quote holds as a line of its own.
  const lines = [text.replace(/['"]/g, ''), ...[...text.matchAll(/'([^']*)'|"([^"]*)"/g)].map((quote) => quote[1] ?? quote[2]!)];
  // Every control character but the tab ends a part: a carriage return separates statements in PowerShell.
  for (const part of lines.flatMap((line) => line.split(/(?:[;&|(){}`\u2028\u2029]|[^\P{Cc}\t])+|\$\(/u))) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    for (;;) {
      if (words.length && /^[a-z_]\w*=/.test(words[0]!)) {
        words.shift();
        continue;
      }
      const runner = words.length ? unwrap(words) : undefined;
      if (!runner) break;
      parts.push(runner);
    }
    if (!words.length) continue;
    words[0] = programName(words[0]!);
    if (words[0]) parts.push(withoutGitOptions(words));
  }
  return parts;
}

/** Whether a rule for a command ("shell:git push --force") covers one of the commands of a command line. */
function coversCommand(rule: string, command: string): boolean {
  const wanted = rule.split(/\s+/);
  return commandParts(command).some((words) => wanted.every((word, i) => words[i] === word));
}

/** True for a simple command that changes nothing, e.g. `git status` or `Get-Date`. */
export function isReadOnlyCommand(command: string): boolean {
  const prefix = commandPrefix(command);
  if (prefix === undefined) return false;
  const words = command.trim().toLowerCase().split(/\s+/);
  const whole = words.join(' ');
  if (words.slice(1).some(leavesFolder) || (prefix.startsWith('git ') && gitDoesMore(words))) return false;
  if (NOT_ONLY_LOOKING.test(whole)) return false;
  return READ_ONLY.has(prefix) || READ_ONLY_EXACT.has(whole);
}

/** True when `path` is `dir` or lies inside it. Both are compared without regard to case or slash direction. */
function isWithin(path: string, dir: string): boolean {
  const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const [p, d] = [norm(path), norm(dir)];
  return p === d || p.startsWith(`${d}/`);
}

/**
 * A path on another computer, as Windows writes it: `\\host\share`, `//host/share`, `\\?\UNC\…`.
 * Looking at one makes Windows connect to that computer and log on there with the user's account.
 */
export function isNetworkPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /^[\\/]{2}/.test(path);
}

/**
 * True when the folder a read rule names covers `subject`, which is where the file really is. The
 * rule may name the folder by another spelling: through a link, or by the short 8.3 name Windows
 * gives a long one (`C:\Users\RUNNER~1`). A folder on another computer is not looked at for that.
 */
function readRuleCovers(folder: string, subject: string): boolean {
  return isWithin(subject, folder) || (!isNetworkPath(folder) && isWithin(subject, realPath(folder)));
}

/**
 * Where a path really is, with the links on its way followed: of the part that exists, and with
 * the rest (a file still to be made) added. A link in the project could otherwise lead outside it.
 */
export function realPath(path: string, real: (path: string) => string = realpathSync.native): string {
  const missing: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      return join(real(current), ...missing.reverse());
    } catch {
      // A disk that is not there (Z:\ without a drive Z) has no link on its way either.
      if (dirname(current) === current) return join(current, ...missing.reverse());
      missing.push(basename(current));
    }
  }
}

/** Rules granted to some work, and what is granted where it was started. */
interface GrantScope {
  rules: readonly string[];
  outer?: () => GrantScope | undefined;
}

/** A change in the folder the request names as free for its asker. */
function inFreeFolder({ kind, subject, freeIn }: ApprovalRequest): boolean {
  return kind === 'edit' && subject !== undefined && freeIn !== undefined && isWithin(realPath(subject), realPath(freeIn));
}

/**
 * True when a link on the way from `base` down to `dir` leads somewhere else, or `dir` is not below
 * `base` at all: a repository can bring `.brain/agent-memory` as a link to the user's keys.
 */
export function linkedAway(dir: string, base: string): boolean {
  const below = relative(base, dir);
  if (below.startsWith('..') || isAbsolute(below)) return true;
  const expected = join(realPath(base), below);
  const real = realPath(dir);
  return !(isWithin(real, expected) && isWithin(expected, real));
}

/** Folders in which brain, Git and editors keep what runs or acts on its own: changed only after asking. */
const PROTECTED_FOLDERS = new Set(['.git', '.brain', '.claude', '.vscode', '.idea', '.husky']);

export interface ApprovalRequest {
  kind: ApprovalKind;
  /** Shown before the question, e.g. a diff. */
  details?: string;
  /** Print the details even when no question is needed. */
  showAlways?: boolean;
  /** What a "don't ask again" rule can be tied to: the command for shell, the host for web, "server/tool" for MCP, the folder for read. */
  subject?: string;
  /** MCP: the server, for a rule that covers all of its tools. */
  group?: string;
  /** MCP: the server says this tool changes nothing, so it may run in plan mode. */
  readOnly?: boolean;
  /** Shell: the command runs inside the sandbox, which is what makes it safe to run without asking. */
  sandboxed?: boolean;
  /** Shell: a command that only reads does more here (the repository's config names programs for it), so it is asked about. */
  notReadOnly?: boolean;
  /** Edit: a folder where the asker may change files without a question (the notes of a sub-agent). Rules that forbid still hold. */
  freeIn?: string;
  /** Who asks, when it is not the assistant the user is talking to: a sub-agent working in the background. */
  asker?: string;
  /**
   * The permission mode of the sub-agent that asks, when its definition sets one: "acceptEdits"
   * changes files without asking, "plan" changes nothing, "dontAsk" refuses what would need a
   * question, "bypassPermissions" asks nothing. Rules that forbid still hold.
   */
  mode?: 'default' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions';
  /** Edit: the content the file is to have, so that the change can be shown in the editor. */
  proposed?: string;
}

/**
 * The request to run `command` in `cwd`, for the shell tool, a watched command and the commands a
 * skill runs as it is prepared alike. A reading command of Git is no such thing in a repository
 * whose config names programs for it to start (see git-config.ts): it is asked about there.
 */
export function shellRequest(
  command: string,
  cwd: string,
  fields: Omit<ApprovalRequest, 'kind' | 'subject' | 'notReadOnly'> = {},
  runsPrograms: (cwd: string) => boolean = repositoryRunsPrograms,
): ApprovalRequest {
  const notReadOnly = /^\s*git\s/i.test(command) && isReadOnlyCommand(command) && runsPrograms(cwd);
  return { kind: 'shell', subject: command, ...fields, ...(notReadOnly ? { notReadOnly } : {}) };
}

/** What the tools need of an `Approver`. */
export type Approval = Pick<Approver, 'request'>;

export interface ApproverOptions {
  yes?: boolean;
  /** Rules for what may happen without asking. */
  allow?: string[];
  /** Rules for what is always asked about, even when it is otherwise allowed. */
  ask?: string[];
  /** Rules for what may never happen. They win over everything else. */
  deny?: string[];
  /** `--yes` and `/yes on` are switched off (by an administrator). */
  noYes?: boolean;
}

/**
 * Rules without regard to case, except for the folder of a read rule: it is looked up where it
 * really is, and a folder of Linux or macOS may have capitals (they are compared without regard to case).
 */
const normalize = (rules: string[] | undefined) =>
  new Set(
    (rules ?? [])
      .map((rule) => rule.trim())
      .map((rule) => (/^read:/i.test(rule) ? `read:${rule.slice('read:'.length)}` : rule.toLowerCase()))
      .filter(Boolean),
  );

/** Decides, and if necessary asks the user, whether an action may happen. */
export class Approver {
  mode: Mode = 'ask';
  /** `--yes` and `/yes on` are switched off. */
  readonly noYes: boolean;
  /** Rules such as "edit", "web", "shell", "shell:git status", "web:example.com", "mcp:github" or "mcp:github/search". */
  private allowed: Set<string>;
  private asking: Set<string>;
  private denied: Set<string>;
  /** Rules that hold for a while, e.g. while a skill is at work in the conversation; a rule can be granted more than once. */
  private granted: string[] = [];
  /** What is granted to the work at hand (see `withGrants`), by the async context it runs in; outside of one, `granted`. */
  private readonly grantScopes = new AsyncLocalStorage<GrantScope>();
  private readonly rootGrants: GrantScope = { rules: this.granted };
  private yes: boolean;
  private queue: Promise<unknown> = Promise.resolve();
  /** Folders in which files may be changed without asking, e.g. the notes the model keeps. */
  private freeFolders: string[] = [];
  /**
   * Asked before the user is: hooks may answer a request for approval themselves. Returning
   * nothing leaves it to the user.
   */
  onPermissionRequest?: (request: ApprovalRequest, scope: CallScope | undefined) => Promise<{ behavior: 'allow' | 'deny'; message?: string } | undefined>;
  /** Told when the user is about to be asked, e.g. to send a notification. */
  onPrompt?: (message: string) => void;
  /** Told when something was refused: by a rule, by plan mode, or by the user. For the result of a headless run. */
  onDenied?: (request: ApprovalRequest, why: string, scope: CallScope | undefined) => void;
  /** Told of every decision: `denial` is null when it may happen; `how` says who or what decided (for the audit record). */
  onDecided?: (request: ApprovalRequest, denial: string | null, how: string, scope: CallScope | undefined) => void;
  /** Who or what made the last decision; requests are decided one at a time. */
  private decidedBy = '';
  /** "Don't ask" mode: what is not allowed already is refused instead of asked about. */
  dontAsk = false;
  /**
   * Shows a file change in the user's editor, where it is accepted or rejected, instead of
   * asking in the terminal. Undefined when that did not work: then the terminal asks. `signal`
   * takes the change back from the editor.
   */
  reviewInEditor?: (file: string, proposed: string, signal?: AbortSignal) => Promise<'accepted' | 'rejected' | undefined>;
  /**
   * Asks someone else than the user: an MCP tool given with `--permission-prompt-tool`. It gets
   * the request and answers allow or deny, possibly with other input for the tool.
   */
  promptTool?: (request: ApprovalRequest, scope: CallScope | undefined) => Promise<{ behavior: 'allow' | 'deny'; message?: string }>;

  constructor(
    private term: Terminal,
    options: ApproverOptions = {},
  ) {
    this.noYes = Boolean(options.noYes);
    this.yes = Boolean(options.yes) && !this.noYes;
    this.allowed = normalize(options.allow);
    this.asking = normalize(options.ask);
    this.denied = normalize(options.deny);
  }

  /** Everything is allowed without asking (`--yes`, `/yes on`). Stays off where an administrator switched it off. */
  get autoApprove(): boolean {
    return this.yes;
  }

  set autoApprove(value: boolean) {
    this.yes = value && !this.noYes;
  }

  /** False where an administrator switched off allowing everything without asking. */
  get mayAllowEverything(): boolean {
    return !this.noYes;
  }

  /** The rules in force, for display. */
  get rules(): string[] {
    return [...this.allowed].sort();
  }

  /** Adds rules that become known after the start, e.g. those of a project the user agreed to. */
  add(kind: 'allow' | 'ask' | 'deny', rules: string[]): void {
    const target = kind === 'allow' ? this.allowed : kind === 'ask' ? this.asking : this.denied;
    for (const rule of normalize(rules)) target.add(rule);
  }

  /** The rules for what may never happen, and for what is always asked about. */
  get limits(): { deny: string[]; ask: string[] } {
    return { deny: [...this.denied].sort(), ask: [...this.asking].sort() };
  }

  /**
   * Says, without asking anybody, whether something may happen right now: null if it may,
   * otherwise why not. For things that run where a question cannot be put.
   */
  precheck(request: ApprovalRequest): string | null {
    const forbidden = this.covering(this.denied, request, true);
    if (forbidden) return `the rule "${forbidden}" forbids it`;
    if (this.mode === 'plan' && !this.allowedInPlanMode(request)) return 'plan mode is on';
    if (this.covering(this.asking, request, true) || !this.preApproved(request, this.grantsInForce())) return 'it needs your approval';
    return null;
  }

  /**
   * Runs `work` with what `rules` cover allowed: for it and for what it starts, not for other work
   * that runs at the same time (a sub-agent in the background, the conversation). `inherit`: what is
   * allowed where it starts holds in it too (while the function says so); a sub-agent in the
   * background starts without that.
   */
  withGrants<T>(rules: string[], work: () => T, inherit: boolean | (() => boolean) = true): T {
    const parent = this.grantScopes.getStore() ?? this.rootGrants;
    const outer = inherit === true ? () => parent : inherit === false ? undefined : () => (inherit() ? parent : undefined);
    return this.grantScopes.run({ rules: [...normalize(rules)], outer }, work);
  }

  /** What is granted to the work that runs right now. */
  private grantsInForce(): string[] {
    const rules: string[] = [];
    for (let scope: GrantScope | undefined = this.grantScopes.getStore() ?? this.rootGrants; scope; scope = scope.outer?.()) rules.push(...scope.rules);
    return rules;
  }

  /** Allows what the rules cover until the returned function is called, for the conversation and what works in it. */
  grant(rules: string[]): () => void {
    const added = [...normalize(rules)];
    this.granted.push(...added);
    return () => {
      for (const rule of added) {
        const at = this.granted.indexOf(rule);
        if (at >= 0) this.granted.splice(at, 1);
      }
    };
  }

  /**
   * Returns null when the action may happen, otherwise the text that tells the model why not.
   * Requests are handled one at a time.
   */
  request(request: ApprovalRequest): Promise<string | null> {
    // Read now: by the time the request is decided, another call may be running.
    const scope = callScope.getStore();
    const grants = this.grantsInForce();
    const run = this.queue.then(() => this.decide(request, scope, grants)).then((answer) => {
      this.onDecided?.(request, answer, this.decidedBy, scope);
      if (answer !== null) this.onDenied?.(request, answer, scope);
      return answer;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Runs something that puts a question to the user in the same queue as the requests, so that two questions never overlap. */
  exclusive<T>(ask: () => Promise<T>): Promise<T> {
    const run = this.queue.then(ask);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private rule(kind: ApprovalKind, subject: string): string | undefined {
    if (kind === 'read') return `read:${subject}`;
    if (kind === 'web' || kind === 'mcp') return `${kind}:${subject.toLowerCase()}`;
    if (kind !== 'shell') return undefined;
    const prefix = commandPrefix(subject);
    if (!prefix) return undefined;
    // "git" alone (as in `git -c alias.x='!cmd' x`) or "node" alone (`node -e …`) would allow everything that program does.
    const [first, second] = prefix.split(' ');
    return RISKY.has(first!) || (TWO_WORD.has(first!) && !second) ? undefined : `shell:${prefix}`;
  }

  /**
   * The rule among `rules` that covers the request, if any. `strict` is for rules that forbid or
   * force a question: they also hold for a command inside a chain, and for the subdomains of a host.
   */
  private covering(rules: ReadonlySet<string> | readonly string[], { kind, subject, group }: ApprovalRequest, strict: boolean): string | undefined {
    const set = rules instanceof Set ? rules : new Set(rules);
    if (set.has(kind)) return kind;
    if (!subject) return undefined;
    const has = (rule: string) => (set.has(rule) ? rule : undefined);
    if (kind === 'shell') {
      if (!strict) {
        const rule = this.rule(kind, subject);
        return rule ? has(rule) : undefined;
      }
      // A rule may name more than the first two words: "shell:git push --force".
      return [...set].find((rule) => rule.startsWith('shell:') && rule.length > 'shell:'.length && coversCommand(rule.slice('shell:'.length), subject));
    }
    if (kind === 'web') {
      const host = subject.toLowerCase();
      if (!strict) return has(`web:${host}`);
      // "web:example.com" also covers "docs.example.com", and the same host with a port or a closing dot:
      // "example.com:8443" and "example.com." are example.com too.
      const name = host.replace(/:\d*$/, '').replace(/\.+$/, '');
      const labels = name.split('.');
      for (let i = 0; i < labels.length - 1; i++) if (set.has(`web:${labels.slice(i).join('.')}`)) return `web:${labels.slice(i).join('.')}`;
      return has(`web:${name}`) ?? has(`web:${host}`);
    }
    if (kind === 'mcp') return has(`mcp:${subject.toLowerCase()}`) ?? (group ? has(`mcp:${group.toLowerCase()}`) : undefined);
    // A folder that was named covers everything below it.
    if (kind === 'read') return [...set].find((rule) => rule.startsWith('read:') && readRuleCovers(rule.slice('read:'.length), subject));
    return undefined;
  }

  /** Lets files in a folder be changed without asking (rules that forbid still hold). */
  allowFolder(dir: string): void {
    if (!this.freeFolders.includes(dir)) this.freeFolders.push(dir);
  }

  /**
   * The folders in which "accept edits" changes files without asking: those of the project. Outside
   * them, in their folders of `PROTECTED_FOLDERS` and in `never` (brain's own settings), it still asks.
   * Until this is set, the mode holds everywhere.
   */
  limitEdits(folders: () => string[], never: string[] = []): void {
    this.editFolders = { folders, never };
  }

  private editFolders?: { folders: () => string[]; never: string[] };

  /** Whether "accept edits" covers a change of this file (of none named: only while there is no limit). */
  private editableWithoutAsking(file: string | undefined): boolean {
    if (!this.editFolders) return true;
    if (file === undefined) return false;
    const real = realPath(file);
    if (this.editFolders.never.some((dir) => isWithin(real, realPath(dir)))) return false;
    const home = this.editFolders.folders().map((dir) => realPath(dir)).find((dir) => isWithin(real, dir));
    if (home === undefined) return false;
    let parts = relative(home, real).split(/[\\/]/).map((part) => part.toLowerCase());
    // A worktree of the session (.brain/worktrees/<name>) is a copy of the project: inside it the same folders are protected.
    if (parts.length > 3 && parts[0] === '.brain' && parts[1] === 'worktrees') parts = parts.slice(3);
    return !parts.some((part) => PROTECTED_FOLDERS.has(part));
  }

  private preApproved(request: ApprovalRequest, grants: readonly string[]): boolean {
    const { kind, subject, sandboxed } = request;
    if (this.autoApprove) return true;
    if (kind === 'edit' && subject && this.freeFolders.some((dir) => isWithin(realPath(subject), realPath(dir)))) return true;
    if (inFreeFolder(request)) return true;
    if (this.covering(this.allowed, request, false) || (grants.length && this.covering(grants, request, false))) return true;
    if (kind === 'shell' && sandboxed) return true;
    if (kind === 'edit') return this.mode === 'edits' && this.editableWithoutAsking(subject);
    return kind === 'shell' && subject !== undefined && !request.notReadOnly && isReadOnlyCommand(subject);
  }

  /** In plan mode only things that change nothing may happen. */
  private allowedInPlanMode(request: ApprovalRequest): boolean {
    const { kind, subject, readOnly, notReadOnly } = request;
    // The notes of a sub-agent are not part of what is being planned.
    if (kind === 'web' || kind === 'read' || inFreeFolder(request)) return true;
    if (kind === 'mcp') return Boolean(readOnly);
    return kind === 'shell' && subject !== undefined && !notReadOnly && isReadOnlyCommand(subject);
  }

  /** Notes who or what decided, and gives the decision back. */
  private by(how: string, denial: string | null): string | null {
    this.decidedBy = how;
    return denial;
  }

  private async decide(request: ApprovalRequest, scope: CallScope | undefined, grants: readonly string[]): Promise<string | null> {
    const { kind, details, showAlways, subject, group } = request;
    // A call stopped while its request waited behind others needs no decision any more.
    if (scope?.signal?.aborted) return this.by('a stop', STOPPED);
    // What is forbidden stays forbidden, whatever else is allowed.
    const forbidden = this.covering(this.denied, request, true);
    if (forbidden) return this.by(`the rule "${forbidden}"`, forbiddenBy(forbidden));
    // Plan mode of the session holds for its sub-agents too, whatever their own mode says.
    const planning = request.mode === 'plan' || this.mode === 'plan';
    if (planning && !this.allowedInPlanMode(request)) return this.by('plan mode', PLAN_DENIED);
    // A rule, or a hook, can also ask for a question where none would be needed otherwise.
    const mustAsk = this.covering(this.asking, request, true) ?? (scope?.decision === 'ask' ? 'a hook' : undefined);
    const byMode = request.mode === 'bypassPermissions' || (request.mode === 'acceptEdits' && kind === 'edit' && this.editableWithoutAsking(subject));
    if (!mustAsk && (scope?.decision === 'allow' || byMode || this.preApproved(request, grants))) {
      if (showAlways && details) this.term.log(details);
      return this.by(scope?.decision === 'allow' ? 'a hook' : byMode ? 'the permission mode of a sub-agent' : 'a rule or the mode', null);
    }
    // In "don't ask" mode what is not allowed already is refused instead of asked about.
    if (this.dontAsk || request.mode === 'dontAsk') {
      if (details && showAlways) this.term.log(details);
      return this.by("don't-ask mode", DONT_ASK_DENIED);
    }
    // Hooks get the chance to answer before the user is asked. This also works where nobody can be asked.
    const answered = await this.onPermissionRequest?.(request, scope).catch(() => undefined);
    if (answered?.behavior === 'allow') {
      if (details) this.term.log(details);
      return this.by('a hook', null);
    }
    if (answered?.behavior === 'deny') return this.by('a hook', `A hook of the user denied this${answered.message ? `: ${answered.message}` : '.'} Do not retry it; continue differently.`);
    if (this.reviewInEditor && kind === 'edit' && subject && request.proposed !== undefined && !request.asker) {
      this.onPrompt?.(`brain wants to change ${subject}; the change is shown in your editor`);
      this.term.log(pc.dim(`  The change is shown in your editor: accept or reject it there.`));
      const verdict = await this.reviewInEditor(subject, request.proposed, scope?.signal).catch(() => undefined);
      // Stopped meanwhile: the editor took the change back, and nobody else is asked about it.
      if (scope?.signal?.aborted) return this.by('a stop', STOPPED);
      if (verdict === 'accepted') return this.by('the user, in the editor', null);
      if (verdict === 'rejected') return this.by('the user, in the editor', DENIED);
    }
    if (this.promptTool) {
      // Asked for with --permission-prompt-tool: that tool decides instead of the user.
      const verdict = await this.promptTool(request, scope).catch((err: unknown) => ({ behavior: 'deny' as const, message: `the approval tool failed: ${errorText(err)}` }));
      if (verdict.behavior === 'allow') return this.by('the approval tool', null);
      return this.by('the approval tool', `This was denied${verdict.message ? `: ${verdict.message}` : '.'} Do not retry it; continue differently.`);
    }
    if (request.asker) {
      // Asked from the background: say who wants it and what, since the call's headline is not on screen.
      this.term.section();
      this.term.log(`  ${pc.bold(`The sub-agent "${showable(request.asker)}" in the background wants ${WANTS[kind]}`)}${subject ? `: ${showable(subject)}` : ''}`);
    }
    if (details) this.term.log(details);
    if (!this.term.interactive) {
      const how = mustAsk ? `the rule "${mustAsk}" asks for a question each time` : `Pass --yes or --allow ${kind}`;
      this.term.log(pc.yellow(`  Denied: ${LABEL[kind]} need approval and there is no terminal to ask. ${mustAsk ? `(${how})` : `${how}.`}`));
      return this.by('no terminal to ask', DENIED);
    }
    if (details) this.term.log();

    // Where a rule asks for a question each time, "don't ask again" is not on offer.
    const rule = mustAsk || !subject ? undefined : this.rule(kind, subject);
    const choices: Array<Choice<string>> = [{ label: 'Yes', value: 'yes', key: 'y' }];
    if (rule && subject) {
      const what = kind === 'shell' ? `"${rule.slice('shell:'.length)}" commands` : kind === 'mcp' ? 'this tool' : kind === 'read' ? `anything in ${showable(subject)}` : showable(subject);
      choices.push({ label: `Yes, and don't ask again for ${what} this session`, value: rule, key: 'a' });
    }
    // A broader rule: every tool of the MCP server, or every action of this kind. Never for shell commands.
    if (mustAsk) {
      // only yes or no
    } else if (kind === 'mcp' && group) {
      choices.push({ label: `Yes, and don't ask again for any tool of ${group} this session`, value: `mcp:${group.toLowerCase()}`, key: 'e' });
    } else if (kind === 'edit' || kind === 'web' || kind === 'read') {
      choices.push({ label: `Yes, and don't ask again for any ${LABEL[kind]} this session`, value: kind, key: rule ? 'e' : 'a' });
    }
    choices.push({ label: 'No', value: 'no', key: 'n' });

    this.onPrompt?.(`brain needs your approval ${WANTS[kind]}${subject ? `: ${showable(subject)}` : ''}`);
    // Indented so the question sits inside the tool call it belongs to.
    const answer = await this.term.select(QUESTION[kind], choices, 0, '  ');
    if (answer === null) this.term.log(`  ${QUESTION[kind]} ${pc.yellow('No')}`);
    if (answer === null || answer === 'no') return this.by('the user', DENIED);
    if (answer !== 'yes') this.allowed.add(answer);
    return this.by('the user', null);
  }
}
