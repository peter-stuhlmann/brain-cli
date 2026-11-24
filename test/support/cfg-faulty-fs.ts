import type * as fs from 'node:fs';
import { resolve } from 'node:path';

/**
 * Reading a file can fail after it was found: it is removed or locked meanwhile. Tests make that
 * happen with a mocked `node:fs` whose `readFileSync` fails for the files named here:
 *
 *     vi.mock('node:fs', async (original) => (await import('./support/cfg-faulty-fs.js')).withFaults(await original()));
 */
const failing = new Map<string, NodeJS.ErrnoException>();

/** Makes reading `file` fail with an error of that code until `healAll` is called. */
export function failReading(file: string, code = 'EBUSY'): void {
  failing.set(resolve(file), Object.assign(new Error(`${code}: resource busy or locked, open '${file}'`), { code }));
}

/** Reading works again for every file. */
export function healAll(): void {
  failing.clear();
}

/** `node:fs` with a `readFileSync` that fails for the files given to `failReading`. */
export function withFaults(real: typeof fs): typeof fs & { default: typeof fs } {
  const readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const error = typeof path === 'string' ? failing.get(resolve(path)) : undefined;
    if (error) throw error;
    return (real.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  return { ...real, readFileSync, default: { ...real, readFileSync } };
}
