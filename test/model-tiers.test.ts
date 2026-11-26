import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModel } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import type { AgentDefinition } from '../src/agents.js';
import { Approver } from '../src/approval.js';
import { ConfigError, saveConfig, type ResolvedProfile } from '../src/config.js';
import { modelKeyOf, ModelTiers, profileFromConfig, readTierSetting, tierOf, type ModelChoice } from '../src/model-tiers.js';
import { createModel } from '../src/providers.js';
import { parseSkill } from '../src/skills.js';
import { loadUsageStore } from '../src/usage.js';
import { removeDir } from './helpers.js';
import { contentText, CoreModel, type RequestBody } from './support/core-model.js';
import { runPiped, workspace, type Workspace } from './support/app-kit.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** The models for small, medium and large work (the setting "models"), and which work goes to which. */

const model = new CoreModel();
let workDir: string;
beforeEach(async () => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-tiers-')));
  model.script = [];
  model.requests.length = 0;
  await model.start();
});
afterEach(async () => {
  await model.stop();
  await removeDir(workDir);
});

const never = () => new AbortController().signal;
const session = (more: Partial<ResolvedProfile> = {}): ResolvedProfile => ({ provider: 'openai-compatible', name: 'test', model: 'm', baseURL: model.baseURL, ...more });
const choiceOf = (profile: ResolvedProfile): ModelChoice => ({ model: createModel(profile), profile });

function makeAgent(settings: unknown, options: Partial<AgentOptions> = {}, profiles: Record<string, ResolvedProfile> = {}) {
  const term = new ScriptedTerminal();
  const approver = new Approver(term.term, { yes: true });
  const tiers = new ModelTiers(
    () => settings,
    (name) => {
      const found = profiles[name];
      if (!found) throw new ConfigError(`Profile "${name}" not found.`);
      return found;
    },
  );
  const agent = new Agent(session(), { term: term.term, approver, cwd: workDir, maxSteps: 20, tools: true, tiers, ...options });
  return { agent, term };
}
const definition = (name: string, more: Partial<AgentDefinition> = {}): AgentDefinition => ({ name, description: `the ${name} agent`, prompt: `You are ${name}.`, source: 'project', file: '', ...more });
const systemOf = (body: RequestBody) => contentText(body.messages[0]?.content);
const models = () => model.requests.map((body) => body.model);

describe('the names of sizes', () => {
  it('knows the sizes, Claude Code’s names for them, and "inherit"; anything else is a model', () => {
    expect(['small', 'Haiku', 'medium', 'sonnet', 'large', 'OPUS', 'fable', ' inherit '].map(tierOf)).toEqual(['small', 'small', 'medium', 'medium', 'large', 'large', 'large', 'inherit']);
    expect(tierOf('gpt-4o')).toBeUndefined();
  });

  it('reads a size as the settings give it', () => {
    for (const empty of [undefined, null, '', '   ']) expect(readTierSetting('small', empty)).toBeUndefined();
    expect(readTierSetting('small', ' qwen3:4b ')).toEqual({ model: 'qwen3:4b' });
    expect(readTierSetting('small', '@local')).toEqual({ profile: 'local' });
    expect(readTierSetting('small', '@local   qwen3:4b')).toEqual({ profile: 'local', model: 'qwen3:4b' });
    expect(readTierSetting('large', { profile: 'cloud' })).toEqual({ profile: 'cloud' });
    expect(readTierSetting('large', { model: 'big' })).toEqual({ model: 'big' });
    expect(readTierSetting('large', { profile: 'cloud', model: 'big' })).toEqual({ profile: 'cloud', model: 'big' });
  });

  it('says what is wrong with a size that is written wrongly', () => {
    expect(() => readTierSetting('small', '@')).toThrow('models.small: write "@" followed by the name of a profile');
    for (const wrong of [{}, { profile: 1 }, { model: 2 }, { profile: '', model: '' }]) expect(() => readTierSetting('medium', wrong)).toThrow('models.medium needs "profile" or "model", each as text.');
    expect(() => readTierSetting('large', 42)).toThrow('models.large is the name of a model, "@profile", or { "profile": …, "model": … }.');
  });

  it('counts usage under the model and its provider', () => {
    expect(modelKeyOf({ model: 'm', provider: 'openai' })).toBe('m (openai)');
  });
});

