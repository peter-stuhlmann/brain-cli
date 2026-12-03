import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { ClaudeFolders } from './claude-files.js';
import { dirname, join } from 'node:path';
import { permissionRule, toolNames } from './compat.js';
import { asEffort, configDir, type Effort } from './config.js';
import { parseFrontmatter } from './frontmatter.js';
import { normalizeHooks, type HookConfig } from './hooks.js';
import { splitArguments } from './mcp.js';
import { fillUserConfig, pluginCommands, pluginSkillDirs } from './plugins.js';
import { truncate } from './text.js';

/**
 * Skills: prepared instructions for a kind of work, kept as Markdown. The user runs
 * one as a command ("/deploy staging"); the model loads one on its own when a task
 * matches its description.
 *
 * A skill is a folder with a SKILL.md (`skills/<name>/SKILL.md`), which may hold further
 * files the instructions refer to. A plain file `commands/<name>.md` is the short form.
 * Both are looked for in `~/.brain` (for every project), in `.brain` of the project, and
 * in plugins, whose skills are called "plugin:name".
 */

export interface Skill {
  /** What is typed after the slash: "deploy", "frontend:component" or "plugin:deploy". */
  name: string;
  /** Tells the model when the skill applies; shown to the user in the list of commands. */
  description: string;
  /** Shown after the name while typing, e.g. "<environment>". */
  argumentHint?: string;
  /** Names for the arguments by position; "$name" in the text stands for them. */
  argumentNames: string[];
  /** The model may load it on its own. */
  modelInvocable: boolean;
  /** The user may run it as a command. */
  userInvocable: boolean;
  /** Rules for what may happen without asking during the turn that uses the skill. */
  allowedRules: string[];
  /** It is worked on by a sub-agent, not in the conversation. */
  fork: boolean;
  /** The kind of sub-agent for `fork`; "general" without it. */
  agent?: string;
  /** With `fork`: the sub-agent works in the background. */
  background: boolean;
  /** The instructions: the text below the head. */
  body: string;
  /** The folder of the skill, where its further files are. */
  dir: string;
  file: string;
  source: 'user' | 'project' | 'plugin';
  /** For a skill of a plugin: the folder of the plugin. */
  pluginRoot?: string;
  /** The model the turn that uses it runs on. */
  model?: string;
  /** How hard the model thinks in the turn that uses it. */
  effort?: Effort;
  /** Hooks that hold while it is in use. */
  hooks?: HookConfig;
  /** The model is only offered it once it worked with files that match these patterns. */
  paths?: string[];
  /** Tools that are not offered while it is in use. */
  disallowedTools?: string[];
}

/** A plugin as far as its skills are concerned. */
export interface SkillPlugin {
  name: string;
  root: string;
}

/** How much of a description the model is shown, and how much room all of them get together. */
const MAX_DESCRIPTION = 1536;
const MAX_LISTING = 16_000;
const INJECT_TIMEOUT_MS = 120_000;

const isTrue = (value: string | string[] | undefined) => value === 'true' || value === 'yes';
const isFalse = (value: string | string[] | undefined) => value === 'false' || value === 'no';
/** A field as a list: written as a list, or as a text with commas or line breaks between the items. */
const fieldList = (value: string | string[] | undefined): string[] =>
  (Array.isArray(value) ? value : (value ?? '').split(/[,\n]/)).map((item) => item.trim()).filter(Boolean);
/** A field as a text; undefined when it is a list or empty. */
const fieldText = (value: string | string[] | undefined) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
/** The rules of brain for entries of "allowed-tools", each once; entries that need no rule are left out. */
const rulesOf = (entries: string[]) => [...new Set(entries.map((entry) => permissionRule(entry)).filter((rule): rule is string => Boolean(rule)))];

