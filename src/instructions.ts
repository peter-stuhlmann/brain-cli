import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { ClaudeFolders } from './claude-files.js';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { expandBraces, globMatches } from './glob.js';

/**
 * The standing instructions people keep in Markdown files, which the model is given before
 * a conversation: a file for the whole computer, the user's own, the project's, and personal
 * notes for a project. The main name is AGENTS.md; CLAUDE.md stands in wherever there is none.
 *
 * This module finds those files, puts the files they import with "@path" in the place of the
 * import, and says which further files apply once the model works with a certain file.
 * It reads files and does nothing else.
 */

export type InstructionScope = 'managed' | 'user' | 'project' | 'local' | 'rule' | 'nested';

export interface InstructionFile {
  /** Absolute path of the file. */
  file: string;
  scope: InstructionScope;
  /** Its text with imports put in and HTML comments taken out, trimmed. */
  content: string;
  /** For a rule that only applies to certain files: its glob patterns, relative to the folder that holds the `rules` folder's parent (the working folder for a rule of the user). */
  paths?: string[];
  /** Absolute paths of the files that were imported into it, in order. */
  imports: string[];
}

export interface InstructionOptions {
  /** The user's folder, e.g. ~/.brain. Holds AGENTS.md and rules/. */
  userDir: string;
  /** The folder with the administrator's files, if any. Holds AGENTS.md. */
  managedDir?: string;
  /**
   * Asked for every import that points outside the project and outside `userDir`.
   * Return false to leave it out. Without the option such imports are left out.
   */
  allowImport?: (file: string, importedBy: string) => boolean;
  /** Largest file that is read at all, in bytes. Default 4 MiB. */
  maxFileBytes?: number;
  /** Longest text one file may contribute after imports, in characters. Default 40_000; longer text is cut with a note. */
  maxChars?: number;
  /** The system whose paths these are: on Windows case makes no difference, and a path with two backslashes in front names another computer. Default: this one. */
  platform?: NodeJS.Platform;
  /** Claude Code's folders that are read as well: the rules in `.claude/rules/` of the project, and the user's CLAUDE.md and rules. */
  claude?: ClaudeFolders;
}

