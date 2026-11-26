import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ModelMessage } from 'ai';
import { configDir } from './config.js';
import { emptyUsage, type Usage } from './usage.js';
import { isRecord } from './values.js';

/** A saved conversation. One JSON file per session in `~/.brain/sessions`. */
export interface Session {
  id: string;
  /** The directory the session was started in. */
  cwd: string;
  created: string;
  updated: string;
  /** The first message, shortened; shown when choosing a session. */
  title: string;
  model: string;
  messages: ModelMessage[];
  usage: Usage;
  /** What the conversation cost in US dollars, and the models whose price was not known. Older versions did not keep it. */
  cost?: { usd: number; unpriced: string[] };
  /** The name the user gave the conversation (/rename, --name), if any. */
  name?: string;
  /** The conversation this one was branched off from (/branch, --fork-session). */
  parent?: string;
}

/** At most this many saved sessions are kept, the newest ones. */
const KEEP_SESSIONS = 200;

/** The session with that id, or else the newest one of that name or whose id starts so (for `--resume <id or name>`). */
export function findSession(idOrName: string, cwd?: string): Session | undefined {
  const exact = loadSession(idOrName);
  if (exact) return exact;
  const wanted = idOrName.trim().toLowerCase();
  return listSessions(cwd, KEEP_SESSIONS).find((session) => session.name?.toLowerCase() === wanted || session.id.startsWith(idOrName));
}

/** The folder of the saved sessions. */
export function sessionsDir(): string {
  return join(configDir(), 'sessions');
}

/**
 * The saved sessions with the time each was last changed, the newest first. Files of other kinds
 * (`*.files.json` of older versions) and entries that cannot be looked at are left out.
 */
function savedSessions(): Array<{ id: string; time: number }> {
  let names: string[];
  try {
    names = readdirSync(sessionsDir());
  } catch {
    return [];
  }
  const found: Array<{ id: string; time: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.files.json')) continue;
    try {
      found.push({ id: name.slice(0, -'.json'.length), time: statSync(join(sessionsDir(), name)).mtimeMs });
    } catch {
      // gone meanwhile, or a link to nothing
    }
  }
  return found.sort((a, b) => b.time - a.time);
}

/** Ids sort by time: "20261122-153012-k3f9". */
export function newSessionId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}-${Math.random().toString(36).slice(2, 6)}`;
}

/** The file a session is saved in. */
export const sessionFile = (id: string) => join(sessionsDir(), `${id}.json`);
/** The file the checkpoints of a session are kept in: the contents of files from before they were changed. */
const checkpointFile = (id: string) => join(configDir(), 'checkpoints', `${id}.json`);

/**
 * The state before one message of the user: where the conversation stood, and what the files
 * that were changed while the model worked on that message held before (null: it did not exist).
 */
export interface Checkpoint {
  /** How many messages the conversation had before this one. */
  at: number;
  /** The message, shortened, for choosing the checkpoint. */
  prompt: string;
  /** The message in full, to put back into the input line. */
  text: string;
  time: string;
  files: Record<string, string | null>;
}

/** At most this many checkpoints are kept per session, the newest ones. */
export const MAX_CHECKPOINTS = 100;

/**
 * Writes a file of a session so that it is never half written: first to a file of its own, then
 * moved into place. Failures are ignored: saving must never break a conversation.
 */
function writeWhole(file: string, text: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    // A conversation may hold secrets: only the user may read it.
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // the session goes on unsaved
  }
}

/** Reads a JSON file; undefined when it is not there or not JSON. */
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Writes the checkpoints of a session, the newest `MAX_CHECKPOINTS` of them. */
export function saveCheckpoints(id: string, checkpoints: Checkpoint[]): void {
  writeWhole(checkpointFile(id), JSON.stringify(checkpoints.slice(-MAX_CHECKPOINTS)));
}

/** The checkpoints of a session; those that cannot be used are left out. */
export function loadCheckpoints(id: string): Checkpoint[] {
  const raw = readJson(checkpointFile(id));
  if (!Array.isArray(raw)) return [];
  // An entry with a position and files is taken as written: brain wrote it.
  return raw.filter((entry): entry is Checkpoint => isRecord(entry) && typeof entry.at === 'number' && isRecord(entry.files));
}

/** Removes a saved session and what belongs to it. */
function deleteSession(id: string): void {
  for (const file of [sessionFile(id), checkpointFile(id)]) {
    try {
      unlinkSync(file);
    } catch {
      // not there
    }
  }
}

/** Removes the sessions that were last changed more than `days` days ago. Returns how many. */
export function removeOldSessions(days: number, now = Date.now()): number {
  if (!(days > 0)) return 0;
  const old = savedSessions().filter(({ time }) => now - time >= days * 86_400_000);
  for (const { id } of old) deleteSession(id);
  return old.length;
}

/** Writes the session. */
export function saveSession(session: Session): void {
  writeWhole(sessionFile(session.id), JSON.stringify(session));
}

/** The saved session of that id; undefined when there is none that can be read. */
export function loadSession(id: string): Session | undefined {
  // A file with a list of messages is taken as written: brain wrote it.
  const session = readJson(sessionFile(id)) as Session | undefined;
  if (!isRecord(session) || !Array.isArray(session.messages)) return undefined;
  // Counts that older versions did not keep start at nothing.
  return { ...session, usage: { ...emptyUsage(), ...session.usage } };
}

/** The newest sessions first. With `cwd`, only those started in that directory. */
export function listSessions(cwd?: string, limit = 30): Session[] {
  const files = savedSessions();
  // Old sessions are removed so the folder does not grow forever.
  for (const old of files.slice(KEEP_SESSIONS)) deleteSession(old.id);

  const sessions: Session[] = [];
  for (const { id } of files.slice(0, KEEP_SESSIONS)) {
    const session = loadSession(id);
    if (!session || !session.messages.length || (cwd && session.cwd !== cwd)) continue;
    sessions.push(session);
    if (sessions.length >= limit) break;
  }
  return sessions;
}

/** "5 min ago", "3 h ago", "yesterday", "3 days ago". */
export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.round((now - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}
