import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentOptions } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { exactCommand, runCommand, type ReplContext } from '../src/commands.js';
import { resolveProfile, type ResolvedProfile } from '../src/config.js';
import { Scheduler } from '../src/cron.js';
import { purge, purgeTargets, renderChecks, runChecks, type Check } from '../src/doctor.js';
import { HeadlessOutput, readInputLine, toBlocks } from '../src/headless.js';
import { McpHub } from '../src/mcp.js';
import type { Choice } from '../src/menu.js';
import { loadPolicy, managedInstructions, overlay, policyPath, PolicyError, type PolicySources } from '../src/policy.js';
import { getSetting, mergeSettings, parseSettingsFlag, parseSources, readSettingValue, SETTINGS, SettingsError, setLocalSetting, setUserSetting } from '../src/settings.js';
import { StatusLine, type StatusInput } from '../src/statusline.js';
import { loadOutputStyles } from '../src/styles.js';
import { FakeModel, fromSubAgent, removeDir, silentTerminal } from './helpers.js';

/**
 * The features of v0.7 tried module by module: the administrator's settings, the layering of
 * settings, the commands of the session, the status line, `doctor` and the headless output.
 */

const model = new FakeModel();
let workDir: string;
const configDir = () => join(workDir, '.brain-config');
const never = () => new AbortController().signal;
const until = async (condition: () => boolean, ms = 8000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

let savedConfigDir: string | undefined;
beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-v07u-'));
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
// The administrator's settings

describe('loadPolicy', () => {
  const sources = (values: { HKLM?: string; HKCU?: string; preferences?: string } = {}) => {
    const asked: string[] = [];
    const fake: PolicySources = {
      registry: (root) => {
        asked.push(root);
        return values[root];
      },
      preferences: () => {
        asked.push('preferences');
        return values.preferences;
      },
    };
    return { fake, asked };
  };

  it('is undefined without a file, and reads only the file it is given', () => {
    const { fake, asked } = sources({ HKLM: '{"model":"from-registry"}', preferences: '{"model":"x"}' });
    expect(loadPolicy(join(workDir, 'none.json'), 'win32', fake)).toBeUndefined();
    const file = join(workDir, 'managed-settings.json');
    writeFileSync(file, JSON.stringify({ model: 'from-file' }));
    expect(loadPolicy(file, 'win32', fake)).toEqual({ model: 'from-file' });
    expect(loadPolicy(file, 'darwin', fake)).toEqual({ model: 'from-file' });
    expect(asked).toEqual([]); // a file of its own: the device management is not asked
  });

  it('lays the files of managed-settings.d over the file, in the order of their names', () => {
    const file = join(workDir, 'managed-settings.json');
    const drop = join(workDir, 'managed-settings.d');
    mkdirSync(drop);
    writeFileSync(file, JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] }, companyAnnouncements: ['base'], model: 'base' }));
    writeFileSync(join(drop, '20-last.json'), JSON.stringify({ model: 'last' }));
    writeFileSync(join(drop, '10-more.json'), JSON.stringify({ permissions: { deny: ['WebFetch'], ask: ['Edit'] }, companyAnnouncements: ['more', 'base'], allowManagedHooksOnly: true }));
    writeFileSync(join(drop, '05-first.JSON'), JSON.stringify({ model: 'first' }));
    writeFileSync(join(drop, '.hidden.json'), '{ broken');
    writeFileSync(join(drop, 'notes.txt'), 'not json');
    expect(loadPolicy(file, 'linux')).toEqual({
      permissions: { deny: ['Bash(rm:*)', 'WebFetch'], ask: ['Edit'] },
      companyAnnouncements: ['base', 'more'],
      model: 'last',
      allowManagedHooksOnly: true,
    });
    // The folder alone is enough.
    rmSync(file);
    expect(loadPolicy(file, 'linux')).toMatchObject({ model: 'last', allowManagedHooksOnly: true });
  });

  it('stops with a PolicyError for what cannot be read', () => {
    const file = join(workDir, 'managed-settings.json');
    writeFileSync(file, '{ broken');
    expect(() => loadPolicy(file, 'linux')).toThrow(PolicyError);
    writeFileSync(file, '\uFEFF{"model":"with a byte order mark"}');
    expect(loadPolicy(file, 'linux')).toEqual({ model: 'with a byte order mark' });
    writeFileSync(file, 'null');
    expect(() => loadPolicy(file, 'linux')).toThrow('it is not a JSON object');
    writeFileSync(file, '{}');
    mkdirSync(join(workDir, 'managed-settings.d'));
    writeFileSync(join(workDir, 'managed-settings.d', 'bad.json'), '[1, 2');
    let error: unknown;
    try {
      loadPolicy(file, 'linux');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PolicyError);
    expect((error as Error).message).toContain(join(workDir, 'managed-settings.d', 'bad.json'));
    expect((error as Error).message).toContain('Ask the administrator to fix them.');
  });

  describe('on Windows: the registry', () => {
    let savedProgramFiles: string | undefined;
    let standard: string;
    beforeEach(() => {
      // policyPath() puts the file below %ProgramFiles%: point it at the test folder.
      savedProgramFiles = process.env.ProgramFiles;
      process.env.ProgramFiles = join(workDir, 'Program Files');
      standard = policyPath('win32');
      expect(standard).toBe(join(workDir, 'Program Files', 'brain', 'managed-settings.json'));
    });
    afterEach(() => {
      if (savedProgramFiles === undefined) delete process.env.ProgramFiles;
      else process.env.ProgramFiles = savedProgramFiles;
    });

    it('HKLM wins over the file', () => {
      mkdirSync(join(workDir, 'Program Files', 'brain'), { recursive: true });
      writeFileSync(standard, JSON.stringify({ model: 'from-file' }));
      const { fake } = sources({ HKLM: '{"model":"from-hklm"}', HKCU: '{"model":"from-hkcu"}' });
      expect(loadPolicy(standard, 'win32', fake)).toEqual({ model: 'from-hklm' });
    });

    it('HKCU counts only when there is neither HKLM nor a file', () => {
      const { fake, asked } = sources({ HKCU: '{"model":"from-hkcu"}' });
      expect(loadPolicy(standard, 'win32', fake)).toEqual({ model: 'from-hkcu' });
      expect(asked).toEqual(['HKLM', 'HKCU']);
      mkdirSync(join(workDir, 'Program Files', 'brain'), { recursive: true });
      writeFileSync(standard, JSON.stringify({ model: 'from-file' }));
      expect(loadPolicy(standard, 'win32', fake)).toEqual({ model: 'from-file' });
      expect(loadPolicy(standard, 'win32', sources().fake)).toEqual({ model: 'from-file' });
      rmSync(standard);
      expect(loadPolicy(standard, 'win32', sources().fake)).toBeUndefined();
    });

    it('stops at a registry value that is not JSON', () => {
      expect(() => loadPolicy(standard, 'win32', sources({ HKLM: '{ nope' }).fake)).toThrow(/HKLM\\SOFTWARE\\Policies\\brain/);
      expect(() => loadPolicy(standard, 'win32', sources({ HKCU: '"text"' }).fake)).toThrow(PolicyError);
    });
  });

  it('on macOS: the managed preferences win over the file, and the registry is not asked', () => {
    const standard = policyPath('darwin');
    const { fake, asked } = sources({ preferences: '{"model":"from-preferences"}', HKCU: '{"model":"x"}' });
    expect(loadPolicy(standard, 'darwin', fake)).toEqual({ model: 'from-preferences' });
    expect(asked).toEqual(['preferences']);
    const none = sources({ HKCU: '{"model":"x"}' });
    expect(loadPolicy(standard, 'darwin', none.fake)).toBeUndefined();
    expect(none.asked).toEqual(['preferences']);
    expect(() => loadPolicy(standard, 'darwin', sources({ preferences: 'oops' }).fake)).toThrow(/managed preferences \(com\.brain-cli\.brain\)/);
  });

  it('managedInstructions reads AGENTS.md, or else CLAUDE.md, next to the file', () => {
    const file = join(workDir, 'managed-settings.json');
    expect(managedInstructions(file)).toBeUndefined();
    writeFileSync(join(workDir, 'CLAUDE.md'), 'From CLAUDE.md\n');
    expect(managedInstructions(file)).toEqual({ file: join(workDir, 'CLAUDE.md'), text: 'From CLAUDE.md' });
    writeFileSync(join(workDir, 'AGENTS.md'), '   \n');
    expect(managedInstructions(file)?.text).toBe('From CLAUDE.md'); // an empty one does not count
    writeFileSync(join(workDir, 'AGENTS.md'), 'Company rules.');
    expect(managedInstructions(file)).toEqual({ file: join(workDir, 'AGENTS.md'), text: 'Company rules.' });
  });

  it('overlay adds up lists, merges objects and replaces the rest', () => {
    expect(overlay<unknown>({ a: [1, 2], b: { c: 1, d: 2 }, e: 'x' }, { a: [2, 3], b: { d: 3 }, e: 'y', f: true })).toEqual({ a: [1, 2, 3], b: { c: 1, d: 3 }, e: 'y', f: true });
    expect(overlay<unknown>([1], 'text')).toBe('text');
  });
});