export interface Instructions {
  /** What applies from the start, in the order it should be given to the model: managed, user, user rules, then project files from the top folder down to the working folder, each followed by its local file, then project rules. */
  always: InstructionFile[];
  /** Rules that apply only once a file matching their `paths` is worked with. */
  conditional: InstructionFile[];
  /** Imports that were left out, each with the reason, for telling the user. */
  skipped: Array<{ file: string; importedBy: string; reason: string }>;
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CHARS = 40_000;
/** How many levels of imports are followed below a listed file. */
const MAX_IMPORT_DEPTH = 4;
/** How many punctuation marks behind the path of an import are tried as the end of the sentence, as in `(see @notes.md).` */
const MAX_TRAILING = 8;
/** The longest pattern that is looked at. A longer one matches nothing: going through it could take very long. */
const MAX_PATTERN_LENGTH = 64 * 1024;

/** The names an instruction file may have in a folder. Only the first one that exists is read. */
const MAIN_FILES = ['AGENTS.md', '.brain/AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'];
const LOCAL_FILES = ['AGENTS.local.md', 'CLAUDE.local.md'];
const MANAGED_FILES = ['AGENTS.md', 'CLAUDE.md'];

/** "@path" up to the next whitespace ("\ " is a space inside the path). An "@" after a letter, a digit or one of "_.-" belongs to an e-mail address. */
const IMPORT = /(?<![\p{L}\p{N}_.-])@((?:\\ |\S)+)/gu;

/** Finds everything that applies when `cwd` is the working folder. */
export function loadInstructions(cwd: string, options: InstructionOptions): Instructions {
  const folders = projectFolders(resolve(cwd));
  const userDir = resolve(options.userDir);
  const reading = startReading(folders, options, []);
  const found: Instructions = { always: [], conditional: [], skipped: reading.skipped };
  const listed = new Set<string>();
  const add = (file: string | undefined, scope: InstructionScope) => {
    if (!file || listed.has(reading.identity(file))) return;
    listed.add(reading.identity(file));
    const read = readInstruction(file, scope, reading);
    if (read) (read.paths ? found.conditional : found.always).push(read);
  };
  if (options.managedDir) add(firstFile(resolve(options.managedDir), MANAGED_FILES), 'managed');
  const claudeUser = options.claude?.user;
  if (claudeUser) add(firstFile(resolve(claudeUser), ['CLAUDE.md']), 'user');
  add(firstFile(userDir, ['AGENTS.md']), 'user');
  if (claudeUser) for (const file of ruleFiles(join(resolve(claudeUser), 'rules'), reading.identity)) add(file, 'rule');
  for (const file of ruleFiles(join(userDir, 'rules'), reading.identity)) add(file, 'rule');
  for (const folder of folders) {
    add(firstFile(folder, MAIN_FILES), 'project');
    add(firstFile(folder, LOCAL_FILES), 'local');
  }
  const ruleFolders = options.claude?.project ? ['.claude', '.brain'] : ['.brain'];
  for (const folder of folders) {
    for (const kind of ruleFolders) for (const file of ruleFiles(join(folder, kind, 'rules'), reading.identity)) add(file, 'rule');
  }
  return found;
}

/**
 * What applies in addition once the model works with `touched` (a file it read or changed):
 * instruction files in folders between the working folder (exclusive) and the folder of `touched`
 * (inclusive), top down, and the conditional rules whose `paths` match. `loaded` holds the absolute
 * paths of the files given to the model so far; those are not returned again, and the paths of what
 * is returned are added to it. Imports that had to be left out are added to `instructions.skipped`.
 */
export function instructionsFor(touched: string, cwd: string, instructions: Instructions, loaded: Set<string>, options: InstructionOptions): InstructionFile[] {
  const dir = resolve(cwd);
  const file = resolve(dir, touched);
  const folders = projectFolders(dir);
  const reading = startReading(folders, options, instructions.skipped);
  const known = new Set([...loaded, ...instructions.always.map((item) => item.file)].map(reading.identity));
  const found: InstructionFile[] = [];
  const give = (item: InstructionFile | undefined) => {
    if (!item) return;
    known.add(reading.identity(item.file));
    loaded.add(item.file);
    found.push(item);
  };
  for (const folder of foldersBelow(dir, dirname(file))) {
    for (const names of [MAIN_FILES, LOCAL_FILES]) {
      const nested = firstFile(folder, names);
      if (nested && !known.has(reading.identity(nested))) give(readInstruction(nested, 'nested', reading));
    }
  }
  for (const rule of instructions.conditional) {
    if (known.has(reading.identity(rule.file))) continue;
    if (matchesPaths(rule.paths ?? [], file, ruleBase(rule.file, folders, resolve(options.userDir)), options.platform)) give(rule);
  }
  return found;
}

/** True when `file` (absolute, or relative to `base`) matches one of the glob patterns, which are relative to `base`. */
export function matchesPaths(patterns: string[], file: string, base: string, platform: NodeJS.Platform = process.platform): boolean {
  const path = pathFrom(resolve(base), resolve(base, file));
  if (!path) return false;
  const fold = caseFolder(platform);
  const globs = (pattern: string) => (pattern.length > MAX_PATTERN_LENGTH ? [] : expandBraces(fold(pattern.replace(/\\/g, '/'))));
  return patterns.some((pattern) => globs(pattern).some((glob) => globMatches(glob, fold(path))));
}

/** What reading the files for one working folder needs, and where it notes the imports it left out. */
interface Reading {
  /** Files in these folders are imported without asking: the project root and the user's folder, as real paths. */
  open: string[];
  /** The user's folder, as a real path: from it only instructions are imported without asking (see `isInstructionText`). */
  userDir: string;
  allowImport: InstructionOptions['allowImport'];
  maxFileBytes: number;
  maxChars: number;
  skipped: Instructions['skipped'];
  /** A path is on Windows: a path with two backslashes in front names another computer. */
  windows: boolean;
  /** Case as it counts in paths of the system. */
  fold: (path: string) => string;
  /** One spelling for every way of writing a file's path, for telling whether two paths mean the same file. */
  identity: (file: string) => string;
}

/** What is collected while one listed file is put together. */
interface Assembly {
  reading: Reading;
  imports: string[];
  /** Characters collected so far. Beyond the limit nothing more is imported: it would be cut off anyway. */
  length: number;
}

/** `folders` are those of `projectFolders`, the project root first; imports that are left out are added to `skipped`. */
function startReading(folders: string[], options: InstructionOptions, skipped: Instructions['skipped']): Reading {
  const platform = options.platform ?? process.platform;
  const fold = caseFolder(platform);
  const userDir = realPath(resolve(options.userDir));
  return {
    open: [...folders.slice(0, 1).map(realPath), userDir],
    userDir,
    allowImport: options.allowImport,
    maxFileBytes: options.maxFileBytes ?? MAX_FILE_BYTES,
    maxChars: options.maxChars ?? MAX_CHARS,
    skipped,
    windows: platform === 'win32',
    fold,
    identity: (file) => fold(realPath(file)),
  };
}

/** A file's real path: links followed, and spelled the way it is on disk. */
function realPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return resolve(file);
  }
}

