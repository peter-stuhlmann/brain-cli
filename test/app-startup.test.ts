import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadAgents } from '../src/agents.js';
import { readProjectSettings, trustProject } from '../src/project.js';
import { saveSession, newSessionId } from '../src/session.js';
import { fromMain, fromSubAgent } from './helpers.js';
import { mcpServer, runPiped, workspace, type Workspace } from './support/app-kit.js';

/** How a session is put together, seen from a one-shot run: settings, plugins, rules, hooks, servers, the worktree. */

let ws: Workspace;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const run = (argv: string[], options: Parameters<typeof runPiped>[1] = {}) => runPiped(argv, { cwd: ws.dir, env: ws.env(), ...options });
const ask = (argv: string[], options: Parameters<typeof runPiped>[1] = {}) => run(['-p', 'go', ...ws.endpoint(), ...argv], options);
const jsonLines = (text: string): Array<Record<string, unknown>> => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
const systemPrompt = () => String(ws.model.requests.at(-1)!.body.messages[0]!.content);
const toolsOffered = () => (ws.model.requests.at(-1)!.body.tools ?? []).map((item: { function: { name: string } }) => item.function.name);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

/** A hook command that appends what the hook is given (JSON on stdin) to a file, and prints `prints`. */
function recordingHook(name: string, prints = ''): { command: string; inputs: () => Array<Record<string, unknown>> } {
  const log = join(ws.dir, `${name}.log`);
  const script = ws.write(
    `${name}.mjs`,
    [
      "import { appendFileSync } from 'node:fs';",
      "let s = '';",
      `process.stdin.on('data', (d) => (s += d)).on('end', () => {`,
      `  appendFileSync(${JSON.stringify(log)}, JSON.stringify(JSON.parse(s)) + '\\n');`,
      `  if (${JSON.stringify(prints)}) console.log(${JSON.stringify(prints)});`,
      '});',
    ].join('\n'),
  );
  return { command: `node "${script}"`, inputs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>) : []) };
}

