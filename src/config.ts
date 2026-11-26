import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Capabilities } from './capabilities.js';
import { KEYCHAIN_PREFIX, keyFromKeychain } from './keychain.js';
import type { Price } from './prices.js';
import type { Settings } from './settings.js';

export const PROVIDERS = ['openai-compatible', 'openai', 'anthropic', 'google', 'azure', 'bedrock'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export interface Profile {
  provider: ProviderId;
  model: string;
  /** Base URL of the API, e.g. http://localhost:11434/v1 */
  baseURL?: string;
  /** The key itself, "env:NAME" to read it from an environment variable, or "keychain:NAME" for one in the keychain of the system. */
  apiKey?: string;
  /** Set to false for models without tool-call support (plain chat). */
  tools?: boolean;
  /** Extra HTTP headers sent with every request. */
  headers?: Record<string, string>;
  /** Azure only. */
  resourceName?: string;
  /** Azure only. */
  apiVersion?: string;
  /** Bedrock only: the AWS region, e.g. "eu-central-1". Without it AWS_REGION is used. */
  region?: string;
  /** Bedrock only: a named profile from ~/.aws/config. Without it the usual AWS sources are tried. */
  awsProfile?: string;
  /** How many tokens the model can take in. Decides when a long conversation is shortened. Default 128000. */
  contextWindow?: number;
  /** How hard this model is asked to think by default: none, minimal, low, medium, high, xhigh or max. */
  effort?: Effort;
  /** A model to switch to when this one is overloaded or not available. */
  fallbackModel?: string;
  /** What each model of this profile can do, as `brain config` found out (see capabilities.ts). */
  capabilities?: Record<string, Capabilities>;
}

/** An MCP server: either a program to start (`command`) or an address to connect to (`url`). */
export interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** For `url`: "http" (default) or the older "sse" transport. */
  type?: 'http' | 'sse';
}

/**
 * The user's config file. Besides the profiles it holds the user's own settings (see settings.ts):
 * among them `permissions` with rules such as "edit", "web" or "shell:git status" for what may
 * happen without asking (`allow`), what is asked about every time (`ask`) and what may never
 * happen (`deny`, which wins), and `hooks`, the commands that run at fixed points of a session.
 */
export interface Config extends Settings {
  default?: string;
  profiles: Record<string, Profile>;
  /** The web search service; without it DuckDuckGo's HTML page is used. */
  search?: { provider?: 'duckduckgo' | 'brave' | 'tavily' | 'searxng'; apiKey?: string; url?: string };
  mcpServers?: Record<string, McpServer>;
  /** Run shell commands in an operating system sandbox (macOS and Linux). Where there is none, brain works without, unless `failIfUnavailable` is set. */
  sandbox?: boolean | { network?: boolean; write?: string[]; failIfUnavailable?: boolean };
  /** How many levels of sub-agents there may be: 1 means sub-agents cannot start their own. Default 3. */
  subAgentDepth?: number;
  /** What a new Git worktree starts from: "fresh" (default) is the main branch as the remote has it, "head" the current commit. */
  worktree?: { baseRef?: 'fresh' | 'head' };
  /** Prices of models by their name, in US dollars per million tokens; they win over the public list. */
  prices?: Record<string, Price>;
  /** false: the public price list is not fetched (the costs of models without a price of their own are then not known). */
  priceList?: boolean;
}

export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** How hard the model is asked to think. Not every model knows every level; the provider maps what it has. */
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

const isEffort = (name: string): name is Effort => (EFFORTS as readonly string[]).includes(name);

/** Reads an effort level as the user wrote it; undefined for "auto" (the model decides) and for anything unknown. */
export function asEffort(value: unknown): Effort | undefined {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return isEffort(name) ? name : undefined;
}

export interface ResolvedProfile extends Profile {
  /** Name of the config profile this came from, if any. */
  name?: string;
}

export interface Overrides {
  contextWindow?: number;
  profile?: string;
  provider?: string;
  model?: string;
  baseURL?: string;
  apiKey?: string;
}

/** The config is missing something or holds something wrong; the message says what to do about it. */
export class ConfigError extends Error {}

/** The folder of everything brain keeps for the user: `BRAIN_CONFIG_DIR`, or else `~/.brain`. */
export function configDir(): string {
  return process.env.BRAIN_CONFIG_DIR || join(homedir(), '.brain');
}

/** The user's config file. */
export function configPath(): string {
  return join(configDir(), 'config.json');
}

/** The user's config file; without one, a config without profiles. A file that is not a JSON object is an error. */
export function loadConfig(): Config {
  const file = configPath();
  if (!existsSync(file)) return { profiles: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot parse ${file}: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`Cannot parse ${file}: it is not a JSON object.`);
  // What the file holds is taken as it is: the keys are checked where they are used.
  const config = raw as Partial<Config>;
  return { ...config, profiles: config.profiles ?? {} }; // keep every setting, so saving does not drop any
}