/** On Windows upper and lower case make no difference in a path. */
function caseFolder(platform: NodeJS.Platform): (path: string) => string {
  return platform === 'win32' ? (path) => path.toLowerCase() : (path) => path;
}

/** The path of `file` from `dir` with forward slashes ('' for `dir` itself), or undefined when it is not in there. */
function pathFrom(dir: string, file: string): string | undefined {
  const path = relative(dir, file);
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
  return path.split(sep).join('/');
}

/** What a path names, following links. Undefined when it names nothing that can be read. */
function kindOf(path: string): 'file' | 'folder' | undefined {
  try {
    const info = statSync(path);
    return info.isFile() ? 'file' : info.isDirectory() ? 'folder' : undefined;
  } catch {
    return undefined;
  }
}

/** The first of the names that is a file in `dir`. */
function firstFile(dir: string, names: string[]): string | undefined {
  return names.map((name) => join(dir, name)).find((file) => kindOf(file) === 'file');
}

/**
 * True when Git takes `dir` for the root of a repository: its `.git` is a file (a worktree, a
 * submodule) or a folder with a HEAD. An empty `.git`, as the sandbox makes on Linux, is none.
 */
function isRepositoryRoot(dir: string): boolean {
  const git = join(dir, '.git');
  return kindOf(git) === 'file' || existsSync(join(git, 'HEAD'));
}

/**
 * The folders whose files apply to `cwd`, top down: from the project root (the nearest root of
 * a repository) to `cwd`. Outside a project that is `cwd` alone.
 */
function projectFolders(cwd: string): string[] {
  const folders = [cwd];
  for (let dir = cwd; !isRepositoryRoot(dir); dir = dirname(dir)) {
    if (dirname(dir) === dir) return [cwd];
    folders.unshift(dirname(dir));
  }
  return folders;
}

/** The folders below `cwd` down to `dir`, top down. None when `dir` is not below `cwd`. */
function foldersBelow(cwd: string, dir: string): string[] {
  const folders: string[] = [];
  for (const name of (pathFrom(cwd, dir) ?? '').split('/').filter(Boolean)) folders.push(join(folders.at(-1) ?? cwd, name));
  return folders;
}

/** The Markdown files below a `rules` folder, sorted by their path from it. */
function ruleFiles(dir: string, identity: Reading['identity']): string[] {
  return markdownBelow(dir, '', new Set(), identity)
    .sort()
    .map((path) => join(dir, path));
}

/** Follows links, but enters no folder twice: a link back to a folder above must not go round forever. */
function markdownBelow(dir: string, prefix: string, entered: Set<string>, identity: Reading['identity']): string[] {
  if (entered.has(identity(dir))) return [];
  entered.add(identity(dir));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const kind = kindOf(join(dir, name));
    if (kind === 'folder') return markdownBelow(join(dir, name), `${prefix}${name}/`, entered, identity);
    return kind === 'file' && name.toLowerCase().endsWith('.md') ? [`${prefix}${name}`] : [];
  });
}

/** The folder the patterns of a rule are relative to: the one that holds its `.brain/rules` (or `.claude/rules`), or the working folder for a rule of the user. */
function ruleBase(file: string, folders: string[], userDir: string): string {
  const cwd = folders[folders.length - 1]!;
  if (pathFrom(join(userDir, 'rules'), file) !== undefined) return cwd;
  return folders.find((folder) => ['.brain', '.claude'].some((kind) => pathFrom(join(folder, kind, 'rules'), file) !== undefined)) ?? cwd;
}

