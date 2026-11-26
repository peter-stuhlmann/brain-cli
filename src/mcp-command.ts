import { ConfigError, configPath, loadConfig, saveConfig, type Config, type McpServer } from './config.js';
import { describeTarget, expandEnv, isProjectTrusted, McpHub, promptUsage, readProjectServers, type ConfiguredServer, type McpSource, type McpStatus } from './mcp.js';
import { openInBrowser, signIn, signOut } from './mcp-auth.js';
import { serverRefusal, type Policy } from './policy.js';
import { truncate } from './text.js';
import { GLYPH, pc, theme, type Terminal } from './ui.js';

export const MCP_USAGE = `Usage:
  brain mcp list                                 show the servers and their tools
  brain mcp add <name> <command> [args...]       add a server that is started as a program
  brain mcp add <name> --url <url>               add a server that is reached over HTTP
  brain mcp login <name>                         sign in to a server in the browser (OAuth)
  brain mcp logout <name>                        forget that sign-in
  brain mcp remove <name>

Options for add:
  -e, --env KEY=VALUE        environment variable for the program (repeatable)
  -H, --header "Name: value" HTTP header for --url (repeatable)
      --sse                  the URL speaks the older SSE transport

Values may contain \${NAME}, which is replaced by that environment variable when the server
starts, so secrets need not be stored. Use single quotes, or your shell fills it in right away:
  brain mcp add github --url https://example.com/mcp -H 'Authorization: Bearer \${GITHUB_TOKEN}'
  brain mcp add files npx -y @modelcontextprotocol/server-filesystem .`;

/** The parts of the terminal that `brain mcp` uses. */
export type McpCommandTerminal = Pick<Terminal, 'interactive' | 'log' | 'startSpinner' | 'stopSpinner'>;

export interface McpCommandOptions {
  /** The folder whose `.mcp.json` is listed, and where programs start. */
  cwd?: string;
  /** The environment: for the servers' programs and settings, and BRAIN_NO_BROWSER. */
  env?: NodeJS.ProcessEnv;
  /** Opens the sign-in page; in the user's browser by default. */
  openPage?: (url: string) => void;
  /** What an administrator set: the servers it does not allow are not started. */
  policy?: Policy;
}

/** What each action of `brain mcp` works with. */
interface Context {
  term: McpCommandTerminal;
  config: Config;
  cwd: string;
  env: NodeJS.ProcessEnv;
  openPage: (url: string) => void;
  policy: Policy | undefined;
}

/** Splits "KEY=VALUE" or "Name: value" at the first separator. */
function splitPair(text: string | undefined, separator: string, what: string): [string, string] {
  const at = text?.indexOf(separator) ?? -1;
  if (!text || at < 1) throw new ConfigError(`Expected ${what}.`);
  return [text.slice(0, at).trim(), text.slice(at + separator.length).trim()];
}

/** Reads the arguments of `brain mcp add`. Everything after the name is the command, flags included. */
export function parseAdd(args: string[]): { name: string; server: McpServer } {
  let name: string | undefined;
  const server: McpServer = {};
  const command: string[] = [];

  const rest = [...args];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (command.length) command.push(arg); // part of the program's own arguments
    else if (arg === '--') command.push(...rest.splice(0));
    else if (arg === '--url') server.url = rest.shift();
    else if (arg === '--sse') server.type = 'sse';
    else if (arg === '-e' || arg === '--env') {
      const [key, value] = splitPair(rest.shift(), '=', '--env KEY=VALUE');
      server.env = { ...server.env, [key]: value };
    } else if (arg === '-H' || arg === '--header') {
      const [key, value] = splitPair(rest.shift(), ':', '--header "Name: value"');
      server.headers = { ...server.headers, [key]: value };
    } else if (!name) {
      if (arg.startsWith('-')) throw new ConfigError(`Unknown option ${arg}.\n\n${MCP_USAGE}`);
      name = arg;
    } else command.push(arg);
  }

  if (!name) throw new ConfigError(`Give the server a name.\n\n${MCP_USAGE}`);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new ConfigError('The name may only contain letters, digits, "-" and "_".');
  if (server.url && command.length) throw new ConfigError('Give either a command or --url, not both.');
  if (server.url) {
    if (!/^https?:\/\//i.test(server.url)) throw new ConfigError('The URL must start with http:// or https://.');
    if (server.env) throw new ConfigError('--env only applies to a program, not to --url.');
  } else {
    const [program, ...programArgs] = command;
    if (!program) throw new ConfigError(`Give a command to start, or --url.\n\n${MCP_USAGE}`);
    if (server.headers || server.type) throw new ConfigError('--header and --sse only apply to --url.');
    server.command = program;
    if (programArgs.length) server.args = programArgs;
  }
  return { name, server };
}

