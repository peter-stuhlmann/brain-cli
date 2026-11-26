import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CronError, nextRun, parseCron } from './cron-expression.js';
import { errorMessage } from './text.js';

/**
 * Scheduled jobs: prompts that are sent to the model again at set times while a session is
 * open. The times are written as a cron expression and read in LOCAL time (see
 * cron-expression.ts); `/loop` turns an interval such as "5m" into one (see cron-interval.ts).
 *
 * A job belongs to the session that made it and ends with it, unless it is durable: those
 * are kept in a file and are there again in the next session. A recurring job ends by itself
 * a week after it was made, so that a forgotten one does not run forever.
 */

export { CronError, describeCron } from './cron-expression.js';
export { intervalToCron, parseLoopArgs } from './cron-interval.js';

const DAY_MS = 24 * 60 * 60_000;

export interface Job {
  id: string;
  /** The cron expression as it was given. */
  cron: string;
  prompt: string;
  /** False for a job that runs once and is then gone. */
  recurring: boolean;
  /** epoch ms */
  created: number;
  /** epoch ms of the next run */
  next: number;
  /** Kept in the file, so that it is there again in the next session. */
  durable: boolean;
  /** The user made it (/loop), so it runs as if typed. Jobs of the model only go to the model. */
  fromUser?: boolean;
}

interface SchedulerOptions {
  now?: () => number;
  /** default 50 */
  maxJobs?: number;
  /** recurring jobs end this long after they were created; default 7 days */
  expireAfterMs?: number;
  /** durable jobs are kept in this JSON file and read back from it */
  file?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The jobs, the one that runs next first. */
const byNextRun = (jobs: Job[]) => [...jobs].sort((a, b) => a.next - b.next);

/** Writes the durable jobs: into a temporary file first, which then takes the place of the old one, so that a half-written file is never read. */
function writeJobs(file: string, jobs: Job[]): void {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify({ jobs: jobs.filter((job) => job.durable) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // What is in the way cannot be cleared away either; the error that counts is the first one.
    }
    throw error;
  }
}

/** The jobs of a session: it knows when each runs next and hands out those whose time has come. */
export class Scheduler {
  private readonly now: () => number;
  private readonly maxJobs: number;
  private readonly expireAfterMs: number;
  private readonly file: string | undefined;
  private jobs: Job[];
  /** The number in the id that was given out last. */
  private lastNumber: number;
  /** The ids of the jobs that ended because their time was up. */
  private readonly ended = new Set<string>();

  constructor(options: SchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxJobs = options.maxJobs ?? 50;
    this.expireAfterMs = options.expireAfterMs ?? 7 * DAY_MS;
    this.file = options.file;
    this.jobs = this.file ? this.read(this.file) : [];
    // Ids go on after the highest one that came back from the file.
    this.lastNumber = Math.max(0, ...this.jobs.map((job) => Number(/^job(\d+)$/.exec(job.id)?.[1] ?? 0)));
  }

  /**
   * Makes a job. Throws CronError for a bad expression, an empty prompt, an expression that
   * never matches, too many jobs, or a durable job that cannot be written to the file.
   * Ids are short ("job1", "job2", …) and never used twice within a Scheduler.
   */
  create(input: { cron: string; prompt: string; recurring?: boolean; durable?: boolean; fromUser?: boolean }): Job {
    const cron = input.cron.trim().split(/\s+/).join(' ');
    const spec = parseCron(cron);
    const prompt = input.prompt.trim();
    if (!prompt) throw new CronError('A job needs a prompt: the text that is sent to the model each time the job runs.');
    if (this.jobs.length >= this.maxJobs) {
      throw new CronError(`There are already ${this.jobs.length} jobs, and ${this.maxJobs} is the most there can be. Delete one that is no longer needed before making another.`);
    }
    const file = input.durable ? this.file : undefined;
    if (input.durable && !file) {
      throw new CronError('A durable job cannot be kept in this session: there is no file for it. Create the job without "durable"; it then lasts as long as the session.');
    }
    const created = this.now();
    const next = nextRun(spec, new Date(created));
    if (!next) {
      throw new CronError(`The schedule "${cron}" never comes: no day in the next five years fits it. A day such as the 31st of February does not exist; use one that does, for example "0 9 28 2 *".`);
    }
    const job: Job = {
      id: `job${++this.lastNumber}`,
      cron,
      prompt,
      recurring: input.recurring ?? true,
      created,
      next: next.getTime(),
      durable: file !== undefined,
      ...(input.fromUser ? { fromUser: true } : {}),
    };
    this.jobs.push(job);
    if (file) this.keep(job, file);
    return { ...job };
  }

