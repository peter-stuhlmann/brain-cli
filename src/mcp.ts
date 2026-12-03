import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMCPClient, type MCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { dynamicTool, jsonSchema, tool, type Tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ApprovalRequest, Approver } from './approval.js';
import type { McpServer } from './config.js';
import type { ImageSink } from './images.js';
import { SignInRequired, StoredOAuth } from './mcp-auth.js';
import { collectImages, contentPieces, isRecord, joinPieces, showImages, toolResultText, type ContentPiece, type ReturnedImage } from './mcp-content.js';
import { endProgram, EXIT_WAIT_MS, ignore, startedProgram, withTimeout } from './mcp-process.js';
import { clip } from './tools/files.js';

export { isProjectTrusted, trustProject } from './project.js';

/**
 * MCP servers: programs or web services that offer further tools to the model,
 * and besides tools also resources (things to read, mentioned as "@server:uri")
 * and prompts (prepared requests, run as "/mcp__server__prompt").
 *
 * They come from two places: the user's config (`brain mcp add`) and a `.mcp.json`
 * in the project. Servers from a project start programs the project chose, so they
 * are only started after the user agreed (see `serversToStart` in cli.ts).
 */

/** Thrown for a server, tool or prompt that is not there, or for a prompt called the wrong way. */
export class McpError extends Error {}

/** How long to wait for a server, in milliseconds. */
export interface McpTimeouts {
  /** For connecting, and for each page of the tool list. */
  connect: number;
  /** For a tool call, reading a resource and getting a prompt. */
  call: number;
  /** Resources and prompts are extras: a server that is slow to list them is used without them. */
  list: number;
}

const DEFAULT_TIMEOUTS: McpTimeouts = { connect: 30_000, call: 120_000, list: 10_000 };
const MAX_LISTED = 500;
const MAX_RESOURCE_CHARS = 60_000;
const MAX_INSTRUCTION_CHARS = 4000;
const MAX_DESCRIPTION_CHARS = 2000;
/** The answer to a call on a hub that nobody approves calls for. */
const NO_APPROVER = 'Not allowed: nobody is there to approve calls of MCP tools here.';

export interface McpToolInfo {
  /** The name the model calls: "mcp__server__tool". */
  name: string;
  /** The name on the server. */
  tool: string;
  description: string;
  readOnly: boolean;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptInfo {
  /** What the user types after the slash: "mcp__server__prompt". */
  command: string;
  /** The name on the server. */
  name: string;
  description?: string;
  arguments: Array<{ name: string; description?: string; required: boolean }>;
}

/** Where a server was set up: by the user, in the project's `.mcp.json`, by a plugin, or by an administrator. */
export type McpSource = 'user' | 'project' | 'plugin' | 'managed';

/** A server as the hub is given it: its configuration and where that came from (the user, when not said). */
export type ConfiguredServer = McpServer & { source?: McpSource };

export interface McpStatus {
  name: string;
  source: McpSource;
  /** The command line or the address. */
  target: string;
  state: 'connected' | 'failed';
  /** Why it failed: set whenever `state` is "failed". */
  error?: string;
  /** It failed because the server wants the user to sign in. */
  needsSignIn?: boolean;
  tools: McpToolInfo[];
  /** What the server offers to read, as of the last time it was listed. */
  resources: McpResourceInfo[];
  /** Patterns for addresses of further resources, e.g. "issue://{number}". */
  resourceTemplates: string[];
  prompts: McpPromptInfo[];
  /** How the server says it should be used. */
  instructions?: string;
}

/** Where a value takes an environment variable: `${NAME}`. */
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Replaces `${NAME}` by environment variables; a whole value "env:NAME" is read from the variable NAME. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  if (value.startsWith('env:')) return env[value.slice(4)] ?? '';
  return value.replace(VARIABLE, (_, name: string) => env[name] ?? '');
}

/** The environment variables a value takes, as `expandEnv` fills them in. */
function variablesIn(value: string): string[] {
  if (value.startsWith('env:')) return [value.slice(4)];
  return [...value.matchAll(VARIABLE)].flatMap((match) => match.slice(1, 2));
}

/** The environment variables of the user a server is given: in its arguments, its environment, its address and its headers. */
export function variablesOf(server: McpServer): string[] {
  const values = [...(server.args ?? []), ...Object.values(server.env ?? {}), server.url ?? '', ...Object.values(server.headers ?? {})];
  return [...new Set(values.flatMap(variablesIn))];
}

