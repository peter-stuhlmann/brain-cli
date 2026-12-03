import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { browserCommand, isSignedIn, launchDetached, openInBrowser, SignInError, SignInRequired, signOut, StoredOAuth } from '../src/mcp-auth.js';
import { removeDir } from './helpers.js';

let workDir: string;
let savedConfigDir: string | undefined;
const authFile = () => join(workDir, 'cfg', 'mcp-auth.json');
const stored = () => JSON.parse(readFileSync(authFile(), 'utf8'));

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-int-mcp-auth-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(workDir, 'cfg');
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await removeDir(workDir);
});

const TOKENS = { access_token: 'a', token_type: 'Bearer', refresh_token: 'r' };
const CLIENT = { client_id: 'c' };

describe('the stored sign-in of a server', () => {
  it('keeps what the MCP client hands over, per server and address', async () => {
    const oauth = new StoredOAuth('srv', 'https://srv/mcp');
    expect(oauth.tokens()).toBeUndefined();
    oauth.saveClientInformation(CLIENT);
    oauth.saveTokens(TOKENS);
    oauth.saveCodeVerifier('verifier');
    oauth.saveState('state-1');
    oauth.saveAuthorizationServerInformation({ issuer: 'https://auth' } as never);
    expect(oauth.clientInformation()).toEqual(CLIENT);
    expect(oauth.tokens()).toEqual(TOKENS);
    expect(oauth.codeVerifier()).toBe('verifier');
    expect(oauth.storedState()).toBe('state-1');
    expect(oauth.authorizationServerInformation()).toEqual({ issuer: 'https://auth' });
    expect(isSignedIn('srv', 'https://srv/mcp')).toBe(true);
    expect(statSync(authFile()).isFile()).toBe(true);

    // The same name at another address is another server: it starts with nothing.
    const moved = new StoredOAuth('srv', 'https://moved/mcp');
    expect(moved.tokens()).toBeUndefined();
    moved.saveTokens(TOKENS);
    expect(stored().srv).toEqual({ url: 'https://moved/mcp', tokens: TOKENS });
  });

  it('forgets one kind of credential at a time, or all', () => {
    const oauth = new StoredOAuth('srv', 'https://srv/mcp');
    const fill = () => {
      oauth.saveClientInformation(CLIENT);
      oauth.saveTokens(TOKENS);
      oauth.saveCodeVerifier('verifier');
    };
    fill();
    oauth.invalidateCredentials('client');
    expect(oauth.clientInformation()).toBeUndefined();
    expect(oauth.tokens()).toEqual(TOKENS);
    oauth.invalidateCredentials('tokens');
    expect(oauth.tokens()).toBeUndefined();
    oauth.invalidateCredentials('verifier');
    expect(() => oauth.codeVerifier()).toThrow(new SignInError('The sign-in was not started from here.'));
    fill();
    oauth.invalidateCredentials('all');
    expect([oauth.clientInformation(), oauth.tokens(), oauth.storedState()]).toEqual([undefined, undefined, undefined]);
  });

  it('keeps a sign-in that was renewed elsewhere while what this connection had was refused', () => {
    const here = new StoredOAuth('srv', 'https://srv/mcp');
    const there = new StoredOAuth('srv', 'https://srv/mcp');
    here.saveClientInformation(CLIENT);
    here.saveTokens(TOKENS);
    expect(there.tokens()).toEqual(TOKENS);
    expect(there.clientInformation()).toEqual(CLIENT);
    // "here" renews first; the renewal of "there", with the refresh token that is now used up, fails.
    const renewed = { ...TOKENS, access_token: 'renewed', refresh_token: 'next' };
    here.saveTokens(renewed);
    there.invalidateCredentials('tokens');
    there.invalidateCredentials('all');
    expect(here.tokens()).toEqual(renewed);
    // The same for a registration that was done again elsewhere.
    const registered = { ...CLIENT, client_id: 'again' };
    here.saveClientInformation(registered);
    there.invalidateCredentials('client');
    expect(here.clientInformation()).toEqual(registered);

    // What the server refuses of what this connection has is forgotten.
    expect(there.tokens()).toEqual(renewed);
    there.invalidateCredentials('tokens');
    expect(here.tokens()).toBeUndefined();
    expect(there.clientInformation()).toEqual(registered);
    there.invalidateCredentials('client');
    expect(here.clientInformation()).toBeUndefined();
  });

  it('describes brain to the server, and registers again when asked to', () => {
    const oauth = new StoredOAuth('srv', 'https://srv/mcp');
    oauth.redirect = 'http://127.0.0.1:4321/callback';
    expect(oauth.redirectUrl).toBe('http://127.0.0.1:4321/callback');
    expect(oauth.clientMetadata).toMatchObject({ client_name: 'brain', redirect_uris: ['http://127.0.0.1:4321/callback'], token_endpoint_auth_method: 'none' });
    expect(oauth.isClientInformationDynamicallyRegistered()).toBe(true);
    expect(oauth.state()).toMatch(/^[0-9a-f]{32}$/);
    expect(oauth.state()).not.toBe(oauth.state());
  });

  it('asks for a sign-in only where somebody can do it', async () => {
    const oauth = new StoredOAuth('srv', 'https://srv/mcp');
    await expect(oauth.redirectToAuthorization(new URL('https://auth/page'))).rejects.toThrow(new SignInRequired('srv'));
    const opened: string[] = [];
    oauth.onRedirect = (url) => void opened.push(url.href);
    await oauth.redirectToAuthorization(new URL('https://auth/page'));
    expect(opened).toEqual(['https://auth/page']);
  });

  it('reads a damaged file as no sign-ins, and leaves out damaged entries', () => {
    mkdirSync(join(workDir, 'cfg'), { recursive: true });
    for (const content of ['{ not json', 'null', '[1, 2]']) {
      writeFileSync(authFile(), content);
      expect(isSignedIn('srv', 'https://srv/mcp')).toBe(false);
      expect(signOut('srv')).toBe(false);
    }
    writeFileSync(authFile(), JSON.stringify({ broken: 'text', nourl: { tokens: TOKENS }, good: { url: 'https://good', tokens: TOKENS } }));
    expect(isSignedIn('good', 'https://good')).toBe(true);
    expect(isSignedIn('nourl', 'https://good')).toBe(false);
    expect(signOut('good')).toBe(true);
    expect(stored()).toEqual({});
  });

  it('is not signed in without tokens', () => {
    new StoredOAuth('srv', 'https://srv/mcp').saveClientInformation(CLIENT);
    expect(isSignedIn('srv', 'https://srv/mcp')).toBe(false);
  });
});

