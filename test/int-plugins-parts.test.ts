import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runHooks } from '../src/hooks.js';
import { samePath } from '../src/plugin-common.js';
import { compareVersions, parseVersion } from '../src/plugin-versions.js';
import {
  describeContents,
  installPlugin,
  pluginCommands,
  pluginEnv,
  pluginHooks,
  pluginLspServers,
  pluginOptions,
  pluginParts,
  pluginServers,
  readManifest,
  readPluginInfo,
  validatePath,
  versionSatisfies,
  type Finding,
} from '../src/plugins.js';
import { pluginsHome, project, run, useSandbox, workDir, writeFiles } from './support/int-plugins-kit.js';

useSandbox();

/** A plugin folder with a manifest made of `manifest` and the other files given. */
const plugin = (name: string, manifest: object | string, files: Record<string, string> = {}) =>
  writeFiles(join(workDir, name), { '.claude-plugin/plugin.json': typeof manifest === 'string' ? manifest : JSON.stringify({ name, version: '1.0.0', description: 'd', author: { name: 'a' }, ...manifest }), ...files });

/** What `validatePath` finds, as "level where: message" lines. */
const findings = (root: string) => validatePath(root).findings.map((finding: Finding) => `${finding.level} ${finding.where}: ${finding.message}`);

describe('what a plugin says about itself', () => {
  it('is read past the mark some editors put at the start of a file', () => {
    const root = plugin('marked', `\uFEFF${JSON.stringify({ name: 'marked', version: '2.0.0' })}`);
    expect(readManifest(root)).toEqual({ name: 'marked', version: '2.0.0', description: undefined });
  });

  it('names its author with a text or an object, and needs written in any of three ways', () => {
    const root = plugin('facts', { author: 'Jo Doe', dependencies: ['', '@nowhere', { name: '' }, { name: 'real', marketplace: 'here' }] });
    expect(readPluginInfo(root)).toMatchObject({ author: { name: 'Jo Doe', email: undefined, url: undefined }, dependencies: [{ name: 'real', marketplace: 'here', version: undefined }] });
  });

  it('declares nothing when its manifest cannot be read: what is in the usual folders is all it brings', () => {
    const root = plugin('broken', '{ "name": "broken", "commands": ["./elsewhere/y.md"], ', { 'commands/x.md': 'x', 'elsewhere/y.md': 'y' });
    expect(pluginCommands([{ name: 'broken', root }]).map((command) => command.name)).toEqual(['x']);
    expect(describeContents({ root })).toEqual(['1 skill']);
    expect(() => readManifest(root)).toThrow('Cannot read');
  });
});