/** Reads one skill from the text of its file. `name` is what the file is called by its place. */
export function parseSkill(content: string, name: string, file: string, where: Pick<Skill, 'source' | 'pluginRoot'>): Skill {
  const parsed = parseFrontmatter(content);
  const fields = parsed?.fields ?? {};
  const body = (parsed ? parsed.body : content).trim();
  const firstLine = body.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '').trim();
  const description = [fieldText(fields.description) ?? firstLine ?? name, fieldText(fields.when_to_use)].filter(Boolean).join(' ');
  // "allowed-tools" may be written the way Claude Code writes it; a list is separated by commas or spaces outside brackets.
  const allowed = Array.isArray(fields['allowed-tools']) ? fields['allowed-tools'] : (fieldText(fields['allowed-tools']) ?? '').match(/[^\s,(]+(?:\([^)]*\))?/g) ?? [];
  return {
    name,
    description: truncate(description.replace(/\s+/g, ' '), MAX_DESCRIPTION),
    argumentHint: fieldText(fields['argument-hint']),
    argumentNames: Array.isArray(fields.arguments) ? fields.arguments : (fieldText(fields.arguments) ?? '').split(/[\s,]+/).filter(Boolean),
    modelInvocable: !isTrue(fields['disable-model-invocation']),
    userInvocable: !isFalse(fields['user-invocable']),
    allowedRules: rulesOf(allowed),
    fork: fieldText(fields.context) === 'fork',
    agent: fieldText(fields.agent),
    background: isTrue(fields.background),
    ...skillExtras(fields, parsed?.raw ?? {}),
    body,
    dir: dirname(file),
    file,
    ...where,
  };
}

/** The fields of a skill that change how the turn that uses it runs. */
function skillExtras(fields: Record<string, string | string[]>, raw: Record<string, unknown>): Partial<Skill> {
  const model = fieldText(fields.model);
  const hooks = normalizeHooks(raw.hooks);
  const paths = fieldList(fields.paths);
  const banned = toolNames(fieldList(fields['disallowed-tools'] ?? fields.disallowedTools));
  return {
    // "inherit" is the model of the session; a size, or Claude Code's names for one, is kept (see model-tiers.ts).
    model: model && !/^inherit$/i.test(model) ? model : undefined,
    effort: asEffort(fieldText(fields.effort)),
    hooks: Object.keys(hooks).length ? hooks : undefined,
    paths: paths.length ? paths : undefined,
    disallowedTools: banned.length ? banned : undefined,
  };
}

/** The Markdown files below a folder, with their path from it. Entries that cannot be looked at are left out. */
function markdownFiles(dir: string, prefix = ''): Array<{ file: string; path: string }> {
  const found: Array<{ file: string; path: string }> = [];
  for (const entry of namesIn(dir)) {
    const file = join(dir, entry);
    let isDir: boolean;
    try {
      isDir = statSync(file).isDirectory();
    } catch {
      continue; // a link to nothing
    }
    if (isDir) found.push(...markdownFiles(file, `${prefix}${entry}/`));
    else if (entry.toLowerCase().endsWith('.md')) found.push({ file, path: `${prefix}${entry}` });
  }
  return found;
}

/** The names in a folder, sorted; none when it cannot be read. */
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** The name a skill gives itself in its head, if it gives one. */
function headName(text: string): string | undefined {
  const name = parseFrontmatter(text)?.fields.name;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

/** Skill names may hold letters, digits, "-", "_", "." and ":" (which separates the parts of a name). */
const SKILL_NAME = /^[\w:.-]+$/;

/** The skills of one place: `skills/<name>/SKILL.md` and `commands/**.md`. A skill wins over a command of its name. */
function skillsIn(root: string, where: Pick<Skill, 'source' | 'pluginRoot'>, problems: string[]): Skill[] {
  const found = new Map<string, Skill>();
  /** Reads a skill file; `nameOf` gives the skill's name from the file's text. */
  const add = (file: string, nameOf: (text: string) => string) => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      problems.push(`Skill file ${file} is ignored: ${(err as Error).message}`);
      return;
    }
    const name = nameOf(text);
    if (!SKILL_NAME.test(name)) {
      problems.push(`Skill file ${file} is ignored: its name "${name}" may only contain letters, digits, "-", "_", "." and ":".`);
      return;
    }
    found.set(name, parseSkill(text, name, file, where));
  };
  // A file in a sub-folder of "commands" is called by its path: frontend/component.md is "frontend:component".
  for (const { file, path } of markdownFiles(join(root, 'commands'))) add(file, () => path.replace(/\.md$/i, '').split('/').join(':'));
  for (const name of namesIn(join(root, 'skills'))) {
    const file = join(root, 'skills', name, 'SKILL.md');
    // The head may give the skill another name than its folder.
    if (existsSync(file)) add(file, (text) => headName(text) ?? name);
  }
  return [...found.values()];
}

/**
 * Loads all skills. On the same name the user's own wins over the project's; the skills of
 * plugins carry the name of the plugin and so never collide with them.
 */
