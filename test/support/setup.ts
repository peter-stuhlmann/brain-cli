import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { useKeychain } from '../../src/keychain.js';

// Every test file gets a folder of its own for what brain keeps (usage, sessions, prices, …), so that
// files running at the same time never see what another one wrote. The real ~/.brain is never used.
const configDir = mkdtempSync(join(tmpdir(), 'brain-vitest-'));
process.env.BRAIN_CONFIG_DIR = configDir;
afterAll(() => rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// Tests never read or write the keychain of the system: those about it put a stand-in in its place.
useKeychain(null);
