import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../src/config.js';
import { runConfigCommand, type ConfigureTerminal } from '../src/configure.js';
import type { Choice } from '../src/ui.js';
import { removeDir } from './helpers.js';

let workDir: string;
let savedConfigDir: string | undefined;
const configFile = () => join(workDir, 'cfg', 'config.json');
const saved = () => JSON.parse(readFileSync(configFile(), 'utf8'));
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-int-mcp-config-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(workDir, 'cfg');
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await removeDir(workDir);
});

/** A check of the model that finds out nothing but the day. */
const nothingFound = { capabilities: { checked: 'd' }, imageModels: [], voiceModels: [] };
const quiet = { probe: async () => nothingFound };
const checked = (model: string, more: object = {}) => ({ capabilities: { [model]: { checked: 'd', ...more } } });

function writeConfig(config: Record<string, unknown>): void {
  mkdirSync(join(workDir, 'cfg'), { recursive: true });
  writeFileSync(configFile(), JSON.stringify(config));
}

/** Typing Ctrl+C at a question. */
const CTRL_C = Symbol('Ctrl+C');

/**
 * A terminal that answers the wizard from a script: `answers` for the questions (null cancels one,
 * CTRL_C presses Ctrl+C), `picks` the labels chosen in the menus (null cancels one).
 */
function scriptedTerminal(answers: Array<string | null | typeof CTRL_C>, picks: Array<string | null>, interactive = true) {
  const logs: string[] = [];
  const questions: string[] = [];
  const menus: Array<{ title: string; initial: number; labels: string[] }> = [];
  let opened = 0;
  const term: ConfigureTerminal = {
    interactive,
    open: () => void opened++,
    log: (text = '') => void logs.push(plain(text)),
    question: async (prompt: string) => {
      questions.push(plain(prompt));
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`The script has no answer for "${plain(prompt)}".`);
      if (answer === CTRL_C) {
        term.onInterrupt?.();
        return null;
      }
      return answer;
    },
    select: async <T,>(title: string, choices: Choice<T>[], initial = 0): Promise<T | null> => {
      menus.push({ title, initial, labels: choices.map((choice) => choice.label) });
      const label = picks.shift();
      if (label === undefined) throw new Error(`The script has no choice for "${title}".`);
      if (label === null) return null;
      const choice = choices.find((candidate) => candidate.label === label);
      if (!choice) throw new Error(`"${title}" has no choice "${label}".`);
      return choice.value;
    },
    cancelQuestion: () => (cancelled++, true),
  };
  let cancelled = 0;
  return { term, logs, questions, menus, opened: () => opened, cancelled: () => cancelled, text: () => logs.join('\n') };
}

