import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USAGE } from '../src/cli-options.js';
import { version } from '../src/main.js';
import { PolicyError } from '../src/policy.js';
import { sessionsDir } from '../src/session.js';
import { GLYPH } from '../src/ui.js';
import { runPiped, startTty, workspace, type Workspace } from './support/app-kit.js';

/** `main` in the test process: the command line, its errors, and the subcommands. */

// Whether the file system refuses to remove a folder depends on the system and the user (root may remove
// anything): a test that needs a refusal makes `rmSync` refuse.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

let ws: Workspace;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const run = (argv: string[], options: Parameters<typeof runPiped>[1] = {}) => runPiped(argv, { cwd: ws.dir, env: ws.env(), ...options });

describe('the command line', () => {
  it('--help shows the usage, with every subcommand of brain mcp', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${USAGE}\n`);
    expect(r.stdout).toContain('brain mcp list|add|login|logout|remove');
    expect((await run(['-h'])).stdout).toBe(r.stdout);
  });

  it('--version shows the version of package.json', async () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(version()).toBe(pkg.version);
    expect((await run(['--version'])).stdout).toBe(`${pkg.version}\n`);
    expect((await run(['-v'])).code).toBe(0);
  });

  it('an option it does not know: the message and where to look', async () => {
    const r = await run(['--frobnicate']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Unknown option '--frobnicate'");
    expect(r.stderr).toContain('Run `brain --help` for usage.');
  });

  it('checks the formats and what they need', async () => {
    const said = async (argv: string[]) => {
      const r = await run(['-p', 'x', ...argv]);
      expect(r.code).toBe(1);
      expect(r.stderr).not.toContain('brain --help');
      return r.stderr.trim();
    };
    expect(await said(['--output-format', 'xml'])).toBe('Unknown output format "xml". Use one of: text, json, stream-json.');
    expect(await said(['--input-format', 'csv'])).toBe('--input-format is text or stream-json.');
    expect(await said(['--input-format', 'stream-json'])).toBe('--input-format stream-json needs --output-format stream-json.');
    expect(await said(['--output-format', 'stream-json'])).toBe('--output-format stream-json needs --verbose, as with Claude Code.');
  });

  it('checks the numbers it is given', async () => {
    expect((await run(['-p', 'x', '--max-turns', '0', ...ws.endpoint()])).stderr).toContain('--max-turns must be a positive whole number.');
    expect((await run(['-p', 'x', '--max-steps', 'many', ...ws.endpoint()])).stderr).toContain('--max-steps must be a positive whole number.');
    expect((await run(['-p', 'x', '--context-window', '0', ...ws.endpoint()])).stderr).toContain('--context-window must be a positive whole number.');
  });

  it("the administrator's settings: a file that cannot be read says so; anything else shows where it happened", async () => {
    const broken = await run(['--version'], { loadPolicy: () => { throw new PolicyError('The managed settings cannot be read.'); } });
    expect(broken.code).toBe(1);
    expect(broken.stderr.trim()).toBe('The managed settings cannot be read.');
    const odd = await run(['--version'], { loadPolicy: () => { throw new TypeError('odd'); } });
    expect(odd.stderr).toMatch(/^TypeError: odd\n\s+at /);
  });

  it('an error that is no Error, or has no stack, is shown as it is', async () => {
    const thrown = (value: unknown) => run(['-p', 'x', ...ws.endpoint()], { findSandbox: () => { throw value; } });
    expect((await thrown('plain text')).stderr.trim()).toBe('plain text');
    const bare = new Error('without a stack');
    bare.stack = undefined;
    expect((await thrown(bare)).stderr.trim()).toBe('without a stack');
  });

  it('a settings file that is broken says which and why, without a stack', async () => {
    ws.write('.brain/settings.json', '{ broken');
    const r = await run(['-p', 'x', ...ws.endpoint()]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`The settings in ${join(ws.dir, '.brain', 'settings.json')} cannot be read`);
    expect(r.stderr).not.toContain('    at ');
  });
});

describe('the subcommands', () => {
  it('brain config list and path', async () => {
    ws.writeConfig({ default: 'local', profiles: { local: { provider: 'openai-compatible', model: 'llama', baseURL: 'http://127.0.0.1:1/v1' } } });
    const list = await run(['config', 'list']);
    expect(list.code).toBe(0);
    expect(list.stderr + list.stdout).toContain('local');
    const path = await run(['config', 'path']);
    expect(path.stdout.trim()).toBe(join(ws.configDir, 'config.json'));
  });

  it('brain mcp list, brain plugin list and brain plugins', async () => {
    const mcp = await run(['mcp', 'list']);
    expect(mcp.code).toBe(0);
    expect(mcp.stderr).toContain('No MCP servers');
    const plugin = await run(['plugin', 'list']);
    expect(plugin.code).toBe(0);
    expect((await run(['plugins', 'list'])).stderr).toBe(plugin.stderr);
  });

  it('brain mcp list starts no server the administrator blocked', async () => {
    ws.writeConfig({ profiles: {}, mcpServers: { blocked: { command: 'this-program-does-not-exist-anywhere' } } });
    const r = await run(['mcp', 'list'], { loadPolicy: () => ({ deniedMcpServers: ['blocked'] }) });
    expect(r.code).toBe(0);
    expect(r.stderr + r.stdout).toContain('not started: the administrator has blocked it');
  });

  it('brain plugin follows the marketplaces the administrator allows', async () => {
    const r = await run(['plugin', 'marketplace', 'add', 'https://example.com/elsewhere.git'], { loadPolicy: () => ({ strictKnownMarketplaces: ['company/plugins'] }) });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/administrator/);
  });

  it('brain usage shows the totals', async () => {
    const r = await run(['usage']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Costs are in US dollars');
    expect(r.stdout).toContain('All time');
    expect(r.stdout).not.toContain('This session');
    const month = await run(['usage', 'month']);
    expect(month.code).toBe(0);
    expect(month.stdout).toContain('Usage: this month');
    const wrong = await run(['usage', 'year']);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('Usage: brain usage [today|week|month|all]');
  });

  it('fetches the price list in the background when a model in use is not local, unless it is switched off', async () => {
    let asked = 0;
    const server = createServer((_req, res) => {
      asked++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ 'cloud-small': { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002, mode: 'chat' } }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const list = `http://127.0.0.1:${(server.address() as AddressInfo).port}/prices.json`;
    try {
      // Only local models: nothing to look up.
      expect((await run(['-p', 'hi', ...ws.endpoint()], { env: ws.env({ BRAIN_PRICE_LIST_URL: list }) })).code).toBe(0);
      expect(asked).toBe(0);
      // The small model is somewhere else, but the list is switched off in the config.
      const config = { profiles: { cloud: { provider: 'openai-compatible', model: 'cloud-small', baseURL: 'https://cloud.invalid/v1' } }, models: { small: '@cloud' }, priceList: false };
      ws.writeConfig(config);
      await run(['-p', 'hi', ...ws.endpoint()], { env: ws.env({ BRAIN_PRICE_LIST_URL: list }) });
      expect(asked).toBe(0);
      ws.writeConfig({ ...config, priceList: undefined });
      await run(['-p', 'hi', ...ws.endpoint()]); // the tests name no list ("off")
      expect(asked).toBe(0);
      await run(['-p', 'hi', ...ws.endpoint()], { env: ws.env({ BRAIN_PRICE_LIST_URL: list }) });
      for (const end = Date.now() + 10_000; !existsSync(join(ws.configDir, 'prices.json')); ) {
        if (Date.now() > end) throw new Error('the price list was not kept');
        await new Promise((wait) => setTimeout(wait, 20));
      }
      expect(asked).toBe(1);
      expect(JSON.parse(readFileSync(join(ws.configDir, 'prices.json'), 'utf8')).prices['cloud-small']).toEqual({ input: 1, output: 2 });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('brain doctor: 0 when nothing fails, 1 when something does', async () => {
    ws.writeConfig({ default: 'fake', profiles: { fake: { provider: 'openai-compatible', model: 'm', baseURL: ws.model.baseURL } } });
    const fine = await run(['doctor']);
    expect(fine.stdout).toContain(`brain doctor ${version()}`);
    expect(fine.code).toBe(0);
    ws.writeConfig({ default: 'gone', profiles: { gone: { provider: 'openai-compatible', model: 'm', baseURL: 'http://127.0.0.1:1/v1' } } });
    const failing = await run(['doctor']);
    expect(failing.code).toBe(1);
    expect(failing.stdout).toContain('cannot be reached');
  });

  describe('brain purge', () => {
    const history = () => join(ws.configDir, 'history.json');
    const usage = () => join(ws.configDir, 'usage.json');
    beforeEach(() => {
      mkdirSync(ws.configDir, { recursive: true });
      writeFileSync(history(), '[]');
      writeFileSync(usage(), '{}');
    });

    it('says when there is nothing to remove', async () => {
      const r = await run(['purge', '--yes'], { cwd: ws.dir, env: ws.env() });
      expect(existsSync(history())).toBe(false);
      const again = await run(['purge']);
      expect(again.code).toBe(0);
      expect(again.stderr).toContain('There is nothing to remove.');
      expect(r.code).toBe(0);
    });

    it('without a terminal and without --yes nothing is removed', async () => {
      const r = await run(['purge']);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(history());
      expect(r.stderr).toContain('Nothing removed: pass --yes');
      expect(existsSync(history())).toBe(true);
    });

    it('--yes removes the history; --all also the token counts', async () => {
      const r = await run(['purge', '-y']);
      expect(r.stderr).toContain('Removed.');
      expect(existsSync(history())).toBe(false);
      expect(existsSync(usage())).toBe(true);
      await run(['purge', '--all', '--yes']);
      expect(existsSync(usage())).toBe(false);
    });

    it('in a terminal it asks first', async () => {
      const no = startTty(['purge'], { cwd: ws.dir, env: ws.env() });
      await no.tty.waitFor('Remove it? This cannot be undone.');
      await no.tty.press('enter');
      expect(await no.done).toBe(0);
      expect(await no.tty.screen()).toContain('Nothing removed.');
      expect(existsSync(history())).toBe(true);
      no.tty.close();
      const yes = startTty(['purge'], { cwd: ws.dir, env: ws.env() });
      await yes.tty.waitFor('Remove it?');
      await yes.tty.press('y');
      expect(await yes.done).toBe(0);
      expect(existsSync(history())).toBe(false);
      yes.tty.close();
    });

    it('says what could not be removed', async () => {
      // As on Windows while a program works in the folder.
      const sessions = sessionsDir();
      mkdirSync(sessions, { recursive: true });
      writeFileSync(join(sessions, 'one.json'), '{}');
      writeFileSync(history(), '[]');
      vi.mocked(rmSync).mockImplementation((path, options) => {
        if (String(path) === sessions) throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${sessions}'`), { code: 'EBUSY' });
        actualFs.rmSync(path, options);
      });
      try {
        const r = await run(['purge', '--yes']);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(`Not removed: ${sessions}: EBUSY`);
        expect(r.stderr).toContain('Removed the rest.');
        expect(existsSync(sessions)).toBe(true);
        expect(existsSync(history())).toBe(false);
      } finally {
        vi.mocked(rmSync).mockImplementation(actualFs.rmSync);
      }
    });
  });
});

describe('a session in a terminal', () => {
  it('starts with a first prompt from the command line', async () => {
    ws.model.script = [{ text: 'The answer to the first prompt.' }];
    const session = startTty(['what', 'is', 'this', ...ws.endpoint()], { cwd: ws.dir, env: ws.env() });
    await session.tty.waitFor('The answer to the first prompt.');
    expect(ws.model.lastUserMessage).toContain('what is this');
    await session.tty.waitFor(GLYPH.prompt);
    expect(await session.exit()).toBe(0);
    session.tty.close();
  });
});