const ORIGIN: Record<McpSource, string> = { user: '', project: ' (from .mcp.json)', plugin: ' (from a plugin)', managed: ' (set by the administrator)' };

const toolCount = (status: McpStatus) => `${status.tools.length} ${status.tools.length === 1 ? 'tool' : 'tools'}`;

/** Shows each server: whether it works, and what it offers to type in a session. */
function printStatuses(statuses: McpStatus[], term: McpCommandTerminal): void {
  for (const status of statuses) {
    const ok = status.state === 'connected';
    const origin = ORIGIN[status.source];
    term.log(`${ok ? pc.green(GLYPH.bullet) : pc.red(GLYPH.bullet)} ${pc.bold(status.name)}${origin ? pc.dim(origin) : ''}  ${pc.dim(status.target)}`);
    if (!ok) {
      term.log(`    ${pc.red(`failed: ${status.error}`)}`);
      continue;
    }
    if (!status.tools.length) term.log(pc.dim('    no tools'));
    const pad = Math.max(0, ...status.tools.map((tool) => tool.tool.length));
    for (const tool of status.tools) term.log(`    ${theme.tool(tool.tool.padEnd(pad))}  ${pc.dim(truncate(tool.description.replace(/\n[\s\S]*/, ''), 70))}`);
    for (const resource of status.resources.slice(0, 20)) term.log(`    ${theme.tool(`@${status.name}:${resource.uri}`)}  ${pc.dim(`resource · ${truncate(resource.description ?? resource.name, 50)}`)}`);
    if (status.resources.length > 20) term.log(pc.dim(`    … ${status.resources.length - 20} more resources`));
    for (const prompt of status.prompts) term.log(`    ${theme.tool(promptUsage(prompt))}  ${pc.dim(`prompt · ${truncate(prompt.description ?? '', 50)}`)}`);
  }
}

const knownServers = (servers: Record<string, McpServer> | undefined) => {
  const names = Object.keys(servers ?? {});
  return names.length ? `Known: ${names.join(', ')}` : 'None are configured.';
};

/** Connects to servers for a moment, to see whether they work and what they offer, and disconnects again. */
async function probe<T>({ term, cwd, env }: Context, use: (hub: McpHub) => Promise<T>): Promise<T> {
  term.startSpinner('Connecting');
  // No tool is called here, so the hub needs nobody to approve calls.
  const hub = new McpHub({ cwd, env });
  try {
    return await use(hub);
  } finally {
    term.stopSpinner();
    await hub.close();
  }
}

/** Connects to one server once, to see whether it works. */
const probeOne = (name: string, server: McpServer, context: Context): Promise<McpStatus> => probe(context, (hub) => hub.add(name, server));

/** Signs in to a server in the browser. With BRAIN_NO_BROWSER set, the page is only printed. */
async function login(name: string, server: McpServer, { term, env, openPage }: Context): Promise<void> {
  if (!server.url) throw new ConfigError(`"${name}" is started as a program, so there is nothing to sign in to.`);
  const quiet = Boolean(env.BRAIN_NO_BROWSER);
  await signIn(name, expandEnv(server.url, env), (page) => {
    term.log(quiet ? 'Open this page to sign in:' : 'The sign-in page opens in your browser. If it does not, open:');
    term.log(`  ${page}`);
    term.log(pc.dim('Waiting for you to finish there …'));
    if (!quiet) openPage(page);
  });
}

/** `brain mcp add`: saves the server, then checks that it works, signing in if it asks for that. */
async function addServer(args: string[], context: Context): Promise<number> {
  const { term, config } = context;
  const { name, server } = parseAdd(args);
  const existed = Boolean(config.mcpServers?.[name]);
  config.mcpServers = { ...config.mcpServers, [name]: server };
  saveConfig(config);
  term.log(`${existed ? 'Updated' : 'Added'} MCP server "${name}": ${describeTarget(server)}`);

  let status = await probeOne(name, server, context);
  if (status.needsSignIn && term.interactive) {
    term.log('This server asks you to sign in.');
    await login(name, server, context);
    status = await probeOne(name, server, context);
  }
  if (status.state === 'connected') {
    term.log(pc.green(`It works: ${toolCount(status)} available.`));
    return 0;
  }
  term.log(pc.yellow(`It is saved, but connecting failed: ${status.error}`));
  if (!status.needsSignIn) term.log(pc.dim(`Check the command or address, or remove it with: brain mcp remove ${name}`));
  return 1;
}

