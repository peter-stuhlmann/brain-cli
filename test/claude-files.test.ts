import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadAgents } from '../src/agents.js';
import { claudeFilesOf, claudeFolders, fromClaudeSettings } from '../src/claude-files.js';
import { loadInstructions, instructionsFor } from '../src/instructions.js';
import { readProjectSettings } from '../src/project.js';
import { loadSkills } from '../src/skills.js';
import { gatherSettings } from '../src/startup-settings.js';
import { SETTING_SOURCES } from '../src/settings.js';
import { loadOutputStyles } from '../src/styles.js';
import { removeDir } from './helpers.js';
import { runPiped, workspace, type Workspace } from './support/app-kit.js';

/** Claude Code's `.claude/` folders, read as well: of the project, and with "all" of the user. */

let dir: string;
let before: string | undefined;
/** The project, and the folders of Claude Code that are read for it. */
let project: string;
let claude: { project: string; user: string };
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-claude-')));
  project = join(dir, 'project');
  claude = { project: join(project, '.claude'), user: join(dir, 'claude-home') };
  before = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(dir, 'brain-home');
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = before;
  await removeDir(dir);
});

const put = (path: string, text: string) => {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe('which folders', () => {
  it('the project’s by default, the user’s too with "all", none with "off"', () => {
    expect(['project', 'all', 'off', 'nonsense', undefined].map(claudeFilesOf)).toEqual(['project', 'all', 'off', 'project', 'project']);
    expect(claudeFolders('/p', 'off')).toEqual({});
    expect(claudeFolders('/p', 'project')).toEqual({ project: join('/p', '.claude') });
    expect(claudeFolders('/p', 'all', {}, '/home/me')).toEqual({ project: join('/p', '.claude'), user: join('/home/me', '.claude') });
    expect(claudeFolders('/p', 'all', { CLAUDE_CONFIG_DIR: '/elsewhere' }, '/home/me').user).toBe('/elsewhere');
    expect(claudeFolders('/p', 'all', {}).user).toMatch(/\.claude$/);
  });

  it('takes the settings that mean the same in brain, not those of Claude’s own models and sign-in', () => {
    expect(fromClaudeSettings({ model: 'opus', env: { ANTHROPIC_API_KEY: 'x' }, apiKeyHelper: 'get-key', permissions: { deny: ['Bash(rm *)'] }, outputStyle: 'concise', hooks: {} })).toEqual({ permissions: { deny: ['Bash(rm *)'] }, outputStyle: 'concise', hooks: {} });
    expect(fromClaudeSettings({ model: 'opus' })).toBeUndefined();
    expect(fromClaudeSettings('nonsense')).toBeUndefined();
    expect(fromClaudeSettings(undefined)).toBeUndefined();
  });
});

describe('what is read from them', () => {
  it('skills and commands; brain’s own of the same name win', () => {
    put('project/.claude/skills/review/SKILL.md', '---\ndescription: from claude\n---\nReview.');
    put('project/.claude/commands/ship.md', '---\ndescription: ship it\n---\nShip.');
    put('project/.claude/skills/both/SKILL.md', '---\ndescription: claude both\n---\nA.');
    put('project/.brain/skills/both/SKILL.md', '---\ndescription: brain both\n---\nB.');
    put('claude-home/skills/mine/SKILL.md', '---\ndescription: my own\n---\nC.');
    const { skills } = loadSkills(project, [], claude);
    const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
    expect(Object.keys(byName).sort()).toEqual(['both', 'mine', 'review', 'ship']);
    expect([byName.both!.description, byName.mine!.source, byName.review!.source]).toEqual(['brain both', 'user', 'project']);
    expect(loadSkills(project).skills.map((skill) => skill.name)).toEqual(['both']);
  });

  it('sub-agents; brain’s own of the same name win', () => {
    put('project/.claude/agents/helper.md', '---\ndescription: claude helper\nmodel: haiku\n---\nHelp.');
    put('project/.claude/agents/same.md', '---\ndescription: claude same\n---\nA.');
    put('project/.brain/agents/same.md', '---\ndescription: brain same\n---\nB.');
    put('claude-home/agents/far.md', '---\ndescription: user far\n---\nC.');
    const { agents } = loadAgents(project, undefined, [], claude);
    expect(agents.map((agent) => [agent.name, agent.description, agent.source])).toEqual([
      ['far', 'user far', 'user'],
      ['helper', 'claude helper', 'project'],
      ['same', 'brain same', 'project'],
    ]);
    expect(agents[1]!.model).toBe('haiku');
  });

  it('output styles', () => {
    put('project/.claude/output-styles/terse.md', '---\nname: Terse\ndescription: short\n---\nBe short.');
    put('claude-home/output-styles/warm.md', '---\nname: Warm\ndescription: kind\n---\nBe kind.');
    const names = loadOutputStyles(project, [], claude).styles.map((style) => style.name);
    expect(names).toEqual(expect.arrayContaining(['Terse', 'Warm']));
    expect(loadOutputStyles(project).styles.map((style) => style.name)).not.toContain('Terse');
  });

  it('rules of the project and of the user, and the user’s CLAUDE.md', () => {
    put('project/.claude/rules/style.md', 'Use tabs.');
    put('project/.claude/rules/api.md', '---\npaths: src/api/**\n---\nKeep the API stable.');
    put('claude-home/CLAUDE.md', 'I am the user.');
    put('claude-home/rules/mine.md', 'Answer briefly.');
    const options = { userDir: join(dir, 'brain-home'), claude };
    const found = loadInstructions(project, options);
    expect(found.always.map((item) => item.content)).toEqual(['I am the user.', 'Answer briefly.', 'Use tabs.']);
    expect(found.conditional.map((item) => item.content)).toEqual(['Keep the API stable.']);
    expect(instructionsFor('src/api/x.ts', project, found, new Set(), options).map((item) => item.content)).toEqual(['Keep the API stable.']);
    expect(loadInstructions(project, { userDir: join(dir, 'brain-home') }).always).toEqual([]);
  });

  it('settings of the project count for what the user has to agree to', () => {
    put('project/.claude/settings.json', JSON.stringify({ model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] }, permissions: { allow: ['Bash(npm test)'], deny: ['Bash(rm *)'] } }));
    put('project/.claude/settings.local.json', JSON.stringify({ env: { SECRET: 'x' } }));
    const read = readProjectSettings(project, [], claude);
    expect(read.files).toEqual(['.claude/settings.json']);
    // Claude Code's rules are read in brain's words.
    expect(read).toMatchObject({ needsAgreement: true, allow: ['shell:npm test'], deny: ['shell:rm'] });
    expect(Object.keys(read.hooks)).toEqual(['PreToolUse']);
    expect(readProjectSettings(project, []).needsAgreement).toBe(false);
  });

  it('are laid under brain’s own settings of the same place; what acts on its own waits for the agreement', () => {
    put('claude-home/settings.json', JSON.stringify({ model: 'opus', language: 'German', outputStyle: 'from-claude-user' }));
    put('project/.claude/settings.json', JSON.stringify({ outputStyle: 'from-claude-project', statusLine: { type: 'command', command: 'x' } }));
    put('project/.claude/settings.local.json', JSON.stringify({ respectGitignore: false }));
    put('project/.brain/settings.json', JSON.stringify({ outputStyle: 'from-brain-project' }));
    const sources = new Set(SETTING_SOURCES);
    const notAgreed = gatherSettings({ outputStyle: 'from-config' }, project, sources, undefined, undefined, false, claude);
    expect(notAgreed.settings).toEqual({ language: 'German', outputStyle: 'from-brain-project', respectGitignore: false });
    expect(notAgreed.from).toEqual([join(claude.user, 'settings.json'), join(dir, 'brain-home', 'config.json'), join(claude.project, 'settings.json'), join(project, '.brain', 'settings.json'), join(claude.project, 'settings.local.json')]);
    expect(gatherSettings({}, project, sources, undefined, undefined, true, claude).settings.statusLine).toEqual({ type: 'command', command: 'x' });
    // Without the project's sources only the user's are read.
    expect(gatherSettings({}, project, new Set(['user'] as const), undefined, undefined, true, claude).settings).toEqual({ language: 'German', outputStyle: 'from-claude-user' });
  });
});