const expandAll = (values: Record<string, string> | undefined, env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, expandEnv(value, env)]));

const plainName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_');

/** Tool names must be plain and at most 64 characters for every provider. */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${plainName(server)}__${plainName(tool)}`.slice(0, 64);
}

/** The words after a command. Quotes keep words together: `12 "two words"`. */
export function splitArguments(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[0]);
}

/** How a prompt is called, e.g. "/mcp__github__review <number> [focus]". */
export function promptUsage(prompt: McpPromptInfo): string {
  return [`/${prompt.command}`, ...prompt.arguments.map((arg) => (arg.required ? `<${arg.name}>` : `[${arg.name}]`))].join(' ');
}

/** Pairs the words typed after a prompt with its arguments, in order. What is left over belongs to the last one. */
export function promptArguments(prompt: McpPromptInfo, words: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  prompt.arguments.forEach((arg, i) => {
    const value = i === prompt.arguments.length - 1 ? words.slice(i).join(' ') : words[i];
    if (value) values[arg.name] = value;
  });
  const missing = prompt.arguments.filter((arg) => arg.required && !values[arg.name]).map((arg) => arg.name);
  if (missing.length) throw new McpError(`Missing ${missing.length === 1 ? 'argument' : 'arguments'} ${missing.join(', ')}. Usage: ${promptUsage(prompt)}`);
  return values;
}

/** What a wrapped tool call is told besides its input; see `Agent.wrap`, which adds `showImage` and `asker`. */
type CallOptions = { abortSignal?: AbortSignal; showImage?: ImageSink; asker?: string };

export function describeTarget(server: McpServer): string {
  if (server.url) return server.url;
  return [server.command ?? '', ...(server.args ?? [])].join(' ').trim();
}

/** The message of something thrown, which need not be an Error. */
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A server that is reached over HTTP, as the MCP client is told about it. */
type RemoteTransport = { type: 'sse' | 'http'; url: string; headers: Record<string, string>; authProvider?: StoredOAuth };

type ToolDefinition = Awaited<ReturnType<MCPClient['listTools']>>['tools'][number];

/** Lists everything of one kind, page by page, up to `MAX_LISTED`. */
async function listAll<T>(page: (params: { cursor: string } | undefined) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const { items, next } = await page(cursor ? { cursor } : undefined);
    all.push(...items);
    cursor = next;
  } while (cursor && all.length < MAX_LISTED);
  return all.slice(0, MAX_LISTED);
}

export interface HubOptions {
  cwd: string;
  /**
   * Asked before each tool call and each resource the model reads. Without it nothing is allowed:
   * for a hub that only looks at what servers offer, as `brain mcp list` does.
   */
  approver?: Pick<Approver, 'request'>;
  /** Shows that a call is running. */
  busy?: (label: string) => void;
  /** The environment the servers' programs get, and that `${NAME}` in their settings is read from. */
  env?: NodeJS.ProcessEnv;
  /** Decides how programs are ended (see `endProgram`). */
  platform?: NodeJS.Platform;
  /** How long to wait for servers; what is not given keeps its default. */
  timeouts?: Partial<McpTimeouts>;
}

/** One configured server: how it was set up, how it is doing, and the connection to it while there is one. */
interface Connection {
  config: ConfiguredServer;
  status: McpStatus;
  client?: MCPClient;
  /** The program started for a server that is not reached over HTTP. */
  program?: ChildProcess;
  /** Ended: replaced, switched off, or the hub closed. What finishes connecting after that is ended too, and not used. */
  ended?: boolean;
}

/** What a server offers once connected. */
interface Offer {
  client: MCPClient;
  definitions: ToolDefinition[];
}

/** The connections to all MCP servers of a session. */
export class McpHub {
  /** The tools of all servers. The same object is kept up to date when a server is reconnected, switched off or on. */
  readonly tools: ToolSet = {};
  private connections = new Map<string, Connection>();
  private readonly timeouts: McpTimeouts;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(private opts: HubOptions) {
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
  }

  /** How each configured server is doing, by name. */
  get statuses(): McpStatus[] {
    return [...this.connections.values()].map((connection) => connection.status).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Connects to the servers, all at once, and returns their tools. A server that fails is reported, not fatal. */
  async connect(servers: Record<string, ConfiguredServer>): Promise<ToolSet> {
    await Promise.all(Object.entries(servers).map(([name, server]) => this.start(name, server)));
    this.refreshResourceTools();
    return this.tools;
  }

  /** Connects to one server and puts its tools into `tools`. A server of that name that is there already is replaced. */
  private async start(name: string, config: ConfiguredServer): Promise<McpStatus> {
    if (this.connections.has(name)) await this.withdraw(name);
    const status: McpStatus = {
      name,
      source: config.source ?? 'user',
      target: describeTarget(config),
      state: 'failed',
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
    };
    const connection: Connection = { config, status };
    this.connections.set(name, connection);
    let offer: Offer | undefined;
    try {
      offer = await this.connectOne(name, connection);
    } catch (err) {
      if (!connection.ended) status.error = messageOf(err);
    }
    // Not reached, or ended while connecting: what was started for it ends, rather than run for nothing.
    if (!offer || connection.ended) {
      await this.stop(connection);
      return status;
    }
    this.publish(name, offer, status);
    status.state = 'connected';
    return status;
  }

  /** Puts the tools of a server into `tools`, each under a name no other tool of the session has. */
  private publish(name: string, { client, definitions }: Offer, status: McpStatus): void {
    for (const definition of definitions) {
      // A server that lists a tool twice offers it once.
      if (status.tools.some((info) => info.tool === definition.name)) continue;
      const info = toolInfo(name, definition, (candidate) => candidate in this.tools);
      status.tools.push(info);
      this.tools[info.name] = this.callableTool(name, client, definition, info);
    }
  }

  /** Null when the call may happen, otherwise why not. */
  private approve(request: ApprovalRequest): Promise<string | null> {
    return this.opts.approver ? this.opts.approver.request(request) : Promise.resolve(NO_APPROVER);
  }

  /** The resource tools are there while some server offers resources. */
  private refreshResourceTools(): void {
    delete this.tools.list_mcp_resources;
    delete this.tools.read_mcp_resource;
    Object.assign(this.tools, this.resourceTools());
  }

  /** The configured server of that name. */
  private connectionOf(name: string): Connection {
    const connection = this.connections.get(name);
    if (!connection) throw new McpError(`There is no MCP server "${name}".`);
    return connection;
  }

  /** The client of a server that is connected right now. */
  private clientOf(name: string): MCPClient {
    const client = this.connections.get(name)?.client;
    if (!client) throw new McpError(`There is no connected MCP server "${name}".`);
    return client;
  }

  /** Ends the connection to one server and its program. */
  private async stop(connection: Connection): Promise<void> {
    const { client, program } = connection;
    connection.ended = true;
    connection.client = undefined;
    connection.program = undefined;
    // The whole program tree is ended first: closing the connection only ends the program itself.
    const ended = program ? endProgram(program, this.platform) : Promise.resolve();
    if (client) await withTimeout(client.close(), EXIT_WAIT_MS, 'timeout').catch(ignore);
    await ended;
  }

  /** Ends the connection to one server and takes its tools away. */
  private async withdraw(name: string): Promise<Connection> {
    const connection = this.connectionOf(name);
    for (const info of connection.status.tools) delete this.tools[info.name];
    await this.stop(connection);
    return connection;
  }

  /** Connects to one more server and returns how that went. A server of that name that is there already is replaced. */
  async add(name: string, server: ConfiguredServer): Promise<McpStatus> {
    const status = await this.start(name, server);
    this.refreshResourceTools();
    return status;
  }

  /** Connects to a server again, e.g. after it crashed or its configuration changed. */
  async reconnect(name: string): Promise<McpStatus> {
    return this.add(name, this.connectionOf(name).config);
  }

  /** Switches a server off for the rest of the session: its tools are gone. */
  async disable(name: string): Promise<void> {
    const { status } = await this.withdraw(name);
    const switchedOff: Partial<McpStatus> = { state: 'failed', error: 'switched off in this session', tools: [], resources: [], resourceTemplates: [], prompts: [] };
    Object.assign(status, switchedOff);
    this.refreshResourceTools();
  }

  /** Switches a server on again. */
  async enable(name: string): Promise<McpStatus> {
    return this.reconnect(name);
  }

  /** Calls a tool of a server directly, as a hook does, and returns its text. */
  async callTool(server: string, tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const result = await this.clientOf(server).callTool({ name: tool, arguments: input, options: { signal, timeout: this.timeouts.call } });
    return toolResultText(result);
  }

  private get connected(): McpStatus[] {
    return this.statuses.filter((status) => status.state === 'connected');
  }

  /** True when a connected server of that name offers resources. */
  hasResources(server: string): boolean {
    return this.connected.some((status) => status.name === server && (status.resources.length > 0 || status.resourceTemplates.length > 0));
  }

  /** Every known resource the way it is mentioned in a message: "server:uri". */
  resourceMentions(): Array<{ mention: string; hint: string }> {
    return this.connected.flatMap((status) =>
      status.resources.map((resource) => ({ mention: `${status.name}:${resource.uri}`, hint: resource.description ?? resource.name })),
    );
  }

  /** The prompts of all connected servers. */
  prompts(): McpPromptInfo[] {
    return this.connected.flatMap((status) => status.prompts);
  }

  /** Reads a resource and takes it apart into text and images. */
  private async resourcePieces(server: string, uri: string, signal?: AbortSignal): Promise<ContentPiece[]> {
    const result = await this.clientOf(server).readResource({ uri, options: { signal, timeout: this.timeouts.call } });
    return contentPieces(result.contents);
  }

  /** Reads a resource for a message of the user: its text, and the images in it. Other binary content is named, not included. */
  async readResource(server: string, uri: string, signal?: AbortSignal): Promise<{ text: string; images: ReturnedImage[] }> {
    const images: ReturnedImage[] = [];
    const text = joinPieces(await this.resourcePieces(server, uri, signal), collectImages(images));
    return { text: text.length > MAX_RESOURCE_CHARS ? `${text.slice(0, MAX_RESOURCE_CHARS)}\n… [cut off after ${MAX_RESOURCE_CHARS} characters]` : text, images };
  }

  /** Runs a prompt of a server with the words typed after it, and returns the message it stands for, with its images. */
  async runPrompt(command: string, words: string[], signal?: AbortSignal): Promise<{ text: string; images: ReturnedImage[] }> {
    const status = this.connected.find((candidate) => candidate.prompts.some((prompt) => prompt.command === command));
    const prompt = status?.prompts.find((candidate) => candidate.command === command);
    if (!status || !prompt) throw new McpError(`There is no MCP prompt /${command}.`);
    const result = await this.clientOf(status.name).getPrompt({ name: prompt.name, arguments: promptArguments(prompt, words), options: { signal, timeout: this.timeouts.call } });
    const images: ReturnedImage[] = [];
    const onImage = collectImages(images, (name, count) => (name === 'image' ? `prompt image ${count}` : name));
    const parts = result.messages.map((message) => {
      const text = joinPieces(contentPieces([message.content]), onImage);
      return message.role === 'assistant' ? `(An answer of the assistant that belongs to this request:)\n${text}` : text;
    });
    const text = parts.join('\n\n').trim();
    if (!text && !images.length) throw new McpError(`The prompt /${command} is empty.`);
    return { text, images };
  }

  /** Asks a server what it offers to read. A server without resources, or one that does not answer, offers none. */
  private async listResources(client: MCPClient, status: McpStatus): Promise<void> {
    const options = { timeout: this.timeouts.list };
    try {
      const found = await listAll(async (params) => {
        const result = await client.listResources({ params, options });
        return { items: result.resources, next: result.nextCursor };
      });
      status.resources = found.map((resource) => ({
        uri: resource.uri,
        name: resource.title ?? resource.name,
        description: resource.description?.trim() || undefined,
        mimeType: resource.mimeType,
      }));
    } catch {
      // keeps what was listed before
    }
    try {
      status.resourceTemplates = (await client.listResourceTemplates({ options })).resourceTemplates.map((template) => template.uriTemplate).slice(0, MAX_LISTED);
    } catch {
      // templates are optional
    }
  }

  /** Asks a server for its prompts. A server without prompts, or one that does not answer, has none. */
  private async listPrompts(name: string, client: MCPClient, status: McpStatus): Promise<void> {
    try {
      const found = await listAll(async (params) => {
        const result = await client.listPrompts({ params, options: { timeout: this.timeouts.list } });
        return { items: result.prompts, next: result.nextCursor };
      });
      status.prompts = found.map((prompt) => ({
        command: mcpToolName(name, prompt.name),
        name: prompt.name,
        description: (prompt.description ?? prompt.title)?.trim() || undefined,
        arguments: (prompt.arguments ?? []).map((arg) => ({ name: arg.name, description: arg.description, required: arg.required === true })),
      }));
    } catch {
      // a server without prompts
    }
  }

  /** The tools with which the model finds and reads resources. Only offered when a server has any. */
  private resourceTools(): ToolSet {
    const names = this.connected.filter((status) => this.hasResources(status.name)).map((status) => status.name);
    if (!names.length) return {};
    return {
      list_mcp_resources: tool({
        description: `List what the MCP servers offer to read (resources): documents, records and other data. Servers with resources: ${names.join(', ')}. Read one with read_mcp_resource.`,
        inputSchema: z.object({ server: z.string().optional().describe('Only list the resources of this server') }),
        execute: async ({ server }) => {
          const chosen = this.connected.filter((status) => this.hasResources(status.name) && (!server || status.name === server));
          if (!chosen.length) return `There is no MCP server "${server}" with resources. Servers with resources: ${names.join(', ')}.`;
          await Promise.all(chosen.map((status) => this.listResources(this.clientOf(status.name), status)));
          return clip(chosen.flatMap(resourceLines).join('\n'));
        },
      }),
      read_mcp_resource: tool({
        description: 'Read a resource of an MCP server by its URI, as listed by list_mcp_resources.',
        inputSchema: z.object({ server: z.string().describe('The name of the MCP server'), uri: z.string().describe('The URI of the resource') }),
        execute: async ({ server, uri }, options) => {
          const { abortSignal, showImage, asker }: CallOptions = options;
          if (!this.connections.get(server)?.client) return `There is no MCP server "${server}". Servers with resources: ${names.join(', ')}.`;
          const denial = await this.approve({ kind: 'mcp', subject: `${server}/resources`, group: server, readOnly: true, asker });
          if (denial) return denial;
          this.opts.busy?.('Reading');
          const found = await this.resourcePieces(server, uri, abortSignal);
          return clip(joinPieces(found, showImages(showImage, `${server}:${uri}`))) || '(the resource is empty)';
        },
      }),
    };
  }

  /** How the MCP client reaches a server: a program it starts, or an address. */
  private transport(name: string, server: McpServer): StdioMCPTransport | RemoteTransport {
    if (server.url) {
      const headers = expandAll(server.headers, this.env);
      const url = expandEnv(server.url, this.env);
      const remote: RemoteTransport = { type: server.type === 'sse' ? 'sse' : 'http', url, headers };
      // A server without a key in its headers may ask for a sign-in; one that was done before is used and renewed.
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')) remote.authProvider = new StoredOAuth(name, url);
      return remote;
    }
    if (!server.command) throw new McpError('The server needs a "command" or a "url".');
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.env)) if (value !== undefined) env[key] = value;
    return new StdioMCPTransport({
      command: server.command,
      args: (server.args ?? []).map((arg) => expandEnv(arg, this.env)),
      env: { ...env, ...expandAll(server.env, this.env) },
      cwd: this.opts.cwd,
      stderr: 'ignore', // the server's log output would otherwise be drawn into the conversation
    });
  }

  private async connectOne(name: string, connection: Connection): Promise<Offer> {
    const { status } = connection;
    const transport = this.transport(name, connection.config);
    const connecting = createMCPClient({ transport, onUncaughtError: ignore });
    // The program starts as connecting begins. It is remembered at once, so that it can be ended
    // while connecting, too; a server that dies later shows up as failing tool calls.
    connection.program = startedProgram(transport);
    let client: MCPClient;
    try {
      const seconds = this.timeouts.connect / 1000;
      client = await withTimeout(connecting, this.timeouts.connect, `No answer within ${seconds} seconds.`);
    } catch (err) {
      // A connection that comes about after all is of no use any more.
      void connecting.then((late) => late.close(), ignore);
      if (err instanceof SignInRequired) status.needsSignIn = true;
      throw err;
    }
    connection.client = client;
    status.instructions = client.instructions?.trim().slice(0, MAX_INSTRUCTION_CHARS) || undefined;

    const definitions = await this.listTools(client);
    await Promise.all([this.listResources(client, status), this.listPrompts(name, client, status)]);
    return { client, definitions };
  }

  /** The tools a server offers. A server may offer only resources or prompts. */
  private async listTools(client: MCPClient): Promise<ToolDefinition[]> {
    try {
      return await listAll(async (params) => {
        const page = await withTimeout(client.listTools(params ? { params } : undefined), this.timeouts.connect, 'Listing the tools took too long.');
        return { items: page.tools, next: page.nextCursor };
      });
    } catch (err) {
      if (/does not support tools/i.test(messageOf(err))) return [];
      throw err;
    }
  }

  /** A tool of a server as the model calls it: asks for approval, calls it and returns its text. */
  private callableTool(server: string, client: MCPClient, definition: ToolDefinition, info: McpToolInfo): Tool {
    return dynamicTool({
      description: clip(info.description, MAX_DESCRIPTION_CHARS),
      inputSchema: jsonSchema({ type: 'object', properties: {}, ...definition.inputSchema }),
      execute: async (input, options) => {
        const { abortSignal, showImage, asker }: CallOptions = options;
        const denial = await this.approve({ kind: 'mcp', subject: `${server}/${definition.name}`, group: server, readOnly: info.readOnly, asker });
        if (denial) return denial;
        this.opts.busy?.('Calling');
        const result = await client.callTool({
          name: definition.name,
          arguments: isRecord(input) ? input : {},
          options: { signal: abortSignal, timeout: this.timeouts.call },
        });
        // Images in the result, a screenshot for instance, are shown to the model that made the call.
        return clip(toolResultText(result, showImages(showImage, `${server}/${definition.name}`))) || '(no output)';
      },
    });
  }

  /** What the servers say about their own use, for the system prompt. */
  instructions(): string | undefined {
    const parts = this.connected
      .filter((status) => status.instructions)
      .map((status) => `Instructions from the MCP server "${status.name}" for using its tools:\n${status.instructions}`);
    return parts.length ? parts.join('\n\n') : undefined;
  }

  /** Disconnects from all servers and waits until the programs that were started have ended. */
  async close(): Promise<void> {
    await Promise.all([...this.connections.values()].map((connection) => this.stop(connection)));
  }
}

/**
 * How a tool of a server is listed: named as `mcpToolName` names it, unless another tool has that
 * name already. Names are made plain and cut to 64 characters, so two can come out alike: then the
 * name ends in a short checksum of server and tool instead.
 */
function toolInfo(server: string, definition: ToolDefinition, taken: (name: string) => boolean): McpToolInfo {
  const plain = mcpToolName(server, definition.name);
  const checksum = createHash('sha256').update(JSON.stringify([server, definition.name])).digest('hex').slice(0, 8);
  return {
    name: taken(plain) ? `${plain.slice(0, 55)}_${checksum}` : plain,
    tool: definition.name,
    description: (definition.description ?? definition.title ?? definition.name).trim(),
    readOnly: definition.annotations?.readOnlyHint === true,
  };
}

/** The lines `list_mcp_resources` shows for one server. */
function resourceLines(status: McpStatus): string[] {
  const lines = [`Server ${status.name}:`];
  for (const resource of status.resources) lines.push(`  ${resource.uri}  ${[resource.name, resource.mimeType, resource.description].filter(Boolean).join(' · ')}`);
  for (const template of status.resourceTemplates) lines.push(`  ${template}  (a pattern: fill in the parts in braces)`);
  if (lines.length === 1) lines.push('  (nothing)');
  return lines;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const isStringTable = (value: unknown): value is Record<string, string> => isRecord(value) && Object.values(value).every(isString);

/** True for an entry of `mcpServers` that has the shape of a server: each setting that is there has the right type. */
export function isMcpServer(value: unknown): value is McpServer {
  if (!isRecord(value)) return false;
  const checks: Array<[key: keyof McpServer, check: (field: unknown) => boolean]> = [
    ['command', isString],
    ['args', isStringList],
    ['env', isStringTable],
    ['url', isString],
    ['headers', isStringTable],
    ['type', (field) => field === 'http' || field === 'sse'],
  ];
  return checks.every(([key, check]) => value[key] === undefined || check(value[key]));
}

/**
 * Reads the `.mcp.json` of a project, in the format other tools use: `{ "mcpServers": { name: {...} } }`.
 * Entries that are not shaped like a server are left out.
 */
export function readProjectServers(cwd: string): { servers: Record<string, McpServer>; hash: string; file: string } | undefined {
  const file = join(cwd, '.mcp.json');
  if (!existsSync(file)) return undefined;
  try {
    const text = readFileSync(file, 'utf8');
    const parsed: unknown = JSON.parse(text);
    const listed = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
    const servers: Record<string, McpServer> = {};
    for (const [name, server] of Object.entries(listed)) if (isMcpServer(server)) servers[name] = server;
    if (!Object.keys(servers).length) return undefined;
    return { servers, hash: createHash('sha256').update(text).digest('hex'), file };
  } catch {
    return undefined;
  }
}
