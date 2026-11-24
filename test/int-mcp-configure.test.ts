import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
    const wizard = scriptedTerminal(['', '', 'llama3', ''], ['openai-compatible', 'No key', 'Yes']);
    await runConfigCommand([], wizard.term, { env: {} });
    expect(saved()).toEqual({ profiles: { local: { provider: 'openai-compatible', model: 'llama3', baseURL: 'http://localhost:11434/v1' } }, default: 'local' });
    expect(wizard.questions).toEqual(['Base URL [http://localhost:11434/v1]: ', 'Model: ', 'Model: ', 'Profile name [local]: ']);
    expect(wizard.menus.map((menu) => [menu.title, menu.initial])).toEqual([['Provider', 0], ['API key', 2], ['Tool calls', 0]]);
    expect(wizard.menus[1]!.labels).toEqual(['Environment variable', 'Enter the key', 'No key']);
    expect(wizard.opened()).toBe(1);
    expect(wizard.text()).toContain(`Saved "local" to ${configFile()}`);
    expect(wizard.text()).toContain('Start with: brain');
  });

  it('stores only the name of a key variable, and says when it is not set', async () => {
    writeConfig({ profiles: { other: { provider: 'openai', model: 'x' } }, default: 'other' });
    const wizard = scriptedTerminal(['', 'claude-x', '$', 'env:MY_KEY', ''], ['anthropic', 'Environment variable', 'No', 'No']);
    await runConfigCommand(['add'], wizard.term, { env: {} });
    expect(saved().profiles.anthropic).toEqual({ provider: 'anthropic', model: 'claude-x', apiKey: 'env:MY_KEY', tools: false });
    expect(saved().default).toBe('other');
    expect(wizard.questions).toContain('Variable name [ANTHROPIC_API_KEY]: ');
    expect(wizard.text()).toContain('Note: MY_KEY is not set in this terminal right now.');
    expect(wizard.menus.at(-1)).toMatchObject({ title: 'Use as default profile?', initial: 1 });
    expect(wizard.text()).toContain('Start with: brain --profile anthropic');
  });

  it('takes the suggested variable, and asks again before replacing a profile', async () => {
    writeConfig({ profiles: { openai: { provider: 'openai', model: 'old' }, other: { provider: 'google', model: 'x' } }, default: 'openai' });
    const wizard = scriptedTerminal(['https://proxy/v1', 'gpt-x', '', '', 'openai'], ['openai', 'Environment variable', 'Yes', 'Yes', 'Yes']);
    await runConfigCommand(['add'], wizard.term, { env: { OPENAI_API_KEY: 'set' } });
    expect(saved().profiles.openai).toEqual({ provider: 'openai', model: 'gpt-x', baseURL: 'https://proxy/v1', apiKey: 'env:OPENAI_API_KEY' });
    expect(wizard.text()).not.toContain('Note:');
    // The suggested name is taken, so none is offered.
    expect(wizard.questions.at(-2)).toBe('Profile name: ');
    expect(wizard.menus.map((menu) => [menu.title, menu.initial]).slice(-2)).toEqual([['Profile "openai" exists. Overwrite?', 1], ['Use as default profile?', 0]]);
    expect(saved().default).toBe('openai');
  });

  it('keeps a profile the user does not want replaced', async () => {
    writeConfig({ profiles: { google: { provider: 'google', model: 'old' } } });
    const wizard = scriptedTerminal(['', 'gemini', 'key-123', 'google'], ['google', 'Enter the key', 'Yes', 'No']);
    await expect(runConfigCommand(['add'], wizard.term, { env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    expect(saved().profiles.google).toEqual({ provider: 'google', model: 'old' });
  });

  it('stores a key that is entered, asking until there is one', async () => {
    const wizard = scriptedTerminal(['', 'gemini', '', 'key-123', 'g'], ['google', 'Enter the key', 'Yes']);
    await runConfigCommand(['add'], wizard.term, { env: {} });
    expect(saved().profiles.g).toEqual({ provider: 'google', model: 'gemini', apiKey: 'key-123' });
  });

  it('sets up Azure by resource name or by address, and needs one of them', async () => {
    const byName = scriptedTerminal(['my-resource', 'deploy-1', 'az'], ['azure', 'No key', 'Yes']);
    await runConfigCommand(['add'], byName.term, { env: {} });
    expect(saved().profiles.az).toEqual({ provider: 'azure', model: 'deploy-1', resourceName: 'my-resource' });
    expect(byName.questions).toContain('Deployment name: ');
    expect(byName.menus[1]!.initial).toBe(0);

    const byAddress = scriptedTerminal(['', 'https://az.example/openai', 'deploy-2', 'az2'], ['azure', 'No key', 'Yes', 'No']);
    await runConfigCommand(['add'], byAddress.term, { env: {} });
    expect(saved().profiles.az2).toEqual({ provider: 'azure', model: 'deploy-2', baseURL: 'https://az.example/openai' });

    const neither = scriptedTerminal(['', ''], ['azure']);
    await expect(runConfigCommand(['add'], neither.term, { env: {} })).rejects.toThrow(new ConfigError('Azure needs a resource name or a base URL.'));
  });

  it('sets up Bedrock with the AWS sign-in or a Bedrock key, suggesting the region of the environment', async () => {
    const aws = scriptedTerminal(['', 'anthropic.claude', 'work', 'aws'], ['bedrock', 'AWS credentials', 'Yes']);
    await runConfigCommand(['add'], aws.term, { env: { AWS_REGION: 'eu-west-1', AWS_DEFAULT_REGION: 'us-west-2' } });
    expect(saved().profiles.aws).toEqual({ provider: 'bedrock', model: 'anthropic.claude', region: 'eu-west-1', awsProfile: 'work' });
    expect(aws.menus[1]).toMatchObject({ title: 'Sign-in', initial: 2, labels: ['Bedrock API key in an environment variable', 'Enter a Bedrock API key', 'AWS credentials'] });
    expect(aws.questions).toContain('Model or inference profile ID: ');

    const fallback = scriptedTerminal(['', 'm', '', 'b2'], ['bedrock', 'AWS credentials', 'Yes', 'Yes']);
    await runConfigCommand(['add'], fallback.term, { env: { AWS_DEFAULT_REGION: 'us-west-2' } });
    expect(saved().profiles.b2).toEqual({ provider: 'bedrock', model: 'm', region: 'us-west-2' });

    const keyed = scriptedTerminal(['', 'm', 'bedrock-key', 'b3'], ['bedrock', 'Enter a Bedrock API key', 'Yes', 'Yes']);
    await runConfigCommand(['add'], keyed.term, { env: {} });
    expect(saved().profiles.b3).toEqual({ provider: 'bedrock', model: 'm', region: 'us-east-1', apiKey: 'bedrock-key' });
    expect(keyed.questions[0]).toBe('AWS region [us-east-1]: ');
  });

  it('can be cancelled at any question or menu, also with Ctrl+C', async () => {
    const atMenu = scriptedTerminal([], [null]);
    await expect(runConfigCommand(['add'], atMenu.term, { env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    const atQuestion = scriptedTerminal([null], ['openai']);
    await expect(runConfigCommand(['add'], atQuestion.term, { env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    const byKey = scriptedTerminal([CTRL_C], ['openai']);
    await expect(runConfigCommand(['add'], byKey.term, { env: {} })).rejects.toThrow(new ConfigError('Cancelled.'));
    expect(byKey.cancelled()).toBe(1);
  });

  it('needs a terminal', async () => {
    const wizard = scriptedTerminal([], [], false);
    await expect(runConfigCommand(['add'], wizard.term)).rejects.toThrow(`\`brain config\` needs a terminal. You can also edit ${configFile()} directly.`);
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
      `\n* = default   file: ${configFile()}`,
    ]);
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
    await expect(runConfigCommand(['frobnicate'], term)).rejects.toThrow('Unknown config action "frobnicate". Use: add, list, path, default <name>, remove <name>.');
  });
});
