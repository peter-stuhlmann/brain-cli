import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { asList, asText, isFolder, isObject, isTexts, pluginSecretsFile, PluginError, table, type Json } from './plugin-common.js';
import { declarations, type Part } from './plugin-manifest.js';
import { findInstalled, readInstalled, readSecrets, rootOf, writeInstalled, writeSecrets, type ConfigValue, type Installed, type InstalledRecords } from './plugin-registry.js';

/**
 * The questions a plugin has for its user (`userConfig` in its manifest), and the answers.
 * The answers that are no secret are kept with the record of the plugin, the secret ones in
 * a file of their own.
 */

export const OPTION_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const OPTION_TYPES = ['string', 'number', 'boolean', 'directory', 'file'] as const;
/** Everything a question may say about itself. */
export const OPTION_FIELDS = ['type', 'title', 'description', 'required', 'default', 'options', 'multiple', 'sensitive', 'min', 'max'];

/** One question of a plugin, with what holds for it now. */
export interface PluginOption {
  key: string;
  type: (typeof OPTION_TYPES)[number];
  title: string;
  description: string;
  required: boolean;
  /** A secret: kept apart from the other answers and never shown. */
  sensitive: boolean;
  /** Several texts instead of one. */
  multiple: boolean;
  default?: ConfigValue;
  /** For a text: what it can be. */
  options?: string[];
  min?: number;
  max?: number;
  /** What holds: the user's answer, else the default. */
  value?: ConfigValue;
  /** The user gave an answer. */
  answered: boolean;
}

export const isConfigValue = (value: unknown): value is ConfigValue => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || isTexts(value);

/** An answer as it is put into a text: a list as its items joined by ",". */
export const asAnswerText = (value: ConfigValue) => (Array.isArray(value) ? value.join(',') : String(value));

/** The questions a manifest asks: `userConfig`, and those of its channels, which fill in the settings of an MCP server. */
export function declaredOptions(manifest: Json): Array<[key: string, raw: Json]> {
  const maps = [manifest.userConfig, ...asList(manifest.channels).map((channel) => (isObject(channel) ? channel.userConfig : undefined))];
  const found = new Map<string, Json>();
  for (const map of maps.filter(isObject)) for (const [key, raw] of Object.entries(map)) if (OPTION_KEY.test(key) && isObject(raw) && !found.has(key)) found.set(key, raw);
  return [...found];
}

/** The questions of a plugin, each with the user's answer if the plugin is installed and has one. */
export function pluginOptions(plugin: Part): PluginOption[] {
  const answers = table<ConfigValue>(plugin.id ? { ...readInstalled()[plugin.id]?.config, ...readSecrets()[plugin.id] } : {});
  return declaredOptions(declarations(plugin.root).main).map(([key, raw]) => {
    const fallback = isConfigValue(raw.default) ? raw.default : undefined;
    return {
      key,
      type: OPTION_TYPES.find((type) => type === raw.type) ?? 'string',
      title: asText(raw.title) ?? key,
      description: asText(raw.description) ?? '',
      required: raw.required === true,
      sensitive: raw.sensitive === true,
      multiple: raw.multiple === true,
      default: fallback,
      options: isTexts(raw.options) ? raw.options : undefined,
      min: typeof raw.min === 'number' ? raw.min : undefined,
      max: typeof raw.max === 'number' ? raw.max : undefined,
      value: answers[key] ?? fallback,
      answered: answers[key] !== undefined,
    };
  });
}

/** The questions of a plugin that need an answer and have neither one nor a default. */
export const unanswered = (plugin: Part) => pluginOptions(plugin).filter((option) => option.required && option.value === undefined).map((option) => option.key);

/** Checks an answer as it was typed and turns it into the value to keep. */
function readAnswer(option: PluginOption, typed: string, cwd: string): ConfigValue {
  const text = typed.trim();
  const wrong = (why: string) => new PluginError(`"${option.key}" ${why}`);
  if (option.type === 'boolean') {
    if (/^(true|yes|on|1)$/i.test(text)) return true;
    if (/^(false|no|off|0)$/i.test(text)) return false;
    throw wrong('is on or off: write true or false.');
  }
  if (option.type === 'number') {
    const number = Number(text);
    if (!Number.isFinite(number)) throw wrong('needs a number.');
    if (option.min !== undefined && number < option.min) throw wrong(`must be ${option.min} or more.`);
    if (option.max !== undefined && number > option.max) throw wrong(`must be ${option.max} or less.`);
    return number;
  }
  if (option.type === 'directory' || option.type === 'file') {
    const path = resolve(cwd, text);
    const folder = option.type === 'directory';
    if (!existsSync(path) || isFolder(path) !== folder) throw wrong(`needs a ${folder ? 'folder' : 'file'} that exists; ${path} is none.`);
    return path;
  }
  const texts = option.multiple ? text.split(',').map((item) => item.trim()).filter(Boolean) : [text];
  const allowed = option.options;
  if (allowed && texts.some((item) => !allowed.includes(item))) throw wrong(`is one of: ${allowed.join(', ')}.`);
  return option.multiple ? texts : text;
}

/** One answer that was checked: a value to keep, or none, which takes the answer away. */
export interface Answer {
  option: PluginOption;
  value?: ConfigValue;
}

/** Checks the answers to the questions of the plugin in `root`. Nothing typed for a key takes its answer away. */
export function readAnswers(root: string, typed: Record<string, string>, cwd: string): Answer[] {
  const options = pluginOptions({ root });
  return Object.entries(typed).map(([key, text]) => {
    const option = options.find((candidate) => candidate.key === key);
    if (!option) throw new PluginError(`The plugin has no option "${key}".${options.length ? ` It has: ${options.map((candidate) => candidate.key).join(', ')}.` : ' It asks for nothing.'}`);
    return { option, value: text.trim() ? readAnswer(option, text, cwd) : undefined };
  });
}

/** Keeps checked answers for the installed plugin `id`: the secret ones in the file of secrets, the others in its record. */
export function keepAnswers(installed: InstalledRecords, id: string, entry: Installed, answers: Answer[]): void {
  if (!answers.length) return;
  const secrets = readSecrets();
  const plain: Record<string, ConfigValue> = { ...entry.config };
  const secret: Record<string, ConfigValue> = { ...secrets[id] };
  for (const { option, value } of answers) {
    delete plain[option.key];
    delete secret[option.key];
    if (value !== undefined) (option.sensitive ? secret : plain)[option.key] = value;
  }
  entry.config = Object.keys(plain).length ? plain : undefined;
  writeInstalled(installed);
  if (Object.keys(secret).length) secrets[id] = secret;
  else delete secrets[id];
  if (Object.keys(secret).length || existsSync(pluginSecretsFile())) writeSecrets(secrets);
}

/**
 * Keeps the user's answers to the questions of an installed plugin, given as they were
 * typed, by key. An empty answer takes the answer away. Secret answers go to a file of
 * their own (`pluginSecretsFile`), the others to the record of the plugin. Returns the
 * questions that need an answer and still have none.
 */
export function setPluginConfig(what: string, typed: Record<string, string>, cwd = process.cwd()): { id: string; unanswered: string[] } {
  const installed = readInstalled();
  const { id, entry } = findInstalled(installed, what);
  const root = rootOf(entry);
  keepAnswers(installed, id, entry, readAnswers(root, typed, cwd));
  return { id, unanswered: unanswered({ root, id }) };
}
