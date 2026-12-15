import { symlinkSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveConfig } from '../src/config.js';
import { probeProgram, purge, purgeTargets, renderChecks, runChecks, type Check, type DoctorSystem } from '../src/doctor.js';
import { PolicyError } from '../src/policy.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-doctor-');

/** A stand-in for a model server: the first part of the path says how it answers. */
let server: Server;
let base = '';
const seen: IncomingHttpHeaders[] = [];
const ANSWERS: Record<string, { status: number; body: string }> = {
  listed: { status: 200, body: JSON.stringify({ data: [{ id: 'other' }, { id: 'm' }, {}, 'x'] }) },
  unlisted: { status: 200, body: JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }) },
  many: { status: 200, body: JSON.stringify({ data: Array.from({ length: 10 }, (_, i) => ({ id: `id${i}` })) }) },
  nodata: { status: 200, body: '{}' },
  notjson: { status: 200, body: 'hello' },
  refuses: { status: 401, body: '' },
  forbids: { status: 403, body: '' },
  broken: { status: 500, body: '' },
};

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers);
    const answer = ANSWERS[(req.url ?? '').split('/')[1] ?? ''] ?? { status: 404, body: '' };
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

/** A computer where everything is there, changed by `more`. */
function computer(more: Partial<DoctorSystem> = {}): Partial<DoctorSystem> {
  const programs: Record<string, string> = { git: 'git version 2.45', sh: 'ok', bwrap: 'bubblewrap 0.9', pdftoppm: 'pdftoppm 24', 'powershell.exe': '5.1.2' };
  return { platform: 'linux', nodeVersion: '22.19.0', env: { EDITOR: 'vim' }, probe: (file) => programs[file], policy: () => undefined, fileExists: () => true, ...more };
}

const byName = (checks: Check[]) => Object.fromEntries(checks.map((check) => [check.name, `${check.state}: ${check.detail}`]));

