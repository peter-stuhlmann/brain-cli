import { probeModel, type ProbeResult } from './capabilities.js';
import { currentKeychain, dropFromKeychain, keepInKeychain, KEYCHAIN_PREFIX, useKeychain, type Keychain } from './keychain.js';
import { ConfigError, configPath, loadConfig, PROVIDERS, saveConfig, type Config, type Profile, type ProviderId } from './config.js';
import type { Role, TierSettings } from './model-tiers.js';
import { pc, type Choice, type Terminal } from './ui.js';

/** `brain config`: lists the profiles of the config file, and makes new ones with a few questions. */

const PROVIDER_HELP: Record<ProviderId, string> = {
  'openai-compatible': 'Ollama, LM Studio, vLLM, OpenRouter, Groq, Mistral, DeepSeek, LiteLLM, any /v1/chat/completions API',
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude) and proxies speaking the Messages API',
  google: 'Google Gemini API',
  azure: 'Azure OpenAI',
  bedrock: 'Amazon Bedrock, with your AWS sign-in or a Bedrock API key',
};

/** The variable each provider reads by default, offered as the suggestion in the wizard. */
const DEFAULT_KEY_VARIABLE: Record<ProviderId, string> = {
  'openai-compatible': '',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  azure: 'AZURE_API_KEY',
  bedrock: 'AWS_BEARER_TOKEN_BEDROCK',
};

/** The parts of the terminal that `brain config` uses. */
export type ConfigureTerminal = Pick<Terminal, 'interactive' | 'open' | 'log' | 'question' | 'select' | 'cancelQuestion' | 'onInterrupt'>;

export interface ConfigureOptions {
  /** The environment, for the AWS region to suggest and to check that a key variable is set. */
  env?: NodeJS.ProcessEnv;
  /** Prints the answer of `brain config path`: to standard output by default, so scripts can use it. */
  print?: (line: string) => void;
  /** Finds out what a model can do; `probeModel` by default. */
  probe?: (profile: Profile, signal: AbortSignal) => Promise<ProbeResult>;
  /** The keychain keys are kept in; the system's by default, null for none. */
  keychain?: Keychain | null;
}