/** `brain mcp login`: signs in, then checks that the server works now. */
async function loginServer(name: string | undefined, context: Context): Promise<number> {
  const { term, config } = context;
  const server = name ? config.mcpServers?.[name] : undefined;
  if (!name || !server) throw new ConfigError(`Usage: brain mcp login <name>. ${knownServers(config.mcpServers)}`);
  await login(name, server, context);
  const status = await probeOne(name, server, context);
  if (status.state !== 'connected') {
    term.log(pc.yellow(`Signed in, but connecting still fails: ${status.error}`));
    return 1;
  }
  term.log(pc.green(`Signed in: ${toolCount(status)} available.`));
  return 0;
}

/** `brain mcp remove`: takes the server out of the config and forgets its sign-in. */
function removeServer(name: string | undefined, { term, config }: Context): number {
  if (!name || !config.mcpServers?.[name]) throw new ConfigError(`There is no MCP server "${name ?? ''}". ${knownServers(config.mcpServers)}`);
  delete config.mcpServers[name];
  saveConfig(config);
  signOut(name);
  term.log(`Removed MCP server "${name}".`);
  return 0;
}

/**
 * `brain mcp list`: the servers of the project and the user, what they offer, and which ones fail.
 * The servers of a `.mcp.json` run programs the project chose: they are only started once the user
 * agreed to that file in a session, as a session would start them. Until then they are only named.
 * What the administrator does not allow is not started either.
 */
async function listServers(context: Context): Promise<number> {
  const { term, config, cwd, policy } = context;
  const servers: Record<string, ConfiguredServer & { source: McpSource }> = {};
  const held: [name: string, server: ConfiguredServer & { source: McpSource }, why: string][] = [];
  const project = readProjectServers(cwd);
  const agreed = project !== undefined && isProjectTrusted(cwd, project.hash);
  for (const [name, server] of Object.entries(project?.servers ?? {})) {
    if (agreed) servers[name] = { ...server, source: 'project' };
    else held.push([name, { ...server, source: 'project' }, 'not started: you have not agreed to this .mcp.json yet. Start brain in this folder to do so']);
  }
  for (const [name, server] of Object.entries(config.mcpServers ?? {})) servers[name] = { ...server, source: 'user' };
  for (const [name, server] of Object.entries(servers)) {
    const why = serverRefusal(policy, name, false);
    if (!why) continue;
    held.push([name, server, `not started: ${why}`]);
    delete servers[name];
  }
  if (!Object.keys(servers).length && !held.length) {
    term.log('No MCP servers are configured.\n');
    term.log(MCP_USAGE);
    return 0;
  }
  const statuses = Object.keys(servers).length
    ? await probe(context, async (hub) => {
        await hub.connect(servers);
        return hub.statuses;
      })
    : [];
  printStatuses(statuses, term);
  for (const [name, server, why] of held) {
    term.log(`${pc.yellow(GLYPH.bullet)} ${pc.bold(name)}${pc.dim(ORIGIN[server.source])}  ${pc.dim(describeTarget(server))}`);
    term.log(`    ${pc.yellow(why)}`);
  }
  term.log(pc.dim(`\nYour servers are stored in ${configPath()}`));
  return statuses.some((status) => status.state === 'failed') ? 1 : 0;
}

/** `brain mcp [list|add|login|logout|remove]` */
export async function runMcpCommand(args: string[], term: McpCommandTerminal, options: McpCommandOptions = {}): Promise<number> {
  const [action = 'list', ...rest] = args;
  const context: Context = {
    term,
    config: loadConfig(),
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    openPage: options.openPage ?? openInBrowser,
    policy: options.policy,
  };

  switch (action) {
    case 'add':
      return addServer(rest, context);
    case 'login':
      return loginServer(rest[0], context);
    case 'logout': {
      const name = rest[0];
      if (!name) throw new ConfigError('Usage: brain mcp logout <name>.');
      term.log(signOut(name) ? `Forgot the sign-in for "${name}".` : `There is no stored sign-in for "${name}".`);
      return 0;
    }
    case 'remove':
    case 'rm':
      return removeServer(rest[0], context);
    case 'list':
    case 'ls':
      return listServers(context);
    case 'help':
    case '--help':
    case '-h':
      term.log(MCP_USAGE);
      return 0;
    default:
      throw new ConfigError(`Unknown action "${action}".\n\n${MCP_USAGE}`);
  }
}