describe('runChecks', () => {
  it('finds everything in order on a computer that has everything', async () => {
    saveConfig({ default: 'local', profiles: { local: { provider: 'openai-compatible', model: 'm', baseURL: `${base}/listed/`, apiKey: 'sk-test', headers: { 'x-team': 'core' } } } });
    scratch.write('config/keybindings.json', '[]');
    scratch.write('config/sessions/a.json', 'x'.repeat(1024));
    scratch.folder('config', 'sessions', 'folder');
    symlinkSync(scratch.at('gone'), scratch.at('config', 'sessions', 'dangling.json'), 'junction');
    const hub = {
      statuses: [
        { name: 'gh', state: 'connected' as const, tools: [{}, {}], source: 'user', target: 'x', resources: [] },
        { name: 'jira', state: 'failed' as const, error: 'refused', tools: [], source: 'user', target: 'y', resources: [] },
        { name: 'slack', state: 'failed' as const, tools: [], source: 'user', target: 'z', resources: [] },
      ],
    };
    const checks = await runChecks({
      cwd: scratch.root,
      hub: hub as never,
      problems: ['Skill x is ignored.'],
      languageServers: [{ name: 'ts', command: 'git' }],
      system: computer(),
    });
    expect(checks.map((check) => check.name)).toEqual([
      'Node.js',
      'Config',
      'Profile',
      'Model provider',
      'Administrator settings',
      'Key bindings',
      'Shell',
      'Git',
      'Sandbox',
      'PDF pages as images',
      'Editor',
      'Language server ts',
      'MCP server gh',
      'MCP server jira',
      'MCP server slack',
      'Problem',
      'Saved conversations',
    ]);
    expect(byName(checks)).toMatchObject({
      'Node.js': 'ok: 22.19.0',
      Config: `ok: ${join(scratch.config, 'config.json')}`,
      Profile: 'ok: local: m at openai-compatible',
      'Model provider': `ok: ${base}/listed answers and offers m`,
      'Administrator settings': 'info: none',
      'Key bindings': `ok: ${join(scratch.config, 'keybindings.json')}`,
      Shell: 'ok: sh',
      Git: 'ok: git version 2.45',
      Sandbox: 'ok: bubblewrap bubblewrap 0.9',
      'PDF pages as images': 'ok: pdftoppm found',
      Editor: 'ok: vim',
      'Language server ts': 'ok: git',
      'MCP server gh': 'ok: 2 tools',
      'MCP server jira': 'warn: refused',
      'MCP server slack': 'warn: not connected',
      Problem: 'warn: Skill x is ignored.',
      'Saved conversations': `info: 1 files, 0.0 MB in ${join(scratch.config, 'sessions')} ("brain purge" removes them)`,
    });
    expect(seen.at(-1)).toMatchObject({ authorization: 'Bearer sk-test', 'x-team': 'core' });
  });

  it('says what is missing on a computer that has nothing', async () => {
    const checks = await runChecks({ cwd: scratch.root, languageServers: [{ name: 'py', command: 'pyright' }], system: computer({ nodeVersion: '18.2.0', env: {}, probe: () => undefined, fileExists: () => false }) });
    expect(byName(checks)).toMatchObject({
      'Node.js': 'fail: 18.2.0 — brain needs 20.3 or newer',
      Config: 'fail: No model configured yet.',
      Shell: 'fail: sh cannot be started: commands of the model will fail',
      Git: 'warn: not found: worktrees and the file completion that leaves out ignored files need it',
      Sandbox: 'info: bubblewrap is not installed: --sandbox is not available',
      'PDF pages as images': 'info: pdftoppm (poppler) is not installed: scanned PDF pages cannot be shown to the model, text is still read',
      Editor: 'info: neither VISUAL nor EDITOR is set: Ctrl+G and /memory cannot open an editor',
      'Language server py': 'warn: "pyright" is not found on the PATH',
      'Saved conversations': `info: 0 files, 0.0 MB in ${join(scratch.config, 'sessions')} ("brain purge" removes them)`,
    });
    expect(checks.filter((check) => check.name === 'Config')).toEqual([
      { name: 'Config', state: 'warn', detail: `${join(scratch.config, 'config.json')} does not exist yet: run "brain config"` },
      { name: 'Config', state: 'fail', detail: 'No model configured yet.' },
    ]);
    expect(checks.some((check) => check.name === 'Profile' || check.name === 'Model provider' || check.name === 'Key bindings')).toBe(false);
  });

  it('takes Node.js from 20.3 on, counting each part of the version as a number', async () => {
    const node = async (nodeVersion: string) => byName(await runChecks({ cwd: scratch.root, system: computer({ nodeVersion }) }))['Node.js'];
    expect(await node('20.2.9')).toBe('fail: 20.2.9 — brain needs 20.3 or newer');
    expect(await node('3.30.0')).toBe('fail: 3.30.0 — brain needs 20.3 or newer');
    for (const recent of ['20.3.0', '20.10.0', '21.0.0', '100.0.0']) expect(await node(recent)).toBe(`ok: ${recent}`);
  });

  it('checks PowerShell and has no sandbox on Windows, and looks for language servers with where', async () => {
    const asked: string[] = [];
    const probe = (file: string, args: string[]) => (asked.push([file, ...args].join(' ')), file === 'where' ? 'C:\\bin\\srv.exe' : file === 'powershell.exe' ? '5.1.2' : undefined);
    const checks = await runChecks({ cwd: scratch.root, languageServers: [{ name: 'srv', command: 'srv' }], system: computer({ platform: 'win32', probe }) });
    expect(byName(checks)).toMatchObject({
      Shell: 'ok: PowerShell 5.1.2',
      Sandbox: 'info: Windows has none that brain can use: commands ask before they run',
      'Language server srv': 'ok: srv',
    });
    expect(asked).toContain('powershell.exe -NoProfile -Command $PSVersionTable.PSVersion.ToString()');
    expect(asked).toContain('where srv');
    const broken = await runChecks({ cwd: scratch.root, system: computer({ platform: 'win32', probe: () => undefined }) });
    expect(byName(broken).Shell).toBe('fail: PowerShell cannot be started: commands of the model will fail');
  });

  it('uses sandbox-exec on macOS where it is there, and looks for language servers with which', async () => {
    const asked: string[] = [];
    const probe = (file: string, args: string[]) => (asked.push([file, ...args].join(' ')), undefined);
    const there = await runChecks({ cwd: scratch.root, languageServers: [{ name: 'srv', command: 'srv' }], system: computer({ platform: 'darwin', probe, fileExists: (file) => file === '/usr/bin/sandbox-exec' }) });
    expect(byName(there).Sandbox).toBe('ok: sandbox-exec');
    expect(asked).toContain('which srv');
    const missing = await runChecks({ cwd: scratch.root, system: computer({ platform: 'darwin', fileExists: () => false }) });
    expect(byName(missing).Sandbox).toBe('info: sandbox-exec is missing: --sandbox is not available');
  });

  it('checks the settings of the project, of the administrator and the key bindings', async () => {
    scratch.write('.brain/settings.json', '{}');
    const broken = scratch.write('.brain/settings.local.json', '[');
    scratch.write('config/keybindings.json', '{ nope');
    const policy = () => {
      throw new PolicyError('The settings of the administrator cannot be read.');
    };
    const checks = await runChecks({ cwd: scratch.root, system: computer({ policy }) });
    expect(checks.filter((check) => check.name === 'Project settings')).toEqual([
      { name: 'Project settings', state: 'ok', detail: join(scratch.root, '.brain', 'settings.json') },
      { name: 'Project settings', state: 'fail', detail: expect.stringContaining(`The settings in ${broken} cannot be read:`) },
    ]);
    expect(byName(checks)['Administrator settings']).toBe('fail: The settings of the administrator cannot be read.');
    expect(byName(checks)['Key bindings']).toMatch(/^fail: .*keybindings\.json: /);
    const inForce = await runChecks({ cwd: scratch.root, system: computer({ platform: 'linux', policy: () => ({ model: 'x' }) }) });
    expect(byName(inForce)['Administrator settings']).toBe('info: in force (/etc/brain/managed-settings.json or the device management)');
  });

  it('reports a config that cannot be read', async () => {
    scratch.write('config/config.json', '{ broken');
    const checks = await runChecks({ cwd: scratch.root, system: computer() });
    expect(checks.find((check) => check.name === 'Config')).toMatchObject({ state: 'fail', detail: expect.stringMatching(/^Cannot parse /) });
  });
});

