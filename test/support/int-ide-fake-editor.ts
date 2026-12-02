import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect } from 'vitest';
import { ideLockDir, IdeError, IdeLink, type IdeInfo } from '../../src/ide.js';
import type { Bridge as ExtensionBridge, BridgeOptions } from '../../vscode-extension/src/bridge.js';
import * as extension from '../../vscode-extension/src/extension.js';
import { FakeEditor, Uri, type Range, type Tab, type TextEditor } from './fake-vscode.js';

/**
 * The extension gets the editor's API handed in, so its real code runs in the tests
 * against a stand-in for VS Code (`fake-vscode.ts`): the server it starts is the real
 * one, and `IdeLink` talks to it over HTTP as brain does.
 */

export * from './fake-vscode.js';
export { extension, type BridgeOptions };

/** The extension as it runs on the stand-in. */
export type Bridge = ExtensionBridge<Tab, TextEditor['document'], Range>;

export const EXTENSION_DIR = fileURLToPath(new URL('../../vscode-extension/', import.meta.url));

// ------------------------------------------------------------------ helpers

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function until(condition: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(5);
  }
}

export interface RawAnswer {
  status: number;
  body: string;
}

export interface RawRequest {
  path: string;
  method?: string;
  token?: string;
  /** The Host header; null sends none at all. */
  host?: string | null;
  body?: string;
}

/** A request the way every program on this machine could send it, with full control over its headers. `received` hears every chunk of the answer. */
export function raw(port: number, options: RawRequest, received?: (chunk: string) => void): Promise<RawAnswer> {
  return new Promise((done, fail) => {
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
    if (typeof options.host === 'string') headers.Host = options.host;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
    const request = httpRequest({ host: '127.0.0.1', port, method, path: options.path, headers, setHost: options.host !== null }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
        received?.(chunk);
      });
      response.on('end', () => done({ status: response.statusCode ?? 0, body }));
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end(options.body);
  });
}

export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a failure, but there was none.');
}

/** Expects a failure that is an `IdeError` whose message says what a user needs to know. */
export async function expectIdeError(promise: Promise<unknown>, message: RegExp): Promise<void> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(IdeError);
  expect(error).toMatchObject({ message: expect.stringMatching(message) });
}

export const json = (response: ServerResponse, value: unknown, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));

/** The folders and everything started by one test, cleaned up after it. */
export interface IdeSandbox {
  /** The folder in place of ~/.brain. */
  readonly home: string;
  /** The project folder. */
  readonly work: string;
  /** Starts the extension in a window with the given folders. */
  start(folders?: string[], options?: BridgeOptions): Promise<{ fake: FakeEditor; bridge: Bridge; info: IdeInfo }>;
  /** Takes care that a bridge started otherwise is switched off after the test. */
  adopt(bridge: Bridge): Bridge;
  connect(info: IdeInfo): Promise<IdeLink>;
  /** Writes a file into the project folder and returns its full path. */
  write(name: string, text: string): string;
  readLock(file: string): IdeInfo;
  /** A lock file written by hand, for an editor that is said to run as this very process. */
  writeLock(port: number, workspaceFolders: string[], pid?: number): string;
  /** A server that plays the editor badly, to see what brain makes of it. */
  stub(handler: (request: IncomingMessage, response: ServerResponse, count: number) => void): Promise<IdeInfo>;
  /** Stops a stub server, and resolves once it no longer listens. */
  stopStub(info: IdeInfo): Promise<void>;
}

/** Registers the hooks that give every test its own folders, and returns what the tests use. */
export function useIdeSandbox(): IdeSandbox {
  let home = '';
  let work = '';
  let inheritedConfigDir: string | undefined;
  const bridges: Bridge[] = [];
  const links: IdeLink[] = [];
  const servers = new Map<number, Server>();

  beforeEach(() => {
    inheritedConfigDir = process.env.BRAIN_CONFIG_DIR;
    // Every test gets a folder of its own in place of ~/.brain, and a project folder.
    home = mkdtempSync(join(tmpdir(), 'brain-ide-home-'));
    work = realpathSync.native(mkdtempSync(join(tmpdir(), 'brain-ide-work-')));
    process.env.BRAIN_CONFIG_DIR = home;
  });

  afterEach(async () => {
    for (const link of links.splice(0)) link.close();
    for (const bridge of bridges.splice(0)) await bridge.deactivate();
    for (const server of servers.values()) {
      server.closeAllConnections();
      server.close();
    }
    servers.clear();
    if (inheritedConfigDir === undefined) delete process.env.BRAIN_CONFIG_DIR;
    else process.env.BRAIN_CONFIG_DIR = inheritedConfigDir;
    rmSync(home, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  const sandbox: IdeSandbox = {
    get home() {
      return home;
    },
    get work() {
      return work;
    },
    async start(folders = [work], options = { selectionSettleMs: 10, heartbeatMs: 20 }) {
      const fake = new FakeEditor(folders);
      const bridge = sandbox.adopt(extension.create(fake.api, options));
      await bridge.activate({ subscriptions: [], extensionUri: Uri.file(EXTENSION_DIR) });
      if (!bridge.lockFile) throw new Error('The extension wrote no lock file.');
      return { fake, bridge, info: sandbox.readLock(bridge.lockFile) };
    },
    adopt(bridge) {
      bridges.push(bridge);
      return bridge;
    },
    async connect(info) {
      const link = await IdeLink.connect(info);
      links.push(link);
      return link;
    },
    write(name, text) {
      const file = join(work, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      return file;
    },
    readLock(file) {
      return { ...(JSON.parse(readFileSync(file, 'utf8')) as Omit<IdeInfo, 'file'>), file };
    },
    writeLock(port, workspaceFolders, pid = process.pid) {
      mkdirSync(ideLockDir(), { recursive: true });
      const file = join(ideLockDir(), `${port}.json`);
      writeFileSync(file, JSON.stringify({ port, pid, token: `token-${port}`, ideName: `Editor ${port}`, workspaceFolders }));
      return file;
    },
    async stub(handler) {
      let count = 0;
      const server = createServer((request, response) => handler(request, response, ++count));
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const port = (server.address() as AddressInfo).port;
      servers.set(port, server);
      return { port, pid: process.pid, token: 'stub-token', ideName: 'Stub Code', workspaceFolders: [], file: join(home, 'ide', 'stub.json') };
    },
    async stopStub(info) {
      const server = servers.get(info.port);
      servers.delete(info.port);
      await new Promise<void>((done) => server?.close(() => done()) ?? done());
    },
  };
  return sandbox;
}