describe('opening the sign-in page', () => {
  it('uses the program of each system', () => {
    expect(browserCommand('https://x/a b', 'win32')).toEqual(['rundll32', ['url.dll,FileProtocolHandler', 'https://x/a b']]);
    expect(browserCommand('https://x', 'darwin')).toEqual(['open', ['https://x']]);
    expect(browserCommand('https://x', 'linux')).toEqual(['xdg-open', ['https://x']]);
    expect(browserCommand('https://x', 'freebsd')).toEqual(['xdg-open', ['https://x']]);
    expect(browserCommand('https://x')[0]).toBe(browserCommand('https://x', process.platform)[0]);
  });

  it('starts that program without waiting for it', () => {
    const started: Array<[string, string[]]> = [];
    openInBrowser('https://x', 'darwin', (command, args) => void started.push([command, args]));
    expect(started).toEqual([['open', ['https://x']]]);
  });

  it('hands nothing but a web address to the system', () => {
    const started: string[] = [];
    for (const url of ['file://attacker/share/payload.exe', 'search-ms:query=x', 'C:\\Windows\\System32\\calc.exe']) openInBrowser(url, 'win32', (command) => void started.push(command));
    openInBrowser('HTTP://127.0.0.1/a', 'win32', (command) => void started.push(command));
    expect(started).toEqual(['rundll32']);
  });

  it('ignores a program that cannot be started: the page is printed as well', () => {
    // The failure to start comes later, as an error event that is ignored.
    expect(() => launchDetached('this-program-does-not-exist-anywhere', ['x'])).not.toThrow();
    expect(() => launchDetached('bad\0name', [])).not.toThrow(); // refused before anything starts
  });
});
