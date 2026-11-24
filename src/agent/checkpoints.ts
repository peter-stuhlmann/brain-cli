import { rmSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { MAX_CHECKPOINTS, type Checkpoint } from '../session.js';
import { truncate } from '../text.js';
import { AgentError, errorText } from './errors.js';

/**
 * Checkpoints: the state before each message of the user, to go back to (/rewind, /undo).
 * A checkpoint records where its message stands in the conversation and, for every file
 * the turn changed, the content the file had before (null: it did not exist).
 */

/** A path as the user is shown it: relative to the project, with forward slashes. */
const shown = (file: string, cwd: string) => relative(cwd, file).replace(/\\/g, '/');

/** Adds the checkpoint of a message that is about to be sent at position `at`, dropping the oldest beyond the limit. */
export function addCheckpoint(checkpoints: Checkpoint[], text: string, at: number): Checkpoint {
  const prompt = truncate(text.replace(/\s+/g, ' ').trim() || '(no text)', 70);
  const entry: Checkpoint = { at, prompt, text, time: new Date().toISOString(), files: {} };
  checkpoints.push(entry);
  if (checkpoints.length > MAX_CHECKPOINTS) checkpoints.shift();
  return entry;
}

/** The files changed in the checkpoints from `index` on, relative to the project. */
export function changedSince(checkpoints: Checkpoint[], index: number, cwd: string): string[] {
  const files = new Set<string>();
  for (const checkpoint of checkpoints.slice(index)) for (const file of Object.keys(checkpoint.files)) files.add(file);
  return [...files].map((file) => shown(file, cwd));
}

/** How every file changed from checkpoint `index` on was before: from the newest change back, the oldest content wins. */
export function stateBefore(checkpoints: Checkpoint[], index: number): Map<string, string | null> {
  const restored = new Map<string, string | null>();
  for (const checkpoint of checkpoints.slice(index).reverse()) for (const [file, before] of Object.entries(checkpoint.files)) restored.set(file, before);
  return restored;
}

/**
 * Puts files back to the content they had: writes it, or removes a file that did not exist.
 * Returns their paths relative to the project. `forget` is told about every file put back.
 */
export function putBack(files: Iterable<[file: string, before: string | null]>, cwd: string, forget: (file: string) => void): string[] {
  const done: string[] = [];
  for (const [file, before] of files) {
    try {
      if (before === null) rmSync(file, { force: true });
      else writeFileSync(file, before, 'utf8');
    } catch (err) {
      throw new AgentError(`${relative(cwd, file)} could not be put back: ${errorText(err)}`);
    }
    forget(file);
    done.push(shown(file, cwd));
  }
  return done;
}

/** The newest checkpoint whose message changed files, if any. */
export function lastWithChanges(checkpoints: Checkpoint[]): Checkpoint | undefined {
  return [...checkpoints].reverse().find((checkpoint) => Object.keys(checkpoint.files).length > 0);
}