// ---------------------------------------------------------------------------------------------
// Settings

describe('settings.ts', () => {
  it('mergeSettings: the later one wins, lists add up, objects are merged, hooks are left out', () => {
    const merged = mergeSettings(
      { language: 'German', permissions: { allow: ['edit'], defaultMode: 'plan' }, env: { A: '1' }, hooks: { Stop: [] } },
      undefined,
      { language: 'French', permissions: { allow: ['edit', 'web'], deny: ['shell'] }, env: { B: '2' } },
    );
    expect(merged).toEqual({ language: 'French', permissions: { allow: ['edit', 'web'], defaultMode: 'plan', deny: ['shell'] }, env: { A: '1', B: '2' }, hooks: undefined });
    expect(mergeSettings()).toEqual({});
  });

  // BUG: src/settings.ts:91 lets a key whose value is undefined replace what an earlier layer set.
  // src/cli.ts:329 holds back a project's env/apiKeyHelper/statusLine exactly that way, so the user's own are lost.
  it('mergeSettings: a key that is undefined does not take away what an earlier layer set', () => {
    expect(mergeSettings({ env: { A: '1' }, apiKeyHelper: 'helper' }, { env: undefined, apiKeyHelper: undefined })).toEqual({ env: { A: '1' }, apiKeyHelper: 'helper' });
  });

  it('parseSettingsFlag reads JSON text or a file', () => {
    expect(parseSettingsFlag('  {"language":"Dutch"}  ', workDir)).toEqual({ language: 'Dutch' });
    writeFileSync(join(workDir, 's.json'), '\uFEFF{"effortLevel":"low"}');
    expect(parseSettingsFlag('s.json', workDir)).toEqual({ effortLevel: 'low' });
    expect(parseSettingsFlag(join(workDir, 's.json'), '/elsewhere')).toEqual({ effortLevel: 'low' });
    expect(() => parseSettingsFlag('{oops', workDir)).toThrow(SettingsError);
    expect(() => parseSettingsFlag('{oops', workDir)).toThrow('--settings is not valid JSON');
    expect(() => parseSettingsFlag('missing.json', workDir)).toThrow('--settings names a file that does not exist');
    writeFileSync(join(workDir, 'list.json'), '[1]');
    expect(() => parseSettingsFlag('list.json', workDir)).toThrow('it is not a JSON object');
  });

  it('parseSources reads a list of places; without one all count', () => {
    expect([...parseSources(undefined)]).toEqual(['user', 'project', 'local']);
    expect([...parseSources(' user , local ')]).toEqual(['user', 'local']);
    expect([...parseSources('project,,project')]).toEqual(['project']);
    expect(() => parseSources('user,policy')).toThrow('--setting-sources: "policy" is not one of user, project, local.');
  });

  it('readSettingValue checks what was typed', () => {
    const info = (key: string) => SETTINGS.find((setting) => setting.key === key)!;
    for (const yes of ['true', 'ON', 'yes', '1']) expect(readSettingValue(info('verbose'), yes)).toBe(true);
    for (const no of ['false', 'Off', 'no', '0']) expect(readSettingValue(info('verbose'), no)).toBe(false);
    expect(() => readSettingValue(info('verbose'), 'maybe')).toThrow('verbose is on or off');
    expect(readSettingValue(info('cleanupPeriodDays'), ' 14 ')).toBe(14);
    expect(() => readSettingValue(info('cleanupPeriodDays'), '-1')).toThrow('needs a number');
    expect(() => readSettingValue(info('cleanupPeriodDays'), 'soon')).toThrow('needs a number');
    expect(readSettingValue(info('effortLevel'), 'high')).toBe('high');
    expect(readSettingValue(info('effortLevel'), 'auto')).toBe('auto');
    expect(() => readSettingValue(info('effortLevel'), 'huge')).toThrow('effortLevel is one of: none, minimal, low, medium, high, xhigh, max, auto.');
    // "default" takes a setting away, except where "default" is one of its values.
    expect(readSettingValue(info('language'), 'default')).toBeUndefined();
    expect(readSettingValue(info('language'), '')).toBeUndefined();
    expect(readSettingValue(info('language'), 'unset')).toBeUndefined();
    expect(readSettingValue(info('permissions.defaultMode'), 'default')).toBe('default');
    expect(readSettingValue(info('language'), '  Swiss German ')).toBe('Swiss German');
  });

  it('getSetting reads nested keys', () => {
    expect(getSetting({ permissions: { defaultMode: 'plan' } }, 'permissions.defaultMode')).toBe('plan');
    expect(getSetting({}, 'attribution.commit')).toBeUndefined();
    expect(getSetting({ language: 'x' }, 'language.deeper')).toBeUndefined();
  });

  it("setUserSetting writes the user's config.json and keeps everything else in it", () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ default: 'p', profiles: { p: { provider: 'openai', model: 'x' } }, theme: 'light' }));
    expect(setUserSetting('Language', 'German')).toBe('German');
    expect(setUserSetting('permissions.defaultMode', 'acceptEdits')).toBe('acceptEdits');
    expect(setUserSetting('attribution.commit', 'Signed-off-by: me')).toBe('Signed-off-by: me');
    expect(setUserSetting('cleanupPeriodDays', '7')).toBe(7);
    let config = readJson(join(configDir(), 'config.json'));
    expect(config).toEqual({
      default: 'p',
      profiles: { p: { provider: 'openai', model: 'x' } },
      theme: 'light',
      language: 'German',
      permissions: { defaultMode: 'acceptEdits' },
      attribution: { commit: 'Signed-off-by: me' },
      cleanupPeriodDays: 7,
    });
    expect(setUserSetting('language', 'default')).toBeUndefined();
    config = readJson(join(configDir(), 'config.json'));
    expect(config.language).toBeUndefined();
    expect(() => setUserSetting('nonsense', '1')).toThrow('There is no setting "nonsense"');
    expect(() => setUserSetting('verbose', 'perhaps')).toThrow(SettingsError);
  });

  it('setLocalSetting writes .brain/settings.local.json of the project', () => {
    setLocalSetting(workDir, 'outputStyle', 'concise');
    setLocalSetting(workDir, 'language', 'Dutch');
    const file = join(workDir, '.brain', 'settings.local.json');
    expect(readJson(file)).toEqual({ outputStyle: 'concise', language: 'Dutch' });
    setLocalSetting(workDir, 'outputStyle', undefined);
    expect(readJson(file)).toEqual({ language: 'Dutch' });
  });
});

