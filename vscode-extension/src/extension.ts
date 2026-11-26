import * as vscode from 'vscode';
import { create, type Bridge } from './bridge.js';
import type { ExtensionContextLike } from './editor-api.js';

/**
 * What VS Code loads. The module `vscode` only exists inside the editor; handing it to
 * `create` is where the compiler checks that the real API is what the bridge expects.
 */

export { create };

let running: Bridge | undefined;

/** Called by VS Code when the window has started. */
export async function activate(context: ExtensionContextLike): Promise<void> {
  running = create(vscode);
  await running.activate(context);
}

/** Called by VS Code when the window closes or the extension is switched off. */
export async function deactivate(): Promise<void> {
  const bridge = running;
  running = undefined;
  await bridge?.deactivate();
}