/** Reads one listed file. Undefined when there is nothing to give to the model: it is too large, binary, unreadable or empty. */
function readInstruction(file: string, scope: InstructionScope, reading: Reading): InstructionFile | undefined {
  const read = readText(file, reading.maxFileBytes);
  if ('problem' in read) return undefined;
  const { head, body } = scope === 'rule' ? splitHead(read.text) : { head: '', body: read.text };
  const paths = readPaths(head);
  const assembly: Assembly = { reading, imports: [], length: 0 };
  const content = expand(body, file, [reading.identity(file)], assembly).trim();
  if (!content) return undefined;
  return { file, scope, content: cut(content, reading.maxChars), ...(paths.length ? { paths } : {}), imports: assembly.imports };
}

/** The text of a file with plain line ends, or why it is not read. */
function readText(file: string, maxBytes: number): { text: string } | { problem: string } {
  try {
    if (statSync(file).size > maxBytes) return { problem: `larger than ${maxBytes} bytes` };
    const buffer = readFileSync(file);
    if (buffer.subarray(0, 8000).includes(0)) return { problem: 'looks like a binary file' };
    // The decoder also drops a byte order mark at the start.
    return { text: new TextDecoder().decode(buffer).replace(/\r\n?/g, '\n') };
  } catch (err) {
    return { problem: `cannot be read: ${(err as NodeJS.ErrnoException).message}` };
  }
}

/** Cuts a text that is longer than `max` characters and says so. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  const halved = code >= 0xd800 && code <= 0xdbff; // the cut would go through a character that takes two places
  return `${text.slice(0, halved ? max - 1 : max)}\n… [cut off: this file is longer than ${max} characters]`;
}

/** Takes the YAML head (between two `---` lines at the very top) off the text of a rule. */
function splitHead(text: string): { head: string; body: string } {
  const match = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/.exec(text);
  return match ? { head: match[1] ?? '', body: text.slice(match[0].length) } : { head: '', body: text };
}

/** The glob patterns in the `paths` field of a rule's head: `paths: a, b`, `paths: [a, "b"]` or a list of `- item` lines. */
function readPaths(head: string): string[] {
  const lines = head.split('\n');
  const at = lines.findIndex((line) => /^paths[ \t]*:/.test(line));
  if (at < 0) return [];
  const value = withoutComment(lines[at]!.slice(lines[at]!.indexOf(':') + 1));
  if (value) return patternsIn(value.replace(/^\[(.*)\]$/, '$1'));
  const patterns: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const item = /^[ \t]*-(?:[ \t]+(.*))?$/.exec(line);
    if (item) patterns.push(...patternsIn(withoutComment(item[1] ?? '')));
    else if (withoutComment(line)) break;
  }
  return patterns;
}

/** In YAML a `#` at the start or after a space begins a comment. */
const withoutComment = (text: string) => text.replace(/(^|\s)#.*$/, '').trim();
const unquote = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, '$2');

/** The patterns in a comma-separated text. A quoted part may itself hold several. */
function patternsIn(text: string): string[] {
  return splitAtCommas(text)
    .map(unquote)
    .flatMap(splitAtCommas)
    .map((pattern) => pattern.trim())
    .filter(Boolean);
}

/** Splits at the commas that separate patterns: those inside braces or quotes belong to a pattern. */
function splitAtCommas(text: string): string[] {
  const parts = [''];
  let depth = 0;
  let quote = '';
  for (const char of text) {
    if (char === ',' && !quote && depth === 0) {
      parts.push('');
      continue;
    }
    if (quote) quote = char === quote ? '' : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '{') depth++;
    else if (char === '}') depth = Math.max(0, depth - 1);
    parts[parts.length - 1] += char;
  }
  return parts;
}

/** A stretch of a Markdown text. Inside code (a span or a fenced block) nothing is an import or a comment. */
interface Piece {
  text: string;
  code: boolean;
}

