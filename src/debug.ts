import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * `--debug [categories]` and `--debug-file <file>`: what brain does behind the scenes (hooks,
 * MCP servers, settings, requests), written to stderr or to a file. Categories are separated
 * by commas; one with a "!" in front is left out: `--debug "hooks,mcp"`, `--debug "!statusline"`.
 */

let enabled = false;
let only: Set<string> | undefined;
let except = new Set<string>();
let file: string | undefined;

/** Switches the log on. */
export function enableDebug(filter: string | undefined, target?: string): void {
  enabled = true;
  file = target;
  const parts = (filter ?? '').split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  const wanted = parts.filter((part) => !part.startsWith('!'));
  only = wanted.length ? new Set(wanted) : undefined;
  except = new Set(parts.filter((part) => part.startsWith('!')).map((part) => part.slice(1)));
  if (file) {
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch {
      // written to stderr then
    }
  }
}

/** True when the log is on for this category. */
export function debugging(category: string): boolean {
  return enabled && !except.has(category) && (!only || only.has(category));
}

/** Writes a line to the log, if it is on for the category. */
export function debug(category: string, message: string): void {
  if (!debugging(category)) return;
  const line = `[${new Date().toISOString()}] [${category}] ${message}\n`;
  if (file) {
    try {
      appendFileSync(file, line);
      return;
    } catch {
      // fall through to stderr
    }
  }
  process.stderr.write(line);
}