export function saveConfig(config: Config, platform: NodeJS.Platform = process.platform): void {
  // The folder holds keys, sign-ins and conversations: only the user may look into it.
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const file = configPath();
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  // The config may hold API keys: keep it private where the OS supports it.
  if (platform !== 'win32') chmodSync(file, 0o600);
}

const isProvider = (name: string): name is ProviderId => (PROVIDERS as readonly string[]).includes(name);

function asProvider(value: string): ProviderId {
  if (isProvider(value)) return value;
  throw new ConfigError(`Unknown provider "${value}". Use one of: ${PROVIDERS.join(', ')}`);
}

/** Resolves "env:NAME" and "keychain:NAME" references. Returns undefined when no key is configured. */
export function resolveApiKey(value: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!value) return undefined;
  if (value.startsWith(KEYCHAIN_PREFIX)) {
    const name = value.slice(KEYCHAIN_PREFIX.length);
    const key = keyFromKeychain(name);
    if (!key) throw new ConfigError(`The key "${name}" is not in the keychain of this system (referenced as apiKey "${value}"). Enter it again with: brain config`);
    return key;
  }
  if (!value.startsWith('env:')) return value;
  const name = value.slice(4);
  const key = env[name];
  if (!key) throw new ConfigError(`Environment variable ${name} is not set (referenced as apiKey "${value}").`);
  return key;
}

/** The region that a profile in the AWS config file (`~/.aws/config`) sets, if any. */
export function awsConfigRegion(profileName: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | undefined {
  let text: string;
  try {
    text = readFileSync(env.AWS_CONFIG_FILE || join(home, '.aws', 'config'), 'utf8');
  } catch {
    return undefined;
  }
  let inProfile = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[(.+)\]$/.exec(line);
    if (section) inProfile = section[1]!.trim().replace(/^profile\s+/, '') === profileName;
    else if (inProfile) {
      const region = /^region\s*=\s*(\S+)/.exec(line);
      if (region) return region[1];
    }
  }
  return undefined;
}

/**
 * Merges the settings. Precedence: CLI flag > BRAIN_* environment variable > profile.
 */
export function resolveProfile(
  config: Config,
  overrides: Overrides = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedProfile {
  // An empty variable counts as unset.
  const fromEnv = (key: string) => env[key] || undefined;
  const name = overrides.profile ?? fromEnv('BRAIN_PROFILE') ?? config.default;
  let base: Partial<Profile> = {};
  if (name) {
    const found = config.profiles[name];
    if (!found) {
      const known = Object.keys(config.profiles);
      throw new ConfigError(
        `Profile "${name}" not found. ` +
          (known.length ? `Available: ${known.join(', ')}` : 'No profiles yet, run `brain config`.'),
      );
    }
    base = found;
  }

  const baseURL = overrides.baseURL ?? fromEnv('BRAIN_BASE_URL') ?? base.baseURL;
  const providerRaw = overrides.provider ?? fromEnv('BRAIN_PROVIDER') ?? base.provider ?? (baseURL ? 'openai-compatible' : undefined);
  const model = overrides.model ?? fromEnv('BRAIN_MODEL') ?? base.model;
  const apiKey = overrides.apiKey ?? fromEnv('BRAIN_API_KEY') ?? base.apiKey;

  if (!providerRaw && !model) {
    throw new ConfigError(
      'No model configured yet.\n' +
        '  Create a profile:   brain config\n' +
        '  Or run ad hoc:      brain --base-url http://localhost:11434/v1 --model <model>',
    );
  }
  if (!providerRaw) throw new ConfigError('No provider given. Pass --provider or --base-url.');
  const provider = asProvider(providerRaw);
  if (!model) throw new ConfigError('No model given. Pass --model <name> or set it in the profile.');
  if (provider === 'openai-compatible' && !baseURL) {
    throw new ConfigError('Provider "openai-compatible" needs a base URL (--base-url or "baseURL" in the profile).');
  }
  if (provider === 'azure' && !baseURL && !base.resourceName) {
    throw new ConfigError('Provider "azure" needs "baseURL" or "resourceName".');
  }
  // Bedrock: the region is looked for where the AWS tools look for it, and falls back to us-east-1.
  const region =
    provider === 'bedrock'
      ? (base.region ??
        fromEnv('AWS_REGION') ??
        fromEnv('AWS_DEFAULT_REGION') ??
        awsConfigRegion(base.awsProfile ?? fromEnv('AWS_PROFILE') ?? 'default', env) ??
        'us-east-1')
      : undefined;

  const contextWindow = overrides.contextWindow ?? base.contextWindow;
  if (contextWindow !== undefined && !(Number.isInteger(contextWindow) && contextWindow >= 1000)) {
    throw new ConfigError('The context window must be a whole number of tokens, at least 1000.');
  }
  return { ...base, name: name || undefined, provider, model, baseURL, apiKey, contextWindow, ...(region ? { region } : {}) };
}
