import { readdirSync, readFileSync } from 'node:fs';
import type { ClaudeFolders } from './claude-files.js';
import { basename, join } from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { configDir } from './config.js';

/**
 * Output styles: how the model writes its answers and goes about its work. A style is a
 * piece of the instructions the model gets. Besides the built-in ones the user can write
 * their own as Markdown files in `~/.brain/output-styles/` (for every project) or
 * `.brain/output-styles/` (for one project); plugins bring theirs in `output-styles/`.
 *
 *     ---
 *     name: Terse
 *     description: Answers in as few words as possible
 *     keep-coding-instructions: true
 *     ---
 *     Answer in one or two sentences …
 */
export interface OutputStyle {
  name: string;
  description: string;
  /** What the model is told. Empty for the default style. */
  prompt: string;
  /** The usual instructions for working on code stay in force next to the style. */
  keepCodingInstructions: boolean;
  source: 'built-in' | 'user' | 'project' | 'plugin';
  file?: string;
}

const DEFAULT_STYLE = 'default';

const BUILT_IN: OutputStyle[] = [
  { name: DEFAULT_STYLE, description: 'brain as it is: gets the work done and reports briefly', prompt: '', keepCodingInstructions: true, source: 'built-in' },
  {
    name: 'concise',
    description: 'the shortest answer that is complete; no preamble, no summary of what was just done',
    keepCodingInstructions: true,
    source: 'built-in',
    prompt: [
      'Output style: concise.',
      'Say what was asked for and nothing around it. No greeting, no restating of the question, no announcement of what you are about to do,',
      'no summary of what you just did beyond one line, no offers of further help. Prefer one sentence to a paragraph and a short list to prose.',
      'Details the user needs to act on (a file path, a command, a number, a risk) always stay in.',
    ].join(' '),
  },
  {
    name: 'explanatory',
    description: 'explains why it does things the way it does while it works',
    keepCodingInstructions: true,
    source: 'built-in',
    prompt: [
      'Output style: explanatory.',
      'While you work, help the user understand the project and your choices. Before and after a notable step, add a short note that starts with "Insight:" and',
      'says in two or three sentences why you chose this approach, what pattern or convention of the project is at play, or what trade-off there was.',
      'Insights are about this code base and this task, not general programming knowledge. Do not let them slow the work down: the task still gets done in full.',
    ].join(' '),
  },
  {
    name: 'learning',
    description: 'works together with you: leaves small, instructive pieces for you to write',
    keepCodingInstructions: true,
    source: 'built-in',
    prompt: [
      'Output style: learning.',
      'The user wants to learn by doing. Work on the task with them, not for them. Do the routine parts yourself, and for each piece that carries a real decision',
      '(some lines of logic, a design choice, an error-handling strategy) stop and ask the user to write it: put a comment "TODO(human)" at the place, say exactly what',
      'belongs there and what to consider, and wait for them. One such request at a time, of a size that takes a few minutes. When they are done, read what they wrote, say what is good',
      'and what you would change and why, then go on. Add short "Insight:" notes about why the code is built the way it is.',
    ].join(' '),
  },
  {
    name: 'proactive',
    description: 'takes the next sensible step on its own instead of asking',
    keepCodingInstructions: true,
    source: 'built-in',
    prompt: [
      'Output style: proactive.',
      'Carry the task through to a result the user can use, including the steps they did not spell out but clearly need: run the checks, fix what the checks turn up,',
      'update what depends on your change. Decide small open questions yourself in the way the project already does things, and say afterwards what you decided.',
      'Ask only when the answer changes what you build and cannot be found out, or before something that cannot be undone.',
    ].join(' '),
  },
];

const isTrue = (value: string | string[] | undefined) => value === 'true' || value === 'yes';

/** Whose a style is, for the description of one that has none. */
const OWNER: Record<OutputStyle['source'], string> = { 'built-in': 'brain', user: 'yours', plugin: 'a plugin', project: 'this project' };

/** A field of the head as a text; undefined when it is a list or empty. */
const fieldText = (value: string | string[] | undefined) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** Reads one style from the text of its file. Returns the reason as text when the file cannot be used. */
function parseStyle(text: string, file: string, source: OutputStyle['source']): OutputStyle | string {
  const parsed = parseFrontmatter(text);
  const fields = parsed?.fields ?? {};
  const prompt = (parsed ? parsed.body : text).trim();
  if (!prompt) return 'it has no text';
  return {
    name: fieldText(fields.name) ?? basename(file).replace(/\.md$/i, ''),
    description: fieldText(fields.description) ?? `a style of ${OWNER[source]}`,
    prompt,
    keepCodingInstructions: isTrue(fields['keep-coding-instructions']),
    source,
    file,
  };
}

/**
 * All styles: the built-in ones, then the user's, the plugins' and the project's. A later
 * one replaces an earlier one of the same name (names are compared without regard to case).
 */
export function loadOutputStyles(cwd: string, pluginDirs: Array<{ plugin: string; dir: string }> = [], claude: ClaudeFolders = {}): { styles: OutputStyle[]; problems: string[] } {
  const byName = new Map<string, OutputStyle>(BUILT_IN.map((style) => [style.name, style]));
  const problems: string[] = [];
  // Claude Code's folders come before brain's own of the same kind, so that brain's win.
  const claudeOf = (root: string | undefined, source: 'user' | 'project') => (root ? [{ dir: join(root, 'output-styles'), source, prefix: '' }] : []);
  const places: Array<{ dir: string; source: OutputStyle['source']; prefix: string }> = [
    ...claudeOf(claude.user, 'user'),
    { dir: join(configDir(), 'output-styles'), source: 'user', prefix: '' },
    ...pluginDirs.map(({ plugin, dir }) => ({ dir, source: 'plugin' as const, prefix: `${plugin}:` })),
    ...claudeOf(claude.project, 'project'),
    { dir: join(cwd, '.brain', 'output-styles'), source: 'project', prefix: '' },
  ];
  for (const { dir, source, prefix } of places) {
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const file = join(dir, name);
      try {
        const style = parseStyle(readFileSync(file, 'utf8'), file, source);
        if (typeof style === 'string') problems.push(`Output style ${file} is ignored: ${style}.`);
        else byName.set((prefix + style.name).toLowerCase(), { ...style, name: prefix + style.name });
      } catch (err) {
        // Only reading the file can fail here.
        problems.push(`Output style ${file} is ignored: ${(err as NodeJS.ErrnoException).message}`);
      }
    }
  }
  return { styles: [...byName.values()], problems };
}

/** The style of that name; case does not matter. */
export function findStyle(styles: OutputStyle[], name: string | undefined): OutputStyle | undefined {
  const wanted = (name ?? DEFAULT_STYLE).trim().toLowerCase();
  return styles.find((style) => style.name.toLowerCase() === wanted);
}
