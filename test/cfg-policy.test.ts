import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  effectivePermissions,
  loadPolicy,
  managedInstructions,
  overlay,
  policyPath,
  PolicyError,
  rules,
  runProgram,
  serverRefusal,
  systemPolicySources,
  type PolicySources,
  type RunProgram,
} from '../src/policy.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-policy-');

/** Sources that answer from fixed texts and record what was asked. */
function fakeSources(answers: { HKLM?: string; HKCU?: string; preferences?: string } = {}) {
  const asked: string[] = [];
  const sources: PolicySources = {
    registry: (root) => (asked.push(root), answers[root]),
    preferences: () => (asked.push('preferences'), answers.preferences),
  };
  return { sources, asked };
}

describe('policyPath', () => {
  it('is below Program Files on Windows, in Application Support on macOS and in /etc elsewhere', () => {
    expect(policyPath('win32', { ProgramFiles: 'D:\\Programs' })).toBe(join('D:\\Programs', 'brain', 'managed-settings.json'));
    expect(policyPath('win32', {})).toBe(join('C:\\Program Files', 'brain', 'managed-settings.json'));
    expect(policyPath('darwin', {})).toBe('/Library/Application Support/brain/managed-settings.json');
    expect(policyPath('linux', {})).toBe('/etc/brain/managed-settings.json');
  });
});

describe('managedInstructions', () => {
  it('reads AGENTS.md, or else CLAUDE.md, next to the file; an empty one does not count', () => {
    const file = scratch.at('managed-settings.json');
    expect(managedInstructions(file)).toBeUndefined();
    scratch.write('CLAUDE.md', ' From CLAUDE.md \n');
    expect(managedInstructions(file)).toEqual({ file: scratch.at('CLAUDE.md'), text: 'From CLAUDE.md' });
    scratch.write('AGENTS.md', '  \n');
    expect(managedInstructions(file)?.text).toBe('From CLAUDE.md');
    scratch.write('AGENTS.md', 'Company rules.');
    expect(managedInstructions(file)).toEqual({ file: scratch.at('AGENTS.md'), text: 'Company rules.' });
  });
});

describe('loadPolicy from files', () => {
  it('is undefined without a file', () => {
    const { sources } = fakeSources();
    expect(loadPolicy(scratch.at('managed-settings.json'), 'linux', sources)).toBeUndefined();
  });

  it('reads the file, behind a byte order mark too, and lays the drop-in files over it in the order of their names', () => {
    const file = scratch.write('managed-settings.json', '\uFEFF{"permissions":{"deny":["web"]},"model":"base"}');
    scratch.write('managed-settings.d/20-b.json', '{"model":"second","permissions":{"deny":["shell"]}}');
    scratch.write('managed-settings.d/10-a.JSON', '{"model":"first","allowedMcpServers":["gh"]}');
    scratch.write('managed-settings.d/.hidden.json', '{"model":"hidden"}');
    scratch.write('managed-settings.d/notes.txt', 'not settings');
    scratch.folder('managed-settings.d', '30-folder.json');
    const { sources, asked } = fakeSources({ HKLM: '{"model":"registry"}' });
    expect(loadPolicy(file, 'linux', sources)).toEqual({ model: 'second', permissions: { deny: ['web', 'shell'] }, allowedMcpServers: ['gh'] });
    // A file given by hand is the only place that counts.
    expect(asked).toEqual([]);
  });

  it('reads drop-in files without the main file', () => {
    scratch.write('managed-settings.d/a.json', '{"companyAnnouncements":["hi"]}');
    expect(loadPolicy(scratch.at('managed-settings.json'), 'linux', fakeSources().sources)).toEqual({ companyAnnouncements: ['hi'] });
  });

  it('stops at settings it cannot read, naming the file', () => {
    const file = scratch.write('managed-settings.json', '[1]');
    expect(() => loadPolicy(file, 'linux', fakeSources().sources)).toThrow(PolicyError);
    expect(() => loadPolicy(file, 'linux', fakeSources().sources)).toThrow(
      `The settings of the administrator in ${file} cannot be read: it is not a JSON object. Ask the administrator to fix them.`,
    );
    scratch.write('managed-settings.json', '{}');
    const dropIn = scratch.write('managed-settings.d/bad.json', '{');
    expect(() => loadPolicy(file, 'linux', fakeSources().sources)).toThrow(`The settings of the administrator in ${dropIn} cannot be read:`);
  });
});