describe('the parts of a plugin, as they are declared', () => {
  it('commands written into the manifest need an object; a named file that is no Markdown is no command', () => {
    const root = plugin('cmds', { commands: { text: 'not an object', ok: { content: 'Do it.' } } });
    expect(pluginCommands([{ name: 'cmds', root }]).map((command) => command.name)).toEqual(['ok']);
    const listed = plugin('listed', { commands: ['./notes.txt', './real.md'] }, { 'notes.txt': 'x', 'real.md': 'x' });
    expect(pluginCommands([{ name: 'listed', root: listed }]).map((command) => command.name)).toEqual(['real']);
  });

  it('a hook that is no command line is kept, and an event whose every hook needs an answer in a shell is dropped', () => {
    const root = plugin('hooky', {
      userConfig: { token: { type: 'string', title: 'T', description: 'D' } },
      hooks: {
        PostToolUse: [{ hooks: [{ type: 'http', url: 'https://example.com/hook' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'notify ${user_config.token}' }] }],
      },
    });
    const hooks = pluginHooks({ name: 'hooky', root }, project);
    expect(hooks).toEqual({ PostToolUse: [expect.objectContaining({ type: 'http', url: 'https://example.com/hook' })] });
    expect(pluginParts({ root }).find((part) => part.kind === 'hook')).toEqual({ kind: 'hook', names: ['PostToolUse'], count: 1 });
  });

  it('a hook command line names the folders by the variables that hold them, as its shell writes them', () => {
    const root = plugin('hooky', {
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'node "${BRAIN_PLUGIN_ROOT}/a.js" ${CLAUDE_PLUGIN_DATA}' }] },
          { hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/b.sh"', shell: 'bash' }] },
          // Without a shell, nothing reads the folder as code: the program gets it as it is.
          { hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/c', args: ['${CLAUDE_PROJECT_DIR}'] }] },
          { hooks: [{ type: 'http', url: 'http://127.0.0.1:1/${CLAUDE_PROJECT_DIR}' }] },
        ],
      },
    });
    const commands = (platform: NodeJS.Platform) => pluginHooks({ name: 'hooky', root }, project, platform).PreToolUse?.map((hook) => [hook.command ?? hook.url, ...(hook.args ?? [])]);
    expect(commands('win32')).toEqual([
      ['node "${env:CLAUDE_PLUGIN_ROOT}/a.js" ${env:CLAUDE_PLUGIN_DATA}'],
      ['"${CLAUDE_PLUGIN_ROOT}/b.sh"'],
      [`${root}/c`, project],
      [`http://127.0.0.1:1/${project}`],
    ]);
    expect(commands('linux')?.[0]).toEqual(['node "${CLAUDE_PLUGIN_ROOT}/a.js" ${CLAUDE_PLUGIN_DATA}']);
  });

  it('a folder whose name is a command does not run when a hook command line is given that folder', async () => {
    const cwd = join(workDir, 'a$(mkdir pwned);b');
    mkdirSync(cwd, { recursive: true });
    const root = plugin('hooky', { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo "${CLAUDE_PROJECT_DIR}|${BRAIN_PLUGIN_ROOT}"' }] }] } });
    const part = { name: 'hooky', root };
    // As a session runs it: with the plugin's folders in the hook's environment.
    const env = pluginEnv(part, cwd);
    const SessionStart = pluginHooks(part, cwd).SessionStart?.map((hook) => ({ ...hook, env }));
    const outcome = await runHooks({ SessionStart }, 'SessionStart', {}, { cwd, sessionId: 'test' });
    expect(outcome.warnings).toEqual([]);
    expect(outcome.output).toContain(`${cwd}|${root}`);
    expect(existsSync(join(cwd, 'pwned'))).toBe(false);
  });

  it('an MCP server that is not an object is left out; the others keep what is not a text as it is', () => {
    const root = plugin('servers', {}, { '.mcp.json': JSON.stringify({ mcpServers: { bad: 5, 'my.server': { command: 'x', timeout: 5000, enabled: true } } }) });
    expect(pluginServers({ name: 'servers', root }, project)).toEqual({ plugin_servers_my_server: { command: 'x', timeout: 5000, enabled: true } });
    expect(pluginParts({ root }).find((part) => part.kind === 'MCP server')).toEqual({ kind: 'MCP server', names: ['my_server'], count: 1 });
  });

  it('a language server is used only when every setting of it is right', () => {
    const servers = {
      good: { command: 'gopls', transport: 'socket', maxRestarts: 0, diagnostics: true, extensionToLanguage: { '.go': 'go' } },
      notObject: 'gopls',
      noCommand: { command: ' ', extensionToLanguage: { '.go': 'go' } },
      badArgs: { command: 'x', args: [1], extensionToLanguage: { '.x': 'x' } },
      badEnv: { command: 'x', env: { A: 1 }, extensionToLanguage: { '.x': 'x' } },
      badTransport: { command: 'x', transport: 'pipe', extensionToLanguage: { '.x': 'x' } },
      badFolder: { command: 'x', workspaceFolder: 7, extensionToLanguage: { '.x': 'x' } },
      badRestarts: { command: 'x', maxRestarts: -1, extensionToLanguage: { '.x': 'x' } },
      badSwitch: { command: 'x', diagnostics: 'yes', extensionToLanguage: { '.x': 'x' } },
      emptyLanguage: { command: 'x', extensionToLanguage: { '.x': ' ' } },
    };
    const root = plugin('langs', {}, { '.lsp.json': JSON.stringify(servers) });
    expect(pluginLspServers([{ name: 'langs', root }], project)).toEqual([{ plugin: 'langs', name: 'good', config: servers.good }]);
    expect(findings(root).filter((line) => line.includes('lspServers'))).toEqual([
      'error lspServers → notObject: The language server is not used: it is not an object.',
      'error lspServers → noCommand: The language server is not used: it needs a "command".',
      'error lspServers → badArgs: The language server is not used: "args" must be a list of texts.',
      'error lspServers → badEnv: The language server is not used: "env" must map names to texts.',
      'error lspServers → badTransport: The language server is not used: "transport" must be "stdio" or "socket".',
      'error lspServers → badFolder: The language server is not used: "workspaceFolder" must be a path.',
      'error lspServers → badRestarts: The language server is not used: "maxRestarts" must be a whole number, 0 or more.',
      'error lspServers → badSwitch: The language server is not used: "diagnostics" must be true or false.',
      'error lspServers → emptyLanguage: The language server is not used: it needs "extensionToLanguage", which maps file endings to languages: { ".go": "go" }.',
    ]);
    // A program given by its full path may have a space in it.
    const spaced = plugin('spaced', {}, { '.lsp.json': JSON.stringify({ go: { command: '/opt/my tools/gopls', extensionToLanguage: { '.go': 'go' } } }) });
    expect(findings(spaced)).toEqual([]);
  });
});

