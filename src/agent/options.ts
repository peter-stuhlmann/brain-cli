import type { ModelMessage, ToolSet } from 'ai';
import type { AgentDefinition } from '../agents.js';
import type { Approver } from '../approval.js';
import type { Effort } from '../config.js';
import type { Scheduler } from '../cron.js';
import type { HookConfig } from '../hooks.js';
import type { StandingInstructions } from '../memory.js';
import type { ModelTiers } from '../model-tiers.js';
import type { AuditLog } from '../audit.js';
import type { Prices } from '../prices.js';
import type { TaskList } from '../tasks.js';
import type { ResourceSource } from '../mentions.js';
import type { Session } from '../session.js';
import type { Skill } from '../skills.js';
import type { OutputStyle } from '../styles.js';
import type { ToolContext } from '../tools/index.js';
import type { LanguageServers } from '../tools/session.js';
import type { SearchConfig } from '../tools/web.js';
import type { Terminal } from '../ui.js';

/** What a session of the agent is made with, and what it tells the world about itself. */

export interface AgentOptions {
  term: Terminal;
  approver: Approver;
  cwd: string;
  maxSteps: number;
  /** Set to false to run as a plain chat without tools. */
  tools: boolean;
  /** Extra text appended to the system prompt. */
  extraSystem?: string;
  search?: SearchConfig;
  /** Tools from outside, e.g. from MCP servers. */
  extraTools?: ToolSet;
  /** A saved conversation to continue. */
  resume?: Session;
  /** Commands of the user that run at fixed points of the session. */
  hooks?: HookConfig;
  /** Set when shell commands run inside an operating system sandbox. */
  sandbox?: ToolContext['sandbox'];
  /** Sub-agents the user defined, besides the built-in ones. */
  agents?: AgentDefinition[];
  /** How many levels of sub-agents there may be: 1 means sub-agents cannot start their own. Default 3. */
  maxTaskDepth?: number;
  /** Skills: instructions the user prepared, run as commands or loaded by the model. */
  skills?: Skill[];
  /** Skills may not run commands while they are prepared (set by an administrator). */
  noSkillCommands?: boolean;
  /** The sandbox for commands that run in another folder than `cwd`: the worktree of a sub-agent. */
  sandboxFor?: (cwd: string) => ToolContext['sandbox'];
  /** What the worktree of a sub-agent starts from; see `createWorktree`. */
  worktreeBase?: 'fresh' | 'head';
  /** Where "@server:uri" in a message is read from: the MCP servers. */
  resources?: ResourceSource;
  /** For hooks that call a tool of an MCP server. */
  callMcp?: (server: string, tool: string, input: Record<string, unknown>) => Promise<string>;
  /** The level of reasoning effort to start with. */
  effort?: Effort;
  /** Extended thinking at the start: on, off, or left to the provider. */
  thinking?: boolean;
  /** How answers are written; undefined for the default style. */
  style?: OutputStyle;
  /** The language the model answers in. */
  language?: string;
  /** What goes at the end of commit messages and pull request texts the model writes. */
  attribution?: { commit?: string; pr?: string };
  /** The standing instructions: instruction files, rules and the notes the model keeps. */
  standing?: Pick<StandingInstructions, 'prompt' | 'forFile'>;
  /** Further standing instructions, e.g. from `--append-system-prompt`; read for every request. */
  instructions?: () => string[];
  /** Further folders that count as part of the project. */
  directories?: string[];
  /** Keep the state of files before each message (default true). */
  checkpointing?: boolean;
  /** Save the conversation (default true; `--no-session-persistence` switches it off). */
  persist?: boolean;
  /** The session runs as this sub-agent (`--agent`): its instructions, tools and model. */
  mainAgent?: AgentDefinition;
  /** Summarize the conversation on its own when the context fills up (default true). */
  autoCompact?: boolean;
  /** The whole output of a tool is shown below its call, not a summary (the setting "verbose", `--verbose`). */
  verbose?: boolean;
  /** Told about everything that happens, for `--output-format stream-json`. */
  onEvent?: (event: AgentEvent) => void;
  /** A model to switch to for the rest of the session when the model is overloaded or not there. */
  fallbackModel?: string;
  /** The models for work of each size (the setting "models"); without it everything runs on the model of the session. */
  tiers?: ModelTiers;
  /** The audit record of the session (see audit.ts); without it none is kept. */
  audit?: AuditLog;
  /** The task list (task_create and the like, see tasks.ts); without it the model keeps its steps with todo_write. */
  taskList?: TaskList;
  /** The prices of the models, for what the session costs; without it the cost is not known. */
  prices?: Pick<Prices, 'of'>;
  /** Starts MCP servers for one sub-agent: names of configured servers, or definitions by name. */
  connectMcp?: (servers: Array<string | Record<string, unknown>>) => Promise<{ tools: ToolSet; close: () => Promise<void> }>;
  /** The language servers of the project, for the lsp tool and the problems after a change. */
  lsp?: LanguageServers;
  /** Prompts on a schedule (cron_create, /loop). */
  scheduler?: Scheduler;
  /** Only these tools are offered (`--tools`); names of MCP tools may be given by their beginning, e.g. "mcp__github". */
  onlyTools?: string[];
  /** These tools are never offered (`--disallowedTools`). */
  withoutTools?: string[];
  /** Replaces brain's own instructions (`--system-prompt`); instruction files and further text still follow. */
  systemPrompt?: string;
  /** Notes that go with every message of the user, e.g. what is selected in the editor. */
  extraContext?: () => string[];
  /** With more MCP tools than this, they are found with tool_search instead of offered all at once (default 40; 0: never). */
  deferToolsAbove?: number;
}

/** What `onEvent` is told: the messages of the conversation as they are completed, and parts of answers as they arrive. */
export type AgentEvent =
  | { type: 'assistant'; message: ModelMessage; parentToolUseId?: string }
  | { type: 'user'; message: ModelMessage; parentToolUseId?: string }
  | { type: 'partial'; text: string; kind: 'text' | 'reasoning' }
  | { type: 'compact'; trigger: 'manual' | 'auto' };

export type TurnResult = 'ok' | 'aborted' | 'error';

/** The kinds of notifications the user's Notification hooks are told about. */
export type NotificationType = 'permission_prompt' | 'idle_prompt' | 'agent_completed' | 'elicitation_dialog' | 'message';