describe('loadPolicy from the device management', () => {
  /** Points the standard path of Windows at the test folder. */
  function windowsStandard(): string {
    vi.stubEnv('ProgramFiles', scratch.root);
    return policyPath('win32');
  }

  it('on Windows takes HKLM first, then the file, then HKCU', () => {
    const standard = windowsStandard();
    const both = fakeSources({ HKLM: '{"model":"hklm"}', HKCU: '{"model":"hkcu"}' });
    expect(loadPolicy(standard, 'win32', both.sources)).toEqual({ model: 'hklm' });
    expect(both.asked).toEqual(['HKLM']);

    const user = fakeSources({ HKCU: '{"model":"hkcu"}' });
    expect(loadPolicy(standard, 'win32', user.sources)).toEqual({ model: 'hkcu' });
    expect(user.asked).toEqual(['HKLM', 'HKCU']);

    scratch.write('brain/managed-settings.json', '{"model":"file"}');
    const file = fakeSources({ HKCU: '{"model":"hkcu"}' });
    expect(loadPolicy(standard, 'win32', file.sources)).toEqual({ model: 'file' });
    expect(file.asked).toEqual(['HKLM']);
  });

  it('on Windows is undefined when no place has settings', () => {
    expect(loadPolicy(windowsStandard(), 'win32', fakeSources().sources)).toBeUndefined();
  });

  it('names the registry when its settings cannot be read', () => {
    const standard = windowsStandard();
    expect(() => loadPolicy(standard, 'win32', fakeSources({ HKLM: 'nope' }).sources)).toThrow('in the registry (HKLM\\SOFTWARE\\Policies\\brain) cannot be read');
    expect(() => loadPolicy(standard, 'win32', fakeSources({ HKCU: 'nope' }).sources)).toThrow('in the registry (HKCU\\SOFTWARE\\Policies\\brain) cannot be read');
  });

  it('on macOS takes the managed preferences before the file', () => {
    const standard = policyPath('darwin');
    const managed = fakeSources({ preferences: '{"model":"mdm"}', HKLM: '{"model":"never"}' });
    expect(loadPolicy(standard, 'darwin', managed.sources)).toEqual({ model: 'mdm' });
    expect(managed.asked).toEqual(['preferences']);
    // Without managed preferences the file counts; it is only ever there on a Mac with such settings.
    const none = fakeSources();
    expect(loadPolicy(standard, 'darwin', none.sources)).toBeUndefined();
    expect(none.asked).toEqual(['preferences']);
    expect(() => loadPolicy(standard, 'darwin', fakeSources({ preferences: '"x"' }).sources)).toThrow('in the managed preferences (com.brain-cli.brain) cannot be read');
  });

  it('on Linux asks no device management', () => {
    const { sources, asked } = fakeSources({ HKLM: '{}', preferences: '{}' });
    loadPolicy(policyPath('linux'), 'linux', sources);
    expect(asked).toEqual([]);
  });
});

describe('systemPolicySources', () => {
  /** A program runner that answers from a function and records what it was asked to run. */
  function fakeRun(answer: (file: string, args: string[]) => ReturnType<RunProgram>) {
    const ran: string[][] = [];
    const run: RunProgram = (file, args) => (ran.push([file, ...args]), answer(file, args));
    return { run, ran };
  }

  it('reads the value "Settings" of the registry key with reg', () => {
    const { run, ran } = fakeRun(() => ({ status: 0, stdout: '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\brain\r\n    Settings    REG_SZ    {"model":"x"}  \r\n' }));
    expect(systemPolicySources(run).registry('HKLM')).toBe('{"model":"x"}');
    expect(ran).toEqual([['reg', 'query', 'HKLM\\SOFTWARE\\Policies\\brain', '/v', 'Settings']]);
    const expand = fakeRun(() => ({ status: 0, stdout: '    Settings    REG_EXPAND_SZ    {}\n' }));
    expect(systemPolicySources(expand.run).registry('HKCU')).toBe('{}');
  });

  it('gives nothing when the key is missing, empty or reg cannot run', () => {
    expect(systemPolicySources(fakeRun(() => ({ status: 1, stdout: 'ERROR: not found' })).run).registry('HKLM')).toBeUndefined();
    expect(systemPolicySources(fakeRun(() => ({ status: null, stdout: null })).run).registry('HKLM')).toBeUndefined();
    expect(systemPolicySources(fakeRun(() => ({ status: 0, stdout: null })).run).registry('HKLM')).toBeUndefined();
    expect(systemPolicySources(fakeRun(() => ({ status: 0, stdout: '    Settings    REG_SZ    \n' })).run).registry('HKLM')).toBeUndefined();
    expect(systemPolicySources(fakeRun(() => ({ status: 0, stdout: '    Other    REG_SZ    x\n' })).run).registry('HKLM')).toBeUndefined();
    const broken: RunProgram = () => {
      throw new Error('cannot start');
    };
    expect(systemPolicySources(broken).registry('HKLM')).toBeUndefined();
  });

  it('converts the managed preferences of macOS to JSON with plutil, where the file is there', () => {
    const { run, ran } = fakeRun(() => ({ status: 0, stdout: ' {"model":"mdm"} \n' }));
    const file = '/Library/Managed Preferences/com.brain-cli.brain.plist';
    expect(systemPolicySources(run, (path) => path === file).preferences()).toBe('{"model":"mdm"}');
    expect(ran).toEqual([['plutil', '-convert', 'json', '-o', '-', file]]);
    expect(systemPolicySources(run, () => false).preferences()).toBeUndefined();
    expect(ran).toHaveLength(1);
  });

  it('gives no managed preferences when plutil fails, prints nothing or cannot run', () => {
    const there = () => true;
    expect(systemPolicySources(fakeRun(() => ({ status: 1, stdout: '{}' })).run, there).preferences()).toBeUndefined();
    expect(systemPolicySources(fakeRun(() => ({ status: 0, stdout: '  ' })).run, there).preferences()).toBeUndefined();
    expect(systemPolicySources(fakeRun(() => ({ status: 0, stdout: null })).run, there).preferences()).toBeUndefined();
    const broken: RunProgram = () => {
      throw new Error('cannot start');
    };
    expect(systemPolicySources(broken, there).preferences()).toBeUndefined();
  });

  it('looks for the file of the managed preferences on the disk by default', () => {
    const { run, ran } = fakeRun(() => ({ status: 0, stdout: '{}' }));
    // Only a Mac under device management has this file; anywhere else nothing is run.
    const result = systemPolicySources(run).preferences();
    expect(result === undefined ? ran : result).toEqual(result === undefined ? [] : '{}');
  });
});