describe('the questions of a plugin', () => {
  it('take what they leave out from the key, and a type brain does not know is a text', () => {
    const root = plugin('asks', { userConfig: { region: { type: 'colour' } }, channels: ['not a channel', { userConfig: { bot: { type: 'string', title: 'Bot', description: 'D' } } }] });
    expect(pluginOptions({ root }).map((option) => [option.key, option.type, option.title, option.description])).toEqual([
      ['region', 'string', 'region', ''],
      ['bot', 'string', 'Bot', 'D'],
    ]);
  });

  it('are filled into the environment of a program only where they have a value', () => {
    const root = plugin('env-kit', { userConfig: { open: { type: 'string', title: 'Open', description: 'No answer, no default' }, set: { type: 'number', title: 'Set', description: 'D', default: 3 } } });
    const env = pluginEnv({ root }, project);
    expect(env.CLAUDE_PLUGIN_DATA).toBe(join(pluginsHome(), 'data', 'env-kit'));
    expect(env.CLAUDE_PLUGIN_OPTION_SET).toBe('3');
    expect(Object.keys(env).some((name) => name.includes('OPTION_OPEN'))).toBe(false);
  });

  it('a plugin that asks for nothing says so when it is given an answer, and an answer taken away leaves no empty record', async () => {
    const plain = plugin('plain', {});
    await installPlugin(plain);
    expect((await run(['configure', 'plain', 'x=1'])).text).toContain('The plugin has no option "x". It asks for nothing.');
    expect((await run(['configure', 'plain'])).text).toBe('The plugin "plain" has no questions.');

    const root = plugin('one', { userConfig: { tone: { type: 'string', title: 'Tone', description: 'D' } } });
    await installPlugin(root);
    await run(['configure', 'one', 'tone=warm']);
    await run(['configure', 'one', 'tone=']);
    expect(pluginOptions({ root, id: 'one' })[0]).toMatchObject({ value: undefined, answered: false });
  });
});

