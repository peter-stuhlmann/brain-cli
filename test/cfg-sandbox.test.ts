import { existsSync, readdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bwrapArgs, detectSandbox, onPath, planSandbox, releaseAllPlaces, sandboxWrapper, seatbeltProfile, secretVariables, writableDirs, type SandboxProbe } from '../src/sandbox.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-sandbox-');

const probe = (programs: string[], files: string[] = []): SandboxProbe => ({ hasProgram: (program) => programs.includes(program), hasFile: (file) => files.includes(file) });
/** A path with its links followed, as far as it exists. */
const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

describe('onPath', () => {
  it('finds a program in the folders of the PATH, with the endings of PATHEXT on Windows', () => {
    const one = scratch.folder('bin1');
    const two = scratch.folder('bin2');
    scratch.write('bin2/tool', '');
    scratch.write('bin2/script.CMD', '');
    scratch.folder('bin1', 'folder-tool');
    const PATH = ['', one, two].join(delimiter);
    expect(onPath('tool', 'linux', { PATH })).toBe(true);
    expect(onPath('script', 'linux', { PATH })).toBe(false);
    expect(onPath('folder-tool', 'linux', { PATH })).toBe(false);
    expect(onPath('script', 'win32', { Path: PATH, PATHEXT: '.EXE;.CMD' })).toBe(true);
    expect(onPath('script', 'win32', { PATH })).toBe(true);
    expect(onPath('script', 'win32', { PATH, PATHEXT: '.EXE' })).toBe(false);
    expect(onPath('tool', 'linux', {})).toBe(false);
  });

  it('looks at the real PATH by default', () => {
    expect(onPath('node')).toBe(true);
    expect(onPath('brain-no-such-program-for-tests')).toBe(false);
  });
});

describe('detectSandbox', () => {
  it('uses bubblewrap on Linux, where it is installed', () => {
    expect(detectSandbox('linux', probe(['bwrap']))).toEqual({ kind: 'bwrap' });
    expect(detectSandbox('linux', probe([]))).toEqual({ reason: 'The sandbox needs bubblewrap. Install it, e.g. with: sudo apt install bubblewrap' });
  });

  it('uses sandbox-exec on macOS, where it is there', () => {
    expect(detectSandbox('darwin', probe([], ['/usr/bin/sandbox-exec']))).toEqual({ kind: 'seatbelt' });
    expect(detectSandbox('darwin', probe([]))).toEqual({ reason: 'The sandbox needs /usr/bin/sandbox-exec, which is missing.' });
  });

  it('has none on Windows', () => {
    expect(detectSandbox('win32', probe(['bwrap'], ['/usr/bin/sandbox-exec']))).toEqual({ reason: 'The sandbox is available on macOS and Linux only. On Windows, run brain inside WSL to use it.' });
  });

  it('looks at this computer by default', () => {
    expect(detectSandbox()).toEqual(detectSandbox(process.platform));
    expect(detectSandbox('darwin')).toEqual(detectSandbox('darwin', { hasProgram: () => false, hasFile: existsSync }));
    expect(detectSandbox('linux')).toEqual(onPath('bwrap') ? { kind: 'bwrap' } : detectSandbox('linux', probe([])));
  });
});

describe('planSandbox', () => {
  const none = { reason: 'no sandbox here' };

  it('does nothing when neither the option nor the setting asks for it', () => {
    expect(planSandbox(false, undefined, none)).toBeUndefined();
    expect(planSandbox(false, false, { kind: 'bwrap' })).toBeUndefined();
  });

  it('uses the sandbox there is, with the settings', () => {
    expect(planSandbox(true, undefined, { kind: 'bwrap' })).toEqual({ use: 'bwrap', config: {} });
    expect(planSandbox(false, { network: true }, { kind: 'seatbelt' })).toEqual({ use: 'seatbelt', config: { network: true } });
  });

  it('fails without one when the option asks or the setting insists, and otherwise goes on without', () => {
    expect(planSandbox(true, undefined, none)).toEqual({ fail: 'no sandbox here' });
    expect(planSandbox(false, { failIfUnavailable: true }, none)).toEqual({ fail: 'no sandbox here' });
    expect(planSandbox(false, true, none)).toEqual({ skip: 'no sandbox here' });
  });

  it('looks for the sandbox of this computer by default', () => {
    const found = detectSandbox();
    expect(planSandbox(false, true)).toEqual('kind' in found ? { use: found.kind, config: {} } : { skip: found.reason });
  });
});

