import type { HostApi } from '../protocol.js';
import { startChat } from './chat.js';

/** The script the chat window loads: VS Code gives it its handle on the extension once. */
declare function acquireVsCodeApi(): HostApi;

startChat(window, acquireVsCodeApi());