/** Shows a key without giving it away: a reference to a variable or to the keychain as it is, a key by its first and last characters. */
function maskKey(key: string | undefined): string {
  if (!key) return '-';
  if (key.startsWith('env:') || key.startsWith(KEYCHAIN_PREFIX)) return key;
  return key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-2)}` : '****';
}

function listProfiles(term: ConfigureTerminal): void {
  const config = loadConfig();
  const entries = Object.entries(config.profiles);
  if (!entries.length) {
    term.log('No profiles yet. Run `brain config` to create one.');
    return;
  }
  for (const [name, profile] of entries) {
    term.log(`${name === config.default ? '*' : ' '} ${pc.bold(name)}`);
    term.log(`    provider: ${profile.provider}`);
    term.log(`    model:    ${profile.model}`);
    if (profile.baseURL) term.log(`    baseURL:  ${profile.baseURL}`);
    if (profile.resourceName) term.log(`    resource: ${profile.resourceName}`);
    if (profile.region) term.log(`    region:   ${profile.region}`);
    if (profile.awsProfile) term.log(`    aws:      profile ${profile.awsProfile}`);
    term.log(`    apiKey:   ${maskKey(profile.apiKey)}`);
    if (profile.tools === false) term.log('    tools:    off');
  }
  term.log(`\n  web search: ${describeSearch(config.search)}${pc.dim(' (change it with: brain config search)')}`);
  term.log(pc.dim(`\n* = default   file: ${configPath()}`));
}

/** The questions of the wizard. Each one that is cancelled (Ctrl+C, Esc) ends it with "Cancelled.". */
class Questions {
  constructor(private term: ConfigureTerminal) {}

  /** Asks for a line of text; an empty answer takes `fallback`, which is shown in brackets. */
  async text(label: string, fallback = ''): Promise<string> {
    const answer = await this.term.question(`${label}${fallback ? pc.dim(` [${fallback}]`) : ''}: `);
    if (answer === null) throw new ConfigError('Cancelled.');
    return answer.trim() || fallback;
  }

  /** Asks until the answer is not empty. */
  async required(label: string, fallback = ''): Promise<string> {
    let answer = '';
    while (!answer) answer = await this.text(label, fallback);
    return answer;
  }

  /** Asks for text that may be left empty: then undefined. */
  async optional(label: string): Promise<string | undefined> {
    return (await this.text(label)) || undefined;
  }

  async choose<T>(title: string, choices: Choice<T>[], initial = 0): Promise<T> {
    const picked = await this.term.select(title, choices, initial);
    if (picked === null) throw new ConfigError('Cancelled.');
    return picked;
  }

  yesNo(title: string, yesFirst: boolean): Promise<boolean> {
    return this.choose(title, [{ label: 'Yes', value: true }, { label: 'No', value: false }], yesFirst ? 0 : 1);
  }
}

/** Where the provider is reached: a base URL, an Azure resource, or an AWS region. */
async function askEndpoint(ask: Questions, provider: ProviderId, env: NodeJS.ProcessEnv): Promise<Partial<Profile>> {
  if (provider === 'openai-compatible') return { baseURL: await ask.text('Base URL', 'http://localhost:11434/v1') };
  if (provider === 'azure') {
    const resourceName = await ask.optional('Azure resource name (empty to enter a base URL instead)');
    if (resourceName) return { resourceName };
    const baseURL = await ask.optional('Base URL');
    if (!baseURL) throw new ConfigError('Azure needs a resource name or a base URL.');
    return { baseURL };
  }
  if (provider === 'bedrock') return { region: await ask.text('AWS region', env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1') };
  return { baseURL: await ask.optional('Base URL (empty = official endpoint)') };
}

/** How a key question is put: what the key is, the variable to suggest, and what "no key" means here. */
interface KeyQuestion {
  title: string;
  /** "the key", "a Bedrock API key". */
  what: string;
  envLabel: string;
  variable: string;
  none: Choice<'none'>;
  /** "No key" is the answer suggested. */
  noneFirst: boolean;
}

/** Where a key is kept. A key for the keychain comes back as `secret`: it is filed there once its name is known. */
type KeyAnswer = { apiKey?: string; secret?: string; none?: true };

/** Asks where a key is kept: in a variable, in the keychain of the system, in the file, or nowhere. */
async function askKeySource(ask: Questions, term: ConfigureTerminal, env: NodeJS.ProcessEnv, keychain: Keychain | undefined, question: KeyQuestion): Promise<KeyAnswer> {
  const choices: Array<Choice<'env' | 'keychain' | 'paste' | 'none'>> = [
    { label: question.envLabel, hint: 'the config stores only the variable name', value: 'env' },
    ...(keychain ? [{ label: `Enter ${question.what}, kept in the keychain`, hint: `safe in ${keychain.label}, not in the config file`, value: 'keychain' as const }] : []),
    { label: `Enter ${question.what}`, hint: 'stored in the config file', value: 'paste' },
    question.none,
  ];
  const source = await ask.choose(question.title, choices, question.noneFirst ? choices.length - 1 : 0);
  if (source === 'keychain') {
    const secret = await ask.required('API key');
    return { apiKey: secret, secret };
  }
  if (source === 'paste') return { apiKey: await ask.required('API key') };
  if (source === 'none') return { none: true };
  let variable = '';
  while (!variable) variable = (await ask.text('Variable name', question.variable)).replace(/^(env:|\$)/, '');
  if (!env[variable]) term.log(pc.yellow(`Note: ${variable} is not set in this terminal right now.`));
  return { apiKey: `env:${variable}` };
}

/** How the provider is signed in to: a key (see `askKeySource`), AWS credentials, or nothing. */
async function askKey(ask: Questions, provider: ProviderId, term: ConfigureTerminal, env: NodeJS.ProcessEnv, keychain: Keychain | undefined): Promise<Partial<Profile> & { secret?: string }> {
  const bedrock = provider === 'bedrock';
  const { none, ...key } = await askKeySource(ask, term, env, keychain, {
    title: bedrock ? 'Sign-in' : 'API key',
    what: bedrock ? 'a Bedrock API key' : 'the key',
    envLabel: bedrock ? 'Bedrock API key in an environment variable' : 'Environment variable',
    variable: DEFAULT_KEY_VARIABLE[provider],
    none: bedrock ? { label: 'AWS credentials', hint: 'environment variables, a profile in ~/.aws, or "aws sso login"', value: 'none' } : { label: 'No key', hint: 'for example a local server', value: 'none' },
    noneFirst: provider === 'openai-compatible' || bedrock,
  });
  if (none && bedrock) return { awsProfile: await ask.optional('AWS profile name (empty = the default one)') };
  return key;
}

type SearchConfig = NonNullable<Config['search']>;
type SearchProvider = NonNullable<SearchConfig['provider']>;

const SEARCH_CHOICES: Array<Choice<SearchProvider>> = [
  { label: 'Tavily', hint: 'a free key from app.tavily.com, or no key at all (with a lower limit)', value: 'tavily' },
  { label: 'Brave Search', hint: 'a key from api-dashboard.search.brave.com', value: 'brave' },
  { label: 'SearXNG', hint: 'an instance of your own', value: 'searxng' },
  { label: 'DuckDuckGo', hint: 'no key; turns away automated searches, from some networks every time', value: 'duckduckgo' },
];

/** The name the key of the search service has in the keychain. */
const SEARCH_KEY_ACCOUNT = 'search.apiKey';

/** The search service in a few words, as `brain config list` and the wizard show it. */
function describeSearch(search: SearchConfig | undefined): string {
  if (!search?.provider || search.provider === 'duckduckgo') return 'DuckDuckGo';
  if (search.provider === 'searxng') return `SearXNG at ${search.url ?? '-'}`;
  const name = search.provider === 'brave' ? 'Brave Search' : 'Tavily';
  return search.apiKey ? `${name}, key ${maskKey(search.apiKey)}` : `${name} without a key`;
}

/** `brain config search`: chooses the service `web_search` asks, with its key or address. */
async function setUpSearch(term: ConfigureTerminal, env: NodeJS.ProcessEnv, keychain: Keychain | undefined): Promise<void> {
  if (!term.interactive) throw new ConfigError(`\`brain config search\` needs a terminal. You can also edit ${configPath()} directly.`);
  term.open();
  term.onInterrupt = () => term.cancelQuestion();
  const ask = new Questions(term);
  const config = loadConfig();
  term.log(`${pc.bold('Web search')}${pc.dim(` · now: ${describeSearch(config.search)}`)}\n`);
  const current = SEARCH_CHOICES.findIndex((choice) => choice.value === (config.search?.provider ?? 'tavily'));
  const provider = await ask.choose('Search service', SEARCH_CHOICES, Math.max(current, 0));
  let search: SearchConfig | undefined;
  let inKeychain = false;
  if (provider === 'searxng') search = { provider, url: await ask.required('Address of the instance', config.search?.url ?? '') };
  else if (provider !== 'duckduckgo') {
    const tavily = provider === 'tavily';
    const key = await askKeySource(ask, term, env, keychain, {
      title: 'API key',
      what: 'the key',
      envLabel: 'Environment variable',
      variable: tavily ? 'TAVILY_API_KEY' : 'BRAVE_API_KEY',
      none: tavily ? { label: 'No key', hint: 'free, without signing up, with a lower limit', value: 'none' } : { label: 'Not yet', hint: 'searches fail until a key is set', value: 'none' },
      noneFirst: false,
    });
    inKeychain = key.secret !== undefined;
    const apiKey = key.secret ? keepInKeychain(SEARCH_KEY_ACCOUNT, key.secret) : key.apiKey;
    search = { provider, ...(apiKey ? { apiKey } : {}) };
  }
  // The key the wizard kept in the keychain before goes, unless the new one took its place there.
  // One the config names by hand (a profile's, say) stays.
  if (config.search?.apiKey === `${KEYCHAIN_PREFIX}${SEARCH_KEY_ACCOUNT}` && !inKeychain) dropFromKeychain(SEARCH_KEY_ACCOUNT);
  config.search = search;
  saveConfig(config);
  term.log(pc.green(`\nWeb search: ${describeSearch(search)}. Saved to ${configPath()}`));
  term.log(pc.dim('It takes effect in the next session.'));
}