describe('the check of the model provider', () => {
  /** The check of the provider for a profile. */
  async function provider(profile: Parameters<typeof runChecks>[0]['profile'], env: NodeJS.ProcessEnv = {}): Promise<string> {
    const checks = await runChecks({ cwd: scratch.root, profile, system: computer({ env }) });
    return byName(checks)['Model provider'] ?? '';
  }

  it('does not send requests that cost tokens to other providers', async () => {
    expect(await provider({ provider: 'anthropic', model: 'claude' })).toBe('info: anthropic: not checked without sending a request that costs tokens');
  });

  it('reads the key from the environment and says when it is missing', async () => {
    expect(await provider({ provider: 'openai-compatible', model: 'm', baseURL: `${base}/listed`, apiKey: 'env:KEY' }, { KEY: 'from-env' })).toMatch(/^ok:/);
    expect(seen.at(-1)?.authorization).toBe('Bearer from-env');
    // Without a base URL it would ask OpenAI; the missing key stops it before that.
    expect(await provider({ provider: 'openai', model: 'm', apiKey: 'env:MISSING' })).toBe('fail: Environment variable MISSING is not set (referenced as apiKey "env:MISSING").');
  });

  it('asks without a key when there is none', async () => {
    expect(await provider({ provider: 'openai-compatible', model: 'm', baseURL: `${base}/nodata` })).toBe(`ok: ${base}/nodata answers`);
    expect(seen.at(-1)?.authorization).toBeUndefined();
  });

  it('says how the endpoint answered', async () => {
    const at = (path: string) => ({ provider: 'openai-compatible' as const, model: 'm', baseURL: `${base}/${path}` });
    expect(await provider(at('notjson'))).toBe(`ok: ${base}/notjson answers`);
    expect(await provider(at('unlisted'))).toBe(`warn: ${base}/unlisted answers, but does not list the model "m" (it lists a, b)`);
    expect(await provider(at('many'))).toBe(`warn: ${base}/many answers, but does not list the model "m" (it lists ${Array.from({ length: 8 }, (_, i) => `id${i}`).join(', ')}, …)`);
    expect(await provider(at('refuses'))).toBe(`fail: ${base}/refuses refuses the API key (status 401)`);
    expect(await provider(at('forbids'))).toBe(`fail: ${base}/forbids refuses the API key (status 403)`);
    expect(await provider(at('broken'))).toBe(`warn: ${base}/broken/models answered with status 500; the endpoint may still work for chats`);
  });

  it('says when the endpoint cannot be reached', async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((done) => closed.close(() => done()));
    expect(await provider({ provider: 'openai-compatible', model: 'm', baseURL: `http://127.0.0.1:${port}/v1` })).toMatch(new RegExp(`^fail: http://127\\.0\\.0\\.1:${port}/v1 cannot be reached: `));
  });
});