describe('ModelTiers', () => {
  const made: ResolvedProfile[] = [];
  const make = (profile: ResolvedProfile): LanguageModel => {
    made.push(profile);
    return createModel(profile);
  };
  beforeEach(() => void (made.length = 0));
  const cloud = session({ name: 'cloud', model: 'cloud-default', baseURL: 'http://cloud.invalid/v1' });

  it('without settings every size is the model of the conversation', () => {
    const tiers = new ModelTiers(() => undefined, () => cloud, make);
    const own = choiceOf(session());
    expect(tiers.pick('small', own)).toBe(own);
    expect(tiers.pick('large', own)).toBe(own);
    expect(tiers.own(own.profile)).toEqual([]);
    expect(tiers.problems(own.profile)).toEqual([]);
    expect(made).toEqual([]);
  });

  it('makes the model of a size once, and reads the settings again at every request', () => {
    const settings: Record<string, unknown> = { small: 'tiny' };
    const tiers = new ModelTiers(() => settings, () => cloud, make);
    const own = choiceOf(session());
    const first = tiers.pick('small', own);
    expect(first.profile).toEqual({ ...own.profile, model: 'tiny' });
    expect(tiers.pick('small', own)).toBe(first);
    expect(made).toHaveLength(1);
    settings.small = '@cloud';
    expect(tiers.pick('small', own).profile).toBe(cloud);
    settings.small = { profile: 'cloud', model: 'cloud-small' };
    expect(tiers.pick('small', own).profile).toEqual({ ...cloud, model: 'cloud-small' });
    expect(tiers.pick('medium', own)).toBe(own);
  });

  it('a name in a definition is a size, "inherit", the model of the conversation, or another model', () => {
    const tiers = new ModelTiers(() => ({ small: 'tiny', large: '@cloud' }), () => cloud, make);
    const own = choiceOf(session());
    expect(tiers.named('inherit', own)).toBe(own);
    expect(tiers.named('haiku', own).profile.model).toBe('tiny');
    expect(tiers.named('opus', own).profile).toBe(cloud);
    expect(tiers.named('sonnet', own)).toBe(own);
    expect(tiers.named('m', own)).toBe(own);
    expect(tiers.named('other', own).profile).toEqual({ ...own.profile, model: 'other' });
  });

  it('says which sizes have a model of their own, and names another profile', () => {
    const tiers = new ModelTiers(() => ({ small: 'tiny', medium: '@test', large: '@cloud' }), (name) => (name === 'cloud' ? cloud : session()), make);
    expect(tiers.own(session())).toEqual([
      ['small', 'tiny'],
      ['medium', 'm'],
      ['large', 'cloud-default (profile cloud)'],
    ]);
  });

  it('says what is wrong with the settings, and leaves out a size that cannot be used', () => {
    const missing = (name: string): ResolvedProfile => {
      throw new ConfigError(`Profile "${name}" not found.\nmore`);
    };
    expect(new ModelTiers(() => 'tiny', missing).problems(session())).toEqual(['The setting "models" is not used: it must be an object with "small", "medium" and "large".']);
    const tiers = new ModelTiers(() => ({ small: '@gone', medium: '@', large: 'big' }), missing, make);
    expect(tiers.problems(session())).toEqual([
      'The model for small work is not used: Profile "gone" not found.',
      'The model for medium work is not used: models.medium: write "@" followed by the name of a profile, e.g. "@local" or "@local qwen3:4b".',
    ]);
    expect(tiers.own(session())).toEqual([['large', 'big']]);
    const odd = new ModelTiers(
      () => ({ small: '@x' }),
      () => {
        throw 'no such profile';
      },
    );
    expect(odd.problems(session())).toEqual(['The model for small work is not used: no such profile']);
  });

  it('finds a profile of the config file by its name, unchanged by BRAIN_MODEL', () => {
    const before = process.env.BRAIN_CONFIG_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'brain-tiers-config-'));
    process.env.BRAIN_CONFIG_DIR = dir;
    process.env.BRAIN_MODEL = 'from-the-variable';
    try {
      saveConfig({ profiles: { cloud: { provider: 'openai', model: 'gpt-small' } } });
      expect(profileFromConfig('cloud')).toMatchObject({ name: 'cloud', provider: 'openai', model: 'gpt-small' });
      expect(() => profileFromConfig('gone')).toThrow('Profile "gone" not found.');
    } finally {
      process.env.BRAIN_CONFIG_DIR = before;
      delete process.env.BRAIN_MODEL;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('which work goes to which size', () => {
  const sizes = { small: 'tiny', medium: 'mid', large: 'big' };

  it('the guess at the next message and /btw go to the small model, --json-schema to the medium one', async () => {
    const { agent } = makeAgent(sizes);
    model.script = [{ text: 'Hello.' }, { text: 'Run the tests' }, { text: 'It said hello.' }, { text: '{"done": true}' }];
    await agent.send('hi', never());
    expect(await agent.guessNext(never())).toBe('Run the tests');
    expect(await agent.aside('what did you say?', never())).toBe('It said hello.');
    expect(await agent.structured({ type: 'object', properties: { done: { type: 'boolean' } } }, never())).toEqual({ done: true });
    expect(models()).toEqual(['m', 'tiny', 'tiny', 'mid']);
  });

  it('a summary of the conversation is written by the medium model', async () => {
    const { agent } = makeAgent(sizes);
    model.script = [{ text: 'One.' }, { text: 'Two.' }, { text: 'The summary.' }];
    await agent.send('first', never());
    await agent.send('second', never());
    expect(await agent.compact(never())).toBe(true);
    expect(models()).toEqual(['m', 'm', 'mid']);
  });

  it('a hook that asks the model asks the small one, or the one it names', async () => {
    const { agent } = makeAgent(sizes, {
      hooks: {
        Stop: [
          { type: 'prompt', prompt: 'quick?' },
          { type: 'prompt', prompt: 'big?', model: 'opus' },
          { type: 'prompt', prompt: 'own?', model: 'judge' },
        ],
      },
    });
    model.script = [{ text: 'Done.' }, { text: '{"ok": true}' }, { text: '{"ok": true}' }, { text: '{"ok": true}' }];
    await agent.send('work', never());
    expect(models().slice(1).sort()).toEqual(['big', 'judge', 'tiny']);
  });

  it('explore runs on the small model, plan on the large one, general on the model of the conversation', async () => {
    const { agent } = makeAgent(sizes);
    const task = (type: string) => ({ name: 'task', args: { description: type, prompt: 'Look.', type } });
    model.script = [
      { tools: [task('explore')] },
      { text: 'explored', when: (body) => body.model === 'tiny' },
      { tools: [task('plan')] },
      { text: 'planned', when: (body) => body.model === 'big' },
      { tools: [task('general')] },
      { text: 'did it', when: (body) => systemOf(body).includes('You are working as a sub-agent') },
      { text: 'All done.' },
    ];
    await agent.send('go', never());
    expect(models()).toEqual(['m', 'tiny', 'm', 'big', 'm', 'm', 'm']);
  });

  it('a sub-agent whose model cannot read images is offered no tool to look at one', async () => {
    const { agent } = makeAgent({});
    agent.setProfile({ ...agent.profile, capabilities: { m: { images: false } } });
    model.script = [{ tools: [{ name: 'task', args: { description: 'look', prompt: 'Look.', type: 'general' } }] }, { text: 'looked' }, { text: 'Done.' }];
    await agent.send('go', never());
    const offered = (body: RequestBody) => body.tools?.map((item) => item.function.name) ?? [];
    expect(offered(model.requests[0]!)).not.toContain('view_image');
    expect(offered(model.requests[1]!)).toContain('read_file');
    expect(offered(model.requests[1]!)).not.toContain('view_image');
  });

  it('a sub-agent of the user can ask for a size, a model, or run on a profile of its own', async () => {
    const other = session({ name: 'other', model: 'other-default' });
    const agents = [
      definition('quick', { model: 'haiku' }),
      definition('own', { model: 'special' }),
      definition('away', { target: other, model: 'opus' }),
      definition('away-named', { target: other, model: 'other-special' }),
    ];
    const { agent } = makeAgent(sizes, { agents });
    const task = (type: string) => ({ name: 'task', args: { description: type, prompt: 'Look.', type } });
    model.script = [{ tools: [task('quick')] }, { text: 'a' }, { tools: [task('own')] }, { text: 'b' }, { tools: [task('away')] }, { text: 'c' }, { tools: [task('away-named')] }, { text: 'd' }, { text: 'All done.' }];
    await agent.send('go', never());
    expect(models()).toEqual(['m', 'tiny', 'm', 'special', 'm', 'other-default', 'm', 'other-special', 'm']);
    // The model of a sub-agent with a profile of its own is made once.
    model.script = [{ tools: [task('away')] }, { text: 'again' }, { text: 'Done again.' }];
    await agent.send('again', never());
    expect(models().slice(-2)).toEqual(['other-default', 'm']);
  });

  it('a skill can ask for a size; its steps are counted for that model', async () => {
    const { agent } = makeAgent(sizes);
    const skill = parseSkill('---\ndescription: the deep skill\nmodel: large\n---\nThink hard.', 'deep', join(workDir, 'SKILL.md'), { source: 'project' });
    const before = loadUsageStore().models[modelKeyOf({ model: 'big', provider: 'openai-compatible' })]?.requests ?? 0;
    model.script = [{ text: 'Thought hard.', usage: { input: 10, output: 3 } }];
    await agent.send('Think hard.', never(), { skill });
    expect(models()).toEqual(['big']);
    expect(loadUsageStore().models['big (openai-compatible)']?.requests).toBe(before + 1);
    expect(agent.usage.requests).toBe(1);
  });

  it('a skill with an effort after one with a size keeps that model and puts the effort on it', async () => {
    const big = parseSkill('---\ndescription: big\nmodel: large\n---\nBig.', 'big', join(workDir, 'a.md'), { source: 'project' });
    const hard = parseSkill('---\ndescription: hard\neffort: high\n---\nHard.', 'hard', join(workDir, 'b.md'), { source: 'project' });
    const plain = parseSkill('---\ndescription: plain\n---\nPlain.', 'plain', join(workDir, 'c.md'), { source: 'project' });
    const { agent } = makeAgent(sizes, { skills: [big, hard, plain] });
    model.script = [
      { tools: [{ name: 'skill', args: { name: 'big' } }] },
      { tools: [{ name: 'skill', args: { name: 'hard' } }] },
      { tools: [{ name: 'skill', args: { name: 'plain' } }] },
      { text: 'Done.' },
    ];
    await agent.send('go', never());
    expect(model.requests.map((body) => [body.model, body.reasoning_effort])).toEqual([
      ['m', undefined],
      ['big', undefined],
      ['big', 'high'],
      ['big', 'high'],
    ]);
  });
});

describe('a session run as a sub-agent', () => {
  let ws: Workspace;
  beforeEach(async () => {
    ws = await workspace();
  });
  afterEach(async () => {
    await ws.close();
  });
  const run = (...argv: string[]) => runPiped(['-p', 'hi', ...argv], { cwd: ws.dir, env: ws.env() });

  it('runs on the model or profile of the sub-agent, unless --model names one', async () => {
    const at = (model: string) => ({ provider: 'openai-compatible', model, baseURL: ws.model.baseURL });
    ws.writeConfig({ default: 'main', profiles: { main: at('main-model'), other: at('other-model') } });
    ws.write('.brain/agents/named.md', '---\ndescription: d\nmodel: agent-model\n---\nYou.');
    ws.write('.brain/agents/sized.md', '---\ndescription: d\nmodel: haiku\n---\nYou.');
    ws.write('.brain/agents/away.md', '---\ndescription: d\nprofile: other\n---\nYou.');
    ws.write('.brain/agents/away-named.md', '---\ndescription: d\nprofile: other\nmodel: special\n---\nYou.');
    ws.write('.brain/agents/plain.md', '---\ndescription: d\n---\nYou.');
    ws.model.script = Array.from({ length: 7 }, () => ({ text: 'ok' }));
    await run('--agent', 'named');
    await run('--agent', 'sized', '--settings', JSON.stringify({ models: { small: 'tiny' } }));
    await run('--agent', 'away');
    await run('--agent', 'away-named');
    await run('--agent', 'plain', '--model', 'given');
    await run('--agent', 'named', '--model', 'given');
    await run('--agent', 'plain');
    expect(ws.model.requests.map((request) => request.body.model)).toEqual(['agent-model', 'tiny', 'other-model', 'special', 'given', 'given', 'main-model']);
  });
});
