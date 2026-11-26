import { readdirSync, readFileSync } from 'node:fs';
import type { ClaudeFolders } from './claude-files.js';
import { basename, join } from 'node:path';
import { toolNames } from './compat.js';
import { asEffort, configDir, type Effort, type ResolvedProfile } from './config.js';
import { parseFrontmatter, type Fields } from './frontmatter.js';
import { isRecord, isScalar } from './values.js';
import { normalizeHooks, type HookConfig } from './hooks.js';
import { fillUserConfig, pluginAgentFiles } from './plugins.js';

/** Reading the head of a Markdown file lives in frontmatter.ts; it is offered here as well, where it used to be. */
export { parseFrontmatter, type Frontmatter } from './frontmatter.js';

/**
 * Sub-agents the user defines: Markdown files in `~/.brain/agents/` (for every
 * project) and `.brain/agents/` (for one project). The head of the file says what
 * the sub-agent is for and what it may use, the text below it is its instructions:
 *
 *     ---
 *     name: reviewer
 *     description: Reviews a change for bugs. Use it after editing code.
 *     tools: read_file, grep, glob
 *     ---
 *     You review code. Report bugs with file and line …
 */

export const BUILT_IN_AGENTS = [
  { name: 'explore', description: 'can only read and search (the default)' },
  { name: 'plan', description: 'reads and searches to work out a plan for a change, without changing anything' },
  { name: 'general', description: 'can also change files and run commands' },
] as const;

/** The built-in kinds that change nothing. */
export const READ_ONLY_AGENTS: readonly string[] = ['explore', 'plan'];

/** The built-in kind a name stands for; the names Claude Code uses are understood. Other names are returned as they are. */
export function agentKind(name: string | undefined): string {
  if (!name) return 'explore';
  if (/^general(-purpose)?$/i.test(name)) return 'general';
  if (/^(explore|plan)$/i.test(name)) return name.toLowerCase();
  return name;
}

export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

const isPermissionMode = (value: unknown): value is PermissionMode => (PERMISSION_MODES as readonly unknown[]).includes(value);

/** Reads a permission mode as Claude Code writes it; "manual" is another word for the default. */
export function asPermissionMode(value: unknown): PermissionMode | undefined {
  if (value === 'manual') return 'default';
  return isPermissionMode(value) ? value : undefined;
}

export interface AgentDefinition {
  name: string;
  /** Tells the model when to use this sub-agent. */
  description: string;
  /** The tools it may use. Without the field it gets every tool a sub-agent can have. */
  tools?: string[];
  /** Tools it must not use, taken away from the ones above. */
  disallowedTools?: string[];
  /** Another model at the same provider. */
  model?: string;
  /** Another profile of the user's config, for a different provider or endpoint. */
  profile?: string;
  /** The profile behind `profile`, resolved when the definitions are loaded. */
  target?: ResolvedProfile;
  /** How many steps it may take. */
  maxTurns?: number;
  /** It always works in the background: the assistant that started it goes on and gets the report later. */
  background?: boolean;
  /** "worktree": it works in a copy of the repository of its own (a Git worktree), not in the project folder. */
  isolation?: 'worktree';
  /** How much it asks: "acceptEdits" changes files without asking, "plan" changes nothing, "dontAsk" refuses what would need a question, "bypassPermissions" asks nothing. */
  permissionMode?: PermissionMode;
  /** Skills whose instructions it is given from the start. */
  skills?: string[];
  /** MCP servers for it alone: names of servers that are configured, or definitions of new ones by name. */
  mcpServers?: Array<string | Record<string, unknown>>;
  /** Hooks that hold while it works. A "Stop" hook here runs when the sub-agent wants to stop. */
  hooks?: HookConfig;
  /** It keeps notes across sessions: for every project ("user"), for this one ("project"), or for this one and not shared ("local"). */
  memory?: 'user' | 'project' | 'local';
  /** The colour of its name on screen. */
  color?: string;
  /** How hard its model is asked to think. */
  effort?: Effort;
  /** When the whole session runs as this agent: the first message, sent without the user typing it. */
  initialPrompt?: string;
  /** It is not given the instruction files of the user and the project. */
  omitInstructions?: boolean;
  /** Its instructions: the text of the file below the head. */
  prompt: string;
  source: 'user' | 'project' | 'plugin' | 'flag';
  file: string;
}

