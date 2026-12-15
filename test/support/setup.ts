import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { useKeychain } from '../../src/keychain.js';

// Every test file gets a folder of its own for what brain keeps (usage, sessions, prices, …), so that
// files running at the same time never see what another one wrote. The real ~/.brain is never used.
const configDir = mkdtempSync(join(tmpdir(), 'brain-vitest-'));
process.env.BRAIN_CONFIG_DIR = configDir;
afterAll(() => rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// Tests never read or write the keychain of the system: those about it put a stand-in in its place.
useKeychain(null);

// With BRAIN_TEST_TRACE (CI sets it) the start and the end of every test are written to that file, at
// once: a test that holds a whole run up, where even the timeout of vitest does not come, shows as begun and never ended.
const trace = process.env.BRAIN_TEST_TRACE;
if (trace) {
  const name = (task: { name: string; file?: { name: string } }) => `${task.file?.name ?? ''} > ${task.name}`;
  beforeEach(({ task }) => appendFileSync(trace, `start ${name(task)}\n`));
  afterEach(({ task }) => appendFileSync(trace, `end ${name(task)}\n`));
}
