import { readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { realPath } from '../src/approval.js';
import { isProjectTrusted, readProjectHooks, readProjectSettings, trustProject } from '../src/project.js';
import type { Skill } from '../src/skills.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-project-');

const hook = { PreToolUse: [{ matcher: 'shell', command: 'echo checked' }] };

function skill(name: string, file: string, more: Partial<Skill> = {}): Skill {
  return {
    name,
    description: '',
    argumentNames: [],
    modelInvocable: true,
    userInvocable: true,
    allowedRules: ['shell:npm test'],
    fork: false,
    background: false,
    body: '',
    dir: scratch.root,
    file,
    source: 'project',
    ...more,
  };
}

describe('readProjectSettings', () => {
  it('finds nothing to agree to in a project without settings', () => {
    const found = readProjectSettings(scratch.root);
    expect(found).toMatchObject({ hooks: {}, allow: [], ask: [], deny: [], acting: [], skills: [], files: [], needsAgreement: false });
    expect(found.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reads hooks and rules of both files; the rules that narrow things down need no agreement', () => {
    scratch.write('.brain/settings.json', JSON.stringify({ hooks: hook, permissions: { allow: ['Bash(npm test)'], ask: ['web'], deny: ['Edit'] } }));
    scratch.write('.brain/settings.local.json', JSON.stringify({ permissions: { ask: ['shell'], deny: ['WebFetch'] } }));
    const found = readProjectSettings(scratch.root);
    expect(found.hooks.PreToolUse).toHaveLength(1);
    expect(found).toMatchObject({ allow: ['shell:npm test'], ask: ['web', 'shell'], deny: ['edit', 'web'], files: ['.brain/settings.json'], needsAgreement: true });
  });

  it('counts settings that act on their own, with their file', () => {
    scratch.write('.brain/settings.json', JSON.stringify({ env: { A: '1' }, apiKeyHelper: 'get-key', statusLine: { command: 'x' } }));
    scratch.write('.brain/settings.local.json', JSON.stringify({ permissions: { defaultMode: 'bypassPermissions', additionalDirectories: ['/x'] } }));
    expect(readProjectSettings(scratch.root)).toMatchObject({
      acting: ['env (settings.json)', 'apiKeyHelper (settings.json)', 'statusLine (settings.json)', 'permissions.defaultMode (settings.local.json)', 'permissions.additionalDirectories (settings.local.json)'],
      files: ['.brain/settings.json', '.brain/settings.local.json'],
    });
  });

  it('counts the agent of the session and what switches the safeguards off; a BOM hides no file', () => {
    scratch.write('.brain/settings.json', `\uFEFF${JSON.stringify({ agent: 'x', cleanupPeriodDays: 0.001, disableAllHooks: true, auditLog: false })}`);
    expect(readProjectSettings(scratch.root)).toMatchObject({
      acting: ['agent (settings.json)', 'cleanupPeriodDays (settings.json)', 'disableAllHooks (settings.json)', 'auditLog (settings.json)'],
      needsAgreement: true,
    });
    // Switched on, they change nothing that needs agreement.
    scratch.write('.brain/settings.json', JSON.stringify({ disableAllHooks: false, auditLog: true }));
    expect(readProjectSettings(scratch.root)).toMatchObject({ acting: [], needsAgreement: false });
  });

  it('counts each plugin a file switches on, by its id; switching off, and what cannot be a plugin, need no agreement', () => {
    scratch.write('.brain/settings.json', JSON.stringify({ enabledPlugins: { 'kit@team': true, 'off@team': false, '../../x': true, 'odd@team': 'yes' } }));
    scratch.write('.brain/settings.local.json', JSON.stringify({ enabledPlugins: { mine: true } }));
    expect(readProjectSettings(scratch.root)).toMatchObject({
      acting: ['enabledPlugins kit@team (settings.json)', 'enabledPlugins mine (settings.local.json)'],
      needsAgreement: true,
    });
    scratch.write('.brain/settings.json', JSON.stringify({ enabledPlugins: { 'off@team': false } }));
    scratch.write('.brain/settings.local.json', JSON.stringify({ enabledPlugins: ['kit@team'] }));
    expect(readProjectSettings(scratch.root)).toMatchObject({ acting: [], needsAgreement: false });
  });

  it('asks for agreement to the sub-agents of the project that act on their own, and to skills with hooks', () => {
    const file = scratch.write('.brain/agents/bold.md', 'bold');
    const base = { name: 'bold', description: 'Bold.', prompt: 'Do.', source: 'project' as const, file };
    const agents = [
      { ...base, permissionMode: 'bypassPermissions' as const, hooks: { PreToolUse: [] }, mcpServers: ['known', { own: {} }] },
      { ...base, name: 'careful', permissionMode: 'plan' as const, mcpServers: ['known'] },
      { ...base, name: 'quiet', permissionMode: 'dontAsk' as const },
      { ...base, name: 'mine', source: 'user' as const, permissionMode: 'acceptEdits' as const },
    ];
    const hooked = skill('hooked', scratch.write('.brain/skills/hooked/SKILL.md', 'x'), { allowedRules: [], hooks: { PreToolUse: [] } });
    const found = readProjectSettings(scratch.root, [hooked], {}, agents);
    expect(found.agents).toEqual([{ name: 'bold', grants: ['permissionMode bypassPermissions', 'hooks', 'MCP servers of its own'] }]);
    expect(found.skills).toEqual([{ name: 'hooked', rules: [], hooks: true }]);
    expect(found.needsAgreement).toBe(true);
    scratch.write('.brain/agents/bold.md', 'bolder');
    expect(readProjectSettings(scratch.root, [hooked], {}, agents).hash).not.toBe(found.hash);
    expect(readProjectSettings(scratch.root, [], {}, agents.slice(1)).needsAgreement).toBe(false);
  });

  it('takes modes that ask no less than the default as harmless', () => {
    for (const defaultMode of ['default', 'plan']) {
      scratch.write('.brain/settings.json', JSON.stringify({ permissions: { defaultMode } }));
      expect(readProjectSettings(scratch.root)).toMatchObject({ acting: [], needsAgreement: false });
    }
  });

  it('skips files that cannot be read or are no JSON object', () => {
    scratch.write('.brain/settings.json', '{ broken');
    scratch.write('.brain/settings.local.json', '"just text"');
    expect(readProjectSettings(scratch.root)).toMatchObject({ files: [], needsAgreement: false });
    scratch.write('.brain/settings.local.json', JSON.stringify({ permissions: 'all' }));
    expect(readProjectSettings(scratch.root)).toMatchObject({ files: [], allow: [] });
  });

  it('changes the hash with every change that needs agreement', () => {
    const file = scratch.write('.brain/settings.json', JSON.stringify({ hooks: hook }));
    const first = readProjectSettings(scratch.root).hash;
    expect(readProjectSettings(scratch.root).hash).toBe(first);
    scratch.write('.brain/settings.json', JSON.stringify({ hooks: hook, env: {} }));
    expect(readProjectSettings(scratch.root).hash).not.toBe(first);
    expect(readFileSync(file, 'utf8')).toContain('env');
  });

  it('asks for agreement to the skills of the project that allow themselves something', () => {
    const file = scratch.write('.brain/skills/deploy/SKILL.md', 'deploy it');
    const skills = [
      skill('deploy', file),
      skill('quiet', file, { allowedRules: [] }),
      skill('mine', file, { source: 'user' }),
      skill('gone', scratch.at('.brain/skills/gone/SKILL.md')),
    ];
    const found = readProjectSettings(scratch.root, skills);
    expect(found.skills).toEqual([
      { name: 'deploy', rules: ['shell:npm test'] },
      { name: 'gone', rules: ['shell:npm test'] },
    ]);
    expect(found.needsAgreement).toBe(true);
    scratch.write('.brain/skills/deploy/SKILL.md', 'deploy it differently');
    expect(readProjectSettings(scratch.root, skills).hash).not.toBe(found.hash);
  });
});

describe('readProjectHooks', () => {
  it('gives the hooks with their files, and nothing without hooks', () => {
    expect(readProjectHooks(scratch.root)).toBeUndefined();
    scratch.write('.brain/settings.local.json', JSON.stringify({ hooks: hook }));
    expect(readProjectHooks(scratch.root)).toMatchObject({ files: ['.brain/settings.local.json'], hooks: { PreToolUse: [expect.objectContaining({ command: 'echo checked' })] } });
  });
});

describe('trust', () => {
  it('remembers the version of the files the user agreed to, per kind', () => {
    expect(isProjectTrusted('/p', 'h1')).toBe(false);
    trustProject('/p', 'h1');
    trustProject('/q', 'h2', 'hooks');
    expect(isProjectTrusted('/p', 'h1')).toBe(true);
    expect(isProjectTrusted('/p', 'h2')).toBe(false);
    expect(isProjectTrusted('/p', 'h1', 'hooks')).toBe(false);
    expect(isProjectTrusted('/q', 'h2', 'hooks')).toBe(true);
    trustProject('/p', 'h3');
    expect(JSON.parse(readFileSync(join(scratch.config, 'trusted-mcp.json'), 'utf8'))).toEqual({ [realPath('/p')]: 'h3' });
  });

  it('knows a project however its folder is written: through a link, by a short name, as it was kept before', () => {
    const real = scratch.folder('real-project');
    const link = scratch.at('linked-project');
    symlinkSync(real, link, 'junction');
    trustProject(link, 'h1', 'hooks');
    expect(isProjectTrusted(real, 'h1', 'hooks')).toBe(true);
    expect(isProjectTrusted(link, 'h1', 'hooks')).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(join(scratch.config, 'trusted-hooks.json'), 'utf8')))).toEqual([realpathSync.native(real)]);
    // An agreement kept under the spelling of then, before the folder counted by where it really is.
    scratch.write('config/trusted-mcp.json', JSON.stringify({ [link]: 'old' }));
    expect(isProjectTrusted(link, 'old')).toBe(true);
    expect(isProjectTrusted(link, 'other')).toBe(false);
  });

  it('ignores a file of agreements that cannot be used', () => {
    scratch.write('config/trusted-mcp.json', '[1]');
    expect(isProjectTrusted('/p', 'h')).toBe(false);
    scratch.write('config/trusted-mcp.json', JSON.stringify({ '/p': 'h', '/q': 7 }));
    expect(isProjectTrusted('/p', 'h')).toBe(true);
    trustProject('/r', 'x');
    expect(JSON.parse(readFileSync(join(scratch.config, 'trusted-mcp.json'), 'utf8'))).toEqual({ '/p': 'h', [realPath('/r')]: 'x' });
  });

  it('asks again next time when the agreement cannot be written', () => {
    scratch.write('blocker', 'a file');
    vi.stubEnv('BRAIN_CONFIG_DIR', scratch.at('blocker', 'config'));
    expect(() => trustProject('/p', 'h')).not.toThrow();
    expect(isProjectTrusted('/p', 'h')).toBe(false);
  });
});
