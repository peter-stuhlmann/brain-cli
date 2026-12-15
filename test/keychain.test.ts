import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, resolveApiKey } from '../src/config.js';
import { runConfigCommand, type ConfigureTerminal } from '../src/configure.js';
import { currentKeychain, dropFromKeychain, forgetKeychain, keepInKeychain, keyFromKeychain, systemKeychain, useKeychain, type Keychain, type Ran } from '../src/keychain.js';
import type { Choice } from '../src/ui.js';
import { removeDir } from './helpers.js';

/** API keys in the keychain of the system: the programs that are asked, and what brain config does with it. */

/** A keychain in memory that counts how often it is read. */
function memoryKeychain(): Keychain & { entries: Map<string, string>; reads: number } {
  const entries = new Map<string, string>();
  const keychain = {
    label: 'the test keychain',
    entries,
    reads: 0,
    get: (account: string) => {
      keychain.reads++;
      return entries.get(account);
    },
    set: (account: string, secret: string) => void entries.set(account, secret),
    remove: (account: string) => void entries.delete(account),
  };
  return keychain;
}

/** A runner that notes what it was asked and answers as `answer` says. */
function recorder(answer: (file: string, args: string[], input?: string) => Partial<Ran> = () => ({})) {
  const calls: Array<{ file: string; args: string[]; input?: string }> = [];
  const run = (file: string, args: string[], input?: string): Ran => {
    calls.push({ file, args, input });
    return { status: 0, stdout: '', stderr: '', ...answer(file, args, input) };
  };
  return { run, calls };
}

afterEach(() => void useKeychain(null));

describe('the keychains of the systems', () => {
  it('Windows: the password vault through PowerShell; name and key come on the input', () => {
    const { run, calls } = recorder((_file, args, input) => (args.at(-1)!.includes('RetrievePassword') ? (input === 'there' ? { stdout: 'sk-123' } : { status: 3 }) : {}));
    const keychain = systemKeychain('win32', () => false, run)!;
    expect(keychain.label).toBe('the Windows Credential Manager');
    expect([keychain.get('there'), keychain.get('gone')]).toEqual(['sk-123', undefined]);
    keychain.set('work', 'sk-secret');
    keychain.remove('work');
    expect(calls.every((call) => call.file === 'powershell.exe' && !call.args.join(' ').includes('sk-secret'))).toBe(true);
    expect(calls[2]!.input).toBe('work\nsk-secret');
    expect(calls[2]!.args.at(-1)).toContain('PasswordCredential');
    expect(calls[3]!.args.at(-1)).toContain('$vault.Remove');
    const refusing = systemKeychain('win32', () => false, () => ({ status: 1, stdout: '', stderr: 'Access denied\nmore' }))!;
    expect(() => refusing.set('a', 'b')).toThrow('the Windows Credential Manager did not take the key: Access denied');
    expect(systemKeychain('win32', () => false, () => ({ status: 0, stdout: '', stderr: '' }))!.get('empty')).toBeUndefined();
  });

  it('macOS: security, with the key on its input in interactive mode', () => {
    const { run, calls } = recorder((_file, args) => (args[0] === 'find-generic-password' ? { stdout: 'sk-mac\n' } : {}));
    expect(systemKeychain('darwin', () => false, run)).toBeUndefined();
    const keychain = systemKeychain('darwin', () => true, run)!;
    expect(keychain.get('work')).toBe('sk-mac');
    keychain.set('my "work"', 'a\\b"c');
    keychain.remove('work');
    expect(calls[1]).toEqual({ file: 'security', args: ['-i'], input: 'add-generic-password -U -s brain-cli -a "my \\"work\\"" -w "a\\\\b\\"c"\n' });
    expect(calls[2]!.args).toEqual(['delete-generic-password', '-s', 'brain-cli', '-a', 'work']);
    const empty = systemKeychain('darwin', () => true, () => ({ status: 0, stdout: '\n', stderr: '' }))!;
    expect(empty.get('x')).toBeUndefined();
    const failing = systemKeychain('darwin', () => true, () => ({ status: 44, stdout: '', stderr: '' }))!;
    expect(failing.get('x')).toBeUndefined();
    expect(() => failing.set('x', 'y')).toThrow('the macOS keychain did not take the key: exit code 44');
  });

  it('Linux: secret-tool, where it is installed', () => {
    const { run, calls } = recorder((_file, args) => (args[0] === 'lookup' ? { stdout: 'sk-linux\n' } : {}));
    expect(systemKeychain('linux', () => false, run)).toBeUndefined();
    const keychain = systemKeychain('linux', () => true, run)!;
    expect(keychain.get('work')).toBe('sk-linux');
    keychain.set('work', 'sk-l');
    keychain.remove('work');
    expect(calls[1]).toEqual({ file: 'secret-tool', args: ['store', '--label=brain: work', 'service', 'brain-cli', 'account', 'work'], input: 'sk-l' });
    expect(calls[2]!.args).toEqual(['clear', 'service', 'brain-cli', 'account', 'work']);
    const failing = systemKeychain('linux', () => true, () => ({ status: 1, stdout: '', stderr: 'no keyring' }))!;
    expect(failing.get('x')).toBeUndefined();
    expect(() => failing.set('x', 'y')).toThrow('no keyring');
    expect(systemKeychain('linux', () => true, () => ({ status: 0, stdout: '', stderr: '' }))!.get('x')).toBeUndefined();
  });

  it('runs the real programs: one that is not there gives nothing', () => {
    // secret-tool is not installed here (on Windows never), so the program cannot be started.
    const missing = systemKeychain('linux', () => true)!;
    expect(missing.get('x')).toBeUndefined();
    // Asked whether secret-tool is on the PATH, which it is not here either.
    expect(systemKeychain('linux')).toBeUndefined();
  });

  it('looks for the keychain of the system once, and again after forgetKeychain', () => {
    forgetKeychain();
    let looked = 0;
    const find = () => {
      looked++;
      return undefined;
    };
    expect(currentKeychain(find)).toBeUndefined();
    expect(currentKeychain(find)).toBeUndefined();
    expect(looked).toBe(1);
    forgetKeychain();
    const keychain = memoryKeychain();
    expect(currentKeychain(() => keychain)).toBe(keychain);
    expect(currentKeychain()).toBe(keychain);
  });

  it('finds the programs on the PATH by default; on Windows it asks the real vault for an entry that is not there', () => {
    const found = systemKeychain();
    if (process.platform === 'win32') {
      // Only read: nothing is written to the vault of this computer.
      expect(found!.get(`brain-test-missing-${process.pid}`)).toBeUndefined();
    } else expect(found === undefined || typeof found.label === 'string').toBe(true);
  });
});

