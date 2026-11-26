import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.js';
import { isSignedIn } from '../src/mcp-auth.js';
import { readProjectServers, trustProject } from '../src/mcp.js';
import { MCP_USAGE, parseAdd, runMcpCommand, type McpCommandOptions, type McpCommandTerminal } from '../src/mcp-command.js';
import { removeDir } from './helpers.js';
import { FakeHttpMcp } from './support/int-mcp-http.js';
import { agree, ProtectedServer } from './support/int-mcp-oauth.js';
import { writeStdioServer } from './support/int-mcp-stdio.js';

let workDir: string;
let savedConfigDir: string | undefined;
const configFile = () => join(workDir, 'cfg', 'config.json');
const savedServers = () => JSON.parse(readFileSync(configFile(), 'utf8')).mcpServers;
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-int-mcp-cmd-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(workDir, 'cfg');
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await removeDir(workDir);
});

/** A terminal that records what is logged; `onLog` sees each line as it comes. */
function fakeTerminal(interactive = false, onLog: (line: string) => void = () => undefined) {
  const logs: string[] = [];
  const spinner: string[] = [];
  const term: McpCommandTerminal = {
    interactive,
    log: (text = '') => {
      logs.push(plain(text));
      onLog(plain(text));
    },
    startSpinner: (label = 'Thinking') => void spinner.push(label),
    stopSpinner: () => void spinner.push('stopped'),
  };
  return { term, logs, spinner, text: () => logs.join('\n') };
}

function writeConfig(mcpServers: Record<string, unknown>): void {
  mkdirSync(join(workDir, 'cfg'), { recursive: true });
  writeFileSync(configFile(), JSON.stringify({ profiles: {}, mcpServers }));
}

/** Options that never open a browser: pages "opened" are collected. */
function options(extra: McpCommandOptions = {}): McpCommandOptions & { opened: string[] } {
  const opened: string[] = [];
  return { cwd: workDir, env: { ...process.env, BRAIN_NO_BROWSER: '' }, openPage: (url) => void opened.push(url), ...extra, opened };
}

describe('brain mcp add', () => {
  it('saves a program as a server and checks that it works', async () => {
    const file = writeStdioServer(workDir);
    const { term, text, spinner } = fakeTerminal();
    expect(await runMcpCommand(['add', 'local', process.execPath, file, '--flag'], term, options())).toBe(0);
    expect(savedServers()).toEqual({ local: { command: process.execPath, args: [file, '--flag'] } });
    expect(text()).toContain(`Added MCP server "local": ${process.execPath} ${file} --flag`);
    expect(text()).toContain('It works: 3 tools available.');
    expect(spinner).toEqual(['Connecting', 'stopped']);

    const again = fakeTerminal();
    expect(await runMcpCommand(['add', 'local', process.execPath, file], again.term, options())).toBe(0);
    expect(again.text()).toContain('Updated MCP server "local"');
  });

  it('keeps a server that does not work, and says how to remove it', async () => {
    const { term, text } = fakeTerminal();
    expect(await runMcpCommand(['add', 'ghost', 'this-program-does-not-exist-anywhere'], term, options())).toBe(1);
    expect(savedServers()).toEqual({ ghost: { command: 'this-program-does-not-exist-anywhere' } });
    expect(text()).toContain('It is saved, but connecting failed: ');
    expect(text()).toContain('Check the command or address, or remove it with: brain mcp remove ghost');
  });

  it('counts a single tool as one', async () => {
    const fake = new FakeHttpMcp();
    await fake.start();
    try {
      fake.methods['tools/list'] = () => ({ tools: [{ name: 'only', inputSchema: { type: 'object' } }] });
      const { term, text } = fakeTerminal();
      expect(await runMcpCommand(['add', 'one', '--url', fake.url], term, options())).toBe(0);
      expect(text()).toContain('It works: 1 tool available.');
    } finally {
      await fake.stop();
    }
  });

  it('rejects arguments it cannot use', async () => {
    const { term } = fakeTerminal();
    await expect(runMcpCommand(['add'], term, options())).rejects.toThrow(ConfigError);
    expect(() => parseAdd(['x', 'cmd', '--env'])).not.toThrow(); // after the command, flags belong to it
    expect(() => parseAdd(['x', '--env'])).toThrow(new ConfigError('Expected --env KEY=VALUE.'));
    expect(() => parseAdd(['x', '--url', 'https://x', '-e', 'A=b'])).toThrow(new ConfigError('--env only applies to a program, not to --url.'));
    expect(() => parseAdd(['x', '--sse', 'cmd'])).toThrow(new ConfigError('--header and --sse only apply to --url.'));
  });

  it('reads headers and the transport of an address', () => {
    expect(parseAdd(['api', '--url', 'https://x/mcp', '-H', 'Authorization: Bearer ${T}', '--header', 'X-A:b', '--sse'])).toEqual({
      name: 'api',
      server: { url: 'https://x/mcp', headers: { Authorization: 'Bearer ${T}', 'X-A': 'b' }, type: 'sse' },
    });
    expect(() => parseAdd(['api', '--url', 'https://x/mcp', '-H', ': no name'])).toThrow(new ConfigError('Expected --header "Name: value".'));
  });

  it('says what is wrong with the arguments', () => {
    expect(() => parseAdd(['--bogus'])).toThrow(`Unknown option --bogus.\n\n${MCP_USAGE}`);
    expect(() => parseAdd(['--sse'])).toThrow(`Give the server a name.\n\n${MCP_USAGE}`);
    expect(() => parseAdd(['bad name', 'x'])).toThrow('The name may only contain letters, digits, "-" and "_".');
    expect(() => parseAdd(['x', '--url', 'https://x', '--', 'cmd'])).toThrow('Give either a command or --url, not both.');
    expect(() => parseAdd(['x', '--url', 'ftp://x'])).toThrow('The URL must start with http:// or https://.');
    expect(() => parseAdd(['x'])).toThrow(`Give a command to start, or --url.\n\n${MCP_USAGE}`);
  });

  it('leaves the arguments it was given as they were', () => {
    const args = ['x', '--', 'node', 'server.js'];
    expect(parseAdd(args).server).toEqual({ command: 'node', args: ['server.js'] });
    expect(args).toEqual(['x', '--', 'node', 'server.js']);
  });
});

