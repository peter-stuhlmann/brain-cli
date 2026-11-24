import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentKind, asPermissionMode, loadAgents, parseAgentFile, parseAgentsFlag, parseFrontmatter as parseFromAgents, projectAgentsDir, userAgentsDir } from '../src/agents.js';
import type { ResolvedProfile } from '../src/config.js';
import { parseFrontmatter } from '../src/frontmatter.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-agents-');

const head = (lines: string[], body = 'Do the work.') => `---\n${lines.join('\n')}\n---\n${body}`;

describe('agentKind', () => {
  it('understands the names Claude Code uses and leaves others alone', () => {
    expect(agentKind(undefined)).toBe('explore');
    expect(agentKind('')).toBe('explore');
    expect(agentKind('General-Purpose')).toBe('general');
    expect(agentKind('general')).toBe('general');
    expect(agentKind('PLAN')).toBe('plan');
    expect(agentKind('Explore')).toBe('explore');
    expect(agentKind('reviewer')).toBe('reviewer');
  });
});

describe('asPermissionMode', () => {
  it('reads the modes, with "manual" for the default', () => {
    expect(asPermissionMode('manual')).toBe('default');
    expect(asPermissionMode('acceptEdits')).toBe('acceptEdits');
    expect(asPermissionMode('yolo')).toBeUndefined();
    expect(asPermissionMode(3)).toBeUndefined();
  });
});

describe('parseFrontmatter', () => {
  it('is offered by agents.ts as well', () => {
    expect(parseFromAgents).toBe(parseFrontmatter);
  });

  it('is undefined for a text without a head', () => {
    expect(parseFrontmatter('Just text.')).toBeUndefined();
    expect(parseFrontmatter('---\nname: x\nno end')).toBeUndefined();
  });

  it('reads a YAML head: texts, numbers and true/false as text, empty fields as empty lists, lists of such', () => {
    const text = '\uFEFF---\r\nname:  reviewer \r\nturns: 3\r\nbackground: true\r\nempty:\r\ntools: [Read, 2]\r\nhooks:\r\n  Stop: []\r\nmixed: [a, {b: 1}]\r\n---\r\n\r\n Body text. \r\n';
    const parsed = parseFrontmatter(text);
    expect(parsed?.fields).toEqual({ name: 'reviewer', turns: '3', background: 'true', empty: [], tools: ['Read', '2'] });
    expect(parsed?.raw).toMatchObject({ hooks: { Stop: [] }, mixed: ['a', { b: 1 }] });
    expect(parsed?.lines).toMatchObject({ name: 'reviewer', turns: '3', tools: '[Read, 2]' });
    expect(parsed?.body).toBe('Body text.');
  });

  it('takes a head that ends the file', () => {
    expect(parseFrontmatter('---\nname: x\n---')).toEqual({ fields: { name: 'x' }, raw: { name: 'x' }, lines: { name: 'x' }, body: '' });
  });

  it('reads a head that is no valid YAML line by line', () => {
    const parsed = parseFrontmatter(
      head([
        '# a comment',
        '',
        'description: Use it: when needed',
        "tools: [Read, 'Grep', ]",
        'skills:',
        '  - "one"',
        '  - two',
        'model: "gpt-x"',
        'not a pair',
        '  - stray item',
      ]),
    );
    expect(parsed?.fields).toEqual({ description: 'Use it: when needed', tools: ['Read', 'Grep'], skills: ['one', 'two'], model: 'gpt-x' });
    expect(parsed?.raw).toEqual(parsed?.fields);
    expect(parsed?.lines).toEqual({ description: 'Use it: when needed', tools: "[Read, 'Grep', ]", skills: '', model: '"gpt-x"' });
  });

  it('reads a head that YAML takes for something other than an object line by line', () => {
    expect(parseFrontmatter(head(['just words']))?.fields).toEqual({});
    expect(parseFrontmatter(head(['- a', '- b']))?.fields).toEqual({});
  });
});