const MODEL_LABEL: Partial<Record<ProviderId, string>> = { azure: 'Deployment name', bedrock: 'Model or inference profile ID' };

/** A check of what a model can do, started in the background: what it found, or why it could not look. */
type Checking = Promise<ProbeResult | string>;

/** Starts the check; Ctrl+C stops it along with the question on screen. */
function startCheck(term: ConfigureTerminal, profile: Profile, options: Required<Pick<ConfigureOptions, 'probe'>>): Checking {
  const stop = new AbortController();
  term.onInterrupt = () => {
    stop.abort();
    term.cancelQuestion();
  };
  return options.probe(profile, stop.signal).catch((err: unknown) => (err instanceof Error ? err.message.split('\n')[0]! : String(err)));
}

const answerOf = (value: boolean | undefined) => (value === undefined ? pc.yellow('not found out') : value ? 'yes' : 'no');
const shownSetting = (value: NonNullable<TierSettings[Role]>) => (typeof value === 'string' ? value : JSON.stringify(value));

/**
 * The model for images or for speech: the model itself when it can, the one the settings name, or
 * one the endpoint offers, if the user wants it. Otherwise it says how to set one.
 */
async function offerModel(term: ConfigureTerminal, ask: Questions, models: TierSettings, role: 'image' | 'voice', itself: boolean | undefined, found: string[], profile: string): Promise<void> {
  const label = role === 'image' ? 'Creating images' : 'Speech input   ';
  if (itself) return term.log(`  ${label}  yes, the model does it itself`);
  const set = models[role];
  if (set) return term.log(`  ${label}  with ${shownSetting(set)}`);
  const [first] = found;
  if (first && (await ask.yesNo(`The endpoint offers ${first} for ${role === 'image' ? 'creating images' : 'speech input'}. Use it?`, true))) {
    models[role] = `@${profile} ${first}`;
    return term.log(`  ${label}  with ${first}`);
  }
  const example = role === 'image' ? 'an image model such as gpt-image-1' : 'a speech-to-text model such as whisper-1';
  term.log(`  ${label}  ${pc.yellow('no model for it')}${pc.dim(` · set one with /config models.${role} <model> (${example}; "@profile model" for one of another profile)`)}`);
}

