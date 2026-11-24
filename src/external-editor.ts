import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The user's own editor ($VISUAL or $EDITOR), which can take over the terminal for a while. */

/** The command of the user's editor: $VISUAL, then $EDITOR. It may carry arguments, as in "code --wait". */
export function editorCommand(env: NodeJS.ProcessEnv): string | undefined {
  return env.VISUAL?.trim() || env.EDITOR?.trim() || undefined;
}

/** How the editor is started: a shell takes the command apart, because it may carry arguments. */
export interface EditorLaunch {
  command: string;
  args: string[];
  shell: boolean;
}

/** The way to start `command` on `file`. Outside Windows the file name is passed as an argument, so no quoting can go wrong. */
export function editorLaunch(command: string, file: string, platform: NodeJS.Platform): EditorLaunch {
  if (platform === 'win32') return { command: `${command} "${file}"`, args: [], shell: true };
  return { command: '/bin/sh', args: ['-c', `${command} "$@"`, 'sh', file], shell: false };
}

/**
 * Runs the editor on a file, with the terminal as its own, and resolves with true when it ended without an error.
 * `start` starts the process; tests give one of their own.
 */
export function runEditor(command: string, file: string, platform: NodeJS.Platform, start: typeof spawn = spawn): Promise<boolean> {
  const launch = editorLaunch(command, file, platform);
  return new Promise((resolve) => {
    const child = start(launch.command, launch.args, { shell: launch.shell, stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * Lets `edit` change a text through a file that is removed afterwards. Resolves with the text of the
 * file once `edit` resolved with true; undefined when it resolved with false or anything failed.
 */
export async function editThroughFile(text: string, suffix: string, edit: (file: string) => Promise<boolean>): Promise<string | undefined> {
  let folder: string | undefined;
  try {
    folder = mkdtempSync(join(tmpdir(), 'brain-edit-'));
    const file = join(folder, `message${suffix}`);
    writeFileSync(file, text, { mode: 0o600 });
    return (await edit(file)) ? readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}
