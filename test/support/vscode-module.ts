import { FakeEditor } from './fake-vscode.js';

/**
 * Stands in for the module `vscode`, which only exists inside the editor: `vitest.config.ts`
 * points the name there, so `vscode-extension/src/extension.ts` loads this in the tests.
 * `editor` is the window it belongs to, for a test to look at.
 */

export const editor = new FakeEditor([]);

export const { Uri, Range, Position, TabInputText, TabInputTextDiff, DiagnosticSeverity, env, window, workspace, languages, commands } = editor.api;
