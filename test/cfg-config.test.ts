import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { asEffort, awsConfigRegion, ConfigError, configDir, configPath, loadConfig, resolveApiKey, resolveProfile, saveConfig, type Config } from '../src/config.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-config-');

describe('where the config is', () => {
  it('is BRAIN_CONFIG_DIR, or else ~/.brain', () => {
    expect(configDir()).toBe(scratch.config);
    expect(configPath()).toBe(join(scratch.config, 'config.json'));
    vi.stubEnv('BRAIN_CONFIG_DIR', '');
    expect(configDir()).toBe(join(homedir(), '.brain'));
  });
});

describe('loadConfig and saveConfig', () => {
  it('gives a config without profiles when there is no file', () => {
    expect(loadConfig()).toEqual({ profiles: {} });
  });

  it('keeps every setting of the file and adds the profiles when they are missing', () => {
    scratch.write('config/config.json', JSON.stringify({ default: 'x', theme: 'light' }));
    expect(loadConfig()).toEqual({ default: 'x', theme: 'light', profiles: {} });
  });

  it('says which file cannot be read, and why', () => {
    const file = scratch.write('config/config.json', '{ nope');
    expect(() => loadConfig()).toThrow(ConfigError);
    expect(() => loadConfig()).toThrow(`Cannot parse ${file}:`);
    for (const text of ['[]', '"text"', 'null', '3']) {
      scratch.write('config/config.json', text);
      expect(() => loadConfig()).toThrow(`Cannot parse ${file}: it is not a JSON object.`);
    }
  });

  it('writes the config so that it reads back the same, private where the system allows', () => {
    const config: Config = { default: 'local', profiles: { local: { provider: 'openai-compatible', model: 'm', baseURL: 'http://127.0.0.1:1/v1' } } };
    saveConfig(config, 'linux');
    expect(readFileSync(configPath(), 'utf8')).toBe(`${JSON.stringify(config, null, 2)}\n`);
    expect(loadConfig()).toEqual(config);
    if (process.platform !== 'win32') expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    // On Windows the mode cannot be set; writing works all the same.
    saveConfig({ profiles: {} }, 'win32');
    expect(loadConfig()).toEqual({ profiles: {} });
  });
});

describe('asEffort', () => {
  it('reads the levels in any case and with spaces, and nothing else', () => {
    expect(asEffort(' HIGH ')).toBe('high');
    expect(asEffort('max')).toBe('max');
    expect(asEffort('auto')).toBeUndefined();
    expect(asEffort('extreme')).toBeUndefined();
    expect(asEffort(3)).toBeUndefined();
  });
});

describe('resolveApiKey', () => {
  it('takes a key as it is and reads "env:NAME" from the environment', () => {
    expect(resolveApiKey(undefined)).toBeUndefined();
    expect(resolveApiKey('')).toBeUndefined();
    expect(resolveApiKey('sk-1')).toBe('sk-1');
    expect(resolveApiKey('env:MY_KEY', { MY_KEY: 'secret' })).toBe('secret');
  });

  it('says which variable is missing', () => {
    expect(() => resolveApiKey('env:MISSING', {})).toThrow(new ConfigError('Environment variable MISSING is not set (referenced as apiKey "env:MISSING").'));
  });

  it('reads the real environment by default', () => {
    vi.stubEnv('BRAIN_CFG_TEST_KEY', 'from-env');
    expect(resolveApiKey('env:BRAIN_CFG_TEST_KEY')).toBe('from-env');
  });
});

describe('awsConfigRegion', () => {
  const awsConfig = ['[default]', 'region = eu-west-1', '', '[profile work]', 'output = json', 'region=us-west-2', '[profile empty]', 'output = text'].join('\r\n');

  it('reads the region of a profile from the file AWS_CONFIG_FILE names', () => {
    const file = scratch.write('aws/config', awsConfig);
    const env = { AWS_CONFIG_FILE: file };
    expect(awsConfigRegion('default', env)).toBe('eu-west-1');
    expect(awsConfigRegion('work', env)).toBe('us-west-2');
    expect(awsConfigRegion('empty', env)).toBeUndefined();
    expect(awsConfigRegion('unknown', env)).toBeUndefined();
  });

  it('reads ~/.aws/config without AWS_CONFIG_FILE, and gives nothing without a file', () => {
    scratch.write('home/.aws/config', awsConfig);
    expect(awsConfigRegion('work', {}, scratch.at('home'))).toBe('us-west-2');
    expect(awsConfigRegion('work', {}, scratch.at('nobody'))).toBeUndefined();
  });
});

