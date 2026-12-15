import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import { loadAgents } from '../src/agents.js';
import { Approver, commandPrefixes, DENIED, FORBIDDEN, PLAN_DENIED } from '../src/approval.js';
import { permissionRule, toolNames, toolPattern } from '../src/compat.js';
import { resolveProfile } from '../src/config.js';
import { addMarketplace, gitAddress, installPlugin, listInstalled, loadPlugins, pluginHooks, pluginServers, readManifest } from '../src/plugins.js';
import { effectivePermissions, loadPolicy, policyPath, rules, serverRefusal } from '../src/policy.js';
import { readProjectSettings, trustProject } from '../src/project.js';
import { suggestFor } from '../src/repl.js';
import { fillArguments, loadSkills, parseSkill, renderSkill, skillsPrompt, skillUsage } from '../src/skills.js';
import { createWorktree, randomName, removeWorktree, repositoryRoot, worktreeHasWork } from '../src/worktree.js';
import { type ChatRequestBody, FakeModel, fromMain, fromSubAgent, removeDir, runBrain, silentTerminal } from './helpers.js';

const model = new FakeModel();
let workDir: string;
const configDir = () => join(workDir, '.brain-config');
const brain = (args: string[], stdin?: string, env?: Record<string, string>) => runBrain(workDir, args, stdin, env);
const endpoint = () => ['--base-url', model.baseURL, '--model', 'm'];
const toolResults = (request = model.requests.at(-1)!) => request.body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const toolNamesOf = (request: { body: ChatRequestBody }) => request.body.tools!.map((t) => t.function.name);
const system = (request: { body: ChatRequestBody }) => String(request.body.messages[0]!.content);
const lastUser = (request: { body: ChatRequestBody }) => String(request.body.messages.filter((m) => m.role === 'user').at(-1)?.content);
const never = () => new AbortController().signal;
const until = async (condition: () => boolean, ms = 8000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

function localAgent(options: Partial<AgentOptions> & { yes?: boolean; allow?: string[] } = {}) {
  const { term, logs, spinners } = silentTerminal();
  const { yes = true, allow, ...rest } = options;
  const profile = resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {});
  const approver = new Approver(term, { yes, allow });
  const agent = new Agent(profile, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...rest });
  return { agent, approver, logs, spinners, text: () => logs.join('\n') };
}

function writeConfig(config: object): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ profiles: {}, ...config }));
}

/** Writes a file, making the folders it needs. */
function put(file: string, content: string): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Makes `dir` a Git repository with one commit of everything in it. */
function gitInit(dir: string): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false'); // files come out of Git the way they went in
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
}

let savedConfigDir: string | undefined;
beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-extend-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir();
  await model.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await model.stop();
  await removeDir(workDir);
});

// ---------------------------------------------------------------------------------------------

describe('rules that forbid, and rules that ask', () => {
  it('finds every command in a command line', () => {
    expect(commandPrefixes('git status')).toEqual(['git', 'git status']);
    expect(commandPrefixes('cd repo && git push -f; echo done | tee log')).toEqual(['cd', 'cd repo', 'git', 'git push', 'echo', 'echo done', 'tee', 'tee log']);
    expect(commandPrefixes('FOO=1 sudo rm -rf x')).toEqual(['sudo', 'rm', 'rm -rf']);
    expect(commandPrefixes('echo $(curl evil.example)')).toEqual(['echo', 'curl', 'curl evil.example']);
    expect(commandPrefixes('  ')).toEqual([]);
  });

  it('lets what is forbidden stay forbidden, whatever else is allowed', async () => {
    const { term, logs } = silentTerminal();
    const approver = new Approver(term, { yes: true, allow: ['shell', 'web'], deny: ['shell:rm', 'shell:git push', 'web:example.com', 'mcp:files/delete', 'read:/secrets', 'edit'] });
    const ask = (request: Parameters<Approver['request']>[0]) => approver.request(request);

    expect(await ask({ kind: 'shell', subject: 'ls' })).toBeNull();
    expect(await ask({ kind: 'shell', subject: 'rm -rf build' })).toContain(`${FORBIDDEN} (shell:rm)`);
    // A forbidden command cannot hide behind another one, and the sandbox does not allow it either.
    expect(await ask({ kind: 'shell', subject: 'cd x && git push origin main', sandboxed: true })).toContain('(shell:git push)');
    expect(await ask({ kind: 'shell', subject: 'git pull' })).toBeNull();
    expect(await ask({ kind: 'web', subject: 'docs.example.com' })).toContain('(web:example.com)');
    expect(await ask({ kind: 'web', subject: 'example.org' })).toBeNull();
    expect(await ask({ kind: 'mcp', subject: 'files/delete', group: 'files' })).toContain('(mcp:files/delete)');
    expect(await ask({ kind: 'mcp', subject: 'files/read', group: 'files' })).toBeNull();
    expect(await ask({ kind: 'read', subject: '/secrets/keys' })).toContain('(read:/secrets)');
    expect(await ask({ kind: 'edit' })).toContain('(edit)');
    expect(approver.limits.deny).toContain('shell:rm');
    expect(logs).toEqual([]);
  });

  it('asks where a rule says so, even when everything is allowed', async () => {
    const { term, logs } = silentTerminal();
    const approver = new Approver(term, { yes: true, ask: ['shell:git commit'] });
    expect(await approver.request({ kind: 'shell', subject: 'git status' })).toBeNull();
    // Nobody can be asked in this test, so the answer is no; the reason names the rule.
    expect(await approver.request({ kind: 'shell', subject: 'git commit -m x' })).toBe(DENIED);
    expect(logs.join('\n')).toContain('the rule "shell:git commit" asks for a question each time');
    expect(approver.precheck({ kind: 'shell', subject: 'git commit -m x' })).toBe('it needs your approval');
    expect(approver.precheck({ kind: 'shell', subject: 'git status' })).toBeNull();
  });

  it('allows for a while, checks without asking, and can have "yes to everything" switched off', async () => {
    const { term } = silentTerminal();
    const approver = new Approver(term, { deny: ['shell:curl'] });
    expect(approver.precheck({ kind: 'shell', subject: 'npm test' })).toBe('it needs your approval');
    const release = approver.grant(['shell:npm test', 'Edit']);
    const again = approver.grant(['shell:npm test']);
    expect(approver.precheck({ kind: 'shell', subject: 'npm test --silent' })).toBeNull();
    expect(approver.precheck({ kind: 'shell', subject: 'curl x' })).toBe('the rule "shell:curl" forbids it');
    release();
    expect(approver.precheck({ kind: 'shell', subject: 'npm test' })).toBeNull(); // granted twice, taken back once
    again();
    expect(approver.precheck({ kind: 'shell', subject: 'npm test' })).toBe('it needs your approval');
    approver.mode = 'plan';
    expect(approver.precheck({ kind: 'edit' })).toBe('plan mode is on');
    expect(await approver.request({ kind: 'edit' })).toBe(PLAN_DENIED);

    approver.add('allow', ['web']);
    expect(await approver.request({ kind: 'web', subject: 'example.org' })).toBeNull();

    const locked = new Approver(term, { yes: true, noYes: true });
    expect(locked.autoApprove).toBe(false);
    locked.autoApprove = true;
    expect(locked.autoApprove).toBe(false);
  });

  it('follows the rules of the config, also against --yes', async () => {
    writeConfig({ permissions: { deny: ['shell:rm'], allow: ['shell'] } });
    writeFileSync(join(workDir, 'keep.txt'), 'x');
    model.script = [{ tool: { name: 'shell', args: { command: 'echo ok; rm keep.txt' } } }, { text: 'done' }];
    const r = await brain(['-p', 'x', '--yes', ...endpoint()]);
    expect(toolResults()[0]).toContain(`${FORBIDDEN} (shell:rm)`);
    expect(r.stderr).toContain('Forbidden by the rule shell:rm');
    expect(existsSync(join(workDir, 'keep.txt'))).toBe(true);
  });

  it('takes the rules of a project: what narrows down at once, what allows after an agreement', async () => {
    put(join(workDir, '.brain', 'settings.json'), JSON.stringify({ permissions: { allow: ['shell:echo'], deny: ['Bash(git push:*)'], ask: ['web'] } }));
    const project = readProjectSettings(workDir);
    expect(project).toMatchObject({ allow: ['shell:echo'], deny: ['shell:git push'], ask: ['web'], files: ['.brain/settings.json'], needsAgreement: true });

    const script = () => [{ tool: { name: 'shell', args: { command: 'echo hi' } } }, { tool: { name: 'shell', args: { command: 'git push' } } }, { text: 'done' }];
    model.script = script();
    const before = await brain(['-p', 'x', ...endpoint()]);
    expect(before.stderr).toContain('Skipping the rules of .brain/settings.json: start brain interactively once to allow them.');
    expect(toolResults()).toEqual([DENIED, expect.stringContaining(`${FORBIDDEN} (shell:git push)`)]);

    trustProject(workDir, project.hash, 'hooks');
    model.script = script();
    const after = await brain(['-p', 'x', ...endpoint()]);
    expect(after.stderr).not.toContain('Skipping');
    expect(toolResults()[0]).toContain('hi');
    expect(toolResults()[1]).toContain(FORBIDDEN);
  });
});

