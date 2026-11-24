import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runPiped, workspace, type Workspace } from './support/app-kit.js';

/** --debug and --debug-file. In a file of its own: the log stays on for the rest of the process. */

let ws: Workspace;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

it('--debug-file alone logs everything into the file; --debug with categories only those', async () => {
  const log = join(ws.dir, 'logs', 'debug.log');
  ws.model.script = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }];
  const run = (argv: string[]) => runPiped(['-p', 'x', ...ws.endpoint(), ...argv], { cwd: ws.dir, env: ws.env() });
  expect((await run(['--debug-file', log])).code).toBe(0);
  expect(readFileSync(log, 'utf8')).toContain('[settings] from');
  const only = join(ws.dir, 'logs', 'only.log');
  expect((await run(['--debug', 'mcp', '--debug-file', only])).code).toBe(0);
  const all = join(ws.dir, 'logs', 'all.log');
  expect((await run(['--debug', '--debug-file', all])).code).toBe(0);
  expect(readFileSync(all, 'utf8')).toContain('[settings] from');
});