/**
 * The words the language server modules share: how a server is configured, what brain hands
 * out about code (places, symbols, problems), and the error that says what went wrong.
 */

export interface LspServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Which files the server handles, and as which language: { ".ts": "typescript", ".tsx": "typescriptreact" }. */
  extensionToLanguage: Record<string, string>;
  initializationOptions?: unknown;
}

/** A place in a file. Lines and columns are 1-based, as an editor shows them. The end is the place just behind the last character. */
export interface LspLocation {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface LspSymbol {
  name: string;
  kind: string;
  file: string;
  line: number;
  column: number;
  /** The symbol this one is inside of, such as the class of a method. */
  container?: string;
}

export interface LspDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
  code?: string;
}

/** Something about a language server went wrong; the message says what, for the user and the model. */
export class LspError extends Error {}

/** The message of a failure, whatever was thrown. */
export const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));