describe('writableDirs', () => {
  it('are the project, the temp folders and the further folders, each once, with links followed', () => {
    const project = scratch.folder('project');
    const dirs = writableDirs(project, { write: [project, scratch.at('not-there')] });
    expect(dirs).toEqual([...new Set([real(project), real(tmpdir()), real('/tmp'), scratch.at('not-there')])]);
    expect(writableDirs(project)).toEqual(dirs.slice(0, -1));
  });
});

describe('seatbeltProfile', () => {
  it('allows writing in the writable folders only, hides the secrets and the network', () => {
    const home = scratch.folder('home');
    scratch.folder('home', '.ssh');
    scratch.write('home/.netrc', 'machine x');
    const project = scratch.folder('project');
    const profile = seatbeltProfile(project, {}, home);
    const quoted = (path: string) => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    expect(profile.split('\n').slice(0, 3)).toEqual(['(version 1)', '(allow default)', '(deny file-write*)']);
    expect(profile).toContain(`(subpath ${quoted(real(project))})`);
    expect(profile).toContain(`(deny file-read* (subpath ${quoted(real(join(home, '.ssh')))}))`);
    expect(profile).toContain(`(deny file-read* (subpath ${quoted(real(join(home, '.netrc')))}))`);
    expect(profile).not.toContain('.aws');
    expect(profile.endsWith('(deny network*)')).toBe(true);
    expect(seatbeltProfile(project, { network: true }, home)).not.toContain('(deny network*)');
  });

  it("keeps the project's Git and settings folders unwritable, after the rule that lets the project be written", () => {
    const project = scratch.folder('guarded');
    scratch.folder('guarded', '.git');
    scratch.folder('guarded', '.brain');
    const lines = seatbeltProfile(project, {}, scratch.folder('nobody')).split('\n');
    const quoted = (path: string) => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const git = lines.indexOf(`(deny file-write* (subpath ${quoted(real(join(project, '.git')))}))`);
    expect(git).toBeGreaterThan(lines.findIndex((line) => line.startsWith('(allow file-write*')));
    expect(lines).toContain(`(deny file-write* (subpath ${quoted(real(join(project, '.brain')))}))`);
    // Those not there yet cannot be made either: a command could bring settings or hooks that act later outside.
    for (const name of ['.claude', '.vscode', '.idea', '.husky']) expect(lines).toContain(`(deny file-write* (subpath ${quoted(join(real(project), name))}))`);
    expect(existsSync(join(project, '.claude'))).toBe(false);
  });
});

