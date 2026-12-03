import { basename } from 'node:path';
import { pluginDataDir } from './plugin-common.js';
import type { Part } from './plugin-manifest.js';
import { asAnswerText, pluginOptions } from './plugin-options.js';

/**
 * What a plugin writes in place of what only brain knows: `${CLAUDE_PLUGIN_ROOT}` and the other
 * folders, and `${user_config.KEY}` for the user's answer to one of its questions. Each name
 * also works with BRAIN_ in place of CLAUDE_.
 */

/** A placeholder for a folder of the plugin or for the project. */
export const FOLDER_PLACEHOLDER = /\$\{(?:BRAIN|CLAUDE)_(PLUGIN_ROOT|PLUGIN_DATA|PROJECT_DIR)\}/g;
/** A placeholder for an answer of the user. */
export const ANSWER_PLACEHOLDER = /\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** Whether a text holds a placeholder for an answer. */
export const usesAnswer = (text: string) => text.includes('${user_config.');

/**
 * Puts `fill` to work on every text of a setting. What comes back has the shape of what went
 * in, with other texts in it, so it is of the same type.
 */
function mapTexts<T>(value: T, fill: (text: string) => string): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return fill(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    return item;
  };
  return walk(value) as T;
}

/** The folders a plugin may refer to: its own, one for its data (a plugin of one session has no id, so its name names it), and the project. */
function foldersOf(plugin: Part, cwd: string): Record<'PLUGIN_ROOT' | 'PLUGIN_DATA' | 'PROJECT_DIR', string> {
  return {
    PLUGIN_ROOT: plugin.root,
    PLUGIN_DATA: pluginDataDir(plugin.id ?? plugin.name ?? basename(plugin.root)),
    PROJECT_DIR: cwd,
  };
}

/** Puts the folders of a plugin in place of their placeholders, in every text of a setting. */
export function withFolders<T>(value: T, plugin: Part, cwd: string): T {
  const folders = foldersOf(plugin, cwd);
  return mapTexts(value, (text) => text.replace(FOLDER_PLACEHOLDER, (_whole, key: keyof typeof folders) => folders[key]));
}

/**
 * Puts the environment variable that holds a folder in place of its placeholder, in a command line
 * for sh (and bash) or PowerShell. The shell then puts the folder in as a word of the command: a
 * folder written into the line itself would be read as code, and one called "$(…)" would run.
 */
export function withFolderVariables(command: string, shell: 'sh' | 'powershell'): string {
  return command.replace(FOLDER_PLACEHOLDER, (_whole, key: string) => (shell === 'sh' ? `\${CLAUDE_${key}}` : `\${env:CLAUDE_${key}}`));
}

/**
 * Puts the user's answers in place of `${user_config.KEY}`, in every text of a setting. A
 * question nobody answered leaves nothing; a key the plugin does not ask for stays as written.
 * Without `secrets` a secret answer is not put in.
 */
export function withAnswers<T>(value: T, plugin: Part, secrets = true): T {
  const options = new Map(pluginOptions(plugin).map((option) => [option.key, option]));
  if (!options.size) return value;
  return mapTexts(value, (text) =>
    text.replace(ANSWER_PLACEHOLDER, (whole, key: string) => {
      const option = options.get(key);
      if (!option) return whole;
      if (option.sensitive && !secrets) return `[the secret "${key}" is not shown]`;
      return option.value === undefined ? '' : asAnswerText(option.value);
    }),
  );
}

/**
 * Fills the user's answers into the text of a skill or of a sub-agent of a plugin. The
 * model reads such text, so a secret answer is not put there.
 */
export function fillUserConfig(text: string, plugin: Part): string {
  return withAnswers(text, plugin, false);
}

/**
 * What a program of a plugin should find in its environment: the folders of the plugin and
 * the user's answers, under the names Claude Code uses and under brain's own.
 */
export function pluginEnv(plugin: Part, cwd = process.cwd()): Record<string, string> {
  const env: Record<string, string> = {};
  const set = (name: string, value: string) => {
    env[`CLAUDE_${name}`] = value;
    env[`BRAIN_${name}`] = value;
  };
  for (const [name, folder] of Object.entries(foldersOf(plugin, cwd))) set(name, folder);
  for (const option of pluginOptions(plugin)) if (option.value !== undefined) set(`PLUGIN_OPTION_${option.key.toUpperCase()}`, asAnswerText(option.value));
  return env;
}
