import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Approver } from '../src/approval.js';
import { McpHub } from '../src/mcp.js';
import { isSignedIn, signIn, SignInError, signOut } from '../src/mcp-auth.js';
import { CLI, removeDir, silentTerminal } from './helpers.js';
import { agree, ProtectedServer } from './support/int-mcp-oauth.js';

const server = new ProtectedServer();
let workDir: string;
let before: string | undefined;

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-oauth-'));
  before = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(workDir, 'cfg');
  await server.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = before;
  await server.stop();
  await removeDir(workDir);
});

const connect = async () => {
  const { term } = silentTerminal();
  const hub = new McpHub({ cwd: workDir, approver: new Approver(term, { yes: true }) });
  const tools = await hub.connect({ protected: { url: server.url } });
  return { hub, tools, status: hub.statuses[0]! };
};

describe('MCP servers that need a sign-in', () => {
  it('says that a sign-in is needed instead of failing obscurely', async () => {
    const { hub, status } = await connect();
    await hub.close();
    expect(status.state).toBe('failed');
    expect(status.needsSignIn).toBe(true);
    expect(status.error).toBe('This server needs you to sign in. Run: brain mcp login protected');
    expect(isSignedIn('protected', server.url)).toBe(false);
  });

  it('signs in through the browser and then uses the server', async () => {
    const pages: string[] = [];
    await signIn('protected', server.url, async (page) => {
      pages.push(page);
      await agree(page);
    });
    expect(pages).toHaveLength(1);
    const asked = new URL(pages[0]!);
    expect(asked.origin + asked.pathname).toBe(`${server.base}/authorize`);
    expect(asked.searchParams.get('code_challenge_method')).toBe('S256');
    expect(asked.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(server.log).toEqual(expect.arrayContaining(['register', 'authorize', 'token:authorization_code']));
    expect(isSignedIn('protected', server.url)).toBe(true);

    // What was handed out is stored for the next start, readable only by the user.
    const stored = JSON.parse(readFileSync(join(workDir, 'cfg', 'mcp-auth.json'), 'utf8'));
    expect(stored.protected).toMatchObject({ url: server.url, tokens: { access_token: 'access-1', refresh_token: 'refresh-1' }, client: { client_id: 'client-1' } });

    const { hub, tools, status } = await connect();
    try {
      expect(status).toMatchObject({ state: 'connected', tools: [{ name: 'mcp__protected__whoami' }] });
      const result = await tools.mcp__protected__whoami!.execute!({}, { toolCallId: 'c', messages: [], context: undefined });
      expect(result).toBe('signed in with access-1');
    } finally {
      await hub.close();
    }
  });

  it('renews an expired sign-in on its own', async () => {
    await signIn('protected', server.url, (page) => agree(page));
    server.expireTokens();
    server.log = [];
    const { hub, tools, status } = await connect();
    try {
      expect(status.state).toBe('connected');
      expect(server.log).toContain('token:refresh_token');
      expect(await tools.mcp__protected__whoami!.execute!({}, { toolCallId: 'c', messages: [], context: undefined })).toBe('signed in with access-2');
    } finally {
      await hub.close();
    }
  });

  it('reports a refused sign-in and keeps nothing', async () => {
    server.refuse = 'with-reason';
    await expect(signIn('protected', server.url, (page) => agree(page))).rejects.toThrow(new SignInError('The server refused the sign-in: The user said no'));
    expect(isSignedIn('protected', server.url)).toBe(false);
    server.refuse = 'without-reason';
    await expect(signIn('protected', server.url, (page) => agree(page))).rejects.toThrow('The server refused the sign-in: access_denied');
  });

  it('refuses a browser that comes back without a code; a call without the state it was sent with is turned away', async () => {
    await expect(signIn('protected', server.url, (page) => agree(page, (back) => back.searchParams.delete('code')))).rejects.toThrow('The browser came back without a code.');
    // Anything else on this computer could call the address: only the answer to this sign-in counts, so it waits on.
    await expect(signIn('protected', server.url, (page) => agree(page, (back) => back.searchParams.delete('state')), { timeoutMs: 1500 })).rejects.toThrow('No answer from the browser in time');
    expect(isSignedIn('protected', server.url)).toBe(false);
  });

  it('signs in when the sign-in service does not say who it is', async () => {
    await signIn('protected', server.url, (page) => agree(page, (back) => back.searchParams.delete('iss')));
    expect(isSignedIn('protected', server.url)).toBe(true);
  });

  it('answers other pages of its little web server with "not found"', async () => {
    await signIn('protected', server.url, async (page) => {
      const callback = new URL(new URL(page).searchParams.get('redirect_uri')!);
      expect((await fetch(new URL('/favicon.ico', callback))).status).toBe(404);
      await agree(page);
    });
    expect(isSignedIn('protected', server.url)).toBe(true);
  });

  it('can be cancelled, and gives up when the browser does not come back', async () => {
    const cancel = new AbortController();
    await expect(signIn('protected', server.url, () => cancel.abort(), { signal: cancel.signal })).rejects.toThrow(new SignInError('The sign-in was cancelled.'));
    await expect(signIn('protected', server.url, () => undefined, { timeoutMs: 100 })).rejects.toThrow('No answer from the browser in time. Try again: brain mcp login protected');
    expect(isSignedIn('protected', server.url)).toBe(false);
  });

  it('reports a sign-in service that cannot be reached', async () => {
    const address = server.url;
    await server.stop();
    const shown: string[] = [];
    await expect(signIn('protected', address, (page) => void shown.push(page))).rejects.toThrow();
    expect(shown).toEqual([]);
    await server.start(); // for afterEach
  });

  it('forgets a sign-in on request, and when the server moves', async () => {
    await signIn('protected', server.url, (page) => agree(page));
    expect(isSignedIn('protected', `${server.base}/elsewhere`)).toBe(false);
    expect(signOut('protected')).toBe(true);
    expect(signOut('protected')).toBe(false);
    expect(isSignedIn('protected', server.url)).toBe(false);
  });

  it('is done with "brain mcp login"', async () => {
    mkdirSync(join(workDir, 'cfg'), { recursive: true });
    writeFileSync(join(workDir, 'cfg', 'config.json'), JSON.stringify({ profiles: {}, mcpServers: { protected: { url: server.url } } }));
    const child = spawn(process.execPath, [CLI, 'mcp', 'login', 'protected'], {
      cwd: workDir,
      env: { ...process.env, BRAIN_CONFIG_DIR: join(workDir, 'cfg'), BRAIN_NO_BROWSER: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let agreed = false;
    const done = new Promise<number | null>((resolve) => child.on('close', resolve));
    child.stderr.on('data', (chunk) => {
      output += chunk;
      const page = /http:\/\/127\.0\.0\.1:\d+\/authorize\S+/.exec(output)?.[0];
      if (page && !agreed) {
        agreed = true;
        void agree(page);
      }
    });
    expect(await done).toBe(0);
    expect(output).toContain('Open this page to sign in:');
    expect(output).toContain('Signed in: 1 tool available.');
    expect(existsSync(join(workDir, 'cfg', 'mcp-auth.json'))).toBe(true);
  });
});