const asList = (value: string | string[] | undefined): string[] | undefined => {
  if (value === undefined) return undefined;
  const items = (Array.isArray(value) ? value : value.split(',')).map((item) => item.trim()).filter(Boolean);
  return items.length ? items : undefined;
};

const asText = (value: string | string[] | undefined) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** Reads one definition. Returns the reason as text when the file cannot be used. */
export function parseAgentFile(text: string, file: string): Omit<AgentDefinition, 'source' | 'file' | 'target'> | string {
  const parsed = parseFrontmatter(text);
  if (!parsed) return 'it has no head between two lines of "---"';
  const { fields, raw, body } = parsed;
  const name = asText(fields.name) ?? basename(file).replace(/\.md$/i, '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return `the name "${name}" may only contain letters, digits, "-" and "_"`;
  if (BUILT_IN_AGENTS.some((agent) => agent.name === name)) return `the name "${name}" is taken by a built-in sub-agent`;
  const description = asText(fields.description);
  if (!description) return 'it has no "description", which tells the model when to use it';
  if (!body) return 'it has no instructions below the head';
  return { name, description, ...agentFields(fields, raw), prompt: body };
}

const MEMORY_SCOPES = ['user', 'project', 'local'] as const;
const isMemoryScope = (value: unknown): value is NonNullable<AgentDefinition['memory']> => (MEMORY_SCOPES as readonly unknown[]).includes(value);

/** The fields of a definition besides its name, description and instructions; the same for a file and for the command line. */
function agentFields(fields: Fields, raw: Record<string, unknown>): Partial<AgentDefinition> {
  const turns = Number(asText(fields.maxTurns));
  const model = asText(fields.model);
  const hooks = normalizeHooks(raw.hooks);
  // What a sub-agent calls stopping is, seen from the session, the stop of a sub-agent.
  if (hooks.Stop) {
    hooks.SubagentStop = [...(hooks.SubagentStop ?? []), ...hooks.Stop];
    delete hooks.Stop;
  }
  const servers = Array.isArray(raw.mcpServers)
    ? raw.mcpServers.filter((entry): entry is string | Record<string, unknown> => typeof entry === 'string' || Boolean(entry && typeof entry === 'object'))
    : isRecord(raw.mcpServers)
      ? Object.entries(raw.mcpServers).map(([name, value]) => ({ [name]: value }))
      : undefined;
  const memory = asText(fields.memory);
  return {
    // Tool names may be written the way Claude Code writes them ("Read", "Bash").
    tools: toolNames(asList(fields.tools)),
    disallowedTools: toolNames(asList(fields.disallowedTools)),
    // "inherit" is the model of the session; a size, or Claude Code's names for one, is kept (see model-tiers.ts).
    model: model && !/^inherit$/i.test(model) ? model : undefined,
    profile: asText(fields.profile),
    maxTurns: Number.isInteger(turns) && turns > 0 ? turns : undefined,
    background: asText(fields.background) === 'true' || undefined,
    isolation: asText(fields.isolation) === 'worktree' ? 'worktree' : undefined,
    permissionMode: asPermissionMode(asText(fields.permissionMode)),
    skills: asList(fields.skills)?.slice(0, 32),
    mcpServers: servers?.length ? servers : undefined,
    hooks: Object.keys(hooks).length ? hooks : undefined,
    memory: isMemoryScope(memory) ? memory : undefined,
    color: asText(fields.color),
    effort: asEffort(asText(fields.effort)),
    initialPrompt: asText(fields.initialPrompt),
    omitInstructions: asText(fields.omitClaudeMd) === 'true' || asText(fields.omitInstructions) === 'true' || undefined,
  };
}

/**
 * Reads definitions given as JSON on the command line (`--agents`): an object with one entry per
 * sub-agent, `{ "reviewer": { "description": "…", "prompt": "…", "tools": ["Read"] } }`.
 */
export function parseAgentsFlag(json: string): { agents: AgentDefinition[]; problems: string[] } {
  const agents: AgentDefinition[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    return { agents, problems: [`--agents is not valid JSON: ${(err as Error).message}`] };
  }
  if (!isRecord(parsed)) return { agents, problems: ['--agents must be a JSON object with one entry per sub-agent.'] };
  const problems: string[] = [];
  for (const [name, value] of Object.entries(parsed)) {
    const raw = isRecord(value) ? value : {};
    const fields: Fields = {};
    for (const [key, field] of Object.entries(raw)) {
      if (isScalar(field)) fields[key] = String(field);
      else if (Array.isArray(field) && field.every((item): item is string => typeof item === 'string')) fields[key] = field;
    }
    const description = asText(fields.description);
    const prompt = asText(fields.prompt);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || BUILT_IN_AGENTS.some((agent) => agent.name === name)) problems.push(`--agents: the name "${name}" cannot be used.`);
    else if (!description || !prompt) problems.push(`--agents: "${name}" needs a "description" and a "prompt".`);
    else agents.push({ name, description, ...agentFields(fields, raw), prompt, source: 'flag', file: '--agents' });
  }
  return { agents, problems };
}