describe('bwrapArgs', () => {
  it('binds the writable folders that exist, covers the secrets and cuts the network', () => {
    const home = scratch.folder('home');
    scratch.folder('home', '.aws');
    scratch.write('home/.npmrc', 'token');
    const project = scratch.folder('project');
    const args = bwrapArgs(project, { write: [scratch.at('missing')] }, home, {});
    expect(args.slice(0, 7)).toEqual(['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']);
    expect(args.join(' ')).toContain(`--bind ${real(project)} ${real(project)}`);
    expect(args).not.toContain(scratch.at('missing'));
    expect(args.join(' ')).toContain(`--tmpfs ${real(join(home, '.aws'))}`);
    expect(args.join(' ')).toContain(`--ro-bind /dev/null ${real(join(home, '.npmrc'))}`);
    expect(args.slice(-7)).toEqual(['--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session', '--chdir', real(project)]);
    expect(bwrapArgs(project, { network: true }, home)).not.toContain('--unshare-net');
  });

  it("lays the project's Git and settings folders read-only over the writable project, and covers sockets that lead outside", () => {
    const project = scratch.folder('guarded-linux');
    scratch.folder('guarded-linux', '.git');
    const agent = scratch.write('agent.sock', '');
    const runtime = scratch.folder('runtime');
    const args = bwrapArgs(project, {}, scratch.folder('nobody-linux'), { SSH_AUTH_SOCK: agent });
    const text = args.join(' ');
    const git = real(join(project, '.git'));
    expect(text.indexOf(`--ro-bind ${git} ${git}`)).toBeGreaterThan(text.indexOf(`--bind ${real(project)}`));
    expect(text).toContain(`--ro-bind /dev/null ${real(agent)}`);
    expect(text).not.toContain(runtime);
    expect(bwrapArgs(project, {}, scratch.folder('nobody-linux'), {}).join(' ')).not.toContain(real(agent));
    // A protected folder that is not there has nothing to lay a layer over.
    expect(text).not.toContain('.claude');
  });

  it('lays its layers where things really are, once each: bubblewrap cannot make a place behind a link', () => {
    // As /var/run is a link to /run on many systems, with the Docker socket in it.
    const run = scratch.folder('run');
    const socket = scratch.write('run/agent.sock', '');
    const varRun = scratch.at('var-run');
    symlinkSync(run, varRun, 'junction');
    // A folder of secrets that is a link to the user's dotfiles.
    const dotfiles = scratch.folder('dotfiles', 'aws');
    const home = scratch.folder('linked-home');
    symlinkSync(dotfiles, join(home, '.aws'), 'junction');
    const args = bwrapArgs(scratch.folder('linked-project'), {}, home, { SSH_AUTH_SOCK: join(varRun, 'agent.sock') });
    const text = args.join(' ');
    expect(text).toContain(`--ro-bind /dev/null ${real(socket)}`);
    expect(text).not.toContain(varRun);
    expect(text).toContain(`--tmpfs ${real(dotfiles)}`);
    expect(text).not.toContain(join(home, '.aws'));
    // The same place by two names gets one layer.
    symlinkSync(dotfiles, join(home, '.azure'), 'junction');
    const twice = bwrapArgs(scratch.folder('linked-project'), {}, home, {});
    expect(twice.filter((arg) => arg === real(dotfiles))).toHaveLength(1);
  });
});