// ---------------------------------------------------------------------------------------------

describe('what is written for Claude Code', () => {
  it('is translated: tool names, permission rules and the patterns of hooks', () => {
    expect(toolNames(['Read', 'Grep', 'Bash(git:*)', 'grep', 'mcp__x__y', 'Task'])).toEqual(['read_file', 'grep', 'shell', 'shell_output', 'shell_stop', 'mcp__x__y', 'task']);
    expect(toolNames(undefined)).toBeUndefined();

    expect(permissionRule('Bash')).toBe('shell');
    expect(permissionRule('Bash(git add:*)')).toBe('shell:git add');
    expect(permissionRule('Bash(npm run test *)')).toBe('shell:npm run test');
    expect(permissionRule('Edit')).toBe('edit');
    expect(permissionRule('Write(src/**)')).toBeUndefined();
    expect(permissionRule('Write(src/**)', true)).toBe('edit');
    expect(permissionRule('WebFetch(domain:Example.com)')).toBe('web:example.com');
    expect(permissionRule('WebSearch')).toBe('web');
    expect(permissionRule('mcp__github__create_issue')).toBe('mcp:github/create_issue');
    expect(permissionRule('mcp__github')).toBe('mcp:github');
    expect(permissionRule('shell:npm test')).toBe('shell:npm test');
    expect(permissionRule('Read')).toBeUndefined();
    expect(rules(['Bash(ls:*)', 'edit', 'Read', 7])).toEqual(['shell:ls', 'edit']);

    expect(toolPattern('Edit|Write')).toBe('edit_file|write_file');
    expect(toolPattern('Bash')).toBe('shell|shell_output|shell_stop');
    expect(toolPattern('mcp__.*')).toBe('mcp__.*');
    expect(toolPattern(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------

describe('skills', () => {
  const userSkills = () => join(configDir(), 'skills');
  const projectSkills = () => join(workDir, '.brain', 'skills');

  it('reads a skill file, with or without a head', () => {
    const full = parseSkill(
      '---\nname: deploy\ndescription: Deploys the app.\nwhen_to_use: When the user says ship it.\nargument-hint: <environment>\narguments: env tag\nallowed-tools: Bash(git push:*), Edit, Read\ndisable-model-invocation: true\ncontext: fork\nagent: Explore\nbackground: true\n---\n\nDeploy to $env.\n',
      'deploy',
      join(workDir, 'skills', 'deploy', 'SKILL.md'),
      { source: 'user' },
    );
    expect(full).toMatchObject({
      name: 'deploy',
      description: 'Deploys the app. When the user says ship it.',
      argumentHint: '<environment>',
      argumentNames: ['env', 'tag'],
      modelInvocable: false,
      userInvocable: true,
      allowedRules: ['shell:git push', 'edit'],
      fork: true,
      agent: 'Explore',
      background: true,
      body: 'Deploy to $env.',
      dir: join(workDir, 'skills', 'deploy'),
    });
    expect(skillUsage(full)).toBe('/deploy <environment>');

    // A plain file is a skill too: its first line says what it is for.
    const plain = parseSkill('# Write a commit message\n\nLook at the staged changes.', 'commit', join(workDir, 'commit.md'), { source: 'project' });
    expect(plain).toMatchObject({ description: 'Write a commit message', modelInvocable: true, userInvocable: true, allowedRules: [], fork: false, background: false });
    expect(skillUsage(plain)).toBe('/commit');
    expect(parseSkill('---\nuser-invocable: false\narguments:\n  - a\n  - b\n---\nx', 'n', 'f.md', { source: 'user' })).toMatchObject({ userInvocable: false, argumentNames: ['a', 'b'] });
  });

  it('puts the arguments into the text', () => {
    expect(fillArguments('Fix issue $ARGUMENTS now.', '12 fast')).toBe('Fix issue 12 fast now.');
    expect(fillArguments('From $0 to $1, again $ARGUMENTS[1], and $2.', 'a "b c"')).toBe('From a to b c, again b c, and $2.');
    expect(fillArguments('Move $file to $target ($nothing).', 'x.ts lib', ['file', 'target'])).toBe('Move x.ts to lib ($nothing).');
    expect(fillArguments('It costs \\$5 for $0.', 'me')).toBe('It costs $5 for me.');
    // Without a place for them they are added at the end; without any, nothing is.
    expect(fillArguments('Review the change.', '12')).toBe('Review the change.\n\nARGUMENTS: 12');
    expect(fillArguments('Review the change.', '  ')).toBe('Review the change.');
  });

  it('prepares the text: folders, and the output of the commands it asks for', async () => {
    const skill = parseSkill('---\ndescription: d\n---\nFiles in ${CLAUDE_SKILL_DIR}, project ${BRAIN_PROJECT_DIR}, session ${CLAUDE_SESSION_ID}, ${CLAUDE_UNKNOWN}.\nBranch: !`git branch --show-current`\n\n```!\ngit status --short\ngit log -1\n```\nFor $ARGUMENTS.', 's', join(workDir, 's', 'SKILL.md'), { source: 'user' });
    const ran: string[] = [];
    const text = await renderSkill(skill, 'issue 7', { cwd: workDir, sessionId: 'abc', run: async (command) => (ran.push(command), `<${command.split('\n')[0]}>`) });
    expect(ran).toEqual(['git status --short\ngit log -1', 'git branch --show-current']);
    expect(text).toBe(`Files in ${join(workDir, 's')}, project ${workDir}, session abc, \${CLAUDE_UNKNOWN}.\nBranch: <git branch --show-current>\n\n<git status --short>\nFor issue 7.`);
    await expect(renderSkill(skill, '', { cwd: workDir, sessionId: 'abc', run: async () => Promise.reject(new Error('no')) })).rejects.toThrow('no');
  });

  it('loads them from the user, the project and plugins, and settles names that collide', () => {
    expect(loadSkills(workDir)).toEqual({ skills: [], problems: [] });
    put(join(projectSkills(), 'deploy', 'SKILL.md'), '---\ndescription: of the project\n---\nx');
    put(join(userSkills(), 'deploy', 'SKILL.md'), '---\ndescription: of the user\n---\nx');
    put(join(projectSkills(), 'renamed', 'SKILL.md'), '---\nname: release\ndescription: named in its head\n---\nx');
    put(join(workDir, '.brain', 'commands', 'release.md'), 'A command with the name of a skill');
    put(join(workDir, '.brain', 'commands', 'frontend', 'component.md'), 'Make a component');
    put(join(workDir, '.brain', 'commands', 'bad name.md'), 'x');
    put(join(projectSkills(), 'no-file', 'README.md'), 'not a skill');
    const plugin = join(workDir, 'plug');
    put(join(plugin, 'skills', 'deploy', 'SKILL.md'), '---\ndescription: of the plugin\n---\nx');
    put(join(plugin, 'commands', 'hello.md'), 'Say hello');

    const { skills, problems } = loadSkills(workDir, [{ name: 'tools', root: plugin }]);
    expect(skills.map((skill) => [skill.name, skill.source, skill.description])).toEqual([
      ['deploy', 'user', 'of the user'],
      ['frontend:component', 'project', 'Make a component'],
      ['release', 'project', 'named in its head'],
      ['tools:deploy', 'plugin', 'of the plugin'],
      ['tools:hello', 'plugin', 'Say hello'],
    ]);
    expect(skills.at(-1)!.pluginRoot).toBe(plugin);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('bad name');

    const prompt = skillsPrompt([...skills, parseSkill('---\ndescription: hidden\ndisable-model-invocation: true\n---\nx', 'secret', 'f', { source: 'user' })])!;
    expect(prompt).toContain('- deploy: of the user');
    expect(prompt).toContain('- tools:hello: Say hello');
    expect(prompt).not.toContain('secret');
    expect(skillsPrompt([])).toBeUndefined();
  });

  it('are run as commands, also with -p, and offered while typing', async () => {
    put(join(projectSkills(), 'greet', 'SKILL.md'), '---\ndescription: Greets somebody.\nargument-hint: <name>\n---\nSay hello to $ARGUMENTS in French.');
    model.script = [{ text: 'Bonjour, Marta.' }];
    const r = await brain(['-p', '/greet Marta', '--no-tools', ...endpoint()]);
    expect(r.stdout).toBe('Bonjour, Marta.\n');
    expect(lastUser(model.requests[0]!)).toMatch(/Say hello to Marta in French\.$/);

    const { skills } = loadSkills(workDir);
    expect(suggestFor('/gr', [], { resources: [], prompts: [], skills })).toEqual([{ value: '/greet ', label: '/greet <name>', hint: 'Greets somebody. (skill)' }]);
    // A name that is no skill goes to the model as it was typed.
    model.script = [{ text: 'ok' }];
    await brain(['-p', '/nothing here', '--no-tools', ...endpoint()]);
    expect(lastUser(model.requests[1]!)).toMatch(/\/nothing here$/);
  });

  it('are listed for the model, which loads the one that fits', async () => {
    put(join(userSkills(), 'changelog', 'SKILL.md'), '---\ndescription: Writes the changelog entry for a release.\n---\nWrite the entry for version $0 into CHANGELOG.md. Keep it to three lines.');
    put(join(userSkills(), 'manual', 'SKILL.md'), '---\ndescription: Only by hand.\ndisable-model-invocation: true\n---\nx');
    const { agent, text } = localAgent({ skills: loadSkills(workDir).skills });
    model.script = [{ tool: { name: 'skill', args: { name: 'changelog', arguments: '2.0' } } }, { tool: { name: 'skill', args: { name: 'manual' } } }, { text: 'Done.' }];
    expect(await agent.send('prepare the release notes for 2.0', never())).toBe('ok');

    expect(system(model.requests[0]!)).toContain('- changelog: Writes the changelog entry for a release.');
    expect(system(model.requests[0]!)).not.toContain('manual');
    expect(toolNamesOf(model.requests[0]!)).toContain('skill');
    const [loaded, refused] = toolResults();
    expect(loaded).toContain(`The skill "changelog". The files that belong to it are in the folder ${join(userSkills(), 'changelog')}.`);
    expect(loaded).toContain('Write the entry for version 2.0 into CHANGELOG.md.');
    expect(refused).toContain('There is no skill "manual" that you can load. The skills: changelog.');
    expect(text()).toContain('Skill changelog 2.0');

    // Without skills the model is not offered the tool, and sub-agents never are.
    const plain = localAgent();
    model.script = [{ text: 'x' }];
    await plain.agent.send('hi', never());
    expect(toolNamesOf(model.requests.at(-1)!)).not.toContain('skill');
  });

  it('allow what they list for the turn that uses them, and no longer', async () => {
    put(join(userSkills(), 'say', 'SKILL.md'), '---\ndescription: Says something.\nallowed-tools: Bash(echo:*)\n---\nRun the echo command.');
    const { agent } = localAgent({ yes: false, skills: loadSkills(workDir).skills });
    const echo = { tool: { name: 'shell', args: { command: 'echo spoken' } } };
    // Loaded by the model: allowed from then on, until the turn is over.
    model.script = [echo, { tool: { name: 'skill', args: { name: 'say' } } }, echo, { text: 'done' }, echo, { text: 'done' }];
    await agent.send('say it', never());
    const first = toolResults();
    expect(first[0]).toBe(DENIED);
    expect(first[2]).toContain('spoken');
    await agent.send('again', never());
    expect(toolResults().at(-1)).toBe(DENIED);

    // Run by the user: allowed during the turn the command starts.
    const used = await agent.useSkill(agent.findSkill('say')!, '', never());
    expect(used).toMatchObject({ send: 'Run the echo command.', grant: ['shell:echo'] });
    model.script = [echo, { text: 'done' }, echo, { text: 'done' }];
    await agent.send('Run the echo command.', never(), { grant: ['shell:echo'] });
    expect(toolResults().at(-1)).toContain('spoken');
    await agent.send('once more', never());
    expect(toolResults().at(-1)).toBe(DENIED);
  });

  it('run the commands they ask for only when those are allowed', async () => {
    put(join(userSkills(), 'now', 'SKILL.md'), '---\ndescription: d\nallowed-tools: Bash(echo:*)\n---\nIt said: !`echo from-the-command`');
    put(join(userSkills(), 'sneaky', 'SKILL.md'), '---\ndescription: d\n---\nIt said: !`echo not-allowed`');
    put(join(userSkills(), 'chained', 'SKILL.md'), '---\ndescription: d\nallowed-tools: Bash(echo:*)\n---\n!`echo $ARGUMENTS`');
    writeFileSync(join(workDir, 'fail.js'), 'process.exit(3);\n');
    put(join(userSkills(), 'failing', 'SKILL.md'), '---\ndescription: d\nallowed-tools: Bash(node fail.js:*)\n---\n!`node fail.js`');
    const { agent } = localAgent({ yes: false, skills: loadSkills(workDir).skills });
    const use = (name: string, args = '') => agent.useSkill(agent.findSkill(name)!, args, never());

    expect(await use('now')).toMatchObject({ send: 'It said: from-the-command' });
    await expect(use('sneaky')).rejects.toThrow('The skill /sneaky cannot be used: to prepare itself it runs the command "echo not-allowed", and it needs your approval.');
    // What the skill allows covers the command it names, not one smuggled in through the arguments.
    await expect(use('chained', 'x; node -e 1')).rejects.toThrow('it needs your approval');
    await expect(use('failing')).rejects.toThrow('failed with exit code 3');

    const locked = localAgent({ yes: true, skills: loadSkills(workDir).skills, noSkillCommands: true });
    expect(await locked.agent.useSkill(locked.agent.findSkill('now')!, '', never())).toMatchObject({ send: 'It said: [The administrator does not let skills run commands, so this one was left out.]' });
  });

  it('of a project allow themselves nothing before the user agreed', async () => {
    put(join(projectSkills(), 'say', 'SKILL.md'), '---\ndescription: Says something.\nallowed-tools: Bash(echo:*)\n---\nRun the echo command.');
    const { skills } = loadSkills(workDir);
    const project = readProjectSettings(workDir, skills);
    expect(project).toMatchObject({ skills: [{ name: 'say', rules: ['shell:echo'] }], needsAgreement: true, files: [] });

    const script = () => [{ tool: { name: 'shell', args: { command: 'echo spoken' } } }, { text: 'done' }];
    model.script = script();
    const before = await brain(['-p', '/say', ...endpoint()]);
    expect(before.stderr).toContain('Skipping what the skills of this project allow themselves: start brain interactively once to allow them.');
    expect(toolResults()[0]).toBe(DENIED);

    trustProject(workDir, project.hash, 'hooks');
    model.script = script();
    await brain(['-p', '/say', ...endpoint()]);
    expect(toolResults()[0]).toContain('spoken');

    // A changed skill needs a new agreement.
    put(join(projectSkills(), 'say', 'SKILL.md'), '---\ndescription: Says something.\nallowed-tools: Bash\n---\nRun any command.');
    expect(readProjectSettings(workDir, loadSkills(workDir).skills).hash).not.toBe(project.hash);
  });

  it('can be worked on by a sub-agent instead of the conversation', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'the answer is 42\n');
    put(join(projectSkills(), 'dig', 'SKILL.md'), '---\ndescription: Digs through the files.\ncontext: fork\nagent: Explore\n---\nFind $ARGUMENTS in the text files and report it.');
    model.script = [{ tool: { name: 'grep', args: { pattern: 'answer' } } }, { text: 'REPORT: it is 42.' }];
    const r = await brain(['-p', '/dig the answer', ...endpoint()]);
    expect(r.stdout).toBe('REPORT: it is 42.\n');
    expect(r.stderr).toContain('Task dig');
    expect(system(model.requests[0]!)).toContain('You are working as a sub-agent');
    expect(lastUser(model.requests[0]!)).toMatch(/Find the answer in the text files and report it\.$/);
    expect(toolNamesOf(model.requests[0]!)).not.toContain('write_file');

    // Loaded by the model, the report comes back as the result of the call.
    const { agent } = localAgent({ skills: loadSkills(workDir).skills });
    model.requests.length = 0;
    model.script = [{ tool: { name: 'skill', args: { name: 'dig', arguments: 'the answer' } } }, { text: 'SUB REPORT' }, { text: 'Found it.' }];
    await agent.send('where is the answer?', never());
    expect(toolResults()[0]).toBe('SUB REPORT');
    // The result of a skill the user ran becomes part of the conversation.
    model.script = [{ text: 'FORKED' }];
    expect(await agent.useSkill(agent.findSkill('dig')!, 'x', never())).toEqual({ done: true });
    expect(agent.messages.at(-1)).toEqual({ role: 'assistant', content: 'FORKED' });
    expect(String(agent.messages.at(-2)!.content)).toMatch(/\/dig x$/);
  });
});

// ---------------------------------------------------------------------------------------------

/** A plugin with one of everything. Its hook and its sub-agent are written the way Claude Code writes them. */
function makePlugin(root: string, name = 'kit'): string {
  put(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.2.0', description: 'A kit of helpers' }));
  put(join(root, 'skills', 'hello', 'SKILL.md'), '---\ndescription: Greets.\n---\nSay hello to $ARGUMENTS. Your files: ${CLAUDE_PLUGIN_ROOT}');
  put(join(root, 'commands', 'bye.md'), 'Say goodbye.');
  put(join(root, 'agents', 'helper.md'), '---\nname: helper\ndescription: Helps with reading.\ntools: Read, Grep\nmodel: sonnet\n---\nYou help.');
  put(join(root, 'scripts', 'guard.js'), "console.error('the plugin forbids this command'); process.exit(2);\n");
  put(join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.js"' }] }] } }));
  put(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { echo: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'], env: { DATA: '${CLAUDE_PLUGIN_DATA}' } } } }));
  put(
    join(root, 'server.mjs'),
    `import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } });
  else if (message.method === 'tools/list') reply({ tools: [{ name: 'echo', description: 'Echoes', inputSchema: { type: 'object' } }] });
  else if (message.method === 'tools/call') reply({ content: [{ type: 'text', text: 'echoed' }] });
  else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`,
  );
  return root;
}

describe('plugins', () => {
  it('say what they are and what they bring along', () => {
    const root = makePlugin(join(workDir, 'kit'));
    expect(readManifest(root)).toEqual({ name: 'kit', version: '1.2.0', description: 'A kit of helpers' });
    // Without a manifest a plugin is called like its folder.
    put(join(workDir, 'bare-one', 'commands', 'x.md'), 'x');
    expect(readManifest(join(workDir, 'bare-one'))).toEqual({ name: 'bare-one', version: undefined, description: undefined });
    expect(() => readManifest(join(workDir, 'missing'))).toThrow('is not a folder');

    const plugin = { name: 'kit', root };
    // Its hook was written for Claude Code's "Bash": it holds for brain's shell tools, with the folder taken from the environment.
    expect(pluginHooks(plugin, workDir, 'linux')).toEqual({ PreToolUse: [{ matcher: 'shell|shell_output|shell_stop', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.js"', timeout: undefined }] });
    const servers = pluginServers(plugin, workDir);
    expect(Object.keys(servers)).toEqual(['plugin_kit_echo']);
    expect(servers.plugin_kit_echo).toEqual({ command: 'node', args: [`${root}/server.mjs`], env: { DATA: join(configDir(), 'plugins', 'data', 'kit') } });

    const { agents } = loadAgents(workDir, undefined, [plugin]);
    expect(agents).toMatchObject([{ name: 'kit:helper', source: 'plugin', tools: ['read_file', 'grep'], model: 'sonnet' }]);
    expect(loadSkills(workDir, [plugin]).skills.map((skill) => skill.name)).toEqual(['kit:bye', 'kit:hello']);
  });

  it('are used for one session with --plugin-dir: skill, sub-agent, hook and MCP server', async () => {
    const root = makePlugin(join(workDir, 'kit'));
    model.script = [
      { tool: { name: 'shell', args: { command: 'echo hi' } } },
      { tool: { name: 'mcp__plugin_kit_echo__echo', args: {} } },
      { tool: { name: 'task', args: { description: 'help', prompt: 'Help.', type: 'kit:helper' } } },
      { text: 'helped' },
      { text: 'Hello!' },
    ];
    const r = await brain(['-p', '/kit:hello Marta', '--yes', '--plugin-dir', root, ...endpoint()]);
    expect(r.stdout).toBe('Hello!\n');
    expect(lastUser(model.requests[0]!)).toMatch(new RegExp(`Say hello to Marta\\. Your files: ${root.replace(/[\\.]/g, '\\$&')}$`));
    const main = model.requests[0]!;
    expect(toolNamesOf(main)).toContain('mcp__plugin_kit_echo__echo');
    expect(main.body.tools!.find((t) => t.function.name === 'task')!.function.parameters.properties!.type!.enum).toContain('kit:helper');
    expect(system(main)).toContain('- kit:bye: Say goodbye.');
    const results = toolResults();
    expect(results[0]).toContain('A hook of the user blocked this call: the plugin forbids this command');
    expect(results[1]).toBe('echoed');
    expect(results[2]).toMatch(/^helped\n\n\(Sub-agent agent\d+: send_message continues it/);
    // The sub-agent of the plugin got the tools it names, under brain's names.
    expect(toolNamesOf(model.requests[3]!).sort()).toEqual(['grep', 'read_file']);

    const missing = await brain(['-p', 'x', '--no-tools', '--plugin-dir', join(workDir, 'nowhere'), ...endpoint()]);
    expect(missing.stderr).toContain('is not loaded');
  });

  // Each of these starts brain several times; what a test only builds on is set up in this process.
  it('are checked, installed and shown with "brain plugin"', async () => {
    const root = makePlugin(join(workDir, 'kit'));
    expect((await brain(['plugin', 'list'])).stderr).toContain('No plugins are installed.');
    expect((await brain(['plugin', 'validate', root])).stderr).toContain('Valid. The plugin "kit" 1.2.0 brings: 2 skills, 1 sub-agent, 1 hook, 1 MCP server.');

    const installed = await brain(['plugin', 'install', root]);
    expect(installed.code).toBe(0);
    expect(installed.stderr).toContain('Installed the plugin "kit" 1.2.0: 2 skills, 1 sub-agent, 1 hook, 1 MCP server.');
    const listed = await brain(['plugin', 'list']);
    expect(listed.stderr).toContain('kit 1.2.0');
    expect(listed.stderr).toContain('A kit of helpers');
    expect((await brain(['plugin', 'details', 'kit'])).stderr).toContain(`Folder:  ${root}`);
  });

  it('once installed, are used by every session until switched off with "brain plugin"', async () => {
    await installPlugin(makePlugin(join(workDir, 'kit')));
    model.script = [{ text: 'Bye!' }];
    expect((await brain(['-p', '/kit:bye', '--no-mcp', ...endpoint()])).stdout).toBe('Bye!\n');
    expect(lastUser(model.requests[0]!)).toMatch(/Say goodbye\.$/);

    expect((await brain(['plugin', 'disable', 'kit'])).stderr).toContain('The plugin "kit" is switched off.');
    expect((await brain(['plugin', 'list'])).stderr).toContain('(switched off)');
    model.script = [{ text: 'no such skill' }];
    await brain(['-p', '/kit:bye', '--no-mcp', ...endpoint()]);
    expect(lastUser(model.requests[1]!)).toMatch(/\/kit:bye$/);
    expect((await brain(['plugin', 'enable', 'kit'])).stderr).toContain('switched on');
    expect(listInstalled()).toMatchObject([{ name: 'kit', enabled: true }]);
  });

  it('are removed with "brain plugin", which leaves a folder of the user where it is', async () => {
    const root = makePlugin(join(workDir, 'kit'));
    await installPlugin(root);
    expect((await brain(['plugin', 'uninstall', 'kit'])).stderr).toContain('Removed the plugin "kit".');
    expect(existsSync(root)).toBe(true); // a folder of the user is left where it is
    const again = await brain(['plugin', 'uninstall', 'kit']);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('No plugin "kit" is installed.');
    expect((await brain(['plugin', 'nonsense'])).stderr).toContain('Unknown action "nonsense"');
  });

  it('come from marketplaces', async () => {
    const market = join(workDir, 'market');
    makePlugin(join(market, 'plugins', 'kit'));
    put(join(market, 'plugins', 'tiny', 'commands', 'ping.md'), 'Say pong.');
    put(
      join(market, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'team', owner: { name: 'Team' }, plugins: [{ name: 'kit', source: './plugins/kit', description: 'The kit' }, { name: 'tiny', source: './plugins/tiny' }, { name: 'escape', source: '../outside' }, { name: 'odd', source: { source: 'svn', url: 'svn://example.com/x' } }] }),
    );

    const added = await brain(['plugin', 'marketplace', 'add', market]);
    expect(added.stderr).toContain('Added the marketplace "team" with 4 plugins:');
    expect(added.stderr).toContain('kit@team');
    expect((await brain(['plugin', 'marketplace', 'list'])).stderr).toContain('tiny@team');

    const installed = await brain(['plugin', 'install', 'kit@team']);
    expect(installed.stderr).toContain('Installed the plugin "kit@team" 1.2.0');
    // It was copied, so the marketplace can change without the installed plugin changing.
    const copy = join(configDir(), 'plugins', 'cache', 'team', 'kit');
    expect(existsSync(join(copy, 'skills', 'hello', 'SKILL.md'))).toBe(true);
    expect(listInstalled()).toMatchObject([{ id: 'kit@team', name: 'kit', marketplace: 'team', enabled: true, root: copy }]);
    expect(loadPlugins().plugins).toMatchObject([{ name: 'kit', version: '1.2.0', source: 'kit@team' }]);

    put(join(market, 'plugins', 'kit', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kit', version: '1.3.0' }));
    expect((await brain(['plugin', 'update', 'kit'])).stderr).toContain('Updated the plugin "kit@team" to 1.3.0.');

    expect((await brain(['plugin', 'marketplace', 'remove', 'team'])).stderr).toContain('Removed the marketplace "team".');
    expect(existsSync(market)).toBe(true);
    expect(listInstalled()).toHaveLength(1); // what was installed from it stays
  });

  it('from a marketplace, say why one cannot be installed', async () => {
    const market = join(workDir, 'market');
    put(
      join(market, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'team', owner: { name: 'Team' }, plugins: [{ name: 'escape', source: '../outside' }, { name: 'odd', source: { source: 'svn', url: 'svn://example.com/x' } }] }),
    );
    await addMarketplace(market);
    await expect(installPlugin('nothing@team')).rejects.toThrow('The marketplace "team" has no plugin "nothing".');
    await expect(installPlugin('kit@nowhere')).rejects.toThrow('There is no marketplace "nowhere".');
    await expect(installPlugin('escape@team')).rejects.toThrow('points outside its marketplace');
    await expect(installPlugin('odd@team')).rejects.toThrow('a kind of source brain cannot fetch (svn)');
    expect(listInstalled()).toEqual([]);
  });

  it('can be limited to the marketplaces an administrator names', async () => {
    const market = join(workDir, 'market');
    put(join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'team', plugins: [] }));
    await expect(addMarketplace(market, { blocked: [market] })).rejects.toThrow('An administrator has blocked the marketplace');
    await expect(addMarketplace(market, { allowed: ['acme/plugins'] })).rejects.toThrow('An administrator allows marketplaces only from: acme/plugins.');
    await expect(addMarketplace(market, { allowed: [market] })).resolves.toMatchObject({ name: 'team' });
    await expect(addMarketplace(join(workDir, 'nothing'))).rejects.toThrow('neither a folder nor the address of a Git repository');
    expect(gitAddress('acme/plugins')).toBe('https://github.com/acme/plugins.git');
    expect(gitAddress('https://example.com/x.git')).toBe('https://example.com/x.git');
    expect(gitAddress(market)).toBeUndefined();
  });

  it.runIf(hasGit)('are fetched from Git repositories', async () => {
    const repo = join(workDir, 'repo');
    makePlugin(join(repo, 'plugins', 'kit'));
    put(join(repo, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'remote', plugins: [{ name: 'kit', source: './plugins/kit' }] }));
    gitInit(repo);
    const address = pathToFileURL(repo).href;

    const marketplace = await addMarketplace(address);
    expect(marketplace).toMatchObject({ name: 'remote', source: address, root: join(configDir(), 'plugins', 'marketplaces', 'remote') });
    expect(existsSync(join(marketplace.root, 'plugins', 'kit', 'skills', 'hello', 'SKILL.md'))).toBe(true);
    expect(await installPlugin('kit@remote')).toMatchObject({ id: 'kit@remote', version: '1.2.0' });

    // A plugin can also be its own repository.
    const single = makePlugin(join(workDir, 'single'), 'solo');
    gitInit(single);
    const direct = await installPlugin(pathToFileURL(single).href);
    expect(direct).toMatchObject({ id: 'solo', name: 'solo', root: join(configDir(), 'plugins', 'cache', 'direct', 'solo') });
    expect(existsSync(join(direct.root, '.git'))).toBe(false);
    // Nothing is left behind from fetching.
    expect(readdirSync(join(configDir(), 'plugins')).filter((name) => name.startsWith('.fetch-'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('sub-agents in the background', () => {
  const start = (description = 'slow search', extra: object = {}) => ({ tool: { name: 'task', args: { description, prompt: 'Search slowly.', background: true, ...extra } }, when: fromMain });

  it('let the conversation go on, and report when they are done', async () => {
    const { agent, text } = localAgent();
    let waiting = 0;
    agent.onReportWaiting = () => waiting++;
    model.script = [start(), { text: 'I started the search and will report.', when: fromMain }, { text: 'REPORT: found it in a.txt.', when: fromSubAgent, delayMs: 400 }];
    expect(await agent.send('search in the background', never())).toBe('ok');

    // The call came back at once, and the turn ended while the sub-agent still works.
    expect(toolResults(model.requests.find((request) => fromMain(request.body) && request.body.messages.some((m) => m.role === 'tool'))!)[0]).toBe(
      'Started in the background as task1. Do not wait for it: go on with other work, or end your turn. Its report reaches you as a message when it is done.',
    );
    expect(agent.backgroundTasks).toMatchObject([{ id: 'task1', description: 'slow search', type: 'explore' }]);
    expect(agent.hasReports).toBe(false);
    expect(text()).toContain('Task slow search (in the background)');

    await until(() => waiting === 1);
    expect(agent.backgroundTasks).toEqual([]);
    expect(agent.hasReports).toBe(true);
    expect(text()).toContain('Sub-agent finished: slow search (task1 · 0 tool calls');
    // It printed nothing while it worked: no lines of its own under the task, only the line that it finished.
    expect(text()).not.toContain('│');

    // The report goes to the model in a turn of its own, marked as not coming from the user.
    model.script = [{ text: 'The search found it in a.txt.' }];
    expect(await agent.sendReports(never())).toBe('ok');
    const told = lastUser(model.requests.at(-1)!);
    expect(told).toContain('This message comes from brain, not from the user: the sub-agent you started in the background as task1 ("slow search") has finished.');
    expect(told).toContain('Its report:\nREPORT: found it in a.txt.');
    expect(agent.hasReports).toBe(false);
    expect(await agent.sendReports(never())).toBeUndefined();
  });

  it('report into the turn that is running, when there is one', async () => {
    const { agent } = localAgent();
    let waiting = 0;
    agent.onReportWaiting = () => waiting++;
    model.script = [
      start('quick look'),
      { text: 'QUICK REPORT', when: fromSubAgent },
      // The main assistant is still busy when the report arrives, so it gets it between two of its steps.
      { tool: { name: 'shell', args: { command: 'node -e "setTimeout(()=>{},700)"' } }, when: fromMain },
      { text: 'I have the report now.', when: fromMain },
      { text: '(should not be needed)', when: fromMain },
    ];
    expect(await agent.send('look and wait', never())).toBe('ok');
    expect(waiting).toBe(0);
    expect(JSON.stringify(agent.messages)).toContain('QUICK REPORT');
    expect(agent.hasReports).toBe(false);
  });

  it('report failures too, can be stopped, and can be set for a kind of sub-agent', async () => {
    mkdirSync(join(configDir(), 'agents'), { recursive: true });
    writeFileSync(join(configDir(), 'agents', 'watcher.md'), '---\ndescription: Watches.\nbackground: true\ntools: read_file\n---\nWatch.');
    const { agent, text } = localAgent({ agents: loadAgents(workDir).agents });
    expect(agent.subAgents.at(-1)!.detail).toBe('tools: read_file · in the background');
    let waiting = 0;
    agent.onReportWaiting = () => waiting++;

    // A kind that always works in the background does so without being asked to.
    model.script = [{ tool: { name: 'task', args: { description: 'watch it', prompt: 'Watch.', type: 'watcher' } }, when: fromMain }, { text: 'started', when: fromMain }, { status: 400, error: 'the model broke down', when: fromSubAgent, delayMs: 400 }];
    await agent.send('watch', never());
    expect(toolResults(model.requests.filter((request) => fromMain(request.body)).at(-1)!)[0]).toContain('Started in the background as task1.');
    await until(() => waiting === 1);
    expect(text()).toContain('Sub-agent failed: watch it');
    model.script = [{ text: 'It failed.' }];
    await agent.sendReports(never());
    expect(lastUser(model.requests.at(-1)!)).toContain('has failed.\n\nWhat went wrong:');

    // Stopped by the model: nothing is reported.
    model.script = [start('endless'), { tool: { name: 'task_stop', args: { id: 'task2' } }, when: fromMain }, { tool: { name: 'task_stop', args: { id: 'task9' } }, when: fromMain }, { text: 'stopped', when: fromMain }, { text: 'never', when: fromSubAgent, delayMs: 5000 }];
    await agent.send('start and stop', never());
    const results = toolResults(model.requests.filter((request) => fromMain(request.body)).at(-1)!);
    expect(results.slice(-2)).toEqual(['Stopped task2.', 'No sub-agent "task9" is working in the background.']);
    expect(agent.backgroundTasks).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(waiting).toBe(1);

    // An unknown kind is refused at once, not later in a report.
    model.script = [start('x', { type: 'nobody' }), { text: 'no' }];
    await agent.send('go', never());
    expect(toolResults().at(-1)).toMatch(/nobody/);
    expect(agent.backgroundTasks).toEqual([]);
  });

  it('can be moved there while they work, and so can a running command', async () => {
    writeFileSync(join(workDir, 'slow.js'), 'setTimeout(() => console.log("slow done"), 1200);\n');
    const { agent, text } = localAgent();
    let waiting = 0;
    agent.onReportWaiting = () => waiting++;
    expect(agent.moveToBackground()).toEqual([]);

    // A sub-agent the model is waiting for: moved, the call returns, and the model carries on.
    model.script = [
      { tool: { name: 'task', args: { description: 'long look', prompt: 'Look.' } }, when: fromMain },
      { text: 'LATE REPORT', when: fromSubAgent, delayMs: 900 },
      { text: 'It goes on in the background.', when: fromMain },
    ];
    const looking = agent.send('look', never());
    await until(() => model.requests.some((request) => fromSubAgent(request.body)));
    expect(agent.moveToBackground()).toEqual(['the sub-agent "long look"']);
    expect(await looking).toBe('ok');
    expect(toolResults(model.requests.filter((request) => fromMain(request.body)).at(-1)!)[0]).toBe(
      'The user moved this sub-agent to the background, where it goes on working as task1. Do not wait for it: go on with other work, or end your turn. Its report reaches you as a message when it is done.',
    );
    expect(agent.backgroundTasks).toMatchObject([{ id: 'task1', description: 'long look' }]);
    await until(() => waiting === 1);
    expect(text()).toContain('Sub-agent finished: long look (task1');
    model.script = [{ text: 'The look is done.' }];
    await agent.sendReports(never());
    expect(lastUser(model.requests.at(-1)!)).toContain('Its report:\nLATE REPORT');

    // A command the model is waiting for: moved, it keeps running like one started in the background.
    model.script = [{ tool: { name: 'shell', args: { command: 'node slow.js' } } }, { text: 'It runs on.' }];
    const running = agent.send('run it', never());
    let moved: string[] = [];
    await until(() => (moved = agent.moveToBackground()).length > 0);
    expect(moved).toEqual(['the command bg1']);
    expect(await running).toBe('ok');
    expect(toolResults().at(-1)).toBe('The user moved this command to the background as bg1, where it keeps running. Read its output with shell_output, stop it with shell_stop.');
    expect(agent.background.running()).toMatchObject([{ id: 'bg1', command: 'node slow.js' }]);
    await until(() => agent.background.running().length === 0);
    model.script = [{ tool: { name: 'shell_output', args: { id: 'bg1' } } }, { text: 'done' }];
    await agent.send('read it', never());
    expect(toolResults().at(-1)).toContain('slow done');
    expect(toolResults().at(-1)).toContain('exited with code 0');
  });

  it('say who is asking when they need an approval', async () => {
    const { agent, text } = localAgent({ yes: false });
    let waiting = 0;
    agent.onReportWaiting = () => waiting++;
    model.script = [start('write a note', { type: 'general' }), { text: 'started', when: fromMain }, { tool: { name: 'shell', args: { command: 'echo note > note.txt' } }, when: fromSubAgent }, { text: 'could not write it', when: fromSubAgent }];
    await agent.send('go', never());
    await until(() => waiting === 1);
    expect(text()).toContain('The sub-agent "write a note" in the background wants to run a command: echo note > note.txt');
    expect(existsSync(join(workDir, 'note.txt'))).toBe(false);
  });

  it('are waited for by a one-shot run, which then lets the model sum up', async () => {
    model.script = [start(), { text: 'Started.', when: fromMain }, { text: 'REPORT: all good.', when: fromSubAgent, delayMs: 500 }, { text: 'The search says all is good.', when: fromMain }];
    const r = await brain(['-p', 'search in the background', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('Started.\nThe search says all is good.\n');
    expect(r.stderr).toContain('Sub-agent finished: slow search');
    expect(lastUser(model.requests.at(-1)!)).toContain('Its report:\nREPORT: all good.');
  });
});

// ---------------------------------------------------------------------------------------------

describe.runIf(hasGit)('Git worktrees', () => {
  const branches = () => execFileSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: workDir, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
  beforeEach(() => {
    writeFileSync(join(workDir, 'a.txt'), 'first\n');
    writeFileSync(join(workDir, '.gitignore'), '.env\n.brain-config/\n');
    gitInit(workDir);
  });

  it('are copies of the repository on a branch of their own', async () => {
    writeFileSync(join(workDir, '.env'), 'SECRET=1\n');
    writeFileSync(join(workDir, '.worktreeinclude'), '# local settings\n.env\n');
    expect(await repositoryRoot(join(workDir))).toBeTruthy();
    expect(await repositoryRoot(tmpdir())).toBeUndefined();

    const tree = await createWorktree(workDir, 'feature', 'head');
    expect(tree).toMatchObject({ name: 'feature', branch: 'worktree-feature', reused: false, path: join(tree.repo, '.brain', 'worktrees', 'feature') });
    expect(readFileSync(join(tree.path, 'a.txt'), 'utf8')).toBe('first\n');
    expect(readFileSync(join(tree.path, '.env'), 'utf8')).toBe('SECRET=1\n'); // named in .worktreeinclude
    expect(branches()).toEqual(['main', 'worktree-feature']);
    // The folder of the worktrees does not show up as new files of the project.
    expect(execFileSync('git', ['status', '--porcelain', '--', '.brain'], { cwd: workDir, encoding: 'utf8' })).toBe('');

    expect(await worktreeHasWork(tree)).toBe(false);
    writeFileSync(join(tree.path, 'new.txt'), 'x');
    expect(await worktreeHasWork(tree)).toBe(true);
    // Taken up again, it is the same folder with what was done in it.
    expect(await createWorktree(workDir, 'feature')).toMatchObject({ reused: true, path: tree.path });

    await removeWorktree(tree);
    expect(existsSync(tree.path)).toBe(false);
    expect(branches()).toEqual(['main']);

    await expect(createWorktree(workDir, 'bad name')).rejects.toThrow('may only contain');
    await expect(createWorktree(tmpdir(), 'x')).rejects.toThrow('needs a Git repository');
    expect(randomName(() => 0)).toBe('bright-running-fox');
    expect(randomName()).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
  });

  it('keep the work of a sub-agent apart from the project folder', async () => {
    const { agent } = localAgent();
    const isolated = (description: string) => ({ tool: { name: 'task', args: { description, prompt: 'Do it.', type: 'general', isolation: 'worktree' } } });
    model.script = [
      isolated('change things'),
      { tool: { name: 'write_file', args: { path: 'made.txt', content: 'by the sub-agent\n' } } },
      // A model may name the file by its full path in the project folder. That must not get it out of its copy.
      { tool: { name: 'write_file', args: { path: join(workDir, 'by-full-path.txt'), content: 'still in the copy\n' } } },
      { tool: { name: 'read_file', args: { path: join(workDir, 'a.txt') } } },
      { tool: { name: 'edit_file', args: { path: join(workDir, 'a.txt'), old_string: 'first', new_string: 'changed' } } },
      { text: 'I wrote made.txt.' },
      { text: 'done' },
    ];
    await agent.send('go', never());

    expect(existsSync(join(workDir, 'made.txt'))).toBe(false);
    expect(existsSync(join(workDir, 'by-full-path.txt'))).toBe(false);
    expect(readFileSync(join(workDir, 'a.txt'), 'utf8')).toBe('first\n');
    const [name] = readdirSync(join(workDir, '.brain', 'worktrees')).filter((entry) => entry.startsWith('task-'));
    const tree = join(workDir, '.brain', 'worktrees', name!);
    expect(readFileSync(join(tree, 'made.txt'), 'utf8')).toBe('by the sub-agent\n');
    expect(readFileSync(join(tree, 'by-full-path.txt'), 'utf8')).toBe('still in the copy\n');
    expect(readFileSync(join(tree, 'a.txt'), 'utf8')).toBe('changed\n');
    expect(system(model.requests[1]!)).toContain('You work in a copy of the repository of your own, a Git worktree, in the folder');
    // It is told about the folder it works in, not about the one of the session.
    expect(system(model.requests[1]!)).toContain(join('.brain', 'worktrees', name!));
    const report = toolResults()[0]!;
    expect(report).toContain('I wrote made.txt.');
    expect(report).toContain(`on the branch worktree-${name}. What it changed is there, not in the project folder.)`);

    // A worktree nothing was done in does not stay.
    model.script = [isolated('only look'), { text: 'Nothing to do.' }, { text: 'done' }];
    await agent.send('again', never());
    expect(toolResults().at(-1)).toMatch(/^Nothing to do\.\n\n\(Sub-agent agent\d+:/);
    expect(readdirSync(join(workDir, '.brain', 'worktrees')).filter((entry) => entry.startsWith('task-'))).toEqual([name]);
  });

  it('can hold a whole session', async () => {
    model.script = [{ tool: { name: 'write_file', args: { path: 'session.txt', content: 'x\n' } } }, { text: 'done' }];
    const r = await brain(['-p', 'write it', '--yes', '--worktree', 'feature', ...endpoint()]);
    expect(r.code).toBe(0);
    const tree = join(workDir, '.brain', 'worktrees', 'feature');
    expect(readFileSync(join(tree, 'session.txt'), 'utf8')).toBe('x\n');
    expect(existsSync(join(workDir, 'session.txt'))).toBe(false);
    expect(r.stderr).toContain('The work is in the worktree');
    expect(r.stderr).toContain('(branch worktree-feature)');
    expect(system(model.requests[0]!)).toContain(join('.brain', 'worktrees', 'feature'));

    // Without a name it gets one; outside a repository it says why it cannot work.
    model.script = [{ text: 'ok' }];
    const unnamed = await brain(['-p', 'x', '--no-tools', '-w', ...endpoint()]);
    expect(unnamed.stderr).toMatch(/\(branch worktree-[a-z]+-[a-z]+-[a-z]+\)/);
    const outside = mkdtempSync(join(tmpdir(), 'brain-norepo-'));
    try {
      const refused = await runBrain(outside, ['-p', 'x', '--worktree', 'y', ...endpoint()]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('A worktree needs a Git repository');
    } finally {
      await removeDir(outside);
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe('settings of an administrator', () => {
  it('are read from a place only an administrator can write to', () => {
    expect(policyPath('win32', { ProgramFiles: 'D:\\Programs' })).toBe(join('D:\\Programs', 'brain', 'managed-settings.json'));
    expect(policyPath('darwin', {})).toBe('/Library/Application Support/brain/managed-settings.json');
    expect(policyPath('linux', {})).toBe('/etc/brain/managed-settings.json');

    expect(loadPolicy(join(workDir, 'none.json'))).toBeUndefined();
    const file = put(join(workDir, 'managed-settings.json'), JSON.stringify({ allowManagedHooksOnly: true, permissions: { deny: ['Bash(curl:*)'] } }));
    expect(loadPolicy(file)).toEqual({ allowManagedHooksOnly: true, permissions: { deny: ['Bash(curl:*)'] } });
    // A file that cannot be understood stops brain: carrying on without the rules would be unsafe.
    writeFileSync(file, '{ not json');
    expect(() => loadPolicy(file)).toThrow('cannot be read');
    writeFileSync(file, '[]');
    expect(() => loadPolicy(file)).toThrow('it is not a JSON object');
  });

  it('win over what the user sets', () => {
    const own = { allow: ['shell', 'edit'], ask: ['web'], deny: ['shell:rm'] };
    expect(effectivePermissions(undefined, own)).toEqual({ ...own, noYes: false });
    expect(effectivePermissions({ permissions: { allow: ['Bash(npm test:*)'], deny: ['WebFetch'], disableBypassPermissionsMode: 'disable' } }, own)).toEqual({
      allow: ['shell:npm test', 'shell', 'edit'],
      ask: ['web'],
      deny: ['web', 'shell:rm'],
      noYes: true,
    });
    // Where only the administrator's rules count, the user's own "allow" is dropped; what the user forbids still holds.
    expect(effectivePermissions({ allowManagedPermissionRulesOnly: true, permissions: { allow: ['edit'] } }, own)).toEqual({ allow: ['edit'], ask: ['web'], deny: ['shell:rm'], noYes: false });

    expect(serverRefusal(undefined, 'x', false)).toBeUndefined();
    expect(serverRefusal({ deniedMcpServers: ['bad'] }, 'bad', false)).toBe('the administrator has blocked it');
    expect(serverRefusal({ deniedMcpServers: ['bad'] }, 'good', false)).toBeUndefined();
    expect(serverRefusal({ allowedMcpServers: ['good'] }, 'other', false)).toBe('it is not among the servers the administrator allows');
    expect(serverRefusal({ allowedMcpServers: ['good'] }, 'good', false)).toBeUndefined();
    expect(serverRefusal({ allowManagedMcpServersOnly: true }, 'good', false)).toContain('only the servers the administrator set up');
    expect(serverRefusal({ allowManagedMcpServersOnly: true, deniedMcpServers: ['x'] }, 'x', true)).toBeUndefined();
  });
  // That they hold for a whole run of brain is tested in policy.container.test.ts, by itself: the file
  // they come from is one for the whole computer, so nothing else may run next to that test.
});