describe('runProgram', () => {
  it('gives the exit code and what the program printed', () => {
    expect(runProgram(process.execPath, ['-e', 'process.stdout.write("out");process.exit(3)'])).toMatchObject({ status: 3, stdout: 'out' });
  });

  it('gives no exit code for a program that does not exist', () => {
    expect(runProgram('brain-no-such-program-for-tests', []).status).toBeNull();
  });
});

describe('overlay', () => {
  it('adds up lists, merges objects and replaces the rest', () => {
    expect(overlay<unknown>({ a: [1, 2], b: { c: 1, d: 2 }, e: 'x' }, { a: [2, 3], b: { d: 3 }, e: 'y', f: true })).toEqual({ a: [1, 2, 3], b: { c: 1, d: 3 }, e: 'y', f: true });
  });
});

describe('rules', () => {
  it("keeps brain's rules, translates Claude Code's and drops what is no rule", () => {
    expect(rules(['edit', 'Bash(git status)', 'Read', 7, 'WebFetch'])).toEqual(['edit', 'shell:git status', 'web']);
    expect(rules('edit')).toEqual([]);
    expect(rules(undefined)).toEqual([]);
  });
});

describe('effectivePermissions', () => {
  const own = { allow: ['shell:npm test'], ask: ['web'], deny: ['shell:rm'] };

  it('adds up the rules of the administrator and the own ones', () => {
    const policy = { permissions: { allow: ['Edit'], ask: ['shell'], deny: ['WebSearch'] } };
    expect(effectivePermissions(policy, own)).toEqual({ allow: ['edit', 'shell:npm test'], ask: ['shell', 'web'], deny: ['web', 'shell:rm'], noYes: false });
  });

  it('takes the allowing rules of the administrator alone when the administrator says so', () => {
    const policy = { allowManagedPermissionRulesOnly: true, permissions: { allow: ['edit'], disableBypassPermissionsMode: 'disable' } };
    expect(effectivePermissions(policy, own)).toEqual({ allow: ['edit'], ask: ['web'], deny: ['shell:rm'], noYes: true });
  });

  it('works without a policy and without own rules', () => {
    expect(effectivePermissions(undefined, {})).toEqual({ allow: [], ask: [], deny: [], noYes: false });
    expect(effectivePermissions({}, own)).toEqual({ ...own, noYes: false });
  });
});

describe('serverRefusal', () => {
  it('allows every server without a policy, and the servers of the administrator always', () => {
    expect(serverRefusal(undefined, 'gh', false)).toBeUndefined();
    expect(serverRefusal({ allowManagedMcpServersOnly: true }, 'gh', true)).toBeUndefined();
    expect(serverRefusal({}, 'gh', false)).toBeUndefined();
  });

  it('says why a server may not be used', () => {
    expect(serverRefusal({ allowManagedMcpServersOnly: true }, 'gh', false)).toBe('the administrator allows only the servers the administrator set up');
    expect(serverRefusal({ deniedMcpServers: ['gh'] }, 'gh', false)).toBe('the administrator has blocked it');
    expect(serverRefusal({ allowedMcpServers: ['jira'] }, 'gh', false)).toBe('it is not among the servers the administrator allows');
    expect(serverRefusal({ allowedMcpServers: ['gh'], deniedMcpServers: ['jira'] }, 'gh', false)).toBeUndefined();
  });
});

describe('the default place', () => {
  it('is the standard path of this computer', () => {
    // Only the path is compared: reading it could reach the real settings of this computer.
    expect(dirname(policyPath())).toBe(dirname(policyPath(process.platform, process.env)));
  });
});