export const userAgentsDir = () => join(configDir(), 'agents');
export const projectAgentsDir = (cwd: string) => join(cwd, '.brain', 'agents');

/**
 * Loads the definitions of the user, of the project and of the plugins. One of the project
 * replaces one of the user with the same name; those of a plugin are called "plugin:name".
 * `resolve` turns the name of a profile into the profile; a definition whose profile does
 * not exist is left out and reported.
 */
export function loadAgents(
  cwd: string,
  resolve?: (profile: string) => ResolvedProfile,
  plugins: Array<{ name: string; root: string }> = [],
  claude: ClaudeFolders = {},
): { agents: AgentDefinition[]; problems: string[] } {
  const found = new Map<string, AgentDefinition>();
  const problems: string[] = [];
  // Those of plugins: in `agents/`, or the files the manifest names; the plugin's answers are filled into their text.
  const fromPlugins = pluginAgentFiles(plugins).map((agent) => ({ file: agent.file, source: 'plugin' as const, prefix: `${agent.plugin}:`, plugin: plugins.find((plugin) => plugin.name === agent.plugin) }));
  const fromFolder = (dir: string, source: 'user' | 'project') => {
    try {
      return readdirSync(dir)
        .filter((name) => name.toLowerCase().endsWith('.md'))
        .sort()
        .map((name) => ({ file: join(dir, name), source, prefix: '', plugin: undefined }));
    } catch {
      return [];
    }
  };
  // Those of Claude Code's folders before brain's own, so that brain's of the same name win.
  const claudeUser = claude.user ? fromFolder(join(claude.user, 'agents'), 'user') : [];
  const claudeProject = claude.project ? fromFolder(join(claude.project, 'agents'), 'project') : [];
  for (const { file, source, prefix, plugin } of [...fromPlugins, ...claudeUser, ...fromFolder(userAgentsDir(), 'user'), ...claudeProject, ...fromFolder(projectAgentsDir(cwd), 'project')]) {
    try {
      const text = readFileSync(file, 'utf8');
      const parsed = parseAgentFile(plugin ? fillUserConfig(text, plugin) : text, file);
      if (typeof parsed === 'string') {
        problems.push(`Sub-agent file ${file} is ignored: ${parsed}.`);
        continue;
      }
      const definition: AgentDefinition = { ...parsed, name: prefix + parsed.name, source, file };
      if (definition.profile && resolve) definition.target = resolve(definition.profile);
      found.set(definition.name, definition);
    } catch (err) {
      // The file cannot be read, or its profile does not exist: the first line of the message says which.
      problems.push(`Sub-agent file ${file} is ignored: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }
  return { agents: [...found.values()].sort((a, b) => a.name.localeCompare(b.name)), problems };
}