describe('resolveProfile', () => {
  const config: Config = {
    default: 'local',
    profiles: {
      local: { provider: 'openai-compatible', model: 'llama', baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'k', contextWindow: 8000 },
      cloud: { provider: 'anthropic', model: 'claude' },
      azure: { provider: 'azure', model: 'gpt', resourceName: 'res' },
      bedrock: { provider: 'bedrock', model: 'nova', region: 'eu-central-1' },
      bedrockPlain: { provider: 'bedrock', model: 'nova', awsProfile: 'work' },
    },
  };
  const noEnv = { AWS_CONFIG_FILE: '' };

  it('uses the default profile, with its name', () => {
    expect(resolveProfile(config, {}, noEnv)).toEqual({ ...config.profiles.local, name: 'local' });
  });

  it('lets flags win over environment variables, and those over the profile', () => {
    const env = { BRAIN_PROFILE: 'cloud', BRAIN_MODEL: 'env-model', BRAIN_API_KEY: 'env-key', BRAIN_BASE_URL: 'http://env/v1', BRAIN_PROVIDER: 'openai' };
    expect(resolveProfile(config, {}, env)).toMatchObject({ name: 'cloud', provider: 'openai', model: 'env-model', apiKey: 'env-key', baseURL: 'http://env/v1' });
    const chosen = { model: 'flag-model', apiKey: 'flag-key', baseURL: 'http://flag/v1', provider: 'openai-compatible', contextWindow: 2000 };
    expect(resolveProfile(config, { profile: 'local', ...chosen }, env)).toEqual({ ...config.profiles.local, name: 'local', ...chosen });
  });

  it('takes an empty environment variable as unset', () => {
    expect(resolveProfile(config, {}, { BRAIN_PROFILE: '', BRAIN_MODEL: '' })).toMatchObject({ name: 'local', model: 'llama' });
  });

  it('runs without a profile from flags alone; a base URL means an OpenAI-compatible server', () => {
    expect(resolveProfile({ profiles: {} }, { baseURL: 'http://127.0.0.1:1/v1', model: 'm' }, {})).toEqual({
      name: undefined,
      provider: 'openai-compatible',
      model: 'm',
      baseURL: 'http://127.0.0.1:1/v1',
      apiKey: undefined,
      contextWindow: undefined,
    });
  });

  it('names the profiles there are when the one asked for is missing', () => {
    expect(() => resolveProfile(config, { profile: 'nope' }, {})).toThrow('Profile "nope" not found. Available: local, cloud, azure, bedrock, bedrockPlain');
    expect(() => resolveProfile({ profiles: {} }, { profile: 'nope' }, {})).toThrow('Profile "nope" not found. No profiles yet, run `brain config`.');
  });

  it('says what is missing', () => {
    expect(() => resolveProfile({ profiles: {} }, {}, {})).toThrow(/^No model configured yet\./);
    expect(() => resolveProfile({ profiles: {} }, { model: 'm' }, {})).toThrow('No provider given. Pass --provider or --base-url.');
    expect(() => resolveProfile({ profiles: {} }, { provider: 'openai' }, {})).toThrow('No model given. Pass --model <name> or set it in the profile.');
    expect(() => resolveProfile({ profiles: {} }, { provider: 'nonsense', model: 'm' }, {})).toThrow(
      'Unknown provider "nonsense". Use one of: openai-compatible, openai, anthropic, google, azure, bedrock',
    );
    expect(() => resolveProfile({ profiles: {} }, { provider: 'openai-compatible', model: 'm' }, {})).toThrow('Provider "openai-compatible" needs a base URL');
    expect(() => resolveProfile({ profiles: {} }, { provider: 'azure', model: 'm' }, {})).toThrow('Provider "azure" needs "baseURL" or "resourceName".');
  });

  it('accepts Azure with a resource name or a base URL', () => {
    expect(resolveProfile(config, { profile: 'azure' }, {})).toMatchObject({ provider: 'azure', resourceName: 'res' });
    expect(resolveProfile({ profiles: {} }, { provider: 'azure', model: 'm', baseURL: 'https://x' }, {})).toMatchObject({ provider: 'azure', baseURL: 'https://x' });
  });

  it('checks the context window', () => {
    for (const contextWindow of [999, 1500.5, Number.NaN]) {
      expect(() => resolveProfile(config, { contextWindow }, {})).toThrow('The context window must be a whole number of tokens, at least 1000.');
    }
    expect(resolveProfile(config, { contextWindow: 1000 }, {}).contextWindow).toBe(1000);
  });

  it('looks for the Bedrock region where the AWS tools look, and falls back to us-east-1', () => {
    const file = scratch.write('aws/config', '[default]\nregion = ap-south-1\n[profile work]\nregion = sa-east-1\n[profile other]\nregion = ca-central-1\n');
    expect(resolveProfile(config, { profile: 'bedrock' }, { AWS_REGION: 'x' }).region).toBe('eu-central-1');
    expect(resolveProfile(config, { profile: 'bedrockPlain' }, { AWS_REGION: 'us-west-1', AWS_DEFAULT_REGION: 'y' }).region).toBe('us-west-1');
    expect(resolveProfile(config, { profile: 'bedrockPlain' }, { AWS_DEFAULT_REGION: 'eu-north-1' }).region).toBe('eu-north-1');
    expect(resolveProfile(config, { profile: 'bedrockPlain' }, { AWS_CONFIG_FILE: file }).region).toBe('sa-east-1');
    const plain = { profiles: {} };
    expect(resolveProfile(plain, { provider: 'bedrock', model: 'm' }, { AWS_CONFIG_FILE: file, AWS_PROFILE: 'other' }).region).toBe('ca-central-1');
    expect(resolveProfile(plain, { provider: 'bedrock', model: 'm' }, { AWS_CONFIG_FILE: file }).region).toBe('ap-south-1');
    expect(resolveProfile(plain, { provider: 'bedrock', model: 'm' }, { AWS_CONFIG_FILE: scratch.at('none') }).region).toBe('us-east-1');
  });

  it('reads the real environment by default', () => {
    vi.stubEnv('BRAIN_PROFILE', 'cloud');
    expect(resolveProfile(config).name).toBe('cloud');
  });
});