describe('keys in the keychain', () => {
  it('are read once per session, filed, and taken out again', () => {
    const keychain = memoryKeychain();
    keychain.entries.set('work', 'sk-work');
    expect(useKeychain(keychain)).toBeUndefined();
    expect(currentKeychain()).toBe(keychain);
    expect([keyFromKeychain('work'), keyFromKeychain('work'), keyFromKeychain('none')]).toEqual(['sk-work', 'sk-work', undefined]);
    expect(keychain.reads).toBe(2);
    expect(keepInKeychain('new', 'sk-new')).toBe('keychain:new');
    expect(keyFromKeychain('new')).toBe('sk-new');
    expect(keychain.reads).toBe(2);
    dropFromKeychain('new');
    expect(keychain.entries.has('new')).toBe(false);
    expect(keyFromKeychain('new')).toBeUndefined();
    expect(resolveApiKey('keychain:work')).toBe('sk-work');
    expect(() => resolveApiKey('keychain:gone')).toThrow(new ConfigError('The key "gone" is not in the keychain of this system (referenced as apiKey "keychain:gone"). Enter it again with: brain config'));
  });

  it('cannot be filed without a keychain', () => {
    useKeychain(null);
    expect(() => keepInKeychain('x', 'y')).toThrow('This system has no keychain brain can use.');
    dropFromKeychain('x');
    expect(keyFromKeychain('x')).toBeUndefined();
  });
});