export function loadSkills(cwd: string, plugins: SkillPlugin[] = [], claude: ClaudeFolders = {}): FoundSkills {
  return withPluginSkills(folderSkills(cwd, claude), plugins);
}

export interface FoundSkills {
  skills: Skill[];
  problems: string[];
}

/**
 * The skills of the folders: of the project and of the user, Claude Code's and brain's own. They
 * do not depend on the plugins, so they are known before the plugins of a session are.
 */
export function folderSkills(cwd: string, claude: ClaudeFolders = {}): FoundSkills {
  const problems: string[] = [];
  const byName = new Map<string, Skill>();
  // Those of Claude Code's folders first, so that brain's own of the same name win.
  const places: Array<[root: string | undefined, source: 'project' | 'user']> = [
    [claude.project, 'project'],
    [join(cwd, '.brain'), 'project'],
    [claude.user, 'user'],
    [configDir(), 'user'],
  ];
  for (const [root, source] of places) {
    if (root) for (const skill of skillsIn(root, { source }, problems)) byName.set(skill.name, skill);
  }
  return { skills: [...byName.values()], problems };
}

/** The skills of the folders together with those of the plugins, sorted by name. */
export function withPluginSkills(found: FoundSkills, plugins: SkillPlugin[]): FoundSkills {
  const problems = [...found.problems];
  const byName = new Map(found.skills.map((skill) => [skill.name, skill]));
  for (const skill of pluginSkills(plugins, problems)) byName.set(skill.name, skill);
  return { skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), problems };
}

/**
 * The skills of plugins, called "plugin:name": the commands (files of `commands/`, or what the
 * manifest names, also commands written into it) and the skills (`skills/`, or the folders the
 * manifest names). The answers the user gave the plugin's questions are filled into their text.
 */
function pluginSkills(plugins: SkillPlugin[], problems: string[]): Skill[] {
  const found = new Map<string, Skill>();
  for (const plugin of plugins) {
    const where = { source: 'plugin' as const, pluginRoot: plugin.root };
    const add = (content: string, name: string, file: string, extra: Partial<Skill> = {}) => {
      const full = `${plugin.name}:${name}`;
      if (!SKILL_NAME.test(full)) {
        problems.push(`Skill ${full} of the plugin ${plugin.name} is ignored: its name may only contain letters, digits, "-", "_", "." and ":".`);
        return;
      }
      found.set(full, { ...parseSkill(fillUserConfig(content, plugin), full, file, where), ...extra });
    };
    for (const command of pluginCommands([plugin])) {
      // A command written into the manifest is in the manifest.
      const file = command.file ?? join(plugin.root, '.claude-plugin', 'plugin.json');
      let content: string;
      try {
        content = command.content ?? readFileSync(file, 'utf8');
      } catch (err) {
        problems.push(`Command ${command.name} of the plugin ${plugin.name} is ignored: ${(err as Error).message}`);
        continue;
      }
      const allowed = rulesOf(command.allowedTools ?? []);
      add(content, command.name, file, {
        ...(command.description ? { description: command.description } : {}),
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
        ...(allowed.length ? { allowedRules: allowed } : {}),
      });
    }
    // A skill wins over a command of its name.
    for (const skill of pluginSkillDirs([plugin])) {
      let content: string;
      try {
        content = readFileSync(skill.file, 'utf8');
      } catch (err) {
        problems.push(`Skill ${skill.name} of the plugin ${plugin.name} is ignored: ${(err as Error).message}`);
        continue;
      }
      add(content, headName(content) ?? skill.name, skill.file);
    }
  }
  return [...found.values()];
}

/** How a skill is called, e.g. "/deploy <environment>". */
export function skillUsage(skill: Skill): string {
  const hint = skill.argumentHint ?? skill.argumentNames.map((name) => `<${name}>`).join(' ');
  return `/${skill.name}${hint ? ` ${hint}` : ''}`;
}

/** What the model is told about the skills it may load: their names and what they are for. */
export function skillsPrompt(skills: Skill[]): string | undefined {
  const offered = skills.filter((skill) => skill.modelInvocable);
  if (!offered.length) return undefined;
  const lines: string[] = [];
  let used = 0;
  for (const skill of offered) {
    // When there are very many, the later ones are listed by name only.
    const line = used < MAX_LISTING ? `- ${skill.name}: ${skill.description}` : `- ${skill.name}`;
    used += line.length;
    lines.push(line);
  }
  return [
    'Skills are instructions the user prepared for particular kinds of work. When a task matches one of them, load it with the',
    'skill tool before you start and follow what it says. Do not load a skill that does not fit, and do not name skills that are not listed here.',
    'The skills:',
    ...lines,
  ].join('\n');
}