describe('renderChecks', () => {
  const check = (state: Check['state'], name = 'X'): Check => ({ name, state, detail: `${state} detail` });

  it('lines up the names and sums up', () => {
    const lines = plain(renderChecks([check('ok', 'Short'), check('info', 'Much longer')])).split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^ {2}\S+ Short {8}ok detail$/);
    expect(lines[1]).toMatch(/^ {2}\S+ Much longer {2}info detail$/);
    expect(lines.slice(2)).toEqual(['', '  Everything looks fine.']);
  });

  it('counts the problems and the things worth a look', () => {
    expect(plain(renderChecks([check('warn')])).split('\n').at(-1)).toBe('  Everything works; 1 thing is worth a look.');
    expect(plain(renderChecks([check('warn'), check('warn')])).split('\n').at(-1)).toBe('  Everything works; 2 things are worth a look.');
    expect(plain(renderChecks([check('fail'), check('warn')])).split('\n').at(-1)).toBe('  1 problem needs fixing.');
    expect(plain(renderChecks([check('fail'), check('fail')])).split('\n').at(-1)).toBe('  2 problems need fixing.');
    expect(plain(renderChecks([check('fail')]))).toContain('✖ X  fail detail');
    expect(plain(renderChecks([check('warn')]))).toContain('! X  warn detail');
  });
});

describe('purge', () => {
  it('finds what is kept about past sessions, and with everything also the counts and agreements', () => {
    expect(purgeTargets(true)).toEqual([]);
    for (const name of ['sessions/a.json', 'checkpoints/a.json', 'history.json', 'usage.json', 'trusted-mcp.json', 'trusted-hooks.json', 'trusted-imports.json', 'projects/p/memory/MEMORY.md', 'config.json']) {
      scratch.write(`config/${name}`, '{}');
    }
    const dir = scratch.config;
    expect(purgeTargets(false)).toEqual([join(dir, 'sessions'), join(dir, 'checkpoints'), join(dir, 'history.json')]);
    const everything = purgeTargets(true);
    expect(everything).toHaveLength(8);
    expect(purge(everything)).toEqual([]);
    expect(purgeTargets(true)).toEqual([]);
  });

  it('says what it could not remove', () => {
    const [failed] = purge(['bad\0name']);
    expect(failed).toMatch(/^bad\0name: /);
  });
});

describe('probeProgram', () => {
  const node = (script: string) => probeProgram(process.execPath, ['-e', script]);

  it('gives the first line a program prints', () => {
    expect(node('console.log("  v1.2  \\nmore")')).toBe('v1.2');
    expect(node('console.error("from stderr")')).toBe('from stderr');
    expect(node('')).toBe('found');
    expect(probeProgram(process.execPath)).toBe(process.version);
  });

  it('gives nothing for a program that fails, is missing or cannot be named', () => {
    expect(node('process.exit(1)')).toBeUndefined();
    expect(probeProgram('brain-no-such-program-for-tests')).toBeUndefined();
    expect(probeProgram('bad\0name')).toBeUndefined();
  });
});