// ---------------------------------------------------------------------------------------------
// The commands of the session

/** The tiny MCP server of test/features.test.ts. */
const MCP_SERVER = `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const tools = [
  { name: 'add', description: 'Adds two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] }, annotations: { readOnlyHint: true } },
];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test-server', version: '1.0.0' } });
  } else if (message.method === 'tools/list') reply({ tools });
  else if (message.method === 'tools/call') reply({ content: [{ type: 'text', text: String(message.params.arguments.a + message.params.arguments.b) }] });
  else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

/** A session to run commands in, with a terminal whose menus, questions, pager and editor are scripted. */
function session(options: Partial<AgentOptions> & { yes?: boolean; context?: Partial<ReplContext> } = {}) {
  const { yes = false, context: extra = {}, ...rest } = options;
  const { term, logs, spinners } = silentTerminal();
  const selects: unknown[] = [];
  const questions: Array<string | null> = [];
  const pages: Array<{ title: string; lines: string[] }> = [];
  const opened: string[] = [];
  const copied: string[] = [];
  const statusLines: Array<string | undefined> = [];
  let editorWorks = true;
  const asked: Array<{ question: string; choices: Array<{ label: string; value: unknown }> }> = [];
  term.select = async <T,>(question: string, choices: Choice<T>[]) => {
    asked.push({ question, choices });
    const next = selects.shift();
    // The answers are scripted by the test, which knows which value of the menu it picks.
    return (typeof next === 'function' ? (next as (c: typeof choices) => unknown)(choices) : (next ?? null)) as T | null;
  };
  term.question = async () => questions.shift() ?? null;
  term.attention = () => undefined;
  term.page = async (title: string, lines: string[]) => {
    pages.push({ title, lines });
  };
  term.openInEditor = async (file: string) => {
    opened.push(file);
    return editorWorks;
  };
  const profile = resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {});
  const approver = new Approver(term, { yes });
  const agent = new Agent(profile, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...rest });
  const context: ReplContext = {
    agent,
    approver,
    term,
    pasteImage: async () => undefined,
    styles: loadOutputStyles(workDir).styles,
    scheduler: new Scheduler(),
    settings: {},
    settingSources: [join(configDir(), 'config.json'), '--settings'],
    version: '0.7.0-test',
    copy: async (text) => {
      copied.push(text);
      return true;
    },
    setStatusLine: (command) => statusLines.push(command),
    ...extra,
  };
  const run = (line: string) => runCommand(line, context, never());
  return {
    agent,
    approver,
    context,
    run,
    logs,
    spinners,
    text: () => logs.join('\n'),
    selects,
    questions,
    asked,
    pages,
    opened,
    copied,
    statusLines,
    noEditor: () => (editorWorks = false),
  };
}

describe('/config', () => {
  it('lists the settings with their values', async () => {
    const s = session();
    s.context.settings = { language: 'German', permissions: { defaultMode: 'plan' } };
    await s.run('/config');
    expect(s.text()).toContain('Settings');
    expect(s.text()).toMatch(/language\s+German/);
    expect(s.text()).toMatch(/permissions\.defaultMode\s+plan/);
    expect(s.text()).toMatch(/effortLevel\s+auto/); // the fallback where nothing is set
  });

  it('changes a setting in config.json and in the running session', async () => {
    const s = session();
    await s.run('/config language Swiss German');
    expect(readJson(join(configDir(), 'config.json')).language).toBe('Swiss German');
    expect(s.context.settings!.language).toBe('Swiss German');
    expect(s.text()).toContain('language is "Swiss German" now.');

    await s.run('/config effortLevel high');
    expect(s.agent.effort).toBe('high');
    await s.run('/config effortLevel auto');
    expect(s.agent.effort).toBeUndefined();

    await s.run('/config outputStyle concise');
    expect(s.agent.style?.name).toBe('concise');

    await s.run('/config permissions.defaultMode plan');
    expect(s.approver.mode).toBe('plan');
    expect(s.context.settings!.permissions?.defaultMode).toBe('plan');
    await s.run('/config permissions.defaultMode dontAsk');
    expect(s.approver.mode).toBe('ask');
    expect(s.approver.dontAsk).toBe(true);

    await s.run('/config autoCompactEnabled off');
    expect(s.agent.autoCompact).toBe(false);

    await s.run('/config language default');
    expect(readJson(join(configDir(), 'config.json')).language).toBeUndefined();
    expect(s.context.settings!.language).toBeUndefined();
    expect(s.text()).toContain('language is back to its default (the language you write in).');
  });

  it('says what is wrong with a setting', async () => {
    const s = session();
    await s.run('/config nonsense 1');
    expect(s.text()).toContain('There is no setting "nonsense". /config lists them.');
    await s.run('/config verbose sometimes');
    expect(s.text()).toContain('verbose is on or off');
  });

  it('/settings is another name for it', async () => {
    const s = session();
    await s.run('/settings');
    expect(s.text()).toContain('Settings');
    expect(s.text()).toContain('/config <setting> <value> changes one');
  });

  // BUG: applySetting (src/commands.ts:493-499) sets autoApprove for bypassPermissions but never
  // takes it back, so after "/config permissions.defaultMode default" everything is still allowed.
  it('switching the default mode away from bypassPermissions stops allowing everything', async () => {
    const s = session();
    await s.run('/config permissions.defaultMode bypassPermissions');
    expect(s.approver.autoApprove).toBe(true);
    await s.run('/config permissions.defaultMode default');
    expect(s.approver.autoApprove).toBe(false);
  });
});

describe('/effort and /output-style', () => {
  it('/effort sets the level, from a menu without an argument', async () => {
    const s = session();
    await s.run('/effort high');
    expect(s.agent.effort).toBe('high');
    s.selects.push('low');
    await s.run('/effort');
    expect(s.agent.effort).toBe('low');
    expect(s.asked[0]!.choices.map((choice) => choice.value)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']);
    await s.run('/effort auto');
    expect(s.agent.effort).toBeUndefined();
    await s.run('/effort enormous');
    expect(s.text()).toContain('Choose one of: none, minimal, low, medium, high, xhigh, max, auto.');
    s.selects.push(null);
    await s.run('/effort');
    expect(s.agent.effort).toBeUndefined();
  });

  it('/output-style switches the style and keeps it for the project', async () => {
    mkdirSync(join(workDir, '.brain', 'output-styles'), { recursive: true });
    writeFileSync(join(workDir, '.brain', 'output-styles', 'terse.md'), '---\nname: Terse\ndescription: Few words\n---\nUse few words.\n');
    const s = session();
    const local = join(workDir, '.brain', 'settings.local.json');
    await s.run('/output-style concise');
    expect(s.agent.style?.name).toBe('concise');
    expect(readJson(local)).toEqual({ outputStyle: 'concise' });
    await s.run('/output-style terse');
    expect(s.agent.style?.name).toBe('Terse');
    expect(s.agent.systemPrompt()).toContain('Use few words.');
    await s.run('/output-style default');
    expect(s.agent.style).toBeUndefined();
    expect(readJson(local)).toEqual({});
    await s.run('/output-style shouty');
    expect(s.text()).toContain('There is no output style "shouty".');
    s.selects.push('explanatory');
    await s.run('/output-style');
    expect(s.agent.style?.name).toBe('explanatory');
    expect(s.asked.at(-1)!.choices.map((choice) => choice.value)).toEqual(expect.arrayContaining(['default', 'concise', 'explanatory', 'learning', 'proactive', 'Terse']));
  });

  it('/styles is another name for /output-style', () => {
    expect(exactCommand('styles')?.name).toBe('output-style');
  });
});

describe('/permissions', () => {
  it('adds rules for this session and lists them', async () => {
    const s = session();
    expect(s.approver.precheck({ kind: 'shell', subject: 'npm test' })).not.toBeNull();
    await s.run('/permissions allow shell:npm test');
    expect(s.approver.rules).toContain('shell:npm test');
    expect(s.approver.precheck({ kind: 'shell', subject: 'npm test' })).toBeNull();
    await s.run('/permissions deny web');
    await s.run('/permissions ask edit');
    expect(s.approver.limits).toEqual({ deny: ['web'], ask: ['edit'] });
    await s.run('/permissions allow');
    expect(s.text()).toContain('Give the rule: /permissions allow <rule>');
    await s.run('/allowed-tools');
    expect(s.text()).toContain('Permission rules');
    expect(s.text()).toMatch(/allow\s+shell:npm test/);
    expect(s.text()).toMatch(/deny\s+web/);
  });

  // BUG: /permissions (src/commands.ts:1060) adds the rule as typed. Everywhere else (config, --allowedTools,
  // settings files) rules written the way Claude Code writes them are translated with rules(); here
  // "Bash(npm test)" becomes the rule "bash(npm test)", which never matches anything.
  it('takes rules written the way Claude Code writes them', async () => {
    const s = session();
    await s.run('/permissions allow Bash(npm test)');
    expect(s.approver.precheck({ kind: 'shell', subject: 'npm test' })).toBeNull();
  });
});

describe('/add-dir and /cd', () => {
  it('/add-dir lets another folder count as part of the project', async () => {
    const other = join(workDir, 'other');
    mkdirSync(other);
    const s = session();
    await s.run('/add-dir');
    expect(s.text()).toContain('No further folders.');
    await s.run('/add-dir other');
    expect(s.agent.directories).toEqual([other]);
    expect(s.text()).toContain(`${other} counts as part of the project now`);
    await s.run('/add-dir missing');
    expect(s.text()).toContain(`${join(workDir, 'missing')} is not a folder.`);
    await s.run('/add-dir');
    expect(s.text()).toContain(`Further folders of the project: ${other}`);
  });

  it('/cd moves the session and tells the model', async () => {
    const other = join(workDir, 'sub');
    mkdirSync(other);
    const s = session();
    await s.run('/cd');
    expect(s.text()).toContain(workDir);
    await s.run('/cd sub');
    expect(s.agent.cwd).toBe(other);
    expect(s.text()).toContain(`The session works in ${other} now.`);
    await s.run('/cd nowhere');
    expect(s.text()).toContain('is not a folder');
    model.script = [{ text: 'ok' }];
    await s.agent.send('where am I?', never());
    expect(model.lastUserMessage).toContain(`to the folder ${other}`);
  });
});

describe('conversations: /branch, /fork, /rename, /export, /copy', () => {
  async function talked(s: ReturnType<typeof session>) {
    model.script = [{ text: 'First answer.' }, { text: 'Second answer.\nWith two lines.' }];
    await s.agent.send('first question', never());
    await s.agent.send('second question', never());
  }

  it('/branch goes on in a copy; /fork is the same', async () => {
    const s = session();
    await talked(s);
    const original = s.agent.sessionId;
    await s.run('/branch side-idea');
    expect(s.agent.sessionId).not.toBe(original);
    expect(s.agent.name).toBe('side-idea');
    expect(s.text()).toContain(`named "side-idea". The original (${original}) stays as it was`);
    const sessions = join(configDir(), 'sessions');
    expect(readJson(join(sessions, `${original}.json`)).messages).toHaveLength(4);
    const branched = readJson(join(sessions, `${s.agent.sessionId}.json`));
    expect(branched).toMatchObject({ parent: original, name: 'side-idea' });
    const second = s.agent.sessionId;
    await s.run('/fork');
    expect(s.agent.sessionId).not.toBe(second);
    expect(s.agent.name).toBeUndefined();
  });

  it('/rename names the conversation, asking when no name is given', async () => {
    const s = session();
    await talked(s);
    await s.run('/rename my-chat');
    expect(readJson(join(configDir(), 'sessions', `${s.agent.sessionId}.json`)).name).toBe('my-chat');
    expect(s.text()).toContain('brain --resume my-chat takes it up again');
    // Without a name the command goes back into the input line, to type the name after it.
    expect((await s.run('/rename')).prefill).toBe('/rename ');
    await s.run('/rename asked-name');
    expect(s.agent.name).toBe('asked-name');
  });

  it('/export saves the conversation as text, or copies it', async () => {
    const s = session();
    await s.run('/export out.txt');
    expect(s.text()).toContain('There is nothing to export yet.');
    await talked(s);
    await s.run('/export notes/out.txt');
    const text = readFileSync(join(workDir, 'notes', 'out.txt'), 'utf8');
    expect(text).toBe('> first question\n\nFirst answer.\n\n> second question\n\nSecond answer.\nWith two lines.\n');
    expect(s.text()).toContain(`Saved the conversation to ${join('notes', 'out.txt')}.`);
    s.selects.push('copy');
    await s.run('/export');
    expect(s.copied).toEqual([text]);
    s.selects.push('file');
    expect((await s.run('/export')).prefill).toBe('/export ');
    await s.run('/export asked.txt');
    expect(readFileSync(join(workDir, 'asked.txt'), 'utf8')).toBe(text);
  });

  it('/copy copies the last answer, or the n-th last', async () => {
    const s = session();
    await s.run('/copy');
    expect(s.text()).toContain('There is no answer to copy.');
    await talked(s);
    await s.run('/copy');
    expect(s.copied.at(-1)).toBe('Second answer.\nWith two lines.');
    expect(s.text()).toContain('Copied the last answer (2 lines).');
    await s.run('/copy 2');
    expect(s.copied.at(-1)).toBe('First answer.');
    await s.run('/copy 5');
    expect(s.text()).toContain('There is no answer to copy.');
    s.context.copy = async () => false;
    await s.run('/copy');
    expect(s.text()).toContain('The clipboard could not be reached.');
  });
});

describe('/diff and /rewind', () => {
  it('/diff shows the uncommitted changes of a Git repository', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workDir, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'core.autocrlf', 'false');
    writeFileSync(join(workDir, 'a.txt'), 'old line\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    const s = session();
    await s.run('/diff');
    expect(s.pages).toEqual([]);
    expect(s.text()).toContain('There are no uncommitted changes, and nothing was changed in this session.');
    writeFileSync(join(workDir, 'a.txt'), 'new line\n');
    await s.run('/diff');
    expect(s.pages[0]!.title).toBe('Uncommitted changes');
    const lines = s.pages[0]!.lines.join('\n');
    expect(lines).toContain('a.txt | 2 +-');
    expect(lines).toContain('-old line');
    expect(lines).toContain('+new line');
  });

  it('/diff shows the files changed in this session outside of Git', async () => {
    const s = session({ yes: true });
    await s.run('/diff');
    expect(s.text()).toContain('Nothing was changed in this session.');
    model.script = [{ tool: { name: 'write_file', args: { path: 'made.txt', content: 'fresh content\n' } } }, { text: 'made it' }];
    await s.agent.send('make a file', never());
    await s.run('/diff');
    expect(s.pages[0]!.title).toBe('Changed in this session');
    const lines = s.pages[0]!.lines.join('\n');
    expect(lines).toContain('made.txt');
    expect(lines).toContain('fresh content');
  });

  it('/rewind goes back to before a message: the code and the conversation', async () => {
    const s = session({ yes: true });
    await s.run('/rewind');
    expect(s.text()).toContain('There is nothing to go back to yet');
    writeFileSync(join(workDir, 'keep.txt'), 'original\n');
    model.script = [
      { text: 'just talk' },
      { tool: { name: 'read_file', args: { path: 'keep.txt' } } },
      { tool: { name: 'write_file', args: { path: 'keep.txt', content: 'changed\n' } } },
      { text: 'changed it' },
    ];
    await s.agent.send('only talk', never());
    await s.agent.send('change the file', never());
    expect(readFileSync(join(workDir, 'keep.txt'), 'utf8')).toBe('changed\n');

    s.selects.push((choices: Array<{ value: unknown }>) => choices[0]!.value, 'both');
    const result = await s.run('/rewind');
    const [messages, actions] = s.asked;
    expect(messages!.choices.map((choice) => choice.label)).toEqual(['change the file', 'only talk']);
    expect(actions!.choices.map((choice) => choice.value)).toEqual(['both', 'conversation', 'code', 'from', 'upTo', 'cancel']);
    expect(result).toEqual({ prefill: 'change the file' });
    expect(readFileSync(join(workDir, 'keep.txt'), 'utf8')).toBe('original\n');
    expect(s.agent.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(s.text()).toContain('Put back 1 file: keep.txt');
  });

  it('/rewind can put back only the conversation, and can be cancelled; /checkpoint and /undo are other names', async () => {
    const s = session({ yes: true });
    model.script = [{ tool: { name: 'write_file', args: { path: 'new.txt', content: 'x' } } }, { text: 'done' }];
    await s.agent.send('make it', never());
    s.selects.push((choices: Array<{ value: unknown }>) => choices[0]!.value, 'cancel');
    expect(await s.run('/checkpoint')).toEqual({});
    expect(s.agent.messages).not.toHaveLength(0);
    s.selects.push((choices: Array<{ value: unknown }>) => choices[0]!.value, 'conversation');
    expect(await s.run('/undo')).toEqual({ prefill: 'make it' });
    expect(s.agent.messages).toHaveLength(0);
    expect(existsSync(join(workDir, 'new.txt'))).toBe(true); // the files stay
  });
});

describe('/loop and /goal', () => {
  it('/loop 5m schedules a prompt, lists it, and /loop stop ends it', async () => {
    const s = session();
    const result = await s.run('/loop 5m check the build');
    expect(result).toEqual({ send: 'check the build' });
    const jobs = s.context.scheduler!.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ cron: '*/5 * * * *', prompt: 'check the build', recurring: true });
    expect(s.text()).toContain(`${jobs[0]!.id}: "check the build"`);
    await s.run('/loop');
    expect(s.text()).toContain('check the build');
    await s.run('/loop stop');
    expect(s.text()).toContain(`Stopped ${jobs[0]!.id}.`);
    expect(s.context.scheduler!.list()).toEqual([]);
    await s.run('/loop stop');
    expect(s.text()).toContain('Nothing was scheduled.');
    await s.run('/loop');
    expect(s.text()).toContain('Nothing is scheduled.');
  });

  it('/loop without an interval lets the model pace itself', async () => {
    const s = session();
    const result = await s.run('/loop look at the queue');
    expect(result.send).toMatch(/^look at the queue\n\n\(This runs as a loop: .*schedule_wakeup/s);
    expect(s.context.scheduler!.list()).toEqual([]);
    const none = session({ context: { scheduler: undefined } });
    await none.run('/loop 5m x');
    expect(none.text()).toContain('Scheduled prompts are not available in this session.');
  });

  it('/loop stop <id> ends one job', async () => {
    const s = session();
    await s.run('/loop 10m first');
    await s.run('/loop 1h second');
    const [a, b] = s.context.scheduler!.list().sort((x, y) => x.id.localeCompare(y.id));
    await s.run(`/loop stop ${a!.id}`);
    expect(s.context.scheduler!.list().map((job) => job.id)).toEqual([b!.id]);
  });

  it('/goal sets a goal and sends it, /goal shows it, /goal clear takes it away', async () => {
    const s = session();
    await s.run('/goal');
    expect(s.text()).toContain('There is no goal.');
    const result = await s.run('/goal all tests pass');
    expect(result).toEqual({ send: 'Work towards this goal until it is met: all tests pass' });
    expect(s.agent.goal).toBe('all tests pass');
    await s.run('/goal');
    expect(s.text()).toContain('The goal: all tests pass');
    await s.run('/goal clear');
    expect(s.agent.goal).toBeUndefined();
    expect(s.text()).toContain('The goal is cleared.');
  });
});

describe('/hooks, /model and /statusline', () => {
  it('/hooks shows the hooks of the session', async () => {
    const empty = session();
    await empty.run('/hooks');
    expect(empty.text()).toContain('No hooks run in this session.');
    const s = session({ hooks: { PreToolUse: [{ matcher: 'shell', command: 'echo before' }], Stop: [{ command: 'echo at-the-end', async: true, once: true }] } });
    await s.run('/hooks');
    expect(s.text()).toContain('PreToolUse');
    expect(s.text()).toMatch(/echo before\s+\(for shell\)/);
    expect(s.text()).toMatch(/echo at-the-end\s+\(in the background, once\)/);
  });

  it('/model switches the model, unless a PreModelSwitch hook blocks it', async () => {
    writeFileSync(join(workDir, 'block.js'), "process.stderr.write('not now'); process.exit(2);\n");
    const blocked = session({ hooks: { PreModelSwitch: [{ command: 'node block.js' }] } });
    await blocked.run('/model other-model');
    expect(blocked.agent.profile.model).toBe('m');
    expect(blocked.text()).toContain('A hook keeps the model as it is: not now');

    const s = session({ hooks: { PostModelSwitch: [{ command: 'echo switched-now' }] } });
    await s.run('/model other-model');
    expect(s.agent.profile.model).toBe('other-model');
    expect(s.text()).toContain('other-model (openai-compatible');
    model.script = [{ text: 'ok' }];
    await s.agent.send('hi', never());
    expect(model.requests.at(-1)!.body.model).toBe('other-model');
    expect(model.lastUserMessage).toContain("Output of the user's hook after the switch of the model:\nswitched-now");
  });

  it('/model without a name offers a menu, with "another one" to type', async () => {
    const s = session();
    s.selects.push('\u0000other');
    expect((await s.run('/model')).prefill).toBe('/model ');
    await s.run('/model typed-model');
    expect(s.agent.profile.model).toBe('typed-model');
    expect(s.asked[0]!.choices.at(-1)!.label).toBe('Another one: type its name');
  });

  it('/statusline sets the command in config.json, and "off" takes it away', async () => {
    const s = session();
    await s.run('/statusline node status.js');
    expect(readJson(join(configDir(), 'config.json')).statusLine).toEqual({ type: 'command', command: 'node status.js' });
    expect(s.statusLines).toEqual(['node status.js']);
    await s.run('/statusline off');
    expect(readJson(join(configDir(), 'config.json')).statusLine).toBeUndefined();
    expect(s.statusLines).toEqual(['node status.js', undefined]);
    const result = await s.run('/statusline');
    expect(result.send).toContain('Set up a status line for brain');
  });
});

describe('/mcp', () => {
  it('lists the servers and their tools, and switches one off, on and reconnects it', async () => {
    writeFileSync(join(workDir, 'mcp-server.mjs'), MCP_SERVER);
    const { term } = silentTerminal();
    const hub = new McpHub({ cwd: workDir, approver: new Approver(term) });
    try {
      await hub.connect({ test: { command: process.execPath, args: [join(workDir, 'mcp-server.mjs')] } });
      const s = session({ context: { hub } });
      await s.run('/mcp');
      expect(s.text()).toMatch(/test\s+1 tool/);
      await s.run('/mcp test');
      expect(s.text()).toMatch(/add\s+Adds two numbers/);
      await s.run('/mcp disable test');
      expect(s.text()).toContain('test is switched off for this session.');
      expect(hub.statuses[0]).toMatchObject({ state: 'failed', error: 'switched off in this session', tools: [] });
      await s.run('/mcp enable test');
      expect(hub.statuses[0]!.state).toBe('connected');
      expect(s.text()).toContain('test is connected: 1 tool.');
      await s.run('/mcp reconnect test');
      expect(hub.statuses[0]!.state).toBe('connected');
      await s.run('/mcp disable ghost');
      expect(s.text()).toContain('There is no MCP server "ghost".');
      await s.run('/mcp enable');
      expect(s.text()).toContain('Say which server: /mcp enable <server>');
      await s.run('/mcp nope');
      expect(s.text()).toContain('There is no MCP server "nope".');
    } finally {
      await hub.close();
    }
  });

  it('says so when there are no servers', async () => {
    const s = session();
    await s.run('/mcp');
    expect(s.text()).toContain('No MCP servers are connected.');
  });
});

describe('/memory', () => {
  it('opens the chosen instruction file in the editor, creating it', async () => {
    const s = session();
    const project = join(workDir, 'AGENTS.md');
    s.selects.push(project);
    await s.run('/memory');
    expect(s.asked[0]!.choices.map((choice) => choice.value)).toEqual([join(configDir(), 'AGENTS.md'), project]);
    expect(existsSync(project)).toBe(true);
    expect(s.opened).toEqual([project]);
    expect(s.text()).toContain(`Read ${project} again`);
    s.noEditor();
    s.selects.push(join(configDir(), 'AGENTS.md'));
    await s.run('/memory');
    expect(existsSync(join(configDir(), 'AGENTS.md'))).toBe(true);
    expect(s.text()).toContain('with an editor of your choice');
  });
});

describe('/status, /doctor, /stop, /subtask, /btw, /recap', () => {
  it('/status shows version, session, mode, effort, style and where the settings come from', async () => {
    const s = session({ effort: 'medium' });
    s.approver.mode = 'edits';
    s.agent.name = 'named-one';
    await s.run('/status');
    const text = s.text();
    expect(text).toMatch(/Version\s+0\.7\.0-test/);
    expect(text).toContain(`${s.agent.sessionId} ("named-one")`);
    expect(text).toMatch(/Effort\s+medium/);
    expect(text).toMatch(/Output style\s+default/);
    expect(text).toMatch(/Mode\s+\S/);
    expect(text).toContain(`${join(configDir(), 'config.json')}, --settings`);
    expect(text).toMatch(/Settings from\s+\S/);
    expect(text).toMatch(/MCP\s+none/);
    expect(text).toMatch(/Extra folders\s+none/);
  });

  it('/doctor runs the checks for the session', async () => {
    const s = session({ context: { problems: ['A plugin is broken.'] } });
    await s.run('/doctor');
    expect(s.text()).toContain('brain doctor');
    expect(s.text()).toMatch(/Model provider\s+.*\/models answered with status 400/);
    expect(s.text()).toMatch(/Problem\s+A plugin is broken\./);
    expect(exactCommand('checkup')?.name).toBe('doctor');
  });

  it('/subtask hands a task to a sub-agent in the background; /stop stops what still runs', async () => {
    const s = session();
    await s.run('/stop');
    expect(s.text()).toContain('Nothing runs in the background.');
    await s.run('/subtask');
    expect(s.text()).toContain('Say what to do: /subtask <task>');
    model.script = [{ text: 'The sub-agent finished.', when: fromSubAgent }];
    await s.run('/subtask count the files');
    expect(s.agent.backgroundTasks).toHaveLength(1);
    expect(s.agent.backgroundTasks[0]).toMatchObject({ description: 'count the files', type: 'general' });
    await s.agent.backgroundSettled();
    expect(s.agent.hasReports).toBe(true);
    expect(model.requests.some((request) => String(request.body.messages.at(-1)!.content).includes('count the files'))).toBe(true);

    model.script = [{ text: 'too slow', when: fromSubAgent, delayMs: 5000 }];
    await s.run('/subtask a slow one');
    await until(() => model.requests.length >= 2);
    await s.run('/stop');
    expect(s.text()).toContain('Stopped 1 sub-agent and 0 commands.');
    expect(s.agent.backgroundTasks).toHaveLength(0);
  });

  it('/btw answers on the side without changing the conversation', async () => {
    const s = session();
    await s.run('/btw');
    expect(s.text()).toContain('Ask something: /btw <question>');
    model.script = [{ text: 'An answer on the side.' }];
    await s.run('/btw what is 2+2?');
    expect(s.text()).toContain('An answer on the side.');
    expect(s.agent.messages).toHaveLength(0);
    const body = model.requests.at(-1)!.body;
    expect(body.tool_choice).toBe('none');
    expect(String(body.messages.at(-1)!.content)).toContain('what is 2+2?');
  });

  it('/recap sums up where the conversation stands', async () => {
    const s = session();
    await s.run('/recap');
    expect(s.text()).toContain('There is nothing to sum up yet.');
    model.script = [{ text: 'answer' }, { text: 'We talked; nothing is open.' }];
    await s.agent.send('question', never());
    await s.run('/recap');
    expect(s.text()).toContain('We talked; nothing is open.');
    expect(s.agent.messages).toHaveLength(2);
    expect(String(model.requests.at(-1)!.body.messages.at(-1)!.content)).toContain('Sum up in three to six short lines');
  });
});

describe('the other names and the commands that hand the model a prompt', () => {
  it('/reset, /cost, /continue, /settings, /allowed-tools, /checkup, /fork resolve to their commands', async () => {
    expect(Object.fromEntries(['reset', 'cost', 'checkpoint', 'undo', 'continue', 'settings', 'allowed-tools', 'checkup', 'fork'].map((name) => [name, exactCommand(name)?.name]))).toEqual({
      reset: 'clear',
      cost: 'usage',
      checkpoint: 'rewind',
      undo: 'rewind',
      continue: 'resume',
      settings: 'config',
      'allowed-tools': 'permissions',
      checkup: 'doctor',
      fork: 'branch',
    });
    const s = session();
    model.script = [{ text: 'hello' }];
    await s.agent.send('hi', never());
    const before = s.agent.sessionId;
    await s.run('/reset');
    expect(s.agent.messages).toEqual([]);
    expect(s.agent.sessionId).not.toBe(before);
    await s.run('/cost');
    expect(s.text()).toContain('Costs are in US dollars');
    // The conversation before /reset is saved, so /continue offers it.
    s.selects.push(null);
    await s.run('/continue');
    expect(s.asked.at(-1)!.question).toBe('Continue which conversation?');
    expect(s.asked.at(-1)!.choices).toHaveLength(1);
    mkdirSync(join(workDir, 'elsewhere'));
    const alone = session({ cwd: join(workDir, 'elsewhere') });
    await alone.run('/continue');
    expect(alone.text()).toContain('No other saved conversations from this folder.');
  });

  it('/review, /security-review, /simplify, /pr-comments and /init send a prompt', async () => {
    const s = session();
    expect((await s.run('/review')).send).toContain('Review the pending changes of this repository');
    expect((await s.run('/review 42')).send).toContain('Review pull request 42 (fetch it with the GitHub CLI');
    expect((await s.run('/bug-review')).send).toContain('Review the pending changes');
    expect((await s.run('/security-review')).send).toContain('Do a security review of the pending changes');
    expect((await s.run('/simplify')).send).toContain('make it simpler where that is clearly better');
    expect((await s.run('/pr-comments 7')).send).toContain('Fetch the review comments of pull request 7');
    expect((await s.run('/pr-comments')).send).toContain('the pull request of the current branch');
    expect((await s.run('/init')).send).toContain('write an AGENTS.md file in its root');
  });

  it('a unique beginning is enough; an unclear or unknown one is said', async () => {
    const s = session();
    expect((await s.run('/securi')).send).toContain('security review');
    await s.run('/re');
    expect(s.text()).toMatch(/\/re could mean .*\/recap/);
    await s.run('/zzz');
    expect(s.text()).toContain('Unknown command /zzz. Type /help.');
  });
});

// ---------------------------------------------------------------------------------------------
// The status line

describe('StatusLine', () => {
  const state = (overrides: Partial<StatusInput> = {}): StatusInput => ({
    session_id: 's-1',
    transcript_path: 't',
    cwd: workDir,
    model: { id: 'm', display_name: 'Model M' },
    workspace: { current_dir: workDir, project_dir: workDir, added_dirs: [] },
    version: '0.7.0',
    output_style: { name: 'default' },
    cost: { total_cost_usd: 0, total_duration_ms: 0, total_api_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0 },
    context_window: { total_input_tokens: 0, total_output_tokens: 0, context_window_size: 128000, used_percentage: 3, remaining_percentage: 97, current_usage: null },
    exceeds_200k_tokens: false,
    ...overrides,
  });
  const SCRIPT = `