describe('brain config and the keychain', () => {
  let dir: string;
  let saved: string | undefined;
  const configFile = () => join(dir, 'config.json');
  const config = () => JSON.parse(readFileSync(configFile(), 'utf8'));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brain-keychain-'));
    saved = process.env.BRAIN_CONFIG_DIR;
    process.env.BRAIN_CONFIG_DIR = dir;
  });
  afterEach(async () => {
    process.env.BRAIN_CONFIG_DIR = saved;
    await removeDir(dir);
  });

  /** A terminal that answers the wizard from a script. */
  const wizard = (answers: string[], picks: string[]) => {
    const logs: string[] = [];
    const menus: Array<{ title: string; initial: number; labels: string[] }> = [];
    const term: ConfigureTerminal = {
      interactive: true,
      open: () => undefined,
      log: (text = '') => void logs.push(text.replace(/\x1b\[[0-9;]*m/g, '')),
      question: async () => answers.shift() ?? null,
      select: async <T,>(title: string, choices: Choice<T>[], initial = 0) => {
        menus.push({ title, initial, labels: choices.map((choice) => choice.label) });
        const wanted = picks.shift();
        return choices.find((choice) => choice.label === wanted)?.value ?? null;
      },
      cancelQuestion: () => true,
    };
    return { term, logs, menus };
  };

  it('a key that is entered can be kept in the keychain; the config holds only where it is', async () => {
    const keychain = memoryKeychain();
    const probed: Array<string | undefined> = [];
    const probe = async (profile: { apiKey?: string }) => {
      probed.push(profile.apiKey);
      return { capabilities: { checked: 'd' }, imageModels: [], voiceModels: [] };
    };
    const run = wizard(['', 'gpt-x', 'sk-typed', 'work'], ['openai', 'Enter the key, kept in the keychain']);
    await runConfigCommand([], run.term, { env: {}, probe, keychain });
    expect(run.menus[1]).toMatchObject({ initial: 0, labels: ['Environment variable', 'Enter the key, kept in the keychain', 'Enter the key', 'No key'] });
    expect(config().profiles.work.apiKey).toBe('keychain:work');
    expect(readFileSync(configFile(), 'utf8')).not.toContain('sk-typed');
    expect(keychain.entries.get('work')).toBe('sk-typed');
    expect(probed).toEqual(['sk-typed']);
    // For a local server the last choice, no key, comes first.
    const local = wizard(['', 'llama', 'loc'], ['openai-compatible', 'No key', 'No']);
    await runConfigCommand([], local.term, { env: {}, probe, keychain });
    expect(local.menus[1]!.initial).toBe(3);
    // Removing the profile takes the key out of the keychain.
    await runConfigCommand(['remove', 'work'], run.term, { keychain });
    expect(keychain.entries.has('work')).toBe(false);
    await runConfigCommand(['remove', 'loc'], run.term, { keychain });
  });

  it('keeps the key of the web search in the keychain, replaces it there, and takes it out when it is no longer used', async () => {
    const keychain = memoryKeychain();
    const run = wizard(['tvly-secret'], ['Tavily', 'Enter the key, kept in the keychain']);
    await runConfigCommand(['search'], run.term, { env: {}, keychain });
    expect(run.menus[1]!.labels).toEqual(['Environment variable', 'Enter the key, kept in the keychain', 'Enter the key', 'No key']);
    expect(config().search).toEqual({ provider: 'tavily', apiKey: 'keychain:search.apiKey' });
    expect(readFileSync(configFile(), 'utf8')).not.toContain('tvly-secret');
    expect(keychain.entries.get('search.apiKey')).toBe('tvly-secret');
    await runConfigCommand(['search'], wizard(['brave-secret'], ['Brave Search', 'Enter the key, kept in the keychain']).term, { env: {}, keychain });
    expect(keychain.entries.get('search.apiKey')).toBe('brave-secret');
    await runConfigCommand(['search'], wizard([], ['DuckDuckGo']).term, { env: {}, keychain });
    expect(keychain.entries.has('search.apiKey')).toBe(false);
    expect(config().search).toBeUndefined();
    // A key of the keychain the config names by hand is someone else's: it stays.
    keychain.entries.set('work', 'sk-work');
    writeFileSync(configFile(), JSON.stringify({ profiles: {}, search: { provider: 'brave', apiKey: 'keychain:work' } }));
    await runConfigCommand(['search'], wizard([], ['DuckDuckGo']).term, { env: {}, keychain });
    expect(keychain.entries.get('work')).toBe('sk-work');
  });

  it('brain config keychain moves a key of the web search written into the config file as well', async () => {
    const keychain = memoryKeychain();
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ profiles: { a: { provider: 'openai', model: 'm', apiKey: 'env:A' } }, search: { provider: 'tavily', apiKey: 'tvly-plain' } }));
    const run = wizard([], []);
    await runConfigCommand(['keychain'], run.term, { keychain });
    expect(config().search).toEqual({ provider: 'tavily', apiKey: 'keychain:search.apiKey' });
    expect(keychain.entries.get('search.apiKey')).toBe('tvly-plain');
    expect(run.logs[0]).toBe('Moved the key of the web search into the test keychain.');
    await runConfigCommand(['keychain'], run.term, { keychain });
    expect(run.logs.at(-1)).toBe('No key is written into the config file; nothing to move.');
  });

  it('brain config keychain moves the keys of the config file into the keychain', async () => {
    const keychain = memoryKeychain();
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ profiles: { a: { provider: 'openai', model: 'm', apiKey: 'sk-a' }, b: { provider: 'openai', model: 'm', apiKey: 'env:B' }, c: { provider: 'openai', model: 'm' }, d: { provider: 'openai', model: 'm', apiKey: 'keychain:d' } } }));
    const run = wizard([], []);
    await runConfigCommand(['keychain'], run.term, { keychain });
    expect(config().profiles).toMatchObject({ a: { apiKey: 'keychain:a' }, b: { apiKey: 'env:B' }, d: { apiKey: 'keychain:d' } });
    expect(keychain.entries.get('a')).toBe('sk-a');
    expect(run.logs[0]).toBe('Moved the key of "a" into the test keychain.');
    await runConfigCommand(['keychain'], run.term, { keychain });
    expect(run.logs.at(-1)).toBe('No key is written into the config file; nothing to move.');
    await runConfigCommand(['list'], run.term, { keychain });
    expect(run.logs).toContain('    apiKey:   keychain:a');
    await expect(runConfigCommand(['keychain'], run.term, { keychain: null })).rejects.toThrow('This system has no keychain brain can use.');
  });
});