/** Says what the check found, keeps it in the profile, and offers models of the endpoint for images and speech. */
async function takeCheck(term: ConfigureTerminal, ask: Questions, config: Config, name: string, found: ProbeResult | string): Promise<void> {
  const profile = config.profiles[name]!;
  if (typeof found === 'string') {
    term.log(pc.yellow(`\nWhat ${profile.model} can do could not be found out: ${found}`));
    term.log(pc.dim(`Check again later with: brain config check ${name}`));
    return;
  }
  const can = found.capabilities;
  profile.capabilities = { ...profile.capabilities, [profile.model]: can };
  // A model that cannot call tools is used as a plain chat; one that was not found out keeps them.
  if (can.tools === false) profile.tools = false;
  else delete profile.tools;
  term.log(pc.bold(`\nWhat ${profile.model} can do`));
  term.log(`  Tool calls       ${answerOf(can.tools)}${can.tools === false ? pc.dim(' · a plain chat, without file and shell tools') : ''}`);
  const images = can.images === true ? ' · images can be pasted (Ctrl+V) and read' : can.images === false ? ' · a pasted image is refused, with a note' : '';
  term.log(`  Reading images   ${answerOf(can.images)}${pc.dim(images)}`);
  const models: TierSettings = { ...config.models };
  await offerModel(term, ask, models, 'image', can.imageOutput, found.imageModels, name);
  await offerModel(term, ask, models, 'voice', can.audio, found.voiceModels, name);
  if (Object.keys(models).length) config.models = models;
}

/** Puts the profile together, question by question, and saves it. What the model can do is checked meanwhile. */
async function addProfile(term: ConfigureTerminal, env: NodeJS.ProcessEnv, options: Required<Pick<ConfigureOptions, 'probe'>> & { keychain: Keychain | undefined }): Promise<void> {
  if (!term.interactive) throw new ConfigError(`\`brain config\` needs a terminal. You can also edit ${configPath()} directly.`);
  term.open();
  term.onInterrupt = () => term.cancelQuestion();
  const ask = new Questions(term);

  const config = loadConfig();
  term.log(pc.bold('New profile\n'));
  const provider = await ask.choose(
    'Provider',
    PROVIDERS.map((id) => ({ label: id, hint: PROVIDER_HELP[id], value: id })),
  );
  const endpoint = await askEndpoint(ask, provider, env);
  const model = await ask.required(MODEL_LABEL[provider] ?? 'Model');
  const { secret, ...key } = await askKey(ask, provider, term, env, options.keychain);
  const profile: Profile = { provider, model, ...endpoint, ...key };
  // What the model can do is found out while the last questions are asked.
  const checking = startCheck(term, profile, options);

  const suggested = provider === 'openai-compatible' ? 'local' : provider;
  const name = await ask.required('Profile name', config.profiles[suggested] ? '' : suggested);
  if (config.profiles[name] && !(await ask.yesNo(`Profile "${name}" exists. Overwrite?`, false))) throw new ConfigError('Cancelled.');

  // The check has the key already; the config gets only where it is kept.
  config.profiles[name] = secret ? { ...profile, apiKey: keepInKeychain(name, secret) } : profile;
  const first = Object.keys(config.profiles).length === 1;
  if (first || (await ask.yesNo('Use as default profile?', !config.default || config.default === name))) config.default = name;
  term.log(pc.dim(`\nChecking what ${model} can do…`));
  await takeCheck(term, ask, config, name, await checking);
  saveConfig(config);
  term.log(pc.green(`\nSaved "${name}" to ${configPath()}`));
  term.log(`Start with: ${pc.bold(config.default === name ? 'brain' : `brain --profile ${name}`)}`);
}

