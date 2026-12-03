import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ClaudeFolders } from './claude-files.js';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { configDir } from './config.js';
import { instructionsFor, loadInstructions, type InstructionFile, type InstructionOptions, type Instructions } from './instructions.js';

/**
 * What the model is told before a conversation besides brain's own instructions: the
 * instruction files (AGENTS.md, or CLAUDE.md where there is none) of the computer, the user
 * and the project, the rules in `.brain/rules/`, and the notes the model keeps for itself
 * about a project (its memory). Files in sub-folders and rules for certain paths are added
 * once the model works with a file there.
 */

/** The lines of MEMORY.md that are given at the start, and the most text. */
export const MEMORY_LINES = 200;
export const MEMORY_BYTES = 25_000;

const SCOPE_TITLE: Record<InstructionFile['scope'], string> = {
  managed: 'Instructions of the administrator of this computer, which apply to every session',
  user: 'Instructions from the user that apply to every project',
  project: 'Instructions for this project',
  local: 'Personal instructions of the user for this project',
  rule: 'A rule',
  nested: 'Instructions for the files in this folder',
};

/** A file the user agreed to import although it is outside the project, remembered across sessions. */
const trustFile = () => join(configDir(), 'trusted-imports.json');

function trustedImports(): Set<string> {
  try {
    const list = JSON.parse(readFileSync(trustFile(), 'utf8')) as unknown;
    return new Set(Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Remembers that these files may be imported from now on. */
export function trustImports(files: string[]): void {
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(trustFile(), `${JSON.stringify([...new Set([...trustedImports(), ...files])], null, 2)}\n`);
  } catch {
    // asked again next time
  }
}

/**
 * The folder of the notes the model keeps about a project. A worktree that brain made shares
 * the notes of its repository, since it is the same project.
 */
export function memoryDirFor(cwd: string, base = join(configDir(), 'projects'), platform: NodeJS.Platform = process.platform): string {
  return join(projectFolderFor(cwd, base, platform), 'memory');
}

/** The file in the folder of a project that names the project it belongs to. */
const OWNER_FILE = 'project';

/**
 * The folder of a project in brain's own folder (its notes, its scheduled prompts), named after
 * its path. Two paths can come to the same name ("/a/b-c" and "/a-b/c"), so the folder notes
 * whose it is, and another project gets one of its own: it must not read the notes of the first.
 */
export function projectFolderFor(cwd: string, base = join(configDir(), 'projects'), platform: NodeJS.Platform = process.platform): string {
  const project = resolve(cwd).replace(/[\\/]\.brain[\\/]worktrees[\\/][^\\/]+([\\/].*)?$/, '');
  // The root of the disk ("/") leaves no name: it is called "root".
  const name = project
    .replace(/[:\\/]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^$/, 'root');
  const folder = join(base, name);
  const marker = join(folder, OWNER_FILE);
  let owner = ownerOf(marker);
  if (owner === undefined) {
    try {
      // The first project to come claims the folder, also one that has notes from before it was marked.
      // Only below a base that is there: brain's own folder is not made just for this.
      if (!existsSync(folder)) mkdirSync(folder);
      writeFileSync(marker, `${project}\n`, { flag: 'wx' });
      return folder;
    } catch {
      // Another session claimed it at the same moment, or brain's folder cannot be written.
      owner = ownerOf(marker);
    }
  }
  // Windows does not tell C:\Work from c:\work.
  const key = platform === 'win32' ? project.toLowerCase() : project;
  if (owner === undefined || (platform === 'win32' ? owner.toLowerCase() : owner) === key) return folder;
  return `${folder}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
}

/** The project a folder of `projectFolderFor` was claimed by; undefined while it is nobody's. */
function ownerOf(marker: string): string | undefined {
  try {
    return readFileSync(marker, 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** A file as the model is told about it: its path relative to the project where it is inside. */
function shown(file: string, cwd: string): string {
  const path = relative(cwd, file);
  return path.startsWith('..') || isAbsolute(path) ? file : path.replace(/\\/g, '/');
}

/** One instruction file as a part of the model's instructions. */
function describeInstruction(item: InstructionFile, cwd: string): string {
  const title = item.scope === 'rule' && item.paths?.length ? `A rule for the files ${item.paths.join(', ')}` : SCOPE_TITLE[item.scope];
  return `${title} (from ${shown(item.file, cwd)}):\n${item.content}`;
}

export interface MemoryOptions {
  /** The folder of the administrator's files. */
  managedDir?: string;
  /** Notes the model keeps about the project; undefined switches them off. */
  memoryDir?: string;
  /** Told whenever a file is given to the model, for the hook "InstructionsLoaded". */
  onLoaded?: (item: InstructionFile, reason: 'session_start' | 'nested_traversal' | 'path_glob_match') => void;
  /** Claude Code's folders that are read as well (see claude-files.ts). */
  claude?: ClaudeFolders;
}

/** The standing instructions of a session, and what is added to them while the model works. */
export class StandingInstructions {
  private found: Instructions;
  private given = new Set<string>();
  private options: InstructionOptions;

  constructor(
    private cwd: string,
    private memory: MemoryOptions = {},
  ) {
    this.options = this.readOptions();
    this.found = loadInstructions(cwd, this.options);
    for (const item of this.found.always) this.memory.onLoaded?.(item, 'session_start');
  }

  private readOptions(): InstructionOptions {
    const trusted = trustedImports();
    return { userDir: configDir(), managedDir: this.memory.managedDir, allowImport: (file) => trusted.has(resolve(file)), claude: this.memory.claude };
  }

  /** Reads the files again, e.g. after they were edited (/memory) or the session moved to another folder. */
  reload(cwd = this.cwd): void {
    this.cwd = cwd;
    this.options = this.readOptions();
    this.found = loadInstructions(cwd, this.options);
    this.given.clear();
  }

  /** The files that apply from the start. */
  get files(): InstructionFile[] {
    return this.found.always;
  }

  /** Imports that were left out because they point outside the project, for asking the user once. */
  get outsideImports(): Array<{ file: string; importedBy: string; reason: string }> {
    return this.found.skipped;
  }

  /** Where the notes of the model are, if it keeps any. */
  get memoryDir(): string | undefined {
    return this.memory.memoryDir;
  }

  /** The parts of the model's instructions, in order. */
  prompt(): string[] {
    const parts = this.found.always.map((item) => describeInstruction(item, this.cwd));
    if (this.memory.memoryDir) parts.push(memoryPrompt(this.memory.memoryDir));
    return parts;
  }

  /**
   * What applies in addition now that the model works with `file`: instruction files of the
   * folders down to it, and rules for its path. Each is given once per conversation.
   */
  forFile(file: string): string | undefined {
    const added = instructionsFor(file, this.cwd, this.found, this.given, this.options);
    if (!added.length) return undefined;
    for (const item of added) this.memory.onLoaded?.(item, item.scope === 'nested' ? 'nested_traversal' : 'path_glob_match');
    return added.map((item) => describeInstruction(item, this.cwd)).join('\n\n');
  }

  /** A new conversation hears everything from the start again. */
  forget(): void {
    this.given.clear();
  }
}

/** What the model is told about its notes: where they are, how to keep them, and what they say so far. */
function memoryPrompt(dir: string): string {
  const index = join(dir, 'MEMORY.md');
  let notes = '';
  try {
    notes = readFileSync(index, 'utf8').slice(0, MEMORY_BYTES).split('\n').slice(0, MEMORY_LINES).join('\n').trim();
  } catch {
    // none yet
  }
  return [
    `You keep notes about this project for later sessions in the folder ${dir}. You may read and write there without asking.`,
    `MEMORY.md is the index and is given to you at the start of every session (its first ${MEMORY_LINES} lines); put details into further files there and link them from it.`,
    'Write down what will save you time next time and cannot be seen in the code: how the user wants things done, decisions and their reasons, where things are, commands that work, pitfalls.',
    'Keep entries short and dated, correct or remove what turns out to be wrong, and never write down secrets. When the user asks you to remember something, write it there.',
    notes ? `Your notes so far (MEMORY.md):\n${notes}` : 'There are no notes yet.',
  ].join(' ');
}

/** The folder a path names, for asking which instructions apply: the file's own folder, or the folder itself. */
export function folderOf(path: string): string {
  return /[\\/]$/.test(path) ? path : dirname(path);
}