describe('in a session', () => {
  let ws: Workspace;
  beforeEach(async () => {
    ws = await workspace();
  });
  afterEach(async () => {
    await ws.close();
  });

  it('a sub-agent of .claude/agents is there, a model of Claude’s settings is not taken, and "off" reads nothing', async () => {
    ws.write('.claude/agents/helper.md', '---\ndescription: Helps with everything.\n---\nYou help.\n');
    ws.write('.claude/settings.json', JSON.stringify({ model: 'opus' }));
    ws.model.script = [{ text: 'Hi.' }];
    const r = await runPiped(['-p', 'hi', '--base-url', ws.model.baseURL, '--model', 'm'], { cwd: ws.dir, env: ws.env() });
    expect(r.code).toBe(0);
    const body = ws.model.requests[0]!.body;
    expect(body.model).toBe('m');
    expect(JSON.stringify(body.tools)).toContain('helper');
    ws.writeConfig({ profiles: {}, claudeFiles: 'off' });
    ws.model.script = [{ text: 'Hi.' }];
    await runPiped(['-p', 'hi', '--base-url', ws.model.baseURL, '--model', 'm'], { cwd: ws.dir, env: ws.env() });
    expect(JSON.stringify(ws.model.requests[1]!.body.tools)).not.toContain('helper');
  });
});