/** Splits a Markdown text into code and the rest, in order. The HTML comments that are taken out (see `commentRange`) are missing from it. */
function splitMarkdown(text: string): Piece[] {
  const pieces: Piece[] = [];
  let plain = 0; // where the text not yet put into a piece starts
  let at = 0;
  let paragraphEnd = -1;
  let close = 0; // the next `-->`, looked up when a comment opens; -1 once there is none any more
  /** Ends the plain text at `from` and goes on behind `to`. What lies between is code, or a comment that is dropped. */
  const take = (from: number, to: number, code: boolean) => {
    if (from > plain) pieces.push({ text: text.slice(plain, from), code: false });
    if (code) pieces.push({ text: text.slice(from, to), code: true });
    plain = at = to;
  };
  while (at < text.length) {
    const fence = at === 0 || text[at - 1] === '\n' ? fenceEnd(text, at) : -1;
    if (fence >= 0) {
      take(at, fence, true);
    } else if (text[at] === '\\') {
      at += 2; // an escaped character starts nothing
    } else if (text[at] === '`') {
      if (paragraphEnd < at) paragraphEnd = nextBlankLine(text, at);
      const end = spanEnd(text, at, paragraphEnd);
      if (end >= 0) take(at, end, true);
      else at = runEnd(text, at);
    } else if (close >= 0 && text.startsWith('<!--', at)) {
      if (close < at + 4) close = text.indexOf('-->', at + 4);
      const range = close < 0 ? undefined : commentRange(text, at, close + 3);
      if (range) take(range[0], range[1], false);
      else at += 4;
    } else {
      at++;
    }
  }
  if (plain < text.length) pieces.push({ text: text.slice(plain), code: false });
  return pieces;
}

/** The end of the line that holds position `at`. */
function lineEnd(text: string, at: number): number {
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end;
}

/**
 * Where the fenced code block that opens on the line starting at `at` ends: with its closing line,
 * or with the text when it is never closed. -1 when the line opens none.
 */
function fenceEnd(text: string, at: number): number {
  let end = lineEnd(text, at);
  const open = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(text.slice(at, end));
  if (!open || (open[1]!.startsWith('`') && open[2]!.includes('`'))) return -1;
  const close = new RegExp(`^[ \\t>]*${open[1]![0]}{${open[1]!.length},}[ \\t]*$`);
  while (end < text.length) {
    const start = end + 1;
    end = lineEnd(text, start);
    if (close.test(text.slice(start, end))) return end;
  }
  return text.length;
}

/** The end of the run of backticks at `at`. */
function runEnd(text: string, at: number): number {
  let end = at;
  while (text[end] === '`') end++;
  return end;
}

/** Where the paragraph around `at` ends: at the next empty line, or with the text. */
function nextBlankLine(text: string, at: number): number {
  const blank = /\n[ \t]*\n/g;
  blank.lastIndex = at;
  return blank.exec(text)?.index ?? text.length;
}

