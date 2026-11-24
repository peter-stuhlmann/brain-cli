import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Approver } from './approval.js';
import { ConfigError, type McpServer } from './config.js';
import { describeTarget, isProjectTrusted, readProjectServers, trustProject, type ConfiguredServer, type McpHub } from './mcp.js';
import { pluginServers, type Plugin } from './plugins.js';
import { serverRefusal, type Policy } from './policy.js';
import { askToAgree } from './startup-settings.js';
import { truncate } from './text.js';
import { pc, theme, type Terminal } from './ui.js';
import { isRecord } from './values.js';
import { messageOf } from './error-text.js';

/** The MCP servers of a session: which are started, and an MCP tool that answers the questions for approval. */

/** Servers by name, with where each came from. */
export type Servers = Record<string, ConfiguredServer>;

/** The servers in a JSON text of --mcp-config: `{ "mcpServers": { … } }`, or the servers themselves. */
function serversIn(text: string): Record<string, McpServer> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`--mcp-config is not valid JSON: ${messageOf(err)}`);
  }
  const servers = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
  if (!isRecord(servers)) throw new ConfigError('--mcp-config must be a JSON object of servers by name.');
  // What each server holds is checked when it is started; a server that is not an object fails there with a message of its own.
  return Object.fromEntries(Object.entries(servers).filter((entry): entry is [string, McpServer] => isRecord(entry[1])));
}

/** MCP servers given with --mcp-config: files (relative to `cwd`) or JSON texts. */
export function readMcpConfigs(values: string[], cwd: string): Record<string, McpServer> {
  const servers: Record<string, McpServer> = {};
  for (const value of values) {
    let text = value.trim();
    if (!text.startsWith('{')) {
      try {
        text = readFileSync(resolve(cwd, text), 'utf8');
      } catch (err) {
        throw new ConfigError(`--mcp-config: ${messageOf(err)}`);
      }
    }
    Object.assign(servers, serversIn(text));
  }
  return servers;
}

/** What `serversToStart` looks at. */
export interface ServerChoice {
  /** The user's own servers, from the config. */
  user: Record<string, McpServer> | undefined;
  plugins: Plugin[];
  policy: Policy | undefined;
  cwd: string;
  term: Terminal;
  /** Whether the project's `.mcp.json` counts at all (not in safe mode). */
  project: boolean;
  columns: number;
}

/**
 * The MCP servers to start: the user's own, those of the plugins, those of the project's
 * `.mcp.json` if the user agreed to that file (project servers run programs the project
 * chose), and those an administrator set up. What the administrator does not allow is left out.
 */
export async function serversToStart({ user, plugins, policy, cwd, term, project, columns }: ServerChoice): Promise<Servers> {
  const servers: Servers = {};
  const fromProject = project ? readProjectServers(cwd) : undefined;
  if (fromProject) {
    let trusted = isProjectTrusted(cwd, fromProject.hash);
    if (!trusted && term.interactive) {
      const room = Math.max(20, columns - 6);
      const explain = [
        `This folder has a ${pc.bold('.mcp.json')} that wants to start MCP servers:`,
        ...Object.entries(fromProject.servers).map(([name, server]) => `  ${theme.tool(name)}  ${pc.dim(truncate(describeTarget(server), room - name.length))}`),
      ];
      trusted = await askToAgree(term, explain, 'Start them? Only agree if you trust this project.', 'Yes, and remember it for this file');
      if (trusted) trustProject(cwd, fromProject.hash);
    } else if (!trusted) {
      term.log(pc.yellow('Skipping the MCP servers of .mcp.json: start brain interactively once to allow them.'));
    }
    if (trusted) for (const [name, server] of Object.entries(fromProject.servers)) servers[name] = { ...server, source: 'project' };
  }
  for (const plugin of plugins) for (const [name, server] of Object.entries(pluginServers(plugin, cwd))) servers[name] = { ...server, source: 'plugin' };
  for (const [name, server] of Object.entries(user ?? {})) servers[name] = { ...server, source: 'user' };

  for (const name of Object.keys(servers)) {
    const why = serverRefusal(policy, name, false);
    if (!why) continue;
    term.log(pc.yellow(`MCP server "${name}" is not started: ${why}.`));
    delete servers[name];
  }
  for (const [name, server] of Object.entries(policy?.mcpServers ?? {})) servers[name] = { ...server, source: 'managed' };
  return servers;
}

/** The answer of an approval tool: `{"behavior":"allow"}` or `{"behavior":"deny","message":"…"}`, anywhere in its text. */
function readVerdict(text: string): { behavior: 'allow' } | { behavior: 'deny'; message: string } {
  const found = /\{[\s\S]*\}/.exec(text);
  let answer: unknown;
  try {
    answer = found ? JSON.parse(found[0]) : undefined;
  } catch {
    answer = undefined;
  }
  if (isRecord(answer) && answer.behavior === 'allow') return { behavior: 'allow' };
  return { behavior: 'deny', message: isRecord(answer) && typeof answer.message === 'string' ? answer.message : 'the approval tool said no' };
}

/**
 * Lets the MCP tool `wanted` (mcp__<server>__<tool>) answer the questions for approval instead of
 * the user (`--permission-prompt-tool`).
 */
export function usePermissionPromptTool(approver: Approver, hub: McpHub, wanted: string): void {
  const owner = hub.statuses.find((status) => status.tools.some((item) => item.name === wanted));
  const target = owner?.tools.find((item) => item.name === wanted);
  if (!owner || !target) throw new ConfigError(`--permission-prompt-tool: there is no MCP tool "${wanted}". Give it as mcp__<server>__<tool>.`);
  approver.promptTool = async (request, scope) =>
    readVerdict(await hub.callTool(owner.name, target.tool, { tool_name: scope?.tool ?? request.kind, input: scope?.input ?? {}, subject: request.subject ?? '' }));
}
