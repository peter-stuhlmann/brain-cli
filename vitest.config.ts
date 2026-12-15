import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The module `vscode` only exists inside the editor; the extension gets a stand-in in the tests.
    alias: { vscode: fileURLToPath(new URL('./test/support/vscode-module.ts', import.meta.url)) },
  },
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/support/setup.ts'],
    // Tests must never read or write the real ~/.brain: point every test process at a throwaway folder
    // (and test/support/setup.ts gives each test file one of its own).
    env: {
      BRAIN_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'brain-vitest-')),
      BRAIN_PROFILE: '',
      BRAIN_PROVIDER: '',
      BRAIN_MODEL: '',
      BRAIN_BASE_URL: '',
      BRAIN_API_KEY: '',
      // Tests never fetch the public price list; those about it name a server of their own.
      BRAIN_PRICE_LIST_URL: 'off',
      // Nor do they keep the audit record, which would show up in the folders they look at; those about it switch it on.
      BRAIN_AUDIT_LOG: '0',
      // What Claude Code's own variables say must not change the tests, when they run inside a session of Claude Code.
      BRAIN_ENABLE_TASKS: '',
      CLAUDE_CODE_ENABLE_TASKS: '',
      BRAIN_TASK_LIST_ID: '',
      CLAUDE_CODE_TASK_LIST_ID: '',
      CLAUDE_CONFIG_DIR: '',
    },
    // Starting a program (Node, PowerShell) takes several times as long on Windows: a test that
    // starts brain or a hook again and again needs the room there, also on a busy computer.
    testTimeout: process.platform === 'win32' ? 60_000 : 30_000,
    // `npm run coverage` measures how much of the source the tests run, and fails below 100 %:
    // brain itself and the VS Code extension.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'vscode-extension/src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'json', 'html'],
      reportsDirectory: 'coverage',
      reportOnFailure: true,
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
});