/** Where the code span that opens with the backticks at `at` ends: behind the next run of as many backticks before `stop`. -1 when there is none. */
function spanEnd(text: string, at: number, stop: number): number {
  const open = runEnd(text, at);
  const run = /`+/g;
  run.lastIndex = open;
  for (let match = run.exec(text); match && match.index < stop; match = run.exec(text)) {
    if (match[0].length === open - at) return run.lastIndex;
  }
  return -1;
}

/**
 * What goes when the HTML comment from `at` to `end` is taken out: its whole lines when nothing else
 * stands on them. Undefined when it stays: only a comment that starts a line is a note for the people
 * who look after the file. Inside a sentence it is part of what the sentence says.
 */
function commentRange(text: string, at: number, end: number): [from: number, to: number] | undefined {
  let lineStart = at;
  while (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t') lineStart--;
  if (lineStart > 0 && text[lineStart - 1] !== '\n') return undefined;
  const rest = /[ \t]*(?:\n|$)/y;
  rest.lastIndex = end;
  return rest.test(text) ? [lineStart, rest.lastIndex] : [at, end];
}

/** The text of `file` with its imports put in and its HTML comments taken out. `chain` names the files being imported, from the listed file down to this one. */
function expand(text: string, file: string, chain: string[], assembly: Assembly): string {
  let out = '';
  for (const piece of splitMarkdown(text)) {
    if (piece.code) assembly.length += piece.text.length;
    out += piece.code ? piece.text : withImports(piece.text, file, chain, assembly);
  }
  return out;
}

/** Puts each imported file in the place of its `@path` in a stretch of text without code. What is not imported stays as it is. */
function withImports(text: string, file: string, chain: string[], assembly: Assembly): string {
  let out = '';
  let done = 0;
  const copy = (to: number) => {
    out += text.slice(done, to);
    assembly.length += to - done;
    done = to;
  };
  for (const match of text.matchAll(IMPORT)) {
    copy(match.index);
    const imported = importFile(match[1]!, file, chain, assembly);
    if (!imported) continue;
    out += imported.text;
    done += 1 + imported.used;
  }
  copy(text.length);
  return out;
}

/**
 * Whether a file of the user's folder (its path there) holds instructions, so that it may be
 * imported without asking: text and Markdown, but not what brain keeps there of conversations and
 * of what happened. The config, the sign-ins and the keys of plugins are never among them.
 */
function isInstructionText(path: string): boolean {
  return /\.(md|markdown|txt)$/i.test(path) && !/^(sessions|checkpoints|audit)([\\/]|$)/i.test(path);
}

/**
 * Reads the file that `@raw` imports. Gives its text and how many characters of `raw` are its path.
 * Undefined when the text stays as it is: it names no file, goes too deep or in a circle, or the file is left out.
 */
function importFile(raw: string, importedBy: string, chain: string[], assembly: Assembly): { text: string; used: number } | undefined {
  const { reading } = assembly;
  if (raw.startsWith('"') || chain.length > MAX_IMPORT_DEPTH || assembly.length > reading.maxChars) return undefined;
  /** `real` is where the file really is, as far as that may be looked up. */
  const mayImport = (file: string, real: string) =>
    reading.open.some((dir) => {
      const path = pathFrom(dir, real);
      return path !== undefined && (dir !== reading.userDir || isInstructionText(path));
    }) || Boolean(reading.allowImport?.(file, importedBy));
  // On Windows a path with two backslashes (or slashes) in front names another computer. Even asking whether
  // the file exists calls that computer and tells it who is asking, so that needs permission first.
  const written = importPath(raw, importedBy);
  if (reading.windows && /^[\\/]{2}/.test(raw) && !mayImport(written, written)) return leaveOut(reading, written, importedBy, 'on another computer and not allowed');
  const target = importTarget(raw, importedBy);
  if (!target) return undefined;
  const { file, used } = target;
  const real = realPath(file);
  if (chain.includes(reading.fold(real))) return undefined;
  if (!mayImport(file, real)) return leaveOut(reading, file, importedBy, 'outside the project and not allowed');
  const read = readText(file, reading.maxFileBytes);
  if ('problem' in read) return leaveOut(reading, file, importedBy, read.problem);
  if (!assembly.imports.includes(file)) assembly.imports.push(file);
  return { text: expand(read.text, file, [...chain, reading.fold(real)], assembly).trim(), used };
}

/** Notes an import that is left out, once for each place it stands in. */
function leaveOut(reading: Reading, file: string, importedBy: string, reason: string): undefined {
  const noted = reading.skipped.some((item) => item.file === file && item.importedBy === importedBy);
  if (!noted) reading.skipped.push({ file, importedBy, reason });
  return undefined;
}

/**
 * The file an import names, and how many characters of `raw` are its path. Punctuation at the end
 * belongs to the sentence when there is a file without it but none with it.
 */
function importTarget(raw: string, importedBy: string): { file: string; used: number } | undefined {
  for (let used = raw.length; used > 0 && used >= raw.length - MAX_TRAILING; used--) {
    const file = importPath(raw.slice(0, used), importedBy);
    if (kindOf(file) === 'file') return { file, used };
    if (!'.,;:)]'.includes(raw[used - 1]!)) break;
  }
  return undefined;
}

/** Where an import points: `~/` is the home folder, anything else is taken from the folder of the importing file. */
function importPath(path: string, importedBy: string): string {
  const plain = path.replace(/\\ /g, ' ');
  return plain.startsWith('~/') ? join(homedir(), plain.slice(2)) : resolve(dirname(importedBy), plain);
}
