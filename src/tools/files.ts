import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { QUIET_GIT } from '../git-config.js';

const execFileAsync = promisify(execFile);

/** A tool call that cannot be carried out as made. The message tells the model what to do instead. */
export class ToolError extends Error {}

/** A change that edit_file cannot make as asked. */
export class EditError extends ToolError {}

/** Never worth searching: version control data, installed packages and caches. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', '.gradle', '.idea']);

/** Converts a glob (`*`, `**`, `?`, `{a,b}`) into a RegExp matching forward-slash paths. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; ) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 3;
      } else {
        re += '.*';
        i += 2;
      }
    } else if (c === '*') {
      re += '[^/]*';
      i++;
    } else if (c === '?') {
      re += '[^/]';
      i++;
    } else if (c === '{') {
      re += '(?:';
      depth++;
      i++;
    } else if (c === '}' && depth > 0) {
      re += ')';
      depth--;
      i++;
    } else if (c === ',' && depth > 0) {
      re += '|';
      i++;
    } else {
      re += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
      i++;
    }
  }
  return new RegExp(`^${re}$`);
}

/** A pattern without a slash (e.g. `*.ts`) matches the file name at any depth. */
export function globMatcher(pattern: string): (relPath: string) => boolean {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const re = globToRegExp(normalized);
  if (normalized.includes('/')) return (p) => re.test(p);
  return (p) => re.test(p.slice(p.lastIndexOf('/') + 1));
}

/** Yields files below `root` as forward-slash relative paths, skipping the directories in SKIP_DIRS. */
export async function* walk(root: string, maxFiles = 20000): AsyncGenerator<string> {
  let count = 0;
  const stack: string[] = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const dirs: string[] = [];
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) dirs.push(child);
      } else if (entry.isFile()) {
        yield child;
        if (++count >= maxFiles) return;
      }
    }
    for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]!);
  }
}

/**
 * The files below `root` that belong to the project, as forward-slash relative paths.
 * Inside a Git repository this honors .gitignore, unless `respectGitignore` is false; elsewhere it walks the directory.
 */
export async function listFiles(root: string, maxFiles = 50_000, respectGitignore = true): Promise<string[]> {
  try {
    // Listing starts nothing the repository's config names: it runs without a question, also in plan mode.
    const args = [...QUIET_GIT, 'ls-files', '--cached', '--others', ...(respectGitignore ? ['--exclude-standard'] : []), '-z'];
    const { stdout } = await execFileAsync('git', args, {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10_000,
      windowsHide: true,
    });
    const files = stdout.split('\0').filter(Boolean);
    if (files.length) return files.slice(0, maxFiles);
  } catch {
    // not a repository, or git is missing
  }
  const files: string[] = [];
  for await (const file of walk(root, maxFiles)) files.push(file);
  return files;
}

export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** Caps tool output so one result cannot flood the model's context. */
export function clip(text: string, max = 30000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated, ${text.length - max} more characters]`;
}

/**
 * Replaces `oldText` with `newText`. Falls back to CRLF line endings when the
 * file uses them and the model sent LF. Throws with a message meant for the model.
 */
export function applyEdit(content: string, oldText: string, newText: string, replaceAll = false): string {
  if (oldText === newText) throw new EditError('old_string and new_string are identical.');
  if (oldText === '') throw new EditError('old_string must not be empty. Use write_file to create a file.');
  let from = oldText;
  let to = newText;
  if (!content.includes(from) && content.includes('\r\n')) {
    from = oldText.replace(/\r?\n/g, '\r\n');
    to = newText.replace(/\r?\n/g, '\r\n');
  }
  const count = content.split(from).length - 1;
  if (count === 0) throw new EditError('old_string was not found in the file. Read the file again and match it exactly.');
  if (count > 1 && !replaceAll) {
    throw new EditError(`old_string occurs ${count} times. Add surrounding lines to make it unique, or set replace_all.`);
  }
  return replaceAll ? content.split(from).join(to) : content.replace(from, () => to);
}
