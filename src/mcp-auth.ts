import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  auth,
  type OAuthAuthorizationServerInformation,
  type OAuthClientInformation,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthTokens,
} from '@ai-sdk/mcp';
import { configDir } from './config.js';
import { isRecord } from './mcp-content.js';
import { ignore } from './mcp-process.js';

/**
 * Signing in to MCP servers that ask for it (OAuth): the browser opens the
 * server's sign-in page, and the result comes back to a small web server that
 * runs on this computer for the moment. What the server hands out is kept in
 * `~/.brain/mcp-auth.json` and renewed automatically.
 */

interface Stored {
  /** The address the sign-in belongs to; a server that moved starts over. */
  url: string;
  client?: OAuthClientInformation;
  tokens?: OAuthTokens;
  verifier?: string;
  state?: string;
  server?: OAuthAuthorizationServerInformation;
}

/** Thrown when a server wants a sign-in and nobody is there to do it. */
export class SignInRequired extends Error {
  constructor(server: string) {
    super(`This server needs you to sign in. Run: brain mcp login ${server}`);
  }
}

/** Thrown when a sign-in did not work out: refused, cancelled, or never finished in the browser. */
export class SignInError extends Error {}

const authFile = () => join(configDir(), 'mcp-auth.json');

/** An entry of the file. Only its address is checked: the rest was written by `StoredOAuth` as the MCP client handed it over. */
const isStored = (value: unknown): value is Stored => isRecord(value) && typeof value.url === 'string';

/** All stored sign-ins by server name. A missing or damaged file holds none; a damaged entry is left out. */
function readAll(): Record<string, Stored> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(authFile(), 'utf8'));
  } catch {
    return {};
  }
  const all: Record<string, Stored> = {};
  if (isRecord(parsed)) for (const [name, entry] of Object.entries(parsed)) if (isStored(entry)) all[name] = entry;
  return all;
}

/** Writes all sign-ins, readable only by the user (where the system knows such a thing). */
function writeAll(all: Record<string, Stored>): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(authFile(), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  chmodSync(authFile(), 0o600); // the mode above only applies to a new file
}

/** Forgets the sign-in of a server. Returns false if there was none. */
export function signOut(name: string): boolean {
  const all = readAll();
  if (!all[name]) return false;
  delete all[name];
  writeAll(all);
  return true;
}

/** True when a sign-in for this server and address is stored. */
export function isSignedIn(name: string, url: string): boolean {
  const entry = readAll()[name];
  return Boolean(entry && entry.url === url && entry.tokens);
}

/** Keeps the sign-in of one MCP server, in the form the MCP client asks for. */
export class StoredOAuth implements OAuthClientProvider {
  /** Where the browser is sent back to; set for the duration of a sign-in. */
  redirect = 'http://127.0.0.1/callback';
  /** Called with the page the user has to open. Without it, a server that wants a sign-in is an error. */
  onRedirect?: (url: URL) => void | Promise<void>;
  /** The registration and the tokens as this connection last read or saved them: what the server refuses is one of these. */
  private known: Pick<Stored, 'client' | 'tokens'> = {};

  constructor(
    private name: string,
    private url: string,
  ) {}

  private get entry(): Stored {
    const entry = readAll()[this.name];
    return entry && entry.url === this.url ? entry : { url: this.url };
  }

  private update(change: Partial<Stored>): void {
    const all = readAll();
    all[this.name] = { ...this.entry, ...change };
    writeAll(all);
  }

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'brain',
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  clientInformation(): OAuthClientInformation | undefined {
    this.known.client = this.entry.client;
    return this.known.client;
  }

  /** brain registers itself with each server it signs in to, so a refused registration may simply be done again. */
  isClientInformationDynamicallyRegistered(): boolean {
    return true;
  }

  saveClientInformation(client: OAuthClientInformation): void {
    this.known.client = client;
    this.update({ client });
  }