describe('sandboxWrapper', () => {
  it('runs the shell inside bubblewrap or sandbox-exec', () => {
    const project = scratch.folder('project');
    const bwrap = sandboxWrapper('bwrap', project, {}, {})('/bin/sh', ['-c', 'ls']);
    expect(bwrap.file).toBe('bwrap');
    expect(bwrap.args.slice(-3)).toEqual(['/bin/sh', '-c', 'ls']);
    expect(bwrap.args).toEqual([...bwrapArgs(project, {}, undefined, {}), '/bin/sh', '-c', 'ls']);
    const seatbelt = sandboxWrapper('seatbelt', project, { network: true }, {})('/bin/zsh', ['-c', 'ls']);
    expect(seatbelt).toEqual({ file: '/usr/bin/sandbox-exec', args: ['-p', seatbeltProfile(project, { network: true }), '/bin/zsh', '-c', 'ls'] });
    expect(sandboxWrapper('bwrap', project)('/bin/sh', []).args).toEqual([...bwrapArgs(project), '/bin/sh']);
  });

  it('makes the missing protected folders of the project empty before bubblewrap lays them read-only, and takes them away after', () => {
    const project = scratch.folder('placeholders');
    scratch.write('placeholders/.vscode', 'a file of that name');
    const wrapped = sandboxWrapper('bwrap', project, {}, {})('/bin/sh', []);
    const text = wrapped.args.join(' ');
    for (const name of ['.git', '.brain', '.claude', '.idea', '.husky']) {
      expect(readdirSync(join(project, name)), name).toEqual([]);
      expect(text).toContain(`--ro-bind ${real(join(project, name))} ${real(join(project, name))}`);
    }
    expect(readFileSync(join(project, '.vscode'), 'utf8')).toBe('a file of that name');
    expect(text).toContain(`--ro-bind ${real(join(project, '.vscode'))}`);
    // Once the command ended the project is as it was: no empty .git or .idea are left in it.
    wrapped.release!();
    expect(readdirSync(project)).toEqual(['.vscode']);
    // Released twice, nothing breaks.
    wrapped.release!();
    // On macOS nothing is made: the profile forbids making them.
    expect(sandboxWrapper('seatbelt', scratch.folder('mac'), {}, {})('/bin/zsh', []).release).toBeUndefined();
    expect(readdirSync(scratch.at('mac'))).toEqual([]);
  });

  it('keeps a protected folder while another command still runs with it, and what is the project\'s own', () => {
    const project = scratch.folder('two-commands');
    scratch.folder('two-commands', '.idea'); // the project's own, empty
    const wrap = sandboxWrapper('bwrap', project, {}, {});
    // Several commands started at once, as a model in a hurry may do: one in the background, one after the other.
    const first = wrap('/bin/sh', []);
    const second = wrap('/bin/sh', []);
    const third = wrap('/bin/sh', []);
    second.release!();
    expect(existsSync(join(project, '.git'))).toBe(true);
    first.release!();
    expect(existsSync(join(project, '.git'))).toBe(true);
    third.release!();
    expect(readdirSync(project)).toEqual(['.idea']);
  });

  it('leaves a placeholder that was filled from outside the sandbox, and takes away all of them as brain ends', () => {
    const project = scratch.folder('filled');
    const wrapped = sandboxWrapper('bwrap', project, {}, {})('/bin/sh', []);
    // Outside the sandbox, say by `git init` of the user, the folder got a content meanwhile.
    scratch.write('filled/.git/HEAD', 'ref: refs/heads/main\n');
    wrapped.release!();
    expect(readdirSync(project)).toEqual(['.git']);

    // brain ends while a command in the background still runs: what it made goes all the same.
    const other = scratch.folder('ending');
    sandboxWrapper('bwrap', other, {}, {})('/bin/sh', []);
    const exitListeners = process.listenerCount('exit');
    sandboxWrapper('bwrap', other, {}, {})('/bin/sh', []);
    // Many commands do not pile up listeners on the end of the process.
    expect(process.listenerCount('exit')).toBe(exitListeners);
    releaseAllPlaces();
    expect(readdirSync(other)).toEqual([]);
  });

  it('keeps environment variables with secrets from the commands', () => {
    const project = scratch.folder('project');
    const env = { OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't', DB_PASSWORD: 'p', PATH: '/bin', HOME: '/home/me' };
    expect(secretVariables(env)).toEqual(['DB_PASSWORD', 'GITHUB_TOKEN', 'OPENAI_API_KEY']);
    const args = bwrapArgs(project, {}, scratch.folder('home'), env).join(' ');
    expect(args).toContain('--unsetenv DB_PASSWORD --unsetenv GITHUB_TOKEN --unsetenv OPENAI_API_KEY');
    expect(args).not.toContain('PATH');
    const seatbelt = sandboxWrapper('seatbelt', project, {}, env)('/bin/zsh', ['-c', 'env']);
    expect(seatbelt.args.slice(2)).toEqual(['/usr/bin/env', '-u', 'DB_PASSWORD', '-u', 'GITHUB_TOKEN', '-u', 'OPENAI_API_KEY', '/bin/zsh', '-c', 'env']);
    expect(secretVariables()).toEqual(secretVariables(process.env));
  });
});
