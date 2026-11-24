/**
 * The terminal layer of brain, as the rest of the program uses it. The pieces live in modules of
 * their own:
 *
 * - terminal.ts: the Terminal class, which reads the keyboard (input line, menus, views, editor)
 * - terminal-screen.ts: what the Terminal writes, and how output and the input area share the screen
 * - terminal-io.ts: the streams, environment and process the Terminal works on
 * - input-area.ts: the input area of the chat; chat-keys.ts: what the keys do there
 * - line-editor.ts: Node's line editor and the history of lines entered
 * - menu.ts, layout.ts, spinner.ts, attention.ts, external-editor.ts, vim-input.ts, escape-codes.ts
 */
export { attentionSequence, notificationSequence, type AttentionChannel } from './attention.js';
export { editorCommand } from './external-editor.js';
export type { PromptOptions, Suggestion } from './input-area.js';
export { box, preview } from './layout.js';
export { menuLines, type Choice } from './menu.js';
export type { KeyboardStream, ProcessEvents, ScreenStream, TerminalIO } from './terminal-io.js';
export { Terminal, type UiAction } from './terminal.js';
export { GLYPH, pc, theme } from './theme.js';
