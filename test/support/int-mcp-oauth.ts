import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * An MCP server over HTTP that only answers to a signed-in client, together with
 * the sign-in service it points to: discovery, client registration, the consent
 * page (which agrees right away) and the token exchange with PKCE. It runs on 127.0.0.1.
 */
export class ProtectedServer {
  url = '';
  base = '';
  /** What happened, in order. */
  log: string[] = [];
  /** Set to refuse the sign-in on the consent page: with a reason, or with only the error code. */
  refuse: false | 'with-reason' | 'without-reason' = false;
  /** Set to let the MCP endpoint fail even for a signed-in client. */
  broken = false;
  private server?: Server;
  private codes = new Map<string, { challenge: string; redirect: string }>();
  private tokens = new Set<string>();
  private issued = 0;

  async start(): Promise<void> {
    this.issued = 0;
    this.codes.clear();
    this.tokens.clear();
    this.log = [];
    this.refuse = false;
    this.broken = false;
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.url = `${this.base}/mcp`;
  }

  stop(): Promise<unknown> {
    this.server?.closeAllConnections();
    return new Promise((done) => this.server?.close(done));
  }

  /** Makes every token handed out so far invalid, as if it had expired. */
  expireTokens(): void {
    this.tokens.clear();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = new URL(req.url ?? '/', this.base);
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };

    if (target.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      this.log.push('resource-metadata');
      return json(200, { resource: this.url, authorization_servers: [this.base] });
    }
    if (target.pathname.startsWith('/.well-known/oauth-authorization-server') || target.pathname.startsWith('/.well-known/openid-configuration')) {
      this.log.push('server-metadata');
      return json(200, {
        issuer: this.base,
        authorization_endpoint: `${this.base}/authorize`,
        token_endpoint: `${this.base}/token`,
        registration_endpoint: `${this.base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (target.pathname === '/register' && req.method === 'POST') {
      this.log.push('register');
      return json(201, { ...JSON.parse(body), client_id: 'client-1', client_id_issued_at: 1 });
    }
    if (target.pathname === '/authorize') {
      this.log.push('authorize');
      const redirect = new URL(target.searchParams.get('redirect_uri')!);
      const state = target.searchParams.get('state');
      if (state) redirect.searchParams.set('state', state);
      if (this.refuse) {
        redirect.searchParams.set('error', 'access_denied');
        if (this.refuse === 'with-reason') redirect.searchParams.set('error_description', 'The user said no');
      } else {
        const code = `code-${this.codes.size + 1}`;
        this.codes.set(code, { challenge: target.searchParams.get('code_challenge') ?? '', redirect: target.searchParams.get('redirect_uri')! });
        redirect.searchParams.set('code', code);
        redirect.searchParams.set('iss', this.base);
      }
      res.writeHead(302, { location: redirect.href });
      return void res.end();
    }
    if (target.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(body);
      const grant = form.get('grant_type');
      this.log.push(`token:${grant}`);
      if (grant === 'authorization_code') {
        const pending = this.codes.get(form.get('code') ?? '');
        if (!pending || !form.get('code_verifier') || !pending.challenge) return json(400, { error: 'invalid_grant' });
        this.codes.delete(form.get('code')!);
      } else if (grant !== 'refresh_token' || !form.get('refresh_token')?.startsWith('refresh-')) {
        return json(400, { error: 'invalid_grant' });
      }
      const access = `access-${++this.issued}`;
      this.tokens.add(access);
      return json(200, { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: `refresh-${this.issued}` });
    }
    if (target.pathname === '/mcp') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!this.tokens.has(token)) {
        this.log.push('mcp:401');
        return json(401, { error: 'invalid_token' }, { 'www-authenticate': `Bearer resource_metadata="${this.base}/.well-known/oauth-protected-resource"` });
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        return void res.end();
      }
      if (this.broken) return json(500, { error: 'out of order' });
      const message = JSON.parse(body);
      this.log.push(`mcp:${message.method}`);
      if (message.id === undefined) {
        res.writeHead(202);
        return void res.end();
      }
      const reply = (result: unknown) => json(200, { jsonrpc: '2.0', id: message.id, result });
      if (message.method === 'initialize') return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'protected', version: '1' } });
      if (message.method === 'tools/list') return reply({ tools: [{ name: 'whoami', description: 'Says who is signed in', inputSchema: { type: 'object' } }] });
      if (message.method === 'tools/call') return reply({ content: [{ type: 'text', text: `signed in with ${token}` }] });
      return json(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    }
    res.writeHead(404);
    res.end();
  }
}

/**
 * Does what the user does in the browser: opens the page and is sent back to brain.
 * `change` may alter the address the browser is sent back to, as a broken or hostile page would.
 */
export async function agree(page: string, change?: (back: URL) => void): Promise<void> {
  const consent = await fetch(page, { redirect: 'manual' });
  const location = consent.headers.get('location');
  if (!location) throw new Error(`The sign-in page did not send the browser back (status ${consent.status}).`);
  const back = new URL(location);
  change?.(back);
  await fetch(back);
}