describe('brain config: a new profile', () => {
  it('sets up a local server as the first profile, which becomes the default', async () => {
    const wizard = scriptedTerminal(['', '', 'llama3', ''], ['openai-compatible', 'No key']);
    await runConfigCommand([], wizard.term, { ...quiet, env: {} });
    expect(saved()).toEqual({ profiles: { local: { provider: 'openai-compatible', model: 'llama3', baseURL: 'http://localhost:11434/v1', ...checked('llama3') } }, default: 'local' });
    expect(wizard.questions).toEqual(['Base URL [http://localhost:11434/v1]: ', 'Model: ', 'Model: ', 'Profile name [local]: ']);
    expect(wizard.menus.map((menu) => [menu.title, menu.initial])).toEqual([['Provider', 0], ['API key', 2]]);
    expect(wizard.menus[1]!.labels).toEqual(['Environment variable', 'Enter the key', 'No key']);
    expect(wizard.opened()).toBe(1);
    expect(wizard.text()).toContain(`Saved "local" to ${configFile()}`);
    expect(wizard.text()).toContain('Start with: brain');
  });

  it('stores only the name of a key variable, and says when it is not set', async () => {
    writeConfig({ profiles: { other: { provider: 'openai', model: 'x' } }, default: 'other' });
    const wizard = scriptedTerminal(['', 'claude-x', '$', 'env:MY_KEY', ''], ['anthropic', 'Environment variable', 'No']);
    // The model turns out not to call tools: it is used as a plain chat.
    await runConfigCommand(['add'], wizard.term, { env: {}, probe: async () => ({ ...nothingFound, capabilities: { tools: false, checked: 'd' } }) });
    expect(saved().profiles.anthropic).toEqual({ provider: 'anthropic', model: 'claude-x', apiKey: 'env:MY_KEY', tools: false, ...checked('claude-x', { tools: false }) });
    expect(saved().default).toBe('other');
    expect(wizard.questions).toContain('Variable name [ANTHROPIC_API_KEY]: ');
    expect(wizard.text()).toContain('Note: MY_KEY is not set in this terminal right now.');
    expect(wizard.menus.at(-1)).toMatchObject({ title: 'Use as default profile?', initial: 1 });
    expect(wizard.text()).toContain('Start with: brain --profile anthropic');
  });

  it('takes the suggested variable, and asks again before replacing a profile', async () => {
    writeConfig({ profiles: { openai: { provider: 'openai', model: 'old' }, other: { provider: 'google', model: 'x' } }, default: 'openai' });
    const wizard = scriptedTerminal(['https://proxy/v1', 'gpt-x', '', '', 'openai'], ['openai', 'Environment variable', 'Yes', 'Yes']);
    await runConfigCommand(['add'], wizard.term, { ...quiet, env: { OPENAI_API_KEY: 'set' } });
    expect(saved().profiles.openai).toEqual({ provider: 'openai', model: 'gpt-x', baseURL: 'https://proxy/v1', apiKey: 'env:OPENAI_API_KEY', ...checked('gpt-x') });
    expect(wizard.text()).not.toContain('Note:');
    // The suggested name is taken, so none is offered.
    expect(wizard.questions.at(-2)).toBe('Profile name: ');
    expect(wizard.menus.map((menu) => [menu.title, menu.initial]).slice(-2)).toEqual([['Profile "openai" exists. Overwrite?', 1], ['Use as default profile?', 0]]);
    expect(saved().default).toBe('openai');
  });

  it('keeps a profile the user does not want replaced', async () => {
    writeConfig({ profiles: { google: { provider: 'google', model: 'old' } } });
    const wizard = scriptedTerminal(['', 'gemini', 'key-123', 'google'], ['google', 'Enter the key', 'No']);
    await expect(runConfigCommand(['add'], wizard.term, { ...quiet, env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    expect(saved().profiles.google).toEqual({ provider: 'google', model: 'old' });
  });

  it('stores a key that is entered, asking until there is one', async () => {
    const wizard = scriptedTerminal(['', 'gemini', '', 'key-123', 'g'], ['google', 'Enter the key']);
    await runConfigCommand(['add'], wizard.term, { ...quiet, env: {} });
    expect(saved().profiles.g).toEqual({ provider: 'google', model: 'gemini', apiKey: 'key-123', ...checked('gemini') });
  });

  it('sets up Azure by resource name or by address, and needs one of them', async () => {
    const byName = scriptedTerminal(['my-resource', 'deploy-1', 'az'], ['azure', 'No key']);
    await runConfigCommand(['add'], byName.term, { ...quiet, env: {} });
    expect(saved().profiles.az).toEqual({ provider: 'azure', model: 'deploy-1', resourceName: 'my-resource', ...checked('deploy-1') });
    expect(byName.questions).toContain('Deployment name: ');
    expect(byName.menus[1]!.initial).toBe(0);

    const byAddress = scriptedTerminal(['', 'https://az.example/openai', 'deploy-2', 'az2'], ['azure', 'No key', 'No']);
    await runConfigCommand(['add'], byAddress.term, { ...quiet, env: {} });
    expect(saved().profiles.az2).toEqual({ provider: 'azure', model: 'deploy-2', baseURL: 'https://az.example/openai', ...checked('deploy-2') });

    const neither = scriptedTerminal(['', ''], ['azure']);
    await expect(runConfigCommand(['add'], neither.term, { ...quiet, env: {} })).rejects.toThrow(new ConfigError('Azure needs a resource name or a base URL.'));
  });

  it('sets up Bedrock with the AWS sign-in or a Bedrock key, suggesting the region of the environment', async () => {
    const aws = scriptedTerminal(['', 'anthropic.claude', 'work', 'aws'], ['bedrock', 'AWS credentials']);
    await runConfigCommand(['add'], aws.term, { ...quiet, env: { AWS_REGION: 'eu-west-1', AWS_DEFAULT_REGION: 'us-west-2' } });
    expect(saved().profiles.aws).toEqual({ provider: 'bedrock', model: 'anthropic.claude', region: 'eu-west-1', awsProfile: 'work', ...checked('anthropic.claude') });
    expect(aws.menus[1]).toMatchObject({ title: 'Sign-in', initial: 2, labels: ['Bedrock API key in an environment variable', 'Enter a Bedrock API key', 'AWS credentials'] });
    expect(aws.questions).toContain('Model or inference profile ID: ');

    const fallback = scriptedTerminal(['', 'm', '', 'b2'], ['bedrock', 'AWS credentials', 'Yes']);
    await runConfigCommand(['add'], fallback.term, { ...quiet, env: { AWS_DEFAULT_REGION: 'us-west-2' } });
    expect(saved().profiles.b2).toEqual({ provider: 'bedrock', model: 'm', region: 'us-west-2', ...checked('m') });

    const keyed = scriptedTerminal(['', 'm', 'bedrock-key', 'b3'], ['bedrock', 'Enter a Bedrock API key', 'Yes']);
    await runConfigCommand(['add'], keyed.term, { ...quiet, env: {} });
    expect(saved().profiles.b3).toEqual({ provider: 'bedrock', model: 'm', region: 'us-east-1', apiKey: 'bedrock-key', ...checked('m') });
    expect(keyed.questions[0]).toBe('AWS region [us-east-1]: ');
  });

  it('can be cancelled at any question or menu, also with Ctrl+C', async () => {
    const atMenu = scriptedTerminal([], [null]);
    await expect(runConfigCommand(['add'], atMenu.term, { ...quiet, env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    const atQuestion = scriptedTerminal([null], ['openai']);
    await expect(runConfigCommand(['add'], atQuestion.term, { ...quiet, env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    const byKey = scriptedTerminal([CTRL_C], ['openai']);
    await expect(runConfigCommand(['add'], byKey.term, { ...quiet, env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    expect(byKey.cancelled()).toBe(1);
  });

  it('needs a terminal', async () => {
    const wizard = scriptedTerminal([], [], false);
    await expect(runConfigCommand(['add'], wizard.term)).rejects.toThrow(`\`brain config\` needs a terminal. You can also edit ${configFile()} directly.`);
  });
});

describe('brain config: what the model can do', () => {
  it('is checked while the last questions are asked, and kept in the profile', async () => {
    let started = 0;
    const probe = async () => {
      started++;
      return { capabilities: { tools: true, images: true, audio: false, imageOutput: false, checked: '2026-11-25' }, imageModels: [], voiceModels: [] };
    };
    const wizard = scriptedTerminal(['', 'llama3', ''], ['openai-compatible', 'No key']);
    await runConfigCommand([], wizard.term, { env: {}, probe });
    expect(started).toBe(1);
    expect(saved().profiles.local.capabilities).toEqual({ llama3: { tools: true, images: true, audio: false, imageOutput: false, checked: '2026-11-25' } });
    expect(saved().profiles.local.tools).toBeUndefined();
    const text = wizard.text();
    expect(text).toContain('Checking what llama3 can do…');
    expect(text).toMatch(/Tool calls\s+yes/);
    expect(text).toMatch(/Reading images\s+yes · images can be pasted \(Ctrl\+V\) and read/);
    expect(text).toMatch(/Creating images\s+no model for it · set one with \/config models\.image <model>/);
    expect(text).toMatch(/Speech input\s+no model for it · set one with \/config models\.voice <model>/);
    expect(saved().models).toBeUndefined();
  });

  it('offers the models of the endpoint for images and speech, and says what does it already', async () => {
    const probe = async () => ({ capabilities: { images: false, checked: 'd' }, imageModels: ['gpt-image-1'], voiceModels: ['whisper-1', 'whisper-2'] });
    const wizard = scriptedTerminal(['', 'llama3', ''], ['openai-compatible', 'No key', 'Yes', 'No']);
    await runConfigCommand([], wizard.term, { env: {}, probe });
    expect(wizard.menus.slice(-2).map((menu) => menu.title)).toEqual(['The endpoint offers gpt-image-1 for creating images. Use it?', 'The endpoint offers whisper-1 for speech input. Use it?']);
    expect(saved().models).toEqual({ image: '@local gpt-image-1' });
    expect(wizard.text()).toMatch(/Tool calls\s+not found out/);
    expect(wizard.text()).toMatch(/Reading images\s+no · a pasted image is refused, with a note/);
    expect(wizard.text()).toMatch(/Creating images\s+with gpt-image-1/);

    // A model that does it itself, and one the settings name already.
    writeConfig({ ...saved(), models: { image: '@local gpt-image-1', voice: { profile: 'local', model: 'whisper-1' } } });
    const again = scriptedTerminal([], []);
    await runConfigCommand(['check'], again.term, { probe: async () => ({ capabilities: { imageOutput: true, checked: 'e' }, imageModels: [], voiceModels: [] }) });
    expect(again.text()).toMatch(/Creating images\s+yes, the model does it itself/);
    expect(again.text()).toMatch(/Speech input\s+with \{"profile":"local","model":"whisper-1"\}/);
    expect(saved().profiles.local.capabilities.llama3).toEqual({ imageOutput: true, checked: 'e' });
    // A model the settings name as text is shown as it is written.
    writeConfig({ ...saved(), models: { image: '@local gpt-image-1' } });
    const third = scriptedTerminal([], []);
    await runConfigCommand(['check'], third.term, quiet);
    expect(third.text()).toMatch(/Creating images\s+with @local gpt-image-1/);
  });

  it('says when the check could not be made, and how to make it later', async () => {
    const failing = scriptedTerminal(['', 'llama3', ''], ['openai-compatible', 'No key']);
    await runConfigCommand([], failing.term, { env: {}, probe: async () => Promise.reject(new Error('the key is wrong\nmore')) });
    expect(failing.text()).toContain('What llama3 can do could not be found out: the key is wrong');
    expect(failing.text()).toContain('Check again later with: brain config check local');
    expect(saved().profiles.local.capabilities).toBeUndefined();
    const odd = scriptedTerminal([], []);
    await runConfigCommand(['check', 'local'], odd.term, { probe: async () => Promise.reject('no answer') });
    expect(odd.text()).toContain('could not be found out: no answer');
  });

  it('Ctrl+C stops the check together with the question', async () => {
    let stopped: AbortSignal | undefined;
    const probe = (_profile: unknown, signal: AbortSignal) => {
      stopped = signal;
      return new Promise<never>(() => undefined);
    };
    // Ctrl+C at the name of the profile, while the check runs.
    const wizard = scriptedTerminal(['', 'llama3', CTRL_C], ['openai-compatible', 'No key']);
    await expect(runConfigCommand([], wizard.term, { env: {}, probe })).rejects.toThrow(new ConfigError('Cancelled.'));
    expect(stopped?.aborted).toBe(true);
  });

  it('without a check of its own it asks the endpoint of the profile', async () => {
    // An endpoint that refuses every request: the model can do nothing of it.
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => (req.method === 'GET' ? res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}') : res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"no"}}')));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      writeConfig({ profiles: { a: { provider: 'openai-compatible', model: 'm', baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` } } });
      const wizard = scriptedTerminal([], []);
      await runConfigCommand(['check', 'a'], wizard.term, { env: {} });
      expect(saved().profiles.a).toMatchObject({ tools: false, capabilities: { m: { tools: false, images: false, audio: false, imageOutput: false } } });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('brain config check needs a known profile and a terminal', async () => {
    const { term } = scriptedTerminal([], []);
    await expect(runConfigCommand(['check'], term, quiet)).rejects.toThrow('Usage: brain config check [profile]. Unknown profile "".');
    writeConfig({ profiles: { a: { provider: 'openai', model: 'm' } } });
    await expect(runConfigCommand(['check', 'b'], term, quiet)).rejects.toThrow('Unknown profile "b".');
    await expect(runConfigCommand(['check', 'a'], scriptedTerminal([], [], false).term, quiet)).rejects.toThrow('`brain config check` needs a terminal.');
    // A check that finds that the model calls tools takes back an earlier "plain chat".
    writeConfig({ default: 'a', profiles: { a: { provider: 'openai', model: 'm', tools: false } } });
    await runConfigCommand(['check'], term, { probe: async () => ({ capabilities: { tools: true, checked: 'd' }, imageModels: [], voiceModels: [] }) });
    expect(saved().profiles.a).toEqual({ provider: 'openai', model: 'm', capabilities: { m: { tools: true, checked: 'd' } } });
  });
});

describe('brain config search', () => {
  const services = ['Tavily', 'Brave Search', 'SearXNG', 'DuckDuckGo'];

  it('sets up Tavily without a key, suggested first', async () => {
    const run = scriptedTerminal([], ['Tavily', 'No key']);
    await runConfigCommand(['search'], run.term, { env: {} });
    expect(run.menus).toEqual([
      { title: 'Search service', initial: 0, labels: services },
      { title: 'API key', initial: 0, labels: ['Environment variable', 'Enter the key', 'No key'] },
    ]);
    expect(saved().search).toEqual({ provider: 'tavily' });
    expect(run.logs[0]).toBe('Web search · now: DuckDuckGo\n');
    expect(run.logs.slice(-2)).toEqual([`\nWeb search: Tavily without a key. Saved to ${configFile()}`, 'It takes effect in the next session.']);
    expect(run.opened()).toBe(1);
  });

  it('takes a key from a variable or as typed, an address, and goes back to DuckDuckGo; the current service is suggested', async () => {
    writeConfig({ profiles: { a: { provider: 'openai', model: 'm' } } });
    const brave = scriptedTerminal([''], ['Brave Search', 'Environment variable']);
    await runConfigCommand(['search'], brave.term, { env: {} });
    expect(saved().search).toEqual({ provider: 'brave', apiKey: 'env:BRAVE_API_KEY' });
    expect(brave.questions).toEqual(['Variable name [BRAVE_API_KEY]: ']);
    expect(brave.logs).toContain('Note: BRAVE_API_KEY is not set in this terminal right now.');
    expect(saved().profiles.a).toEqual({ provider: 'openai', model: 'm' });

    const later = scriptedTerminal([], ['Brave Search', 'Not yet']);
    await runConfigCommand(['search'], later.term, { env: {} });
    expect(later.menus[0]!.initial).toBe(1);
    expect(saved().search).toEqual({ provider: 'brave' });

    const typed = scriptedTerminal(['tvly-1234567890'], ['Tavily', 'Enter the key']);
    await runConfigCommand(['search'], typed.term, { env: {} });
    expect(saved().search).toEqual({ provider: 'tavily', apiKey: 'tvly-1234567890' });
    expect(typed.logs).toContain(`\nWeb search: Tavily, key tvly…90. Saved to ${configFile()}`);

    const searx = scriptedTerminal(['https://searx.example'], ['SearXNG']);
    await runConfigCommand(['search'], searx.term, { env: {} });
    expect(saved().search).toEqual({ provider: 'searxng', url: 'https://searx.example' });
    // Asked again, the address kept is suggested.
    const again = scriptedTerminal([''], ['SearXNG']);
    await runConfigCommand(['search'], again.term, { env: {} });
    expect(again.menus[0]!.initial).toBe(2);
    expect(again.questions).toEqual(['Address of the instance [https://searx.example]: ']);
    expect(saved().search).toEqual({ provider: 'searxng', url: 'https://searx.example' });

    const back = scriptedTerminal([], ['DuckDuckGo']);
    await runConfigCommand(['search'], back.term, { env: {} });
    expect(saved().search).toBeUndefined();
    expect(back.logs).toContain(`\nWeb search: DuckDuckGo. Saved to ${configFile()}`);
  });

  it('suggests Tavily for a service it does not know, changes nothing when cancelled, and needs a terminal', async () => {
    writeConfig({ profiles: {}, search: { provider: 'bing' } });
    const cancelled = scriptedTerminal([], [null]);
    await expect(runConfigCommand(['search'], cancelled.term, { env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    expect(cancelled.menus[0]!.initial).toBe(0);
    expect(saved().search).toEqual({ provider: 'bing' });
    const interrupted = scriptedTerminal([CTRL_C], ['SearXNG']);
    await expect(runConfigCommand(['search'], interrupted.term, { env: {} })).rejects.toThrow('Cancelled.');
    expect(interrupted.cancelled()).toBe(1);
    await expect(runConfigCommand(['search'], scriptedTerminal([], [], false).term)).rejects.toThrow(`\`brain config search\` needs a terminal. You can also edit ${configFile()} directly.`);
  });
});

describe('brain config: the other actions', () => {
  it('lists the profiles without giving keys away', async () => {
    const empty = scriptedTerminal([], []);
    await runConfigCommand(['list'], empty.term);
    expect(empty.text()).toBe('No profiles yet. Run `brain config` to create one.');

    writeConfig({
      default: 'b',
      profiles: {
        a: { provider: 'openai-compatible', model: 'm1', baseURL: 'http://x/v1', apiKey: 'sk-1234567890', tools: false },
        b: { provider: 'azure', model: 'm2', resourceName: 'res', apiKey: 'env:AZ' },
        c: { provider: 'bedrock', model: 'm3', region: 'eu-west-1', awsProfile: 'work', apiKey: 'short' },
      },
    });
    const listed = scriptedTerminal([], []);
    await runConfigCommand(['list'], listed.term);
    expect(listed.logs).toEqual([
      '  a',
      '    provider: openai-compatible',
      '    model:    m1',
      '    baseURL:  http://x/v1',
      '    apiKey:   sk-1…90',
      '    tools:    off',
      '* b',
      '    provider: azure',
      '    model:    m2',
      '    resource: res',
      '    apiKey:   env:AZ',
      '  c',
      '    provider: bedrock',
      '    model:    m3',
      '    region:   eu-west-1',
      '    aws:      profile work',
      '    apiKey:   ****',
      '\n  web search: DuckDuckGo (change it with: brain config search)',
      `\n* = default   file: ${configFile()}`,
    ]);
  });

  it('names the web search service in the list, with its key masked or its address', async () => {
    const profiles = { a: { provider: 'openai', model: 'm' } };
    const shown = async (search: object) => {
      writeConfig({ profiles, search });
      const listed = scriptedTerminal([], []);
      await runConfigCommand(['list'], listed.term);
      return listed.logs.find((line) => line.includes('web search'))!.replace(' (change it with: brain config search)', '').trim();
    };
    expect(await shown({})).toBe('web search: DuckDuckGo');
    expect(await shown({ provider: 'duckduckgo' })).toBe('web search: DuckDuckGo');
    expect(await shown({ provider: 'tavily' })).toBe('web search: Tavily without a key');
    expect(await shown({ provider: 'tavily', apiKey: 'tvly-1234567890' })).toBe('web search: Tavily, key tvly…90');
    expect(await shown({ provider: 'brave', apiKey: 'env:BRAVE_API_KEY' })).toBe('web search: Brave Search, key env:BRAVE_API_KEY');
    expect(await shown({ provider: 'searxng', url: 'https://searx.example' })).toBe('web search: SearXNG at https://searx.example');
    expect(await shown({ provider: 'searxng' })).toBe('web search: SearXNG at -');
  });

  it('shows a profile without a key as such', async () => {
    writeConfig({ profiles: { a: { provider: 'openai-compatible', model: 'm' } } });
    const listed = scriptedTerminal([], []);
    await runConfigCommand(['list'], listed.term);
    expect(listed.logs).toContain('    apiKey:   -');
  });

  it('prints where the config file is, on standard output by default', async () => {
    const printed: string[] = [];
    await runConfigCommand(['path'], scriptedTerminal([], []).term, { print: (line) => void printed.push(line) });
    expect(printed).toEqual([configFile()]);

    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await runConfigCommand(['path'], scriptedTerminal([], []).term);
      expect(write).toHaveBeenCalledWith(`${configFile()}\n`);
    } finally {
      write.mockRestore();
    }
  });

  it('chooses the default profile and removes profiles', async () => {
    writeConfig({ default: 'a', profiles: { a: { provider: 'openai', model: 'm' }, b: { provider: 'openai', model: 'm' }, c: { provider: 'openai', model: 'm' } } });
    const term = scriptedTerminal([], []);
    await runConfigCommand(['default', 'b'], term.term);
    expect(saved().default).toBe('b');
    await runConfigCommand(['remove', 'a'], term.term);
    expect(saved()).toMatchObject({ default: 'b', profiles: { b: {}, c: {} } });
    // Removing the default makes the first one left the default.
    await runConfigCommand(['remove', 'b'], term.term);
    expect(saved().default).toBe('c');
    await runConfigCommand(['remove', 'c'], term.term);
    expect(saved().default).toBeUndefined();
    expect(term.logs).toEqual(['Default profile is now "b".', 'Removed "a".', 'Removed "b".', 'Removed "c".']);
  });

  it('rejects unknown profiles and actions', async () => {
    const { term } = scriptedTerminal([], []);
    await expect(runConfigCommand(['default'], term)).rejects.toThrow(new ConfigError('Usage: brain config default <profile>. Unknown profile "".'));
    await expect(runConfigCommand(['remove', 'nope'], term)).rejects.toThrow('Usage: brain config remove <profile>. Unknown profile "nope".');
    await expect(runConfigCommand(['frobnicate'], term)).rejects.toThrow('Unknown config action "frobnicate". Use: add, list, path, check [name], keychain, search, default <name>, remove <name>.');
  });
});