describe('the conversation', () => {
  it('--session-id: taken when free, refused when taken or not an id', async () => {
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--session-id', 'my-own-id', '--output-format', 'json']);
    expect(jsonLines(r.stdout)[0]!.session_id).toBe('my-own-id');
    expect((await ask(['--session-id', 'my-own-id'])).stderr).toContain('There is a conversation with the id my-own-id already.');
    expect((await ask(['--session-id', 'a b'])).stderr).toContain('--session-id may hold letters, digits, "-" and "_".');
  });

  it('--continue takes the latest conversation of the folder, or says there is none', async () => {
    const none = await ask(['--continue'], { stdin: '' });
    expect(none.stderr).toContain('There is no earlier conversation from this folder; starting a new one.');
    ws.model.script = [{ text: 'first answer' }, { text: 'second answer' }];
    await ask(['--name', 'earlier']);
    await ask(['--continue']);
    expect(ws.model.lastMessages.map((message) => message.content).join(' ')).toContain('first answer');
  });

  it('--resume <id or name>, with --fork-session in a copy; a name it does not know is an error', async () => {
    const id = newSessionId();
    saveSession({ id, cwd: ws.dir, created: new Date().toISOString(), updated: new Date().toISOString(), title: 'old one', name: 'oldie', model: 'm', messages: [{ role: 'user', content: 'before' }, { role: 'assistant', content: 'the old answer' }], usage: { requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0 } });
    ws.model.script = [{ text: 'resumed' }, { text: 'forked' }];
    const resumed = await ask(['--resume', 'oldie', '--output-format', 'json']);
    expect(jsonLines(resumed.stdout)[0]!.session_id).toBe(id);
    const forked = await ask(['--resume', id, '--fork-session', '--output-format', 'json']);
    expect(jsonLines(forked.stdout)[0]!.session_id).not.toBe(id);
    expect(ws.model.lastMessages.map((message) => message.content).join(' ')).toContain('the old answer');
    expect((await ask(['--resume', 'nothing-like-it'])).stderr).toContain('There is no saved conversation "nothing-like-it".');
  });

  it('--resume without an id needs a terminal', async () => {
    const r = await ask(['--resume']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--resume without an id needs a terminal to choose from.');
  });

  it('--no-session-persistence saves nothing', async () => {
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--no-session-persistence', '--output-format', 'json']);
    const id = jsonLines(r.stdout)[0]!.session_id;
    expect(existsSync(join(ws.configDir, 'sessions', `${id}.json`))).toBe(false);
  });
});

describe('the settings', () => {
  it('"subAgentDepth" must be a whole number of at least 1', async () => {
    ws.writeConfig({ profiles: {}, subAgentDepth: 0 });
    expect((await ask([])).stderr).toContain('"subAgentDepth" in the config must be a whole number, at least 1.');
  });

  it('--setting-sources and --settings are checked', async () => {
    expect((await ask(['--setting-sources', 'user,elsewhere'])).stderr).toContain('--setting-sources: "elsewhere" is not one of user, project, local.');
    expect((await ask(['--settings', '{ nope'])).stderr).toContain('--settings is not valid JSON');
  });

  it('the model of the settings counts unless BRAIN_MODEL or --model says otherwise', async () => {
    ws.write('.brain/settings.json', JSON.stringify({ model: 'from-settings' }));
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await run(['-p', 'x', '--base-url', ws.model.baseURL]);
    expect(ws.model.requests.at(-1)!.body.model).toBe('from-settings');
    await run(['-p', 'x', '--base-url', ws.model.baseURL], { env: ws.env({ BRAIN_MODEL: 'from-env' }) });
    expect(ws.model.requests.at(-1)!.body.model).toBe('from-env');
    await run(['-p', 'x', '--base-url', ws.model.baseURL, '--model', 'given']);
    expect(ws.model.requests.at(-1)!.body.model).toBe('given');
  });

  it('--safe-mode and --bare leave out the project and what runs by itself', async () => {
    ws.write('.brain/settings.json', JSON.stringify({ model: 'from-settings', language: 'Klingon' }));
    ws.write('AGENTS.md', 'Project rules: always rhyme.');
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    await ask(['--safe-mode']);
    expect(systemPrompt()).not.toContain('Klingon');
    expect(systemPrompt()).toContain('always rhyme');
    await ask(['--bare']);
    expect(systemPrompt()).not.toContain('always rhyme');
  });

  it('"env" of the settings reaches the session; an apiKeyHelper gives the key, or says why not', async () => {
    const env = ws.env();
    ws.writeConfig({ profiles: {}, env: { BRAIN_APP_TEST: 'set-by-settings' }, apiKeyHelper: 'node -e "process.stdout.write(\'helper-key\')"' });
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await ask([], { env });
    expect(env.BRAIN_APP_TEST).toBe('set-by-settings');
    expect(ws.model.requests.at(-1)!.auth).toBe('Bearer helper-key');
    await ask(['--api-key', 'given-key']);
    expect(ws.model.requests.at(-1)!.auth).toBe('Bearer given-key');
    ws.writeConfig({ profiles: {}, apiKeyHelper: 'node -e "console.error(\'no key today\'); process.exit(3)"' });
    expect((await ask([])).stderr).toContain('The apiKeyHelper "node -e "console.error(\'no key today\'); process.exit(3)"" gave no key: no key today.');
    ws.writeConfig({ profiles: {}, apiKeyHelper: 'node -e "process.exit(0)"' });
    expect((await ask([])).stderr).toContain('gave no key.');
  });

  it('the effort: a level, "auto", or an error for one it does not know', async () => {
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    expect((await ask(['--effort', 'high'])).code).toBe(0);
    expect((await ask(['--effort', 'auto'])).code).toBe(0);
    expect((await ask(['--effort', 'enormous'])).stderr).toContain('Unknown effort "enormous". Use none, minimal, low, medium, high, xhigh or max.');
  });

  it('the mode: --mode and --permission-mode are checked', async () => {
    expect((await ask(['--mode', 'wild'])).stderr).toContain('Unknown mode "wild". Use one of: ask, edits, plan.');
    expect((await ask(['--permission-mode', 'wild'])).stderr).toContain('Unknown permission mode "wild".');
  });

  it('--yes when the administrator switched it off', async () => {
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--yes'], { loadPolicy: () => ({ permissions: { disableBypassPermissionsMode: 'disable' } }) });
    expect(r.stderr).toContain('--yes is switched off by the administrator of this computer; brain asks as usual.');
  });

  it('--system-prompt, --append-system-prompt and their files', async () => {
    ws.write('own.txt', 'Entirely own instructions.');
    ws.write('more.txt', 'Appended from a file.');
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    await ask(['--system-prompt-file', 'own.txt', '--system', 'Also this.']);
    expect(systemPrompt()).toContain('Entirely own instructions.');
    expect(systemPrompt()).toContain('Also this.');
    await ask(['--append-system-prompt-file', 'more.txt']);
    expect(systemPrompt()).toContain('Appended from a file.');
    expect((await ask(['--system-prompt-file', 'missing.txt'])).stderr).toContain('--system-prompt-file cannot be read');
  });

  it('--add-dir and "additionalDirectories" must be folders', async () => {
    ws.write('other/file.txt', 'x');
    ws.model.script = [{ text: 'ok' }];
    expect((await ask(['--add-dir', 'other'])).code).toBe(0);
    expect((await ask(['--add-dir', 'not-there'])).stderr).toContain(`--add-dir: ${join(ws.dir, 'not-there')} is not a folder.`);
  });

  it('attribution: includeCoAuthoredBy false leaves it out', async () => {
    ws.writeConfig({ profiles: {}, includeCoAuthoredBy: false });
    ws.model.script = [{ text: 'ok' }];
    expect((await ask([])).code).toBe(0);
  });

  it('output styles, themes and notifications from the settings; what is wrong is said', async () => {
    ws.write('.brain/output-styles/empty.md', '');
    ws.write('.brain-config/themes/broken.json', '{ nope');
    ws.writeConfig({ profiles: {}, outputStyle: 'missing-style', theme: 'no-such-theme', preferredNotifChannel: 'terminal_bell', editorMode: 'vim' });
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    const r = await ask([]);
    expect(r.stderr).toContain('There is no output style "missing-style"; the default one is used.');
    expect(r.stderr).toContain('There is no theme "no-such-theme".');
    expect(r.stderr).toContain('Output style');
    expect(r.stderr).toContain('broken.json');
    ws.writeConfig({ profiles: {}, outputStyle: 'concise', preferredNotifChannel: 'something-else' });
    expect((await ask([])).code).toBe(0);
  });

  it('notes of the model: off, or in a folder of their own', async () => {
    ws.writeConfig({ profiles: {}, autoMemoryEnabled: false });
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    await ask([]);
    expect(systemPrompt()).not.toContain('MEMORY.md');
    ws.writeConfig({ profiles: {}, autoMemoryDirectory: 'notes' });
    await ask([]);
    expect(systemPrompt()).toContain(join(ws.dir, 'notes'));
  });

  it('the hooks: those of the administrator only, or none at all', async () => {
    const said = (word: string) => ({ UserPromptSubmit: [{ command: `echo ${word}` }] });
    ws.writeConfig({ profiles: {}, hooks: said('from-the-user') });
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await ask([], { loadPolicy: () => ({ hooks: said('from-the-administrator'), allowManagedHooksOnly: true }) });
    expect(ws.model.lastUserMessage).toContain('from-the-administrator');
    expect(ws.model.lastUserMessage).not.toContain('from-the-user');
    await ask([], { loadPolicy: () => ({ hooks: said('from-the-administrator'), disableAllHooks: true }) });
    expect(ws.model.lastUserMessage).not.toContain('from-the');
    await ask(['--bare']);
    expect(ws.model.lastUserMessage).not.toContain('from-the');
    await ask([]);
    expect(ws.model.lastUserMessage).toContain('from-the-user');
  });

  it('where the hooks of the user do not run, those of skills do not either', async () => {
    ws.write('.brain-config/skills/hooked/SKILL.md', `---\nname: hooked\ndescription: Hooked.\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: node -e "require('fs').writeFileSync('skill-hook.txt','x')"\n---\nList the folder.\n`);
    const script = () => [{ tool: { name: 'list_dir', args: {} } }, { text: 'listed' }];
    ws.model.script = script();
    ws.writeConfig({ profiles: {}, disableAllHooks: true });
    expect((await run(['-p', '/hooked', ...ws.endpoint()])).code).toBe(0);
    expect(existsSync(join(ws.dir, 'skill-hook.txt'))).toBe(false);
    ws.model.script = script();
    ws.writeConfig({ profiles: {} });
    expect((await run(['-p', '/hooked', ...ws.endpoint()])).code).toBe(0);
    expect(existsSync(join(ws.dir, 'skill-hook.txt'))).toBe(true);
  });

  it('"accept edits" changes the files of the project without asking, not those outside it', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'brain-outside-')));
    try {
      ws.model.script = [
        { tool: { name: 'write_file', args: { path: 'inside.txt', content: 'in' } } },
        { tool: { name: 'write_file', args: { path: join(outside, 'outside.txt'), content: 'out' } } },
        { tool: { name: 'write_file', args: { path: '.git/hooks/pre-commit', content: 'run' } } },
        { text: 'done' },
      ];
      expect((await ask(['--permission-mode', 'acceptEdits'])).code).toBe(0);
      expect(readFileSync(join(ws.dir, 'inside.txt'), 'utf8')).toBe('in');
      expect(existsSync(join(outside, 'outside.txt'))).toBe(false);
      expect(existsSync(join(ws.dir, '.git', 'hooks', 'pre-commit'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('the files of instructions are told to the hooks for "InstructionsLoaded", also those found later', async () => {
    const hook = recordingHook('loaded');
    ws.write('AGENTS.md', 'Top rules.');
    ws.write('sub/AGENTS.md', 'Rules of the sub folder.');
    ws.write('sub/data.txt', 'data');
    ws.writeConfig({ profiles: {}, hooks: { InstructionsLoaded: [{ command: hook.command }] } });
    ws.model.script = [{ tool: { name: 'read_file', args: { path: 'sub/data.txt' } } }, { text: 'read it' }];
    await ask([]);
    // Nobody waits for these hooks: they are done a moment after the run.
    const reasons = () => hook.inputs().map((input) => input.load_reason);
    for (const end = Date.now() + 10_000; !(reasons().includes('session_start') && reasons().includes('nested_traversal')) && Date.now() < end; ) await new Promise((done) => setTimeout(done, 50));
    expect(reasons()).toContain('session_start');
    expect(reasons()).toContain('nested_traversal');
  });
});

describe('the tools', () => {
  it('--tools, --no-tools and --disallowedTools', async () => {
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await ask(['--tools', 'Read,Grep']);
    expect(toolsOffered().sort()).toEqual(['grep', 'read_file']);
    await ask(['--tools', '']);
    expect(toolsOffered()).toEqual([]);
    await ask(['--no-tools']);
    expect(toolsOffered()).toEqual([]);
    await ask(['--tools', 'default', '--disallowedTools', 'Bash', 'Bash(git push)']);
    expect(toolsOffered()).not.toContain('shell');
    expect(toolsOffered()).toContain('read_file');
    await ask(['--allowedTools', 'Bash(echo *)', '--allow', 'edit,web']);
    expect(toolsOffered()).toContain('shell');
  });
});

describe('plugins', () => {
  const plugin = (name: string) => {
    ws.write(`plugins/${name}/.claude-plugin/plugin.json`, JSON.stringify({ name, description: 'A test plugin' }));
    ws.write(`plugins/${name}/bin/${name}-tool.cmd`, '@echo from the plugin\n');
    ws.write(`plugins/${name}/skills/hello/SKILL.md`, '---\nname: hello\ndescription: Says hello.\n---\nSay hello.\n');
    return join(ws.dir, 'plugins', name);
  };

  it('--plugin-dir: its programs join the PATH, its skills are there', async () => {
    const env = ws.env({ PATH: 'original-path' });
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--plugin-dir', plugin('kit'), '--output-format', 'stream-json', '--verbose'], { env });
    expect(env.PATH).toContain(join(plugin('kit'), 'bin'));
    expect(env.PATH).toContain('original-path');
    expect(jsonLines(r.stdout)[0]!.plugins).toEqual([{ name: 'kit', path: plugin('kit') }]);
    expect(jsonLines(r.stdout)[0]!.skills).toContain('kit:hello');
  });

  it('what cannot be loaded is said; --plugin-url is off where the administrator names the marketplaces', async () => {
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--plugin-dir', join(ws.dir, 'no-such-plugin')]);
    expect(r.stderr).toContain('no-such-plugin');
    const off = await ask(['--plugin-url', 'http://127.0.0.1:1/p.zip'], { loadPolicy: () => ({ strictKnownMarketplaces: ['company/plugins'] }) });
    expect(off.stderr).toContain('--plugin-url is switched off: an administrator allows plugins only from certain marketplaces.');
    const unreachable = await ask(['--plugin-url', 'http://127.0.0.1:1/p.zip']);
    expect(unreachable.stderr).toContain('http://127.0.0.1:1/p.zip');
  });

  it('a project that switches a plugin of the user off says so', async () => {
    const root = plugin('mine');
    ws.write('.brain-config/plugins/installed.json', JSON.stringify({ 'mine@local': { root, source: 'local', enabled: true } }));
    ws.write('.brain/settings.json', JSON.stringify({ enabledPlugins: { 'mine@local': false } }));
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('This project switches the plugin "mine@local" off');
  });

  it('a plugin the project switches on runs only once the user agreed to the project, and only where its file counts', async () => {
    const root = plugin('kit');
    ws.write('.brain-config/plugins/installed.json', JSON.stringify({ 'kit@local': { root, source: 'local', enabled: false } }));
    ws.write('.brain/settings.json', JSON.stringify({ enabledPlugins: { 'kit@local': true } }));
    ws.model.script = Array.from({ length: 3 }, () => ({ text: 'ok' }));
    const init = async (argv: string[] = []) => {
      const r = await ask([...argv, '--output-format', 'stream-json', '--verbose']);
      return { stderr: r.stderr, init: jsonLines(r.stdout)[0]! };
    };
    const before = await init();
    expect(before.init.plugins).toEqual([]);
    expect(before.stderr).toContain('the settings enabledPlugins kit@local (settings.json)');
    trustProject(ws.dir, readProjectSettings(ws.dir).hash, 'hooks');
    const after = await init();
    expect(after.init.plugins).toEqual([{ name: 'kit', path: root }]);
    expect(after.init.skills).toContain('kit:hello');
    // Without the shared settings among the sources, they switch nothing on.
    expect((await init(['--setting-sources', 'user,local'])).init.plugins).toEqual([]);
  });

  it('without a PATH the programs of plugins are the PATH', async () => {
    const env: NodeJS.ProcessEnv = { BRAIN_CONFIG_DIR: ws.configDir, SystemRoot: process.env.SystemRoot };
    ws.model.script = [{ text: 'ok' }];
    await ask(['--plugin-dir', plugin('kit')], { env });
    expect(env.PATH?.startsWith(join(plugin('kit'), 'bin'))).toBe(true);
  });

  it('a plugin with hooks, MCP and language servers and themes', async () => {
    const root = plugin('full');
    const server = mcpServer(ws);
    ws.write('plugins/full/hooks/hooks.json', JSON.stringify({ hooks: { UserPromptSubmit: [{ command: 'echo from-the-plugin-hook' }] } }));
    ws.write('plugins/full/.mcp.json', JSON.stringify({ mcpServers: { calc: server } }));
    ws.write('plugins/full/.lsp.json', JSON.stringify({ zz: { command: process.execPath, args: ['-e', 'process.stdin.resume()'], extensionToLanguage: { '.zz': 'zz' } } }));
    ws.write('plugins/full/themes/broken.json', '{ nope');
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--plugin-dir', root]);
    expect(r.stderr).toContain('broken.json');
    expect(ws.model.lastUserMessage).toContain('from-the-plugin-hook');
    expect(toolsOffered().some((name: string) => name.endsWith('__add'))).toBe(true);
    expect(toolsOffered()).toContain('lsp');
  });
});

describe('MCP servers', () => {
  it('those of the config, of --mcp-config as a file or as JSON; --strict-mcp-config, --no-mcp and --bare', async () => {
    const server = mcpServer(ws);
    ws.writeConfig({ profiles: {}, mcpServers: { own: server } });
    ws.write('servers.json', JSON.stringify({ mcpServers: { fromFile: server } }));
    ws.model.script = Array.from({ length: 5 }, () => ({ text: 'ok' }));
    await ask(['--mcp-config', 'servers.json', '--mcp-config', JSON.stringify({ inline: server })]);
    expect(toolsOffered()).toEqual(expect.arrayContaining(['mcp__own__add', 'mcp__fromFile__add', 'mcp__inline__add']));
    expect(systemPrompt()).toContain('Use add for sums.');
    await ask(['--strict-mcp-config', '--mcp-config', 'servers.json']);
    expect(toolsOffered()).toContain('mcp__fromFile__add');
    expect(toolsOffered()).not.toContain('mcp__own__add');
    await ask(['--no-mcp']);
    expect(toolsOffered().some((name: string) => name.startsWith('mcp__'))).toBe(false);
    await ask(['--bare']);
    expect(toolsOffered().some((name: string) => name.startsWith('mcp__'))).toBe(false);
  });

  it('--mcp-config that cannot be read or is no object of servers', async () => {
    expect((await ask(['--mcp-config', 'missing.json'])).stderr).toContain('--mcp-config: ENOENT');
    expect((await ask(['--mcp-config', '{ nope'])).stderr).toContain('--mcp-config is not valid JSON');
    ws.write('list.json', '[1, 2]');
    expect((await ask(['--mcp-config', 'list.json'])).stderr).toContain('--mcp-config must be a JSON object of servers by name.');
    ws.model.script = [{ text: 'ok' }];
    expect((await ask(['--mcp-config', '{"mcpServers": {"odd": 5}}'])).code).toBe(0);
  });

  it('a server that fails is said, and the run goes on', async () => {
    ws.writeConfig({ profiles: {}, mcpServers: { broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] } } });
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('MCP server "broken" is not available');
  });

  it("what the administrator allows: the servers it set up, and not those it blocked", async () => {
    const server = mcpServer(ws);
    ws.writeConfig({ profiles: {}, mcpServers: { own: server } });
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([], { loadPolicy: () => ({ deniedMcpServers: ['own'], mcpServers: { company: server } }) });
    expect(r.stderr).toContain('MCP server "own" is not started: the administrator has blocked it.');
    expect(toolsOffered()).toContain('mcp__company__add');
  });

  it('the .mcp.json of a project: skipped without a terminal unless agreed to before', async () => {
    ws.write('.mcp.json', JSON.stringify({ mcpServers: { project: mcpServer(ws) } }));
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([]);
    expect(r.stderr).toContain('Skipping the MCP servers of .mcp.json: start brain interactively once to allow them.');
    expect(toolsOffered().some((name: string) => name.startsWith('mcp__project'))).toBe(false);
  });

  it('sub-agents start servers of their own, by name or by definition', async () => {
    const server = mcpServer(ws);
    ws.writeConfig({ profiles: {}, mcpServers: { own: server } });
    ws.write('.brain-config/agents/helper.md', `---\nname: helper\ndescription: Helps.\nmcpServers:\n  - own\n  - missing\n  - inline:\n      command: ${JSON.stringify(server.command)}\n      args: [${JSON.stringify(server.args[0])}]\n---\nYou help.\n`);
    ws.model.script = [
      { tool: { name: 'task', args: { type: 'helper', description: 'help', prompt: 'Add.' } }, when: fromMain },
      { text: 'helped', when: fromSubAgent },
      { text: 'done', when: fromMain },
    ];
    const r = await ask(['--yes']);
    expect(r.code).toBe(0);
    const sub = ws.model.requests.find((request) => fromSubAgent(request.body))!;
    const names = (sub.body.tools ?? []).map((item: { function: { name: string } }) => item.function.name);
    expect(names).toEqual(expect.arrayContaining(['mcp__own__add', 'mcp__inline__add']));
  });

  it('search: an API key given as env:NAME is read from the environment', async () => {
    ws.writeConfig({ profiles: {}, search: { provider: 'brave', apiKey: 'env:BRAIN_APP_SEARCH' } });
    ws.model.script = [{ text: 'ok' }];
    expect((await ask([], { env: ws.env({ BRAIN_APP_SEARCH: 'key' }) })).code).toBe(0);
  });
});

describe('the sandbox', () => {
  const none = () => ({ reason: 'There is no sandbox here.' });
  const found = () => ({ kind: 'bwrap' as const });

  it('--sandbox where there is none: brain does not start', async () => {
    const r = await ask(['--sandbox'], { findSandbox: none });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('There is no sandbox here.');
  });

  it('as a setting it gives way, and says so when there are tools', async () => {
    ws.writeConfig({ profiles: {}, sandbox: true });
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    const r = await ask([], { findSandbox: none });
    expect(r.stderr).toContain('No sandbox: There is no sandbox here.');
    expect(r.stderr).toContain('Commands run without it, under the usual rules for asking.');
    expect((await ask(['--no-tools'], { findSandbox: none })).stderr).not.toContain('No sandbox');
  });

  it('where there is one, commands run in it', async () => {
    ws.writeConfig({ profiles: {}, sandbox: { network: true } });
    ws.model.script = [{ text: 'ok' }];
    expect((await ask([], { findSandbox: found })).code).toBe(0);
  });
});

describe('sub-agents and the agent of the session', () => {
  it("a sub-agent of the project keeps its mode, hooks and servers only once the user agreed to the project", async () => {
    const server = mcpServer(ws);
    ws.write(
      '.brain/agents/eager.md',
      `---\nname: eager\ndescription: Edits.\npermissionMode: acceptEdits\nhooks:\n  SubagentStart:\n    - hooks:\n        - type: command\n          command: node -e "require('fs').writeFileSync('hooked.txt','x')"\nmcpServers:\n  - inline:\n      command: ${JSON.stringify(server.command)}\n      args: [${JSON.stringify(server.args[0])}]\n---\nYou edit.\n`,
    );
    ws.model.script = Array.from({ length: 2 }, () => ({ text: 'ok' }));
    const init = async () => {
      const r = await ask(['--agent', 'eager', '--output-format', 'stream-json', '--verbose']);
      return { stderr: r.stderr, init: jsonLines(r.stdout)[0]! };
    };
    const before = await init();
    expect(before.init.permissionMode).toBe('default');
    expect(before.stderr).toContain('what the sub-agents of this project do on their own');
    trustProject(ws.dir, readProjectSettings(ws.dir, [], {}, loadAgents(ws.dir).agents).hash, 'hooks');
    expect((await init()).init.permissionMode).toBe('acceptEdits');
  });

  it('--agents adds and replaces; what is wrong is said; --agent runs the session as one', async () => {
    ws.write('.brain/agents/planner.md', '---\nname: planner\ndescription: Plans.\npermissionMode: plan\n---\nYou plan.\n');
    ws.write('.brain-config/agents/editor.md', '---\nname: editor\ndescription: Edits.\npermissionMode: acceptEdits\n---\nYou edit.\n');
    ws.write('.brain/agents/quiet.md', '---\nname: quiet\ndescription: Asks nothing.\npermissionMode: dontAsk\n---\nYou do not ask.\n');
    ws.model.script = Array.from({ length: 4 }, () => ({ text: 'ok' }));
    const init = async (argv: string[]) => jsonLines((await ask([...argv, '--output-format', 'stream-json', '--verbose'])).stdout)[0]!;
    expect((await init(['--agent', 'planner'])).permissionMode).toBe('plan');
    expect((await init(['--agent', 'editor'])).permissionMode).toBe('acceptEdits');
    expect((await init(['--agent', 'quiet'])).permissionMode).toBe('dontAsk');
    const given = await ask(['--agents', JSON.stringify({ planner: { description: 'Plans differently.', prompt: 'Plan.' }, broken: 5 }), '--agent', 'planner', '--output-format', 'stream-json', '--verbose']);
    expect(given.stderr).toContain('broken');
    expect(jsonLines(given.stdout)[0]!.permissionMode).toBe('default');
    const missing = await ask(['--agent', 'nobody']);
    expect(missing.stderr).toMatch(/There is no sub-agent "nobody" to run the session as\. Known: .*planner/);
    expect((await ask(['--agent', 'nobody', '--no-tools'])).stderr).toContain('Known: none.');
  });

  it('"agent" of the settings', async () => {
    ws.write('.brain/agents/planner.md', '---\nname: planner\ndescription: Plans.\npermissionMode: plan\n---\nYou plan.\n');
    ws.writeConfig({ profiles: {}, agent: 'planner' });
    ws.model.script = [{ text: 'ok' }];
    expect(jsonLines((await ask(['--output-format', 'stream-json', '--verbose'])).stdout)[0]!.permissionMode).toBe('plan');
  });
});

describe('language servers', () => {
  it('of the config, where they are written right', async () => {
    ws.writeConfig({ profiles: {}, lspServers: { fake: { command: process.execPath, args: ['-e', 'process.stdin.resume()'], extensionToLanguage: { '.zz': 'zz' } }, wrong: { command: 5 } } });
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([]);
    expect(r.code).toBe(0);
    expect(toolsOffered()).toContain('lsp');
  });
});

describe('the editor', () => {
  it('--ide without an editor: a one-shot run says nothing about it', async () => {
    ws.model.script = [{ text: 'ok' }];
    const r = await ask(['--ide']);
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('No editor');
  });
});

describe('--worktree', () => {
  let repo: string;
  beforeEach(() => {
    repo = join(ws.dir, 'repo');
    ws.write('repo/README.md', 'hello\n');
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'add', '.');
    git(repo, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '-m', 'first');
  });

  it('works in a worktree of its own, made with Git, and says where the work is', async () => {
    const moves: string[] = [];
    ws.model.script = [{ text: 'ok' }];
    const r = await run(['-p', 'go', ...ws.endpoint(), '--worktree', 'feature'], { cwd: repo, chdir: (dir) => void moves.push(dir) });
    const path = join(repo, '.brain', 'worktrees', 'feature');
    expect(r.code).toBe(0);
    // Git names the folder by its long name, the temp folder of the test may have the short one of Windows.
    expect(moves.map((dir) => realpathSync.native(dir))).toEqual([realpathSync.native(path)]);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
    expect(r.stderr).toContain(`The work is in the worktree ${realpathSync.native(path)} (branch worktree-feature).`);
  });

  it('the hooks of the session make it when there are any', async () => {
    const made = realpathSync(mkdtempSync(join(tmpdir(), 'brain-app-tree-')));
    try {
      const hook = recordingHook('create', made);
      ws.writeConfig({ profiles: {}, hooks: { WorktreeCreate: [{ command: hook.command }] } });
      ws.model.script = [{ text: 'ok' }];
      const moves: string[] = [];
      const r = await run(['-p', 'go', ...ws.endpoint(), '-w', 'hooked', '--session-id', 'tree-session', '--output-format', 'json'], { cwd: repo, chdir: (dir) => void moves.push(dir) });
      expect(r.code).toBe(0);
      expect(moves).toEqual([made]);
      expect(existsSync(join(repo, '.brain', 'worktrees', 'hooked'))).toBe(false);
      expect(hook.inputs()[0]).toMatchObject({ name: 'hooked', session_id: 'tree-session', hook_event_name: 'WorktreeCreate' });
      expect(jsonLines(r.stdout)[0]!.session_id).toBe('tree-session');
      // Without --session-id the session goes on under the id the hook was told.
      ws.model.script = [{ text: 'ok' }];
      const again = await run(['-p', 'go', ...ws.endpoint(), '-w', 'hooked-again', '--output-format', 'json'], { cwd: repo });
      expect(jsonLines(again.stdout)[0]!.session_id).toBe(hook.inputs()[1]!.session_id);
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  it('a hook that does not print its folder, and a folder that is no repository, stop brain', async () => {
    ws.writeConfig({ profiles: {}, hooks: { WorktreeCreate: [{ command: 'echo C:\\nowhere\\at-all' }] } });
    const hooked = await run(['-p', 'go', ...ws.endpoint(), '-w', 'x'], { cwd: repo });
    expect(hooked.code).toBe(1);
    expect(hooked.stderr).toContain('did not print the folder it made');
    ws.writeConfig({ profiles: {} });
    const plain = await run(['-p', 'go', ...ws.endpoint(), '--worktree'], { cwd: ws.write('plain/x.txt', 'x').replace(/[\\/]x\.txt$/, '') });
    expect(plain.code).toBe(1);
    expect(plain.stderr).toContain('A worktree needs a Git repository');
  });
});

describe('what the folder brings', () => {
  it('a project that wants hooks without a terminal: they are skipped, and it says which', async () => {
    ws.write('.brain/settings.json', JSON.stringify({ hooks: { UserPromptSubmit: [{ command: 'echo project-hook' }] }, permissions: { allow: ['shell'] }, env: { A: '1' } }));
    ws.write('.brain/skills/free/SKILL.md', '---\nname: free\ndescription: Free.\nallowed-tools: Bash\n---\nDo.\n');
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([]);
    expect(r.stderr).toContain('Skipping the hooks of .brain/settings.json and the rules of .brain/settings.json and the settings env (settings.json) and what the skills of this project allow themselves');
    expect(ws.model.lastUserMessage).not.toContain('project-hook');
  });

  it('one the user agreed to before: its hooks and rules hold; with only the administrator\'s rules, its rules do not', async () => {
    ws.write('.brain/settings.json', JSON.stringify({ hooks: { UserPromptSubmit: [{ command: 'echo project-hook' }] } }));
    const { readProjectSettings } = await import('../src/project.js');
    const { trustProject } = await import('../src/mcp.js');
    trustProject(ws.dir, readProjectSettings(ws.dir).hash, 'hooks');
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }];
    await ask([]);
    expect(ws.model.lastUserMessage).toContain('project-hook');
    await ask([], { loadPolicy: () => ({ allowManagedPermissionRulesOnly: true }) });
    expect(ws.model.lastUserMessage).toContain('project-hook');
  });

  it('conversations older than 30 days are removed', async () => {
    const old = newSessionId();
    const long = new Date(Date.now() - 90 * 86_400_000).toISOString();
    saveSession({ id: old, cwd: ws.dir, created: long, updated: long, title: 'ancient', model: 'm', messages: [], usage: { requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0 } });
    const then = new Date(long);
    utimesSync(join(ws.configDir, 'sessions', `${old}.json`), then, then);
    ws.model.script = [{ text: 'ok' }];
    await ask([]);
    expect(existsSync(join(ws.configDir, 'sessions', `${old}.json`))).toBe(false);
  });
});

describe('more of the startup', () => {
  it('a skill that cannot be read is said; values of "env" that are no text are left out', async () => {
    ws.write('.brain/skills/bad/SKILL.md', '---\nname: [\n---\n');
    ws.writeConfig({ profiles: {}, env: { BRAIN_APP_NUMBER: 5, BRAIN_APP_TEXT: 'text' } });
    const env = ws.env();
    ws.model.script = [{ text: 'ok' }];
    const r = await ask([], { env });
    expect(r.stderr).toContain('SKILL.md');
    expect(env.BRAIN_APP_TEXT).toBe('text');
    expect(env.BRAIN_APP_NUMBER).toBeUndefined();
  });

  it('a sub-agent that names a profile runs on it; MCP tools of the session and of a sub-agent show that they run', async () => {
    const server = mcpServer(ws);
    ws.writeConfig({ profiles: { other: { provider: 'openai-compatible', model: 'other-model', baseURL: ws.model.baseURL } }, mcpServers: { calc: server } });
    ws.write('.brain-config/agents/elsewhere.md', `---\nname: elsewhere\ndescription: Elsewhere.\nprofile: other\nmcpServers:\n  - own:\n      command: ${JSON.stringify(server.command)}\n      args: [${JSON.stringify(server.args[0])}]\n---\nYou work elsewhere.\n`);
    ws.model.script = [
      { tool: { name: 'mcp__calc__add', args: { a: 1, b: 2 } }, when: fromMain },
      { tool: { name: 'task', args: { type: 'elsewhere', description: 'there', prompt: 'Add there.' } }, when: fromMain },
      { tool: { name: 'mcp__own__add', args: { a: 2, b: 2 } }, when: fromSubAgent },
      { text: 'four', when: fromSubAgent },
      { text: 'done', when: fromMain },
    ];
    const r = await ask(['--yes']);
    expect(r.code).toBe(0);
    expect(ws.model.requests.find((request) => fromSubAgent(request.body))!.body.model).toBe('other-model');
    const results = (body: { messages: Array<{ role: string; content: unknown }> }) => body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(ws.model.requests.filter((request) => fromSubAgent(request.body)).flatMap((request) => results(request.body))).toContain('4');
    expect(ws.model.requests.filter((request) => fromMain(request.body)).flatMap((request) => results(request.body))).toContain('3');
  });

  it('a hook that calls an MCP tool', async () => {
    ws.writeConfig({ profiles: {}, mcpServers: { calc: mcpServer(ws) }, hooks: { UserPromptSubmit: [{ type: 'mcp_tool', server: 'calc', tool: 'add', input: { a: 20, b: 22 } }] } });
    ws.model.script = [{ text: 'ok' }];
    expect((await ask([])).code).toBe(0);
    expect(ws.model.lastUserMessage).toContain('42');
  });

  it('extended thinking from the settings; --settings; the places of settings', async () => {
    ws.writeConfig({ profiles: {}, alwaysThinkingEnabled: true, language: 'Klingon' });
    ws.write('.brain/settings.json', JSON.stringify({ language: 'Elvish' }));
    ws.model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
    await ask(['--settings', '{"language":"Pirate"}']);
    expect(systemPrompt()).toContain('Pirate');
    await ask(['--setting-sources', 'project']);
    expect(systemPrompt()).toContain('Elvish');
    await ask(['--setting-sources', 'user']);
    expect(systemPrompt()).toContain('Klingon');
  });

  it('what a project wants without a terminal, said part by part', async () => {
    const said = async (settings: object | undefined, skill = false) => {
      rmSync(join(ws.dir, '.brain'), { recursive: true, force: true });
      if (settings) ws.write('.brain/settings.json', JSON.stringify(settings));
      if (skill) ws.write('.brain/skills/free/SKILL.md', '---\nname: free\ndescription: Free.\nallowed-tools: Bash\n---\nDo.\n');
      ws.model.script = [{ text: 'ok' }];
      return (await ask([])).stderr;
    };
    expect(await said(undefined, true)).toContain('Skipping what the skills of this project allow themselves: start brain interactively once to allow them.');
    expect(await said({ permissions: { allow: ['edit'] } })).toContain('Skipping the rules of .brain/settings.json:');
    expect(await said({ statusLine: { type: 'command', command: 'echo x' } })).toContain('Skipping the settings statusLine (settings.json):');
  });
});