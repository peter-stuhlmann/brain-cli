import { basename, join, resolve, sep } from 'node:path';
import { Connection, type ConnectionOptions } from './lsp-connection.js';
import { field, hoverText, toLocations, toSymbols, zeroBased } from './lsp-convert.js';
import { systemProcesses, type Spawn } from './lsp-process.js';
import { LspError, type LspDiagnostic, type LspLocation, type LspServerConfig, type LspSymbol } from './lsp-types.js';

/**
 * Language servers: the programs an editor asks where a name is defined, who uses it, what
 * hovering over it shows, which symbols a file has and what the compiler thinks of it.
 * They are spoken to in the Language Server Protocol over their standard input and output.
 *
 * Which servers exist is configuration (of the user or of a plugin); none is built in.
 */

export { LspError, type LspDiagnostic, type LspLocation, type LspServerConfig, type LspSymbol };

/** How long a server may take to answer a request, in milliseconds. */
export const LSP_REQUEST_TIMEOUT_MS = 15_000;
/** How long a server may take to start, that is to answer `initialize`, in milliseconds. */
export const LSP_INITIALIZE_TIMEOUT_MS = 30_000;

export interface LspHubOptions {
  /** The time limit of a request in milliseconds, instead of `LSP_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
  /** The time limit of the start of a server in milliseconds, instead of `LSP_INITIALIZE_TIMEOUT_MS`. */
  initializeTimeoutMs?: number;
  /** The system as `process.platform` names it, instead of the one brain runs on: for tests of what differs on Windows. */
  platform?: NodeJS.Platform;
  /** How programs are started, instead of `child_process.spawn`: for tests. */
  spawn?: Spawn;
}

/** One configured server. Its process is started on first use, and again after it has ended. */
class Server {
  /** The endings of the file names the server handles, in lower case, each with the language it means. */
  readonly languages: Array<[string, string]>;
  private connection?: Connection;
  /** Every connection whose process may still be there. */
  private readonly alive = new Set<Connection>();

  constructor(
    readonly name: string,
    private readonly config: LspServerConfig,
    private readonly cwd: string,
    private readonly options: ConnectionOptions,
  ) {
    // The configuration of the user is not checked against the type: a server without file endings handles nothing.
    this.languages = Object.entries(config.extensionToLanguage ?? {})
      .map(([extension, language]): [string, string] => [(extension.startsWith('.') ? extension : `.${extension}`).toLowerCase(), language])
      .filter(([extension]) => extension.length > 1);
  }

  /** The server if it was started and has not ended since. */
  get current(): Connection | undefined {
    return this.connection && !this.connection.failure ? this.connection : undefined;
  }

  /** The server, ready for requests. Starts it when it is not running. */
  async use(): Promise<Connection> {
    let connection = this.current;
    if (!connection) {
      const started = new Connection(this.name, this.config, this.cwd, this.options);
      connection = this.connection = started;
      this.alive.add(started);
      void started.gone.then(() => this.alive.delete(started));
    }
    await connection.ready;
    return connection;
  }

  async stop(): Promise<void> {
    await Promise.all([...this.alive].map((connection) => connection.stop()));
  }
}

/** The language servers of one session. A server is started the first time a file it handles is asked about. */
export class LspHub {
  private readonly cwd: string;
  private readonly platform: NodeJS.Platform;
  private readonly servers: Server[];

  constructor(cwd: string, servers: Record<string, LspServerConfig>, options: LspHubOptions = {}) {
    this.cwd = resolve(cwd);
    this.platform = options.platform ?? systemProcesses.platform;
    const connection: ConnectionOptions = {
      limits: { request: options.requestTimeoutMs ?? LSP_REQUEST_TIMEOUT_MS, initialize: options.initializeTimeoutMs ?? LSP_INITIALIZE_TIMEOUT_MS },
      platform: this.platform,
      spawn: options.spawn ?? systemProcesses.spawn,
    };
    this.servers = Object.entries(servers).map(([name, config]) => new Server(name, config, this.cwd, connection));
  }

  /** The names of the configured servers. */
  get names(): string[] {
    return this.servers.map((server) => server.name);
  }

  /** True when one of the servers handles this file (by its extension, case-insensitive). */
  handles(file: string): boolean {
    return this.serverFor(file) !== undefined;
  }

  /** The server for a file and the language the file is in. The longest matching ending wins, so ".d.ts" can go before ".ts". */
  private serverFor(file: string): { server: Server; language: string } | undefined {
    const name = basename(file).toLowerCase();
    let best: { server: Server; language: string; length: number } | undefined;
    for (const server of this.servers) {
      for (const [extension, language] of server.languages) {
        if (name.endsWith(extension) && (!best || extension.length > best.length)) best = { server, language, length: extension.length };
      }
    }
    return best;
  }

  /** The server for a file, started and told the text the file has now. */
  private async open(file: string): Promise<{ connection: Connection; path: string; uri: string }> {
    const found = this.serverFor(file);
    if (!found) throw new LspError(`No language server handles ${basename(file)}.`);
    const path = resolve(this.cwd, file);
    const connection = await found.server.use();
    return { connection, path, uri: connection.sync(path, found.language).uri };
  }

  /** Asks the server of a file about a place in it. */
  private async ask(method: string, file: string, line: number, column: number, more?: Record<string, unknown>): Promise<unknown> {
    const { connection, uri } = await this.open(file);
    return connection.request(method, { textDocument: { uri }, position: { line: zeroBased(line), character: zeroBased(column) }, ...more });
  }

  /**
   * Writes the files of an answer the way the session writes its folder. On Windows a server
   * may change the case of the drive letter, and the same file would go by two names.
   */
  private spelled<T extends { file: string }>(items: T[]): T[] {
    if (this.platform !== 'win32') return items;
    const folder = join(this.cwd, sep);
    for (const item of items) {
      if (item.file.toLowerCase().startsWith(folder.toLowerCase())) item.file = folder + item.file.slice(folder.length);
    }
    return items;
  }

  /** Where the name at this place is defined. */
  async definition(file: string, line: number, column: number): Promise<LspLocation[]> {
    return this.spelled(toLocations(await this.ask('textDocument/definition', file, line, column)));
  }

  /** Every place the name at this place is used, its declaration included. */
  async references(file: string, line: number, column: number): Promise<LspLocation[]> {
    return this.spelled(toLocations(await this.ask('textDocument/references', file, line, column, { context: { includeDeclaration: true } })));
  }

  /** What an editor would show when hovering there, as plain text; '' when there is nothing. */
  async hover(file: string, line: number, column: number): Promise<string> {
    return hoverText(field(await this.ask('textDocument/hover', file, line, column), 'contents'));
  }

  /** The symbols of a file, outer ones before the ones inside them. */
  async documentSymbols(file: string): Promise<LspSymbol[]> {
    const { connection, path, uri } = await this.open(file);
    return this.spelled(toSymbols(await connection.request('textDocument/documentSymbol', { textDocument: { uri } }), path));
  }

  /**
   * The symbols of the project that match the query. Only servers that are running are asked,
   * as none is started for a question that names no file. Fails only when no server answered.
   */
  async workspaceSymbols(query: string): Promise<LspSymbol[]> {
    const running = this.servers.map((server) => server.current).filter((connection) => connection !== undefined);
    const answers = await Promise.allSettled(
      running.map(async (connection) => {
        await connection.ready;
        connection.refresh();
        return toSymbols(await connection.request('workspace/symbol', { query }), '');
      }),
    );
    const found = answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []));
    const failed = answers.find((answer) => answer.status === 'rejected');
    if (failed && !found.length) throw failed.reason;
    return this.spelled(found.flat());
  }

  /**
   * Tells the server the current content of the file (read from disk) and returns the problems
   * it reports for it. Waits at most `waitMs` (default 3000) for the server to publish them, or
   * to answer when it reports problems only on request; returns what is known by then.
   */
  async diagnostics(file: string, waitMs = 3000): Promise<LspDiagnostic[]> {
    const { connection, path } = await this.open(file);
    return connection.problemsOf(path, waitMs);
  }

  /** Stops all servers. Safe to call more than once. */
  async close(): Promise<void> {
    await Promise.all(this.servers.map((server) => server.stop()));
  }
}