  tokens(): OAuthTokens | undefined {
    this.known.tokens = this.entry.tokens;
    return this.known.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.known.tokens = tokens;
    this.update({ tokens });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.onRedirect) throw new SignInRequired(this.name);
    await this.onRedirect(url);
  }

  saveCodeVerifier(verifier: string): void {
    this.update({ verifier });
  }

  codeVerifier(): string {
    const verifier = this.entry.verifier;
    if (!verifier) throw new SignInError('The sign-in was not started from here.');
    return verifier;
  }

  state(): string {
    return randomBytes(16).toString('hex');
  }

  saveState(state: string): void {
    this.update({ state });
  }

  storedState(): string | undefined {
    return this.entry.state;
  }

  authorizationServerInformation(): OAuthAuthorizationServerInformation | undefined {
    return this.entry.server;
  }

  saveAuthorizationServerInformation(server: OAuthAuthorizationServerInformation): void {
    this.update({ server });
  }

  /**
   * Forgets what the server refused. Another connection, or another brain, may have renewed the
   * sign-in meanwhile (a refresh token is often good for one renewal only, so the slower of two
   * renewals fails): what is stored then is not what was refused here, and it is kept.
   */
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier'): void {
    const stored = this.entry;
    const unchanged = (key: 'client' | 'tokens') => JSON.stringify(stored[key]) === JSON.stringify(this.known[key]);
    if (scope === 'all') {
      if (unchanged('client') && unchanged('tokens')) this.update({ client: undefined, tokens: undefined, verifier: undefined, state: undefined, server: undefined });
    } else if (scope === 'verifier') {
      this.update({ verifier: undefined });
    } else if (unchanged(scope)) {
      this.update({ [scope]: undefined });
    }
  }
}

/** The program that opens a web page in the browser, with its arguments, on each kind of system. */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [command: string, args: string[]] {
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  if (platform === 'darwin') return ['open', [url]];
  return ['xdg-open', [url]];
}

/** Starts a program in the background without waiting for it. What goes wrong is ignored: the caller has a fallback. */
export function launchDetached(command: string, args: string[]): void {
  try {
    spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
      .on('error', ignore)
      .unref();
  } catch {
    // e.g. an argument the system refuses
  }
}

/**
 * Opens a web page in the user's browser. The address is printed as well, so it can be opened by hand.
 * Only http and https are handed to the system: the address comes from the server, and the system
 * would open a file, a share or any other kind of address with whatever program it has for it.
 */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform, launch: typeof launchDetached = launchDetached): void {
  if (!/^https?:\/\//i.test(url)) return;
  launch(...browserCommand(url, platform));
}

/** How long the browser may take to come back from the sign-in page. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface SignInOptions {
  /** Cancels the sign-in. */
  signal?: AbortSignal;
  /** How long to wait for the browser, in milliseconds. */
  timeoutMs?: number;
}

/** The page the browser shows when it comes back to brain. */
const returnPage = (failed: boolean) =>
  `<!doctype html><title>brain</title><body style="font-family:sans-serif;margin:3em">${failed ? 'The sign-in did not work. See the terminal.' : 'Signed in. You can close this tab and return to the terminal.'}</body>`;

/**
 * Signs in to an MCP server. `show` is called with the page to open; the function
 * returns once the server has handed out its tokens, and throws if that does not happen.
 */
export async function signIn(name: string, url: string, show: (page: string) => void | Promise<void>, options: SignInOptions = {}): Promise<void> {
  const { signal, timeoutMs = SIGN_IN_TIMEOUT_MS } = options;
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const provider = new StoredOAuth(name, url);
  // A server that listens on a TCP port always reports its address as an AddressInfo.
  provider.redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  // The address to come back to is new each time, so an earlier registration no longer fits.
  provider.invalidateCredentials('all');

  let giveUp: NodeJS.Timeout | undefined;
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    server.on('request', (request, response) => {
      const target = new URL(String(request.url), provider.redirect);
      if (target.pathname !== '/callback') {
        response.writeHead(404).end();
        return;
      }
      // Only the answer to this sign-in counts; anything else on this computer that calls is turned away.
      if (target.searchParams.get('state') !== provider.storedState()) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(returnPage(target.searchParams.has('error')));
      resolve(target.searchParams);
    });
    giveUp = setTimeout(() => reject(new SignInError(`No answer from the browser in time. Try again: brain mcp login ${name}`)), timeoutMs);
    signal?.addEventListener('abort', () => reject(new SignInError('The sign-in was cancelled.')), { once: true });
  });
  callback.catch(ignore); // handled below; this keeps a late rejection from being reported as unhandled

  try {
    provider.onRedirect = (page) => show(page.href);
    // The stored sign-in was just cleared, so this always ends at the sign-in page.
    await auth(provider, { serverUrl: url });
    const answer = await callback;
    const refused = answer.get('error');
    if (refused) throw new SignInError(`The server refused the sign-in: ${answer.get('error_description') ?? refused}`);
    const code = answer.get('code');
    if (!code) throw new SignInError('The browser came back without a code.');
    await auth(provider, {
      serverUrl: url,
      authorizationCode: code,
      // The listener took only an answer with the state of this sign-in.
      callbackState: answer.get('state')!,
      callbackIssuer: answer.get('iss') ?? undefined,
    });
  } catch (err) {
    provider.invalidateCredentials('all');
    throw err;
  } finally {
    clearTimeout(giveUp);
    server.close();
    server.closeAllConnections();
  }
}
