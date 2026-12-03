/**
 * The messages between the chat window (a webview, `src/webview/`) and the extension, which
 * runs brain for it (`chat-view.ts`, `chat-session.ts`). Types only: both sides import them.
 */

/** A pasted image, as base64. */
export interface ImageData {
  data: string;
  mediaType: string;
}

/** A file the user picked to go with the message: an image goes as one, any other file as "@path". */
export interface PickedFile {
  /** What brain is told, "@path" or '@"a path"', relative to the project where it lies inside. */
  mention: string;
  /** The image itself, when the file is one brain can send to the model. */
  image?: ImageData;
}

/** An earlier conversation, for the list to pick one to go on with. */
export interface SessionSummary {
  id: string;
  title: string;
  /** When it was changed last, as an ISO date. */
  updated: string;
}

/** The requests to brain whose answers the window is told (`ToView` "control"), as brain's stream protocol names them. */
export type ControlSubtype = 'set_permission_mode' | 'set_model' | 'brain_models' | 'set_effort' | 'set_web' | 'brain_status' | 'brain_record';

/** What the chat window asks of the extension. */
export type FromView =
  | { type: 'ready' }
  | { type: 'send'; text: string; images: ImageData[] }
  /** The answer to a question of brain: `response` is what goes back on the stream. */
  | { type: 'answer'; id: string; response: Record<string, unknown> }
  | { type: 'interrupt' }
  | { type: 'setMode'; mode: string }
  | { type: 'setModel'; model: string }
  | { type: 'listModels' }
  | { type: 'setEffort'; effort: string }
  | { type: 'setWeb'; on: boolean }
  /** What the session offers now (`SessionStatus` of brain), for the controls of the window. */
  | { type: 'status' }
  /** Speech input: start recording, stop it and get what was said, or throw it away. */
  | { type: 'record'; action: 'start' | 'stop' | 'cancel' }
  /** "Upload from computer": the editor's dialog to pick files. */
  | { type: 'pickFiles' }
  | { type: 'newChat' }
  | { type: 'history' }
  | { type: 'resume'; id: string }
  | { type: 'restart' }
  | { type: 'openFile'; path: string }
  | { type: 'openLink'; url: string }
  | { type: 'findFiles'; query: string }
  | { type: 'openTerminal' };

/** What the extension tells the chat window. */
export type ToView =
  /**
   * brain was started for a new conversation, or for an earlier one (`resumed`). With `keep` it
   * goes on with the one the window shows, which stays as it is: brain had ended, and the user wrote on.
   */
  | { type: 'started'; resumed: boolean; keep: boolean }
  /** A line brain wrote on its stream, as it wrote it. */
  | { type: 'line'; line: Record<string, unknown> }
  /** brain ended; `problem` is what it said on stderr when it ended with an error. */
  | { type: 'exited'; code: number | null; problem: string }
  /** The answer to a request of the window. */
  | { type: 'control'; subtype: ControlSubtype; ok: boolean; value: Record<string, unknown>; error?: string }
  | { type: 'history'; sessions: SessionSummary[] }
  | { type: 'files'; query: string; files: string[] }
  | { type: 'picked'; files: PickedFile[] }
  /** The file in front and the lines selected in it, which brain sees too; undefined when there is none. */
  | { type: 'selection'; label: string | undefined }
  /** How many messages brain still works on, for a page that loaded again while it works. */
  | { type: 'busy'; count: number };

/** The webview's handle on its host, as `acquireVsCodeApi()` gives it (as far as the page uses it). */
export interface HostApi {
  postMessage(message: FromView): void;
}