describe('parseAgentFile', () => {
  it('says why a file cannot be used', () => {
    expect(parseAgentFile('no head', 'a.md')).toBe('it has no head between two lines of "---"');
    expect(parseAgentFile(head(['name: bad name', 'description: d']), 'a.md')).toBe('the name "bad name" may only contain letters, digits, "-" and "_"');
    expect(parseAgentFile(head(['name: plan', 'description: d']), 'a.md')).toBe('the name "plan" is taken by a built-in sub-agent');
    expect(parseAgentFile(head(['name: ok']), 'a.md')).toBe('it has no "description", which tells the model when to use it');
    expect(parseAgentFile(head(['description: d'], '  '), 'a.md')).toBe('it has no instructions below the head');
  });

  it('takes the name from the file when the head gives none', () => {
    expect(parseAgentFile(head(['description: Reviews.']), join('x', 'Reviewer.MD'))).toMatchObject({ name: 'Reviewer', description: 'Reviews.', prompt: 'Do the work.' });
  });

  it('reads every field', () => {
    const skills = Array.from({ length: 40 }, (_, i) => `s${i}`).join(', ');
    const parsed = parseAgentFile(
      [
        '---',
        'name: worker',
        'description: Works.',
        'tools: Read, Bash(git status), my_tool',
        'disallowedTools: [Write]',
        'model: gpt-x',
        'profile: cloud',
        'maxTurns: 7',
        'background: true',
        'isolation: worktree',
        'permissionMode: acceptEdits',
        `skills: ${skills}`,
        'mcpServers:',
        '  - github',
        '  - local: { command: srv }',
        '  - 5',
        'hooks:',
        '  Stop:',
        '    - command: echo stop',
        '  SubagentStop:',
        '    - command: echo sub',
        'memory: project',
        'color: blue',
        'effort: High',
        'initialPrompt: Start now.',
        'omitClaudeMd: true',
        '---',
        'Instructions.',
      ].join('\n'),
      'worker.md',
    );
    expect(parsed).toMatchObject({
      name: 'worker',
      tools: ['read_file', 'shell', 'shell_output', 'shell_stop', 'my_tool'],
      disallowedTools: ['write_file'],
      model: 'gpt-x',
      profile: 'cloud',
      maxTurns: 7,
      background: true,
      isolation: 'worktree',
      permissionMode: 'acceptEdits',
      mcpServers: ['github', { local: { command: 'srv' } }],
      memory: 'project',
      color: 'blue',
      effort: 'high',
      initialPrompt: 'Start now.',
      omitInstructions: true,
      prompt: 'Instructions.',
    });
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.skills).toHaveLength(32);
    // What a sub-agent calls stopping is the stop of a sub-agent.
    expect(parsed.hooks?.Stop).toBeUndefined();
    expect(parsed.hooks?.SubagentStop?.map((hook) => hook.command)).toEqual(['echo sub', 'echo stop']);
  });

  it('leaves out what does not fit, and the short names of Claude models', () => {
    const parsed = parseAgentFile(
      head(['description: d', 'model: sonnet', 'maxTurns: 0', 'background: no', 'isolation: copy', 'permissionMode: wild', 'mcpServers: []', 'memory: team', 'effort: extreme', 'omitInstructions: true', 'tools: " , "']),
      'a.md',
    );
    expect(parsed).toEqual({
      name: 'a',
      description: 'd',
      tools: undefined,
      disallowedTools: undefined,
      model: undefined,
      profile: undefined,
      maxTurns: undefined,
      background: undefined,
      isolation: undefined,
      permissionMode: undefined,
      skills: undefined,
      mcpServers: undefined,
      hooks: undefined,
      memory: undefined,
      color: undefined,
      effort: undefined,
      initialPrompt: undefined,
      omitInstructions: true,
      prompt: 'Do the work.',
    });
  });

  it('reads MCP servers written as an object, one entry per server', () => {
    const parsed = parseAgentFile(head(['description: d', 'mcpServers:', '  a: { url: "http://127.0.0.1:1" }', '  b: { command: x }', 'hooks:', '  SubagentStop:', '    - command: only']), 'a.md');
    expect(parsed).toMatchObject({ mcpServers: [{ a: { url: 'http://127.0.0.1:1' } }, { b: { command: 'x' } }] });
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.hooks?.SubagentStop).toHaveLength(1);
  });

  it('takes a Stop hook alone as the stop of a sub-agent', () => {
    const parsed = parseAgentFile(head(['description: d', 'hooks:', '  Stop:', '    - command: halt']), 'a.md');
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.hooks).toEqual({ SubagentStop: [expect.objectContaining({ command: 'halt' })] });
  });
});