  /** All jobs, the one that runs next first. */
  list(): Job[] {
    return byNextRun(this.jobs).map((job) => ({ ...job }));
  }

  /** Takes a job away. False when there is none with that id. */
  delete(id: string): boolean {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job) return false;
    this.remove(job);
    this.saveAfterChange([job]);
    return true;
  }

  /**
   * The jobs whose time has come, the one that was due first in front. Each is returned
   * once: a recurring one moves on to its next run after NOW (runs that were missed in the
   * meantime collapse into this one), a one-shot one is removed, and a recurring one past
   * its expiry runs this one last time and is removed (`expired(job)` tells the caller).
   *
   * What is returned still has the time that has come in `next`; `list()` shows where a
   * recurring job has moved on to.
   */
  due(): Job[] {
    const now = this.now();
    const ready = byNextRun(this.jobs.filter((job) => job.next <= now));
    const returned = ready.map((job) => ({ ...job }));
    for (const job of ready) this.moveOn(job, now);
    this.saveAfterChange(ready);
    return returned;
  }

  /** True when the job just returned by `due()` was its last run because it expired. */
  expired(job: Job): boolean {
    return this.ended.has(job.id);
  }

  /** Epoch ms of the earliest next run, undefined without jobs. */
  nextDue(): number | undefined {
    return this.jobs.length ? Math.min(...this.jobs.map((job) => job.next)) : undefined;
  }

  private remove(job: Job): void {
    this.jobs = this.jobs.filter((candidate) => candidate !== job);
  }

  /** After a run: a recurring job gets its next time; a one-shot one, and one whose time is up, is taken away. */
  private moveOn(job: Job, now: number): void {
    const timeIsUp = job.recurring && now - job.created >= this.expireAfterMs;
    const next = job.recurring && !timeIsUp ? nextRun(parseCron(job.cron), new Date(now)) : undefined;
    if (next) job.next = next.getTime();
    else this.remove(job);
    if (timeIsUp) this.ended.add(job.id);
  }

  /** Writes a new durable job to the file. When that fails the job is taken back: one that is called durable must be. */
  private keep(job: Job, file: string): void {
    try {
      writeJobs(file, this.jobs);
    } catch (error) {
      this.remove(job);
      throw new CronError(`The job could not be written to ${file}, so it would not outlast the session (${errorMessage(error)}). Create it without "durable", or make that file writable.`);
    }
  }

  /**
   * After a run or a deletion of `changed`: writes the file again when one of them is kept in
   * it. That must never break the session; when it fails, the next change writes the file again.
   */
  private saveAfterChange(changed: Job[]): void {
    if (!this.file || !changed.some((job) => job.durable)) return;
    try {
      writeJobs(this.file, this.jobs);
    } catch {
      // The jobs are still right in this session; the file catches up with the next change.
    }
  }

  /** The durable jobs a file holds. A missing or broken file holds none: it must not stop a session from starting. */
  private read(file: string): Job[] {
    let stored: unknown;
    try {
      stored = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
    const entries = isRecord(stored) ? stored.jobs : undefined;
    const jobs: Job[] = [];
    const now = this.now();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const job = this.restore(entry, now);
      if (job && !jobs.some((other) => other.id === job.id)) jobs.push(job);
    }
    return jobs;
  }

  /**
   * One entry of the file as a job, or undefined when it cannot be used or its time is up.
   * The next run is worked out anew from now. Only a one-shot job whose time passed while
   * brain was closed keeps that time, so that it runs at the next `due()`.
   */
  private restore(entry: unknown, now: number): Job | undefined {
    if (!isRecord(entry)) return undefined;
    const { id, cron, prompt, recurring, created, next } = entry;
    if (typeof id !== 'string' || !id || typeof cron !== 'string' || typeof prompt !== 'string' || !prompt.trim()) return undefined;
    if (typeof recurring !== 'boolean' || typeof created !== 'number' || !Number.isFinite(created)) return undefined;
    if (recurring && now - created >= this.expireAfterMs) return undefined;
    let upcoming: number | undefined;
    try {
      upcoming = nextRun(parseCron(cron), new Date(now))?.getTime();
    } catch {
      return undefined;
    }
    const missed = !recurring && typeof next === 'number' && Number.isFinite(next) && next <= now;
    if (missed) upcoming = next;
    return upcoming === undefined ? undefined : { id, cron, prompt, recurring, created, next: upcoming, durable: true };
  }
}