/** `brain config check [name]`: finds out again what the model of a profile (the default one) can do. */
async function checkProfile(name: string | undefined, term: ConfigureTerminal, options: Required<Pick<ConfigureOptions, 'probe'>>): Promise<void> {
  const config = loadConfig();
  const chosen = name ?? config.default;
  const profile = chosen ? config.profiles[chosen] : undefined;
  if (!chosen || !profile) throw new ConfigError(`Usage: brain config check [profile]. Unknown profile "${chosen ?? ''}".`);
  if (!term.interactive) throw new ConfigError('`brain config check` needs a terminal.');
  term.open();
  term.log(pc.dim(`Checking what ${profile.model} can do…`));
  await takeCheck(term, new Questions(term), config, chosen, await startCheck(term, profile, options));
  saveConfig(config);
}

/**
 * `brain config keychain`: moves the keys written into the config file into the keychain of the
 * system, each under the name of its profile; the file keeps only where they are.
 */
function moveKeysToKeychain(term: ConfigureTerminal, keychain: Keychain | undefined): void {
  if (!keychain) throw new ConfigError('This system has no keychain brain can use. On Linux, install libsecret-tools (secret-tool) and use a desktop with a keyring.');
  const config = loadConfig();
  const written = (key: string | undefined): key is string => !!key && !key.startsWith('env:') && !key.startsWith(KEYCHAIN_PREFIX);
  const plain = Object.entries(config.profiles).filter(([, profile]) => written(profile.apiKey));
  const search = config.search;
  const searchKey = search?.apiKey;
  if (!plain.length && !written(searchKey)) return term.log('No key is written into the config file; nothing to move.');
  for (const [name, profile] of plain) {
    profile.apiKey = keepInKeychain(name, profile.apiKey!);
    term.log(`Moved the key of "${name}" into ${keychain.label}.`);
  }
  if (search && written(searchKey)) {
    search.apiKey = keepInKeychain(SEARCH_KEY_ACCOUNT, searchKey);
    term.log(`Moved the key of the web search into ${keychain.label}.`);
  }
  saveConfig(config);
  term.log(pc.dim(`The config file keeps only where they are: ${configPath()}`));
}

/** `brain config default <name>` and `brain config remove <name>`. */
function changeProfile(action: 'default' | 'remove', name: string | undefined, term: ConfigureTerminal): void {
  const config = loadConfig();
  if (!name || !config.profiles[name]) throw new ConfigError(`Usage: brain config ${action} <profile>. Unknown profile "${name ?? ''}".`);
  if (action === 'default') config.default = name;
  else {
    // A key the profile kept in the keychain goes with it.
    const key = config.profiles[name].apiKey;
    if (key?.startsWith(KEYCHAIN_PREFIX)) dropFromKeychain(key.slice(KEYCHAIN_PREFIX.length));
    delete config.profiles[name];
    if (config.default === name) config.default = Object.keys(config.profiles)[0];
  }
  saveConfig(config);
  term.log(action === 'default' ? `Default profile is now "${name}".` : `Removed "${name}".`);
}

/** `brain config [add|list|path|check [name]|keychain|search|default <name>|remove <name>]` */
export async function runConfigCommand(args: string[], term: ConfigureTerminal, options: ConfigureOptions = {}): Promise<void> {
  const { env = process.env, print = (line) => void process.stdout.write(`${line}\n`) } = options;
  const probe = options.probe ?? ((profile, signal) => probeModel(profile, { signal, env }));
  if (options.keychain !== undefined) useKeychain(options.keychain);
  const keychain = currentKeychain();
  const [action = 'add', name] = args;
  switch (action) {
    case 'add':
      return addProfile(term, env, { probe, keychain });
    case 'check':
      return checkProfile(name, term, { probe });
    case 'keychain':
      return moveKeysToKeychain(term, keychain);
    case 'search':
      return setUpSearch(term, env, keychain);
    case 'list':
      return listProfiles(term);
    case 'path':
      return print(configPath());
    case 'default':
    case 'remove':
      return changeProfile(action, name, term);
    default:
      throw new ConfigError(`Unknown config action "${action}". Use: add, list, path, check [name], keychain, search, default <name>, remove <name>.`);
  }
}