describe('brain plugin validate, the rest of what it checks', () => {
  it('names, paths and the places of the parts', () => {
    const root = plugin('places', {
      name: '-dash',
      agents: [5],
      skills: ['./skills'],
      hooks: ['./hooks/notes.txt', 7, './hooks/list.json'],
      mcpServers: ['./bundle.mcpb', './servers.json', 'https://example.com/remote.dxt'],
      commands: { ok: { source: './ok.md' }, text: 'not an object' },
      experimental: { monitors: './monitors.json' },
      channels: ['not an object', { userConfig: { token: { type: 'string', title: 'Token', description: 'D' } } }],
      userConfig: 'not an object',
    }, {
      'skills/a/SKILL.md': 'x',
      'hooks/notes.txt': 'x',
      'hooks/list.json': '[]',
      'bundle.mcpb': 'x',
      'servers.json': JSON.stringify({ mcpServers: { api: { url: 'http://localhost:3000/mcp', headers: { Authorization: 'Bearer ${user_config.token}', 'X-Trace': 'on' } } } }),
      'ok.md': 'x',
    });
    expect(findings(root)).toEqual(
      expect.arrayContaining([
        'error name: "-dash" may only contain letters, digits, "-", "_" and ".".',
        'error agents[0]: A path has to be a text.',
        'error hooks[0]: ./hooks/notes.txt has to be a .json file.',
        'note mcpServers: brain does not unpack MCP bundles; ./bundle.mcpb is left out.',
        'note mcpServers: brain does not unpack MCP bundles; https://example.com/remote.dxt is left out.',
        'error commands.text: A command needs "source" or "content", and not both.',
        'note monitors: brain has no use for monitors.',
        'error hooks: Hooks are an object with one entry per event.',
        'error ./hooks/list.json: Hooks are an object with one entry per event.',
        'error channels[0]: A channel is an object.',
        'error userConfig: This is an object with one entry per question.',
      ]),
    );
    const lines = findings(root);
    // What is in order is not mentioned: the folder of skills, the .md command, a server on this computer, a header with a placeholder.
    for (const fine of ['skills', 'commands.ok', 'servers.json', 'mcpServers → api']) expect(lines.filter((line) => line.split(':')[0]!.endsWith(` ${fine}`))).toEqual([]);
  });

  it('hooks written in either form, with the program and its arguments apart', () => {
    const root = plugin('hooks-forms', {
      hooks: { PreToolUse: [{ command: 'node "${CLAUDE_PLUGIN_ROOT}/a.js"' }, { matcher: 'Bash', hooks: [{ type: 'command', command: 'run', args: ['${user_config.x}', '${CLAUDE_PLUGIN_ROOT}'] }] }] },
      userConfig: { x: { type: 'string', title: 'X', description: 'D' } },
    });
    expect(findings(root)).toEqual([]);
  });

  it('questions and channels', () => {
    const root = plugin('questions', {
      userConfig: {
        notObject: 'x',
        badDefault: { type: 'string', title: 'T', description: 'D', default: { a: 1 } },
        noOptions: { type: 'string', title: 'T', description: 'D', options: [] },
        longOption: { type: 'string', title: 'T', description: 'D', options: ['x'.repeat(65)] },
        fine: { type: 'string', title: 'T', description: 'D', options: ['a', 'b'], required: true },
      },
      mcpServers: { chat: { command: 'chat' } },
      channels: [{ server: 'chat', displayName: 'Chat' }, { server: ' ' }],
    });
    expect(findings(root)).toEqual([
      'note channels: brain has no use for channels (their questions are asked all the same).',
      'error channels[1].server: This has to name one of the MCP servers of the plugin.',
      'error userConfig.notObject: A question is an object with "type", "title" and "description".',
      'error userConfig.badDefault.default: A default is a text, a number, true or false, or a list of texts.',
      'error userConfig.noOptions.options: Options are a list of texts of 1 to 64 characters.',
      'error userConfig.longOption.options: Options are a list of texts of 1 to 64 characters.',
    ]);
  });

  it('names with characters that hide, a folder without a manifest, a marketplace without a name, a file that is no manifest', () => {
    const hidden = plugin('hidden', { name: `isolated${String.fromCharCode(0x2066)}name` });
    expect(findings(hidden)[0]).toBe(`error name: "isolated${String.fromCharCode(0x2066)}name" may not contain spaces, "@", ":" or path separators.`);

    const unnamed = writeFiles(join(workDir, 'no manifest'), { 'commands/x.md': 'x' });
    expect(findings(unnamed)).toEqual(['error name: Without a manifest the plugin is called like its folder, and "no manifest" may only contain letters, digits, "-", "_" and ".".']);

    const market = writeFiles(join(workDir, 'nameless-market'), { '.claude-plugin/marketplace.json': JSON.stringify({ owner: { name: 'x' }, plugins: [] }) });
    expect(validatePath(market)).toMatchObject({ kind: 'marketplace', name: 'nameless-market', plugins: 0 });

    // A file that is not a manifest stands for the folder it is in.
    const kit = plugin('kit', {}, { 'commands/hello.md': 'x' });
    expect(validatePath(join(kit, 'commands', 'hello.md'))).toMatchObject({ kind: 'plugin', name: 'commands', root: join(kit, 'commands') });
  });
});

describe('versions', () => {
  it('compare by their parts before the release, and a range without numbers', () => {
    const v = (text: string) => parseVersion(text)!;
    expect(parseVersion('1')).toEqual({ numbers: [1, 0, 0], pre: [] });
    expect(compareVersions(v('1.0.0-beta'), v('1.0.0-beta.1'))).toBeLessThan(0);
    expect(compareVersions(v('1.0.0-beta.1'), v('1.0.0-beta'))).toBeGreaterThan(0);
    expect(compareVersions(v('1.0.0-1'), v('1.0.0-alpha'))).toBeLessThan(0);
    expect(compareVersions(v('1.0.0-alpha'), v('1.0.0-1'))).toBeGreaterThan(0);
    expect(compareVersions(v('1.0.0-beta'), v('1.0.0-alpha'))).toBeGreaterThan(0);
    expect(compareVersions(v('1.0.0-rc.1'), v('1.0.0-rc.1'))).toBe(0);
    expect(compareVersions(v('1.2.0'), v('1.1.9'))).toBeGreaterThan(0);
    expect(versionSatisfies('2.0.0-beta.1', '2.0.0-beta.1')).toBe(true);
    expect(versionSatisfies('1.2.4', '>1.2.3')).toBe(true);
    expect(versionSatisfies('1.2.3', '>1.2.3')).toBe(false);
    // "less than any version" and "more than any version" hold for none.
    expect(versionSatisfies('0.0.0', '<*')).toBe(false);
    expect(versionSatisfies('9.9.9', '>x')).toBe(false);
  });
});

describe('paths', () => {
  it('are the same regardless of case on Windows alone', () => {
    expect(samePath('C:\\Kit', 'c:\\kit', 'win32')).toBe(true);
    expect(samePath('/home/Kit', '/home/kit', 'linux')).toBe(false);
    expect(samePath('/home/kit', '/home/kit', 'linux')).toBe(true);
  });
});
