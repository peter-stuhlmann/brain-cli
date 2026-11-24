import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';

/**
 * A folder of its own for each test, removed afterwards, and `BRAIN_CONFIG_DIR` pointed at a
 * folder inside it, so that nothing a test does reaches the real `~/.brain`.
 */
export interface Scratch {
  /** The folder of the running test. */
  readonly root: string;
  /** `BRAIN_CONFIG_DIR` of the running test: `<root>/config`. */
  readonly config: string;
  /** A path below the test folder. */
  at(...parts: string[]): string;
  /** Writes a file below the test folder, with the folders it needs, and gives its full path. */
  write(path: string, content: string | Buffer): string;
  /** Makes a folder below the test folder and gives its full path. */
  folder(...parts: string[]): string;
}

/** Sets up a scratch folder before each test of the file that calls it. */
export function useScratch(prefix = 'brain-cfg-'): Scratch {
  let root = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), prefix));
    vi.stubEnv('BRAIN_CONFIG_DIR', join(root, 'config'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const at = (...parts: string[]) => join(root, ...parts);
  return {
    get root() {
      return root;
    },
    get config() {
      return join(root, 'config');
    },
    at,
    write(path, content) {
      const file = at(path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    folder(...parts) {
      const dir = at(...parts);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  };
}
