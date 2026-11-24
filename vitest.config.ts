import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Tests must never read or write the real ~/.brain: point every test process at a throwaway folder.
    env: {
      BRAIN_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'brain-vitest-')),
      BRAIN_PROFILE: '',
      BRAIN_PROVIDER: '',
      BRAIN_MODEL: '',
      BRAIN_BASE_URL: '',
      BRAIN_API_KEY: '',
    },
    testTimeout: 30_000,
    // `npm run coverage` measures how much of the source the tests run, and fails below 100 %.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'json', 'html'],
      reportsDirectory: 'coverage',
      reportOnFailure: true,
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
});
