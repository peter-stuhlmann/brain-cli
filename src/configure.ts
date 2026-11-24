import { ConfigError, configPath, loadConfig, PROVIDERS, saveConfig, type Profile, type ProviderId } from './config.js';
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
}

/** Shows a key without giving it away: a reference to a variable as it is, a key by its first and last characters. */
function maskKey(key: string | undefined): string {
  if (!key) return '-';
  if (key.startsWith('env:')) return key;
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

/** How the provider is signed in to: a key in a variable or in the file, AWS credentials, or nothing. */
async function askKey(ask: Questions, provider: ProviderId, term: ConfigureTerminal, env: NodeJS.ProcessEnv): Promise<Partial<Profile>> {
  const bedrock = provider === 'bedrock';
  const source = await ask.choose<'env' | 'paste' | 'none'>(
    bedrock ? 'Sign-in' : 'API key',
    [
      { label: bedrock ? 'Bedrock API key in an environment variable' : 'Environment variable', hint: 'the config stores only the variable name', value: 'env' },
      { label: bedrock ? 'Enter a Bedrock API key' : 'Enter the key', hint: 'stored in the config file', value: 'paste' },
      bedrock
        ? { label: 'AWS credentials', hint: 'environment variables, a profile in ~/.aws, or "aws sso login"', value: 'none' }
        : { label: 'No key', hint: 'for example a local server', value: 'none' },
    ],
    provider === 'openai-compatible' || bedrock ? 2 : 0,
  );
  if (source === 'paste') return { apiKey: await ask.required('API key') };
  if (source === 'none') return bedrock ? { awsProfile: await ask.optional('AWS profile name (empty = the default one)') } : {};
  let variable = '';
  while (!variable) variable = (await ask.text('Variable name', DEFAULT_KEY_VARIABLE[provider])).replace(/^(env:|\$)/, '');
  if (!env[variable]) term.log(pc.yellow(`Note: ${variable} is not set in this terminal right now.`));
  return { apiKey: `env:${variable}` };
}

const MODEL_LABEL: Partial<Record<ProviderId, string>> = { azure: 'Deployment name', bedrock: 'Model or inference profile ID' };

/** Puts the profile together, question by question, and saves it. */
async function addProfile(term: ConfigureTerminal, env: NodeJS.ProcessEnv): Promise<void> {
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
  const key = await askKey(ask, provider, term, env);
  const tools = await ask.choose('Tool calls', [
    { label: 'Yes', hint: 'the model can use file and shell tools (agent)', value: true },
    { label: 'No', hint: 'plain chat, for models without tool support', value: false },
  ]);
  const profile: Profile = { provider, model, ...endpoint, ...key, ...(tools ? {} : { tools: false }) };

  const suggested = provider === 'openai-compatible' ? 'local' : provider;
  const name = await ask.required('Profile name', config.profiles[suggested] ? '' : suggested);
  if (config.profiles[name] && !(await ask.yesNo(`Profile "${name}" exists. Overwrite?`, false))) throw new ConfigError('Cancelled.');

  config.profiles[name] = profile;
  const first = Object.keys(config.profiles).length === 1;
  if (first || (await ask.yesNo('Use as default profile?', !config.default || config.default === name))) config.default = name;
  saveConfig(config);
  term.log(pc.green(`\nSaved "${name}" to ${configPath()}`));
  term.log(`Start with: ${pc.bold(config.default === name ? 'brain' : `brain --profile ${name}`)}`);
}

/** `brain config default <name>` and `brain config remove <name>`. */
function changeProfile(action: 'default' | 'remove', name: string | undefined, term: ConfigureTerminal): void {
  const config = loadConfig();
  if (!name || !config.profiles[name]) throw new ConfigError(`Usage: brain config ${action} <profile>. Unknown profile "${name ?? ''}".`);
  if (action === 'default') config.default = name;
  else {
    delete config.profiles[name];
    if (config.default === name) config.default = Object.keys(config.profiles)[0];
  }
  saveConfig(config);
  term.log(action === 'default' ? `Default profile is now "${name}".` : `Removed "${name}".`);
}

/** `brain config [add|list|path|default <name>|remove <name>]` */
export async function runConfigCommand(args: string[], term: ConfigureTerminal, options: ConfigureOptions = {}): Promise<void> {
  const { env = process.env, print = (line) => void process.stdout.write(`${line}\n`) } = options;
  const [action = 'add', name] = args;
  switch (action) {
    case 'add':
      return addProfile(term, env);
    case 'list':
      return listProfiles(term);
    case 'path':
      return print(configPath());
    case 'default':
    case 'remove':
      return changeProfile(action, name, term);
    default:
      throw new ConfigError(`Unknown config action "${action}". Use: add, list, path, default <name>, remove <name>.`);
  }
}