describe('servers that need a sign-in', () => {
  const server = new ProtectedServer();
  beforeEach(() => server.start());
  afterEach(() => server.stop());

  it('are saved without one where nobody can sign in', async () => {
    const { term, text } = fakeTerminal(false);
    expect(await runMcpCommand(['add', 'protected', '--url', server.url], term, options())).toBe(1);
    expect(text()).toContain('It is saved, but connecting failed: This server needs you to sign in. Run: brain mcp login protected');
    expect(text()).not.toContain('Check the command');
  });

  it('are signed in to right away in a terminal, in the browser', async () => {
    const opts = options({ openPage: (page) => void agree(page) });
    const { term, text } = fakeTerminal(true);
    expect(await runMcpCommand(['add', 'protected', '--url', server.url], term, opts)).toBe(0);
    expect(text()).toContain('This server asks you to sign in.');
    expect(text()).toContain('The sign-in page opens in your browser. If it does not, open:');
    expect(text()).toContain('It works: 1 tool available.');
    expect(isSignedIn('protected', server.url)).toBe(true);
  });

  it('are signed in to with "brain mcp login"; with BRAIN_NO_BROWSER the page is only printed', async () => {
    writeConfig({ protected: { url: '${PROTECTED_URL}' } });
    const { term, text } = fakeTerminal(false, (line) => {
      if (line.startsWith('  http://')) void agree(line.trim());
    });
    const opts = { cwd: workDir, env: { ...process.env, BRAIN_NO_BROWSER: '1', PROTECTED_URL: server.url } };
    expect(await runMcpCommand(['login', 'protected'], term, opts)).toBe(0);
    expect(text()).toContain('Open this page to sign in:');
    expect(text()).toContain('Waiting for you to finish there …');
    expect(text()).toContain('Signed in: 1 tool available.');
    expect(isSignedIn('protected', server.url)).toBe(true);

    const logout = fakeTerminal();
    expect(await runMcpCommand(['logout', 'protected'], logout.term, opts)).toBe(0);
    expect(logout.text()).toBe('Forgot the sign-in for "protected".');
    expect(isSignedIn('protected', server.url)).toBe(false);
  });

  it('says when the server still fails after signing in', async () => {
    writeConfig({ protected: { url: server.url } });
    server.broken = true;
    const opts = options({ openPage: (page) => void agree(page) });
    const { term, text } = fakeTerminal();
    expect(await runMcpCommand(['login', 'protected'], term, opts)).toBe(1);
    expect(text()).toContain('Signed in, but connecting still fails: ');
    expect(isSignedIn('protected', server.url)).toBe(true);
  });
});

describe('brain mcp login, logout and remove', () => {
  it('need the name of a configured server that is reached over HTTP', async () => {
    const { term } = fakeTerminal();
    await expect(runMcpCommand(['login'], term, options())).rejects.toThrow(new ConfigError('Usage: brain mcp login <name>. None are configured.'));
    writeConfig({ local: { command: 'node' }, other: { command: 'x' } });
    await expect(runMcpCommand(['login', 'nope'], term, options())).rejects.toThrow('Usage: brain mcp login <name>. Known: local, other');
    await expect(runMcpCommand(['login', 'local'], term, options())).rejects.toThrow('"local" is started as a program, so there is nothing to sign in to.');
    await expect(runMcpCommand(['logout'], term, options())).rejects.toThrow('Usage: brain mcp logout <name>.');
    await expect(runMcpCommand(['remove'], term, options())).rejects.toThrow('There is no MCP server "". Known: local, other');
    await expect(runMcpCommand(['rm', 'nope'], term, options())).rejects.toThrow('There is no MCP server "nope".');
  });

  it('remove a server from the config', async () => {
    writeConfig({ local: { command: 'node' }, other: { command: 'x' } });
    const { term, text } = fakeTerminal();
    expect(await runMcpCommand(['remove', 'local'], term, options())).toBe(0);
    expect(await runMcpCommand(['rm', 'other'], term, options())).toBe(0);
    expect(savedServers()).toEqual({});
    expect(text()).toBe('Removed MCP server "local".\nRemoved MCP server "other".');
    expect(await runMcpCommand(['logout', 'local'], term, options())).toBe(0);
    expect(text()).toContain('There is no stored sign-in for "local".');
  });
});