export interface RenderContext {
  cwd: string;
  sessionId: string;
  /**
   * Runs a command the skill wants to run while it is prepared, and returns its output.
   * Throws when the command may not run or fails; the skill is then not used.
   */
  run: (command: string, timeoutMs: number) => Promise<string>;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Puts the arguments into the text of a skill. Without a place for them they are added at the end. */
export function fillArguments(body: string, args: string, names: string[] = []): string {
  const { text, placed } = placeArguments(body, args, names);
  return !placed && args.trim() ? `${text}\n\nARGUMENTS: ${args.trim()}` : text;
}

/** Puts the arguments where `body` has a place for them, and says whether it had one. */
function placeArguments(body: string, args: string, names: string[]): { text: string; placed: boolean } {
  const words = splitArguments(args);
  let placed = false;
  // A dollar sign after a backslash is meant as such.
  const unlessEscaped = (pattern: string) => new RegExp(`(?<!\\\\)${pattern}`, 'g');
  // An argument that was not given is nothing; left in place, "$ARGUMENTS" in it would be filled in next.
  let out = body.replace(unlessEscaped('\\$ARGUMENTS\\[(\\d+)\\]'), (_whole, index: string) => ((placed = true), words[Number(index)] ?? ''));
  out = out.replace(unlessEscaped('\\$ARGUMENTS\\b'), () => ((placed = true), args.trim()));
  out = out.replace(unlessEscaped('\\$(\\d+)\\b'), (whole, index: string) => ((placed = true), words[Number(index)] ?? whole));
  names.forEach((name, i) => {
    out = out.replace(unlessEscaped(`\\$${escapeRegExp(name)}\\b`), () => ((placed = true), words[i] ?? ''));
  });
  out = out.replace(/\\\$/g, '$');
  return { text: out, placed };
}

/**
 * The text of a skill as it is used: with the arguments filled in, the folders named, and
 * the output of the commands it asks for (written as !`command`, or as a block that
 * starts with ```!) put in their place.
 */
export async function renderSkill(skill: Skill, args: string, context: RenderContext): Promise<string> {
  const folders: Record<string, string | undefined> = {
    SKILL_DIR: skill.dir,
    PROJECT_DIR: context.cwd,
    SESSION_ID: context.sessionId,
    PLUGIN_ROOT: skill.pluginRoot,
  };
  // Written for brain or for Claude Code: both prefixes name the same things.
  let out = skill.body.replace(/\$\{(?:BRAIN|CLAUDE)_([A-Z_]+)\}/g, (whole, key: string) => folders[key] ?? whole);

  // The commands are those the skill's own text holds. They are taken out before the arguments go in:
  // what the model passes as arguments must not become a command of its own.
  const commands: string[] = [];
  const mark = (command: string) => `\u0000${commands.push(command.trim()) - 1}\u0000`;
  out = out.replace(/^```!\s*\n([\s\S]*?)\n```\s*$/gm, (_whole, command: string) => mark(command));
  out = out.replace(/!`([^`\n]+)`/g, (_whole, command: string) => mark(command));
  // Nor may the arguments name the place of a command's output.
  const given = args.replace(/\u0000/g, '');
  const filled = commands.map((command) => placeArguments(command, given, skill.argumentNames));
  const text = placeArguments(out, given, skill.argumentNames);
  out = text.placed || filled.some((command) => command.placed) || !given.trim() ? text.text : `${text.text}\n\nARGUMENTS: ${given.trim()}`;

  const outputs: string[] = [];
  for (const command of filled) outputs.push(await context.run(command.text, INJECT_TIMEOUT_MS));
  return out.replace(/\u0000(\d+)\u0000/g, (whole, index: string) => outputs[Number(index)] ?? whole).trim();
}

/** Where a skill comes from, in words. */
export function describeSource(skill: Skill): string {
  if (skill.source === 'plugin') return `plugin ${skill.name.split(':')[0]}`;
  return skill.source === 'user' ? 'yours, for every project' : 'of this project';
}
