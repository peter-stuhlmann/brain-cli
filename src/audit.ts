import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config.js';
import { localDay } from './usage.js';
import { isRecord } from './values.js';

/**
 * A record of what happened, for a team and for finding out later what went wrong: every tool
 * call (each command, file change, web request) with its outcome, every decision on an approval
 * and who made it, every file changed, and when sessions started and ended. One JSON line each,
 * in `~/.brain/audit/<day>.jsonl`. Long texts in it are cut short, so what files and commands
 * held stays in them, not in the record. The setting "auditLog": false switches it off; files
 * older than "cleanupPeriodDays" (30) are removed, as the saved conversations are.
 */

/** One line of the record, besides the time, the session and its folder, which every line has. */
export interface AuditEntry {
  event: 'session_start' | 'session_end' | 'tool' | 'approval' | 'file' | 'user_command';
  [field: string]: unknown;
}

/** The longest text kept in the record. */
const MAX_TEXT = 300;

export function auditDir(): string {
  return join(configDir(), 'audit');
}

/** A value with every long text in it cut short. */
export function shortened(value: unknown): unknown {
  if (typeof value === 'string') return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… (${value.length} characters)` : value;
  if (Array.isArray(value)) return value.map(shortened);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shortened(inner)]));
  return value;
}

export class AuditLog {
  /** `session` says which session and folder the lines are of; it is asked at each line, as both change. */
  constructor(
    private session: () => { id: string; cwd: string },
    private now: () => Date = () => new Date(),
  ) {}

  /** Adds a line. A record that cannot be written never stops the work. */
  record(entry: AuditEntry): void {
    const at = this.now();
    const { id, cwd } = this.session();
    try {
      // Only the user may read it: it holds the commands that ran, and paths.
      mkdirSync(auditDir(), { recursive: true, mode: 0o700 });
      appendFileSync(join(auditDir(), `${localDay(at)}.jsonl`), `${JSON.stringify({ time: at.toISOString(), session: id, cwd, ...(shortened(entry) as AuditEntry) })}\n`, { mode: 0o600 });
    } catch {
      // nothing to be done about it
    }
  }

  /** The latest lines of this session (of today and the day before), oldest first. */
  latest(count: number): Array<Record<string, unknown>> {
    const { id } = this.session();
    const today = this.now();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const lines: Array<Record<string, unknown>> = [];
    for (const day of [yesterday, today]) {
      let text = '';
      try {
        text = readFileSync(join(auditDir(), `${localDay(day)}.jsonl`), 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        try {
          const entry: unknown = JSON.parse(line);
          if (isRecord(entry) && entry.session === id) lines.push(entry);
        } catch {
          // an empty or broken line
        }
      }
    }
    return lines.slice(-count);
  }
}

/** Removes the records of days longer ago than `days` (0 keeps them all). */
export function removeOldAudit(days: number, now = new Date()): void {
  if (!(days > 0)) return;
  const oldest = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
  let names: string[];
  try {
    names = readdirSync(auditDir());
  } catch {
    return;
  }
  for (const name of names) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < oldest) rmSync(join(auditDir(), name), { force: true });
}

/** One line of the record for the user: the time, and what happened. */
export function describeEntry(entry: Record<string, unknown>): string {
  const time = typeof entry.time === 'string' ? entry.time.slice(11, 19) : '';
  const text = (key: string) => (typeof entry[key] === 'string' ? entry[key] : '');
  switch (entry.event) {
    case 'tool':
      return `${time}  ${text('tool')} ${entry.ok ? 'ok' : `failed: ${text('error')}`}${text('agent') ? ` (sub-agent ${text('agent')})` : ''}`;
    case 'approval':
      return `${time}  ${entry.allowed ? 'allowed' : 'denied'} ${text('kind')}${text('subject') ? ` ${text('subject')}` : ''} (${text('how')})`;
    case 'file':
      return `${time}  ${text('change')} ${text('path')}`;
    case 'user_command':
      return `${time}  you ran: ${text('command')}`;
    default:
      return `${time}  ${String(entry.event).replace('_', ' ')}`;
  }
}