describe('parseAgentsFlag', () => {
  it('says what is wrong with the JSON as a whole', () => {
    expect(parseAgentsFlag('{').problems[0]).toMatch(/^--agents is not valid JSON:/);
    for (const json of ['[]', 'null', '"x"']) expect(parseAgentsFlag(json)).toEqual({ agents: [], problems: ['--agents must be a JSON object with one entry per sub-agent.'] });
  });

  it('reads one definition per entry and names the ones it cannot use', () => {
    const json = JSON.stringify({
      reviewer: { description: 'Reviews.', prompt: 'Review.', tools: ['Read', 'Grep'], maxTurns: 4, background: true, skills: ['a', 1], hooks: { Stop: [{ command: 'x' }] } },
      'bad name': { description: 'd', prompt: 'p' },
      explore: { description: 'd', prompt: 'p' },
      empty: { description: 'd' },
      notObject: 'text',
    });
    const { agents, problems } = parseAgentsFlag(json);
    expect(agents).toEqual([
      expect.objectContaining({
        name: 'reviewer',
        description: 'Reviews.',
        prompt: 'Review.',
        tools: ['read_file', 'grep'],
        maxTurns: 4,
        background: true,
        skills: undefined,
        hooks: { SubagentStop: [expect.objectContaining({ command: 'x' })] },
        source: 'flag',
        file: '--agents',
      }),
    ]);
    expect(problems).toEqual([
      '--agents: the name "bad name" cannot be used.',
      '--agents: the name "explore" cannot be used.',
      '--agents: "empty" needs a "description" and a "prompt".',
      '--agents: "notObject" needs a "description" and a "prompt".',
    ]);
  });
});

describe('loadAgents', () => {
  const profile: ResolvedProfile = { provider: 'openai', model: 'gpt' };

  it('reads the folders of the user and of the project; the project wins on the same name', () => {
    const cwd = scratch.folder('project');
    expect(userAgentsDir()).toBe(join(scratch.config, 'agents'));
    expect(projectAgentsDir(cwd)).toBe(join(cwd, '.brain', 'agents'));
    scratch.write('config/agents/shared.md', head(['description: Of the user.']));
    scratch.write('config/agents/mine.md', head(['description: Mine.']));
    scratch.write('config/agents/notes.txt', 'not an agent');
    scratch.write('project/.brain/agents/shared.md', head(['description: Of the project.']));
    const { agents, problems } = loadAgents(cwd);
    expect(agents.map((agent) => [agent.name, agent.source, agent.description])).toEqual([
      ['mine', 'user', 'Mine.'],
      ['shared', 'project', 'Of the project.'],
    ]);
    expect(problems).toEqual([]);
  });

  it('is empty without folders', () => {
    expect(loadAgents(scratch.root)).toEqual({ agents: [], problems: [] });
  });

  it('names the files it cannot use', () => {
    const cwd = scratch.folder('project');
    const broken = scratch.write('project/.brain/agents/broken.md', 'no head');
    const folder = scratch.folder('project', '.brain', 'agents', 'folder.md');
    const { problems } = loadAgents(cwd);
    expect(problems[0]).toBe(`Sub-agent file ${broken} is ignored: it has no head between two lines of "---".`);
    expect(problems[1]).toContain(`Sub-agent file ${folder} is ignored: EISDIR`);
    expect(problems).toHaveLength(2);
  });

  it('resolves the profile a definition names, and leaves out one whose profile does not exist', () => {
    const cwd = scratch.folder('project');
    scratch.write('project/.brain/agents/cloud.md', head(['description: d', 'profile: cloud']));
    scratch.write('project/.brain/agents/lost.md', head(['description: d', 'profile: lost']));
    scratch.write('project/.brain/agents/odd.md', head(['description: d', 'profile: odd']));
    const resolve = (name: string): ResolvedProfile => {
      if (name === 'lost') throw new Error('Profile "lost" not found.\nmore');
      if (name === 'odd') throw 'odd failure';
      return { ...profile, name };
    };
    const { agents, problems } = loadAgents(cwd, resolve);
    expect(agents.map((agent) => [agent.name, agent.target])).toEqual([['cloud', { ...profile, name: 'cloud' }]]);
    expect(problems).toEqual([
      `Sub-agent file ${join(cwd, '.brain', 'agents', 'lost.md')} is ignored: Profile "lost" not found.`,
      `Sub-agent file ${join(cwd, '.brain', 'agents', 'odd.md')} is ignored: odd failure`,
    ]);
    expect(loadAgents(cwd).agents.map((agent) => [agent.name, agent.profile, agent.target])).toEqual([
      ['cloud', 'cloud', undefined],
      ['lost', 'lost', undefined],
      ['odd', 'odd', undefined],
    ]);
  });

  it('reads the sub-agents of plugins, named after the plugin, with the answers of the plugin filled in', () => {
    const root = scratch.folder('plugin');
    scratch.write('plugin/.claude-plugin/plugin.json', JSON.stringify({ name: 'kit', userConfig: { team: { type: 'string', default: 'core' } } }));
    scratch.write('plugin/agents/helper.md', head(['description: Helps ${user_config.team}.']));
    const { agents } = loadAgents(scratch.folder('project'), undefined, [{ name: 'kit', root }]);
    expect(agents.map((agent) => [agent.name, agent.source, agent.description])).toEqual([['kit:helper', 'plugin', 'Helps core.']]);
  });
});