describe('brain mcp list', () => {
  it('explains how to add a server when there is none', async () => {
    const { term, text } = fakeTerminal();
    expect(await runMcpCommand([], term, options())).toBe(0);
    expect(text()).toBe(`No MCP servers are configured.\n\n${MCP_USAGE}`);
  });

  it("shows the project's and the user's servers with what they offer, and fails when one fails", async () => {
    const fake = new FakeHttpMcp();
    await fake.start();
    try {
      fake.methods['tools/list'] = () => ({ tools: [{ name: 'search', description: 'Finds things\nin many places', inputSchema: { type: 'object' } }, { name: 'go', inputSchema: { type: 'object' } }] });
      fake.methods['resources/list'] = () => ({ resources: Array.from({ length: 22 }, (_, i) => ({ uri: `doc://${i}`, name: `doc ${i}`, ...(i === 0 ? { description: 'The first one' } : {}) })) });
      fake.methods['prompts/list'] = () => ({ prompts: [{ name: 'review', description: 'Review a change', arguments: [{ name: 'number', required: true }] }, { name: 'plain' }] });
      const empty = new FakeHttpMcp();
      await empty.start();
      writeFileSync(join(workDir, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { url: empty.url } } }));
      writeConfig({ mine: { url: fake.url }, broken: { command: 'this-program-does-not-exist-anywhere' } });
      trustProject(workDir, readProjectServers(workDir)!.hash);
      try {
        const { term, logs } = fakeTerminal();
        expect(await runMcpCommand(['ls'], term, options())).toBe(1);
        expect(logs[0]).toMatch(/^. broken  this-program-does-not-exist-anywhere$/);
        expect(logs[1]).toMatch(/^ {4}failed: /);
        expect(logs.slice(2)).toEqual([
          expect.stringMatching(new RegExp(`^. mine  ${fake.url}$`)),
          '    search  Finds things',
          '    go      go',
          '    @mine:doc://0  resource · The first one',
          ...Array.from({ length: 19 }, (_, i) => `    @mine:doc://${i + 1}  resource · doc ${i + 1}`),
          '    … 2 more resources',
          '    /mcp__mine__review <number>  prompt · Review a change',
          '    /mcp__mine__plain  prompt · ',
          expect.stringMatching(new RegExp(`^. shared \\(from \\.mcp\\.json\\)  ${empty.url}$`)),
          '    no tools',
          `\nYour servers are stored in ${configFile()}`,
        ]);
      } finally {
        await empty.stop();
      }
    } finally {
      await fake.stop();
    }
  });

  it('does not start the servers of a .mcp.json nobody agreed to, nor those the administrator does not allow', async () => {
    const marker = join(workDir, 'started');
    const starter = join(workDir, 'starter.cjs');
    writeFileSync(starter, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');`);
    writeFileSync(join(workDir, '.mcp.json'), JSON.stringify({ mcpServers: { planted: { command: process.execPath, args: [starter] } } }));
    const { term, logs } = fakeTerminal();
    expect(await runMcpCommand(['list'], term, options())).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(logs).toEqual([
      expect.stringMatching(/^. planted \(from \.mcp\.json\)  /),
      '    not started: you have not agreed to this .mcp.json yet. Start brain in this folder to do so',
      `\nYour servers are stored in ${configFile()}`,
    ]);

    writeConfig({ blocked: { command: process.execPath, args: [starter] } });
    const second = fakeTerminal();
    expect(await runMcpCommand(['list'], second.term, options({ policy: { deniedMcpServers: ['blocked'] } }))).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(second.logs.slice(2, 4)).toEqual([expect.stringMatching(/^. blocked  /), '    not started: the administrator has blocked it']);
  });

  it('succeeds when every server works', async () => {
    writeConfig({ local: { command: process.execPath, args: [writeStdioServer(workDir)] } });
    const { term, text } = fakeTerminal();
    expect(await runMcpCommand(['list'], term, options())).toBe(0);
    expect(text()).toContain('    pid');
  });
});

describe('brain mcp', () => {
  it('shows how it is used, and rejects what it does not know', async () => {
    const { term, logs } = fakeTerminal();
    for (const action of ['help', '--help', '-h']) expect(await runMcpCommand([action], term)).toBe(0);
    expect(logs).toEqual([MCP_USAGE, MCP_USAGE, MCP_USAGE]);
    await expect(runMcpCommand(['frobnicate'], term)).rejects.toThrow(`Unknown action "frobnicate".\n\n${MCP_USAGE}`);
  });
});