const { appendFileSync } = require('node:fs');
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  appendFileSync('runs.txt', 'x');
  const input = JSON.parse(raw);
  console.log(input.model.display_name + ' | ' + input.context_window.used_percentage + '%');
  console.log('');
  console.log('session ' + input.session_id);
  for (let i = 0; i < 6; i++) console.log('extra ' + i);
});
`;
  const runs = () => (existsSync(join(workDir, 'runs.txt')) ? readFileSync(join(workDir, 'runs.txt'), 'utf8').length : 0);

  it('knows when there is a command to run', () => {
    expect(StatusLine.usable({ command: 'node s.js' })).toBe(true);
    expect(StatusLine.usable({ type: 'command', command: 'node s.js' })).toBe(true);
    expect(StatusLine.usable({ type: 'static', command: 'node s.js' })).toBe(false);
    expect(StatusLine.usable({ type: 'command', command: '   ' })).toBe(false);
    expect(StatusLine.usable(undefined)).toBe(false);
  });

  it('runs the command with the state as JSON on stdin, shows up to five lines with the padding, and runs once for several updates', async () => {
    writeFileSync(join(workDir, 'status.cjs'), SCRIPT);
    let current = state();
    let changes = 0;
    const line = new StatusLine({ command: 'node status.cjs', padding: 2 }, workDir, () => current, () => changes++);
    try {
      line.update();
      line.update();
      line.update(true);
      await until(() => changes === 1);
      expect(line.output).toEqual(['  Model M | 3%', '  session s-1', '  extra 0', '  extra 1', '  extra 2']);
      expect(runs()).toBe(1);

      // The same state again: no run unless forced.
      line.update();
      await new Promise((r) => setTimeout(r, 800));
      expect(runs()).toBe(1);

      current = state({ context_window: { ...current.context_window, used_percentage: 50 } });
      line.update();
      await until(() => changes === 2);
      expect(line.output[0]).toBe('  Model M | 50%');
      expect(runs()).toBe(2);
    } finally {
      line.stop();
    }
  });

  it('shows nothing for a command that fails without output', async () => {
    let changes = 0;
    const line = new StatusLine({ command: 'node -e "process.exit(3)"' }, workDir, () => state(), () => changes++);
    try {
      line.update(true);
      await new Promise((r) => setTimeout(r, 2500));
      expect(line.output).toEqual([]);
      expect(changes).toBe(0);
    } finally {
      line.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// doctor and purge

describe('doctor.ts', () => {
  let site: Server;
  let base: string;
  beforeEach(async () => {
    site = createServer((req, res) => {
      if (req.headers.authorization === 'Bearer wrong') {
        res.writeHead(403).end();
        return;
      }
      if (req.url === '/v1/models') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta' }] }));
      else res.writeHead(500).end();
    });
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}/v1`;
  });
  afterEach(() => new Promise((done) => site.close(done)));

  const profile = (overrides: Partial<ResolvedProfile> = {}): ResolvedProfile => ({ provider: 'openai-compatible', baseURL: base, model: 'alpha', apiKey: 'k', ...overrides });
  const find = (checks: Check[], name: string) => checks.find((check) => check.name === name);
  // The settings of the administrator of this computer are not read: they are none of the tests' business.
  const noPolicy = { policy: () => undefined };

  it('asks the endpoint for its models', async () => {
    const ok = await runChecks({ cwd: workDir, system: noPolicy, profile: profile() });
    expect(find(ok, 'Model provider')).toEqual({ name: 'Model provider', state: 'ok', detail: `${base} answers and offers alpha` });
    expect(find(ok, 'Node.js')!.state).toBe('ok');
    expect(find(ok, 'Config')).toMatchObject({ state: 'warn' }); // no config.json in the test folder
    expect(find(ok, 'Saved conversations')!.detail).toContain('0 files, 0.0 MB');
  });

  it('warns about a model the endpoint does not list, fails on a refused key or an endpoint that is not there', async () => {
    const missing = await runChecks({ cwd: workDir, system: noPolicy, profile: profile({ model: 'gamma' }) });
    expect(find(missing, 'Model provider')).toMatchObject({ state: 'warn', detail: `${base} answers, but does not list the model "gamma" (it lists alpha, beta)` });
    const refused = await runChecks({ cwd: workDir, system: noPolicy, profile: profile({ apiKey: 'wrong' }) });
    expect(find(refused, 'Model provider')).toMatchObject({ state: 'fail', detail: `${base} refuses the API key (status 403)` });
    const gone = await runChecks({ cwd: workDir, system: noPolicy, profile: profile({ baseURL: 'http://127.0.0.1:9/v1' }) });
    expect(find(gone, 'Model provider')!.state).toBe('fail');
    expect(find(gone, 'Model provider')!.detail).toContain('cannot be reached');
    const other = await runChecks({ cwd: workDir, system: noPolicy, profile: profile({ provider: 'anthropic' }), problems: ['p1'], languageServers: [{ name: 'ts', command: 'no-such-language-server-xyz' }] });
    expect(find(other, 'Model provider')).toMatchObject({ state: 'info' });
    expect(find(other, 'Problem')).toEqual({ name: 'Problem', state: 'warn', detail: 'p1' });
    expect(find(other, 'Language server ts')).toMatchObject({ state: 'warn', detail: '"no-such-language-server-xyz" is not found on the PATH' });
  });

  it('checks the settings files of the project and the key bindings', async () => {
    mkdirSync(join(workDir, '.brain'), { recursive: true });
    writeFileSync(join(workDir, '.brain', 'settings.json'), '{}');
    writeFileSync(join(workDir, '.brain', 'settings.local.json'), '{ broken');
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'keybindings.json'), 'not json');
    const checks = await runChecks({ cwd: workDir, system: noPolicy, profile: profile() });
    const project = checks.filter((check) => check.name === 'Project settings');
    expect(project.map((check) => check.state)).toEqual(['ok', 'fail']);
    expect(find(checks, 'Key bindings')!.state).toBe('fail');
  });

  it('renderChecks marks each check and sums up', () => {
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain(renderChecks([{ name: 'A', state: 'ok', detail: 'fine' }, { name: 'Longer', state: 'info', detail: 'note' }]))).toMatch(/A {7}fine\n.*Longer {2}note\n\n {2}Everything looks fine\.$/);
    expect(plain(renderChecks([{ name: 'A', state: 'warn', detail: 'x' }]))).toContain('Everything works; 1 thing is worth a look.');
    expect(plain(renderChecks([{ name: 'A', state: 'warn', detail: 'x' }, { name: 'B', state: 'warn', detail: 'y' }]))).toContain('2 things are worth a look.');
    expect(plain(renderChecks([{ name: 'A', state: 'fail', detail: 'x' }, { name: 'B', state: 'warn', detail: 'y' }]))).toContain('1 problem needs fixing.');
    expect(plain(renderChecks([{ name: 'A', state: 'fail', detail: 'x' }, { name: 'B', state: 'fail', detail: 'y' }]))).toContain('2 problems need fixing.');
  });

  it('purgeTargets and purge remove what is kept about past sessions', () => {
    expect(purgeTargets(true)).toEqual([]);
    const dir = configDir();
    for (const folder of ['sessions', 'checkpoints', 'projects', 'plugins']) mkdirSync(join(dir, folder), { recursive: true });
    for (const file of ['history.json', 'usage.json', 'trusted-mcp.json', 'trusted-hooks.json', 'trusted-imports.json', 'config.json']) writeFileSync(join(dir, file), '{}');
    expect(purgeTargets(false)).toEqual([join(dir, 'sessions'), join(dir, 'checkpoints'), join(dir, 'history.json')]);
    const all = purgeTargets(true);
    expect(all).toHaveLength(8);
    expect(purge(purgeTargets(false))).toEqual([]);
    expect(purgeTargets(false)).toEqual([]);
    expect(existsSync(join(dir, 'usage.json'))).toBe(true);
    purge(purgeTargets(true));
    expect(existsSync(join(dir, 'usage.json'))).toBe(false);
    expect(existsSync(join(dir, 'config.json'))).toBe(true); // the config and the plugins stay
    expect(existsSync(join(dir, 'plugins'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The headless output

describe('headless.ts', () => {
  it('toBlocks writes messages the way Claude Code does', () => {
    expect(toBlocks({ role: 'user', content: '<context>\nCurrent local time: now\n</context>\n\nhello' })).toEqual([{ type: 'text', text: 'hello' }]);
    expect(toBlocks({ role: 'assistant', content: 'plain' })).toEqual([{ type: 'text', text: 'plain' }]);
    const assistant: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'let me think' },
        { type: 'text', text: 'I will look.' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } },
      ],
    };
    expect(toBlocks(assistant)).toEqual([
      { type: 'thinking', thinking: 'let me think' },
      { type: 'text', text: 'I will look.' },
      { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a' } },
    ]);
    const tool = {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'c1', toolName: 'read_file', output: { type: 'text', value: 'content' } },
        { type: 'tool-result', toolCallId: 'c2', toolName: 'x', output: { type: 'json', value: { n: 1 } } },
        { type: 'tool-result', toolCallId: 'c3', toolName: 'x', output: { type: 'error-text', value: 'broke' } },
      ],
    } as unknown as ModelMessage;
    expect(toBlocks(tool)).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: 'content', is_error: false },
      { type: 'tool_result', tool_use_id: 'c2', content: '{"n":1}', is_error: false },
      { type: 'tool_result', tool_use_id: 'c3', content: 'broke', is_error: true },
    ]);
    const image = { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', image: 'abc', mediaType: 'image/jpeg' }] } as unknown as ModelMessage;
    expect(toBlocks(image)).toEqual([{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg' } }]);
  });

  it('readInputLine reads one user message per line', () => {
    expect(readInputLine('   ')).toBeUndefined();
    expect(readInputLine('just text')).toEqual({ text: 'just text', images: [] });
    expect(readInputLine(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }))).toEqual({ text: 'hi', images: [] });
    expect(readInputLine(JSON.stringify({ type: 'control_request', request: {} }))).toBeUndefined();
    expect(readInputLine(JSON.stringify({ type: 'user', message: { content: 42 } }))).toBeUndefined();
    expect(
      readInputLine(
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'look at' },
              { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'R0lG' } },
              { type: 'image', source: { type: 'url', url: 'http://x' } },
              { type: 'text', text: 'this' },
            ],
          },
        }),
      ),
    ).toEqual({ text: 'look at\nthis', images: [{ data: 'R0lG', mediaType: 'image/gif' }] });
    expect(() => readInputLine('{oops')).toThrow('The input stream has a line that is not JSON: {oops');
  });

  const result = { sessionId: 's', ok: true, subtype: 'success' as const, interrupted: false, result: 'done', started: Date.now(), turns: 1, usage: { requests: 1, input: 3, cached: 1, cacheWrite: 0, output: 2 }, cost: 0 };
  const init = { sessionId: 's', cwd: '/w', model: 'm', tools: ['read_file'], mcpServers: [], permissionMode: 'default', slashCommands: [], agents: [], skills: [], plugins: [], outputStyle: 'default', version: '0.7.0' };

  it('HeadlessOutput writes nothing for text, only the result for json', () => {
    const text: string[] = [];
    const plain = new HeadlessOutput('text', { write: (line) => text.push(line) });
    plain.init(init);
    plain.event({ type: 'assistant', message: { role: 'assistant', content: 'x' } }, 's');
    plain.result(result);
    expect(text).toEqual([]);

    const json: string[] = [];
    const one = new HeadlessOutput('json', { write: (line) => json.push(line) });
    one.init(init);
    one.event({ type: 'assistant', message: { role: 'assistant', content: 'x' } }, 's');
    one.denied({ kind: 'shell', subject: 'rm -rf x' }, 'no');
    one.result({ ...result, structured: { a: 1 }, errors: ['e1'] });
    expect(json).toHaveLength(1);
    expect(json[0]!.endsWith('\n')).toBe(true);
    expect(JSON.parse(json[0]!)).toMatchObject({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      result: 'done',
      session_id: 's',
      usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 0 },
      permission_denials: [{ tool_name: 'shell', tool_input: { subject: 'rm -rf x' }, reason: 'no' }],
      structured_output: { a: 1 },
      errors: ['e1'],
    });
  });

  it('HeadlessOutput writes a stream for stream-json, with deltas only when asked', () => {
    const lines: Array<Record<string, unknown>> = [];
    const write = (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>);
    const stream = new HeadlessOutput('stream-json', { write });
    stream.init(init);
    stream.event({ type: 'partial', text: 'He', kind: 'text' }, 's');
    stream.event({ type: 'assistant', message: { role: 'assistant', content: 'Hello' } }, 's');
    stream.event({ type: 'user', message: { role: 'user', content: 'sub prompt' }, parentToolUseId: 'call_9' }, 's');
    stream.event({ type: 'compact', trigger: 'auto' }, 's');
    stream.denied({ kind: 'edit', subject: 'a.txt' }, 'plan', { tool: 'write_file', toolUseId: 'c1', input: { path: 'a.txt' } });
    stream.result({ ...result, ok: false, subtype: 'error_max_turns' });
    expect(lines.map((line) => line.type)).toEqual(['system', 'assistant', 'user', 'system', 'result']);
    expect(lines[0]).toMatchObject({ type: 'system', subtype: 'init', session_id: 's', tools: ['read_file'], brain_version: '0.7.0' });
    expect(lines[1]).toEqual({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }, session_id: 's', parent_tool_use_id: null });
    expect(lines[2]!.parent_tool_use_id).toBe('call_9');
    expect(lines[3]).toEqual({ type: 'system', subtype: 'compact_boundary', session_id: 's', compact_metadata: { trigger: 'auto' } });
    expect(lines[4]).toMatchObject({ subtype: 'error_max_turns', is_error: true, permission_denials: [{ tool_name: 'write_file', tool_use_id: 'c1', tool_input: { path: 'a.txt' }, reason: 'plan' }] });

    const partial: unknown[] = [];
    const withParts = new HeadlessOutput('stream-json', { partial: true, write: (line) => partial.push(JSON.parse(line)) });
    withParts.event({ type: 'partial', text: 'He', kind: 'text' }, 's');
    withParts.event({ type: 'partial', text: 'hmm', kind: 'reasoning' }, 's');
    expect(partial).toEqual([
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'He' } }, session_id: 's', parent_tool_use_id: null },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } }, session_id: 's', parent_tool_use_id: null },
    ]);
  });
});
