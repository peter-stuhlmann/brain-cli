import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Settings } from './settings.js';
import { isRecord } from './values.js';

/**
 * Claude Code's folders, read as well: a project set up for Claude Code brings its sub-agents
 * (`.claude/agents/`), skills (`.claude/skills/`), commands (`.claude/commands/`), output styles
 * (`.claude/output-styles/`), rules (`.claude/rules/`) and settings (`.claude/settings.json`,
 * `.claude/settings.local.json`) along. brain's own files of the same kind (`.brain/…`) win.
 *
 * The setting "claudeFiles" says which: "project" (the default) reads the project's `.claude/`,
 * "all" the user's `~/.claude/` too (or `CLAUDE_CONFIG_DIR`), and "off" neither.
 *
 * Of Claude Code's settings only the keys that mean the same in brain are taken. Those that
 * name Claude's own things (its models, its sign-in, its environment variables) are left out:
 * a model such as "opus" or an API key helper for Anthropic would not work with another provider.
 */

export const CLAUDE_FILES = ['project', 'all', 'off'] as const;
export type ClaudeFiles = (typeof CLAUDE_FILES)[number];

/** The `.claude` folders to read: of the project, and of the user. A missing one is not read. */
export interface ClaudeFolders {
  project?: string;
  user?: string;
}

/** What the setting asks for; anything else is the default. */
export function claudeFilesOf(value: unknown): ClaudeFiles {
  return value === 'all' || value === 'off' ? value : 'project';
}

/** The folders that are read for a project in `cwd`. */
export function claudeFolders(cwd: string, which: ClaudeFiles, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): ClaudeFolders {
  if (which === 'off') return {};
  return { project: join(cwd, '.claude'), ...(which === 'all' ? { user: env.CLAUDE_CONFIG_DIR || join(home, '.claude') } : {}) };
}

/** The keys of Claude Code's settings that brain takes; see above for why not all. */
const SHARED_KEYS = [
  'permissions',
  'hooks',
  'disableAllHooks',
  'outputStyle',
  'language',
  'statusLine',
  'attribution',
  'includeCoAuthoredBy',
  'respectGitignore',
  'alwaysThinkingEnabled',
  'effortLevel',
  'autoCompactEnabled',
  'cleanupPeriodDays',
  'fileCheckpointingEnabled',
  'promptSuggestionEnabled',
  'verbose',
] as const;

/** The part of Claude Code's settings that brain takes; undefined when nothing is left. */
export function fromClaudeSettings(settings: unknown): Settings | undefined {
  if (!isRecord(settings)) return undefined;
  const taken: Record<string, unknown> = {};
  for (const key of SHARED_KEYS) if (settings[key] !== undefined) taken[key] = settings[key];
  // The kept keys have the same meaning, and so the same shape, in both: brain checks them where it uses them.
  return Object.keys(taken).length ? (taken as Settings) : undefined;
}
