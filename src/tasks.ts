import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config.js';
import { isRecord } from './values.js';

/**
 * The task list of a session, as Claude Code keeps it with its tools TaskCreate, TaskGet, TaskList
 * and TaskUpdate: tasks with a subject, a status, an owner and what they wait for. The main
 * assistant and its sub-agents share it. It is kept in `~/.brain/tasks/<list>/`, one file per
 * task, so it outlives the session: by default the list of a conversation has the conversation's
 * id, and BRAIN_TASK_LIST_ID (or CLAUDE_CODE_TASK_LIST_ID) names one that sessions share.
 */

export const TASK_STATES = ['pending', 'in_progress', 'completed'] as const;
export type TaskState = (typeof TASK_STATES)[number];

export interface Task {
  /** "1", "2", …: the order they were made in. */
  id: string;
  subject: string;
  description?: string;
  /** What is shown while it is worked on, e.g. "Running the tests". */
  activeForm?: string;
  status: TaskState;
  /** Who works on it, e.g. the name of a sub-agent. */
  owner?: string;
  /** The tasks that wait for this one. */
  blocks: string[];
  /** The tasks this one waits for. */
  blockedBy: string[];
  metadata?: Record<string, unknown>;
}

/** What a task can be changed in; "deleted" as the status removes it. */
export interface TaskChange {
  subject?: string;
  description?: string;
  activeForm?: string;
  status?: TaskState | 'deleted';
  owner?: string;
  addBlocks?: string[];
  addBlockedBy?: string[];
  metadata?: Record<string, unknown>;
}

/** A task that cannot be found or changed; the message says why, for the model. */
export class TaskListError extends Error {}

/** The folder of a list. A name that is not a plain one is made one, so it stays inside the folder of the lists. */
export function taskListDir(id: string): string {
  // "." and ".." would name the folder of the lists, or the one above it.
  const name = id.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+$/, (dots) => '_'.repeat(dots.length));
  return join(configDir(), 'tasks', name || 'default');
}

/** The name of the shared list the environment asks for, if any. */
export function sharedListId(env: NodeJS.ProcessEnv): string | undefined {
  return env.BRAIN_TASK_LIST_ID?.trim() || env.CLAUDE_CODE_TASK_LIST_ID?.trim() || undefined;
}

const asTask = (value: unknown): Task | undefined => {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.subject !== 'string' || !(TASK_STATES as readonly unknown[]).includes(value.status)) return undefined;
  const ids = (list: unknown) => (Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []);
  // The other fields are taken as brain wrote them.
  return { ...(value as unknown as Task), blocks: ids(value.blocks), blockedBy: ids(value.blockedBy) };
};

/** How long the tasks read from the folder are taken as they are; the input line shows them often (Ctrl+T). */
const FRESH_MS = 500;

export class TaskList {
  /** The tasks as last read, and when, from which folder. */
  private read?: { at: number; dir: string; tasks: Task[] };

  /** `dir` is where the list is kept; it is read again now and then, as other sessions may change it. */
  constructor(private dir: () => string) {}

  /** All tasks, in the order they were made in. */
  list(): Task[] {
    const dir = this.dir();
    if (this.read && this.read.dir === dir && Date.now() - this.read.at < FRESH_MS) return this.read.tasks;
    const tasks = this.readAll(dir);
    this.read = { at: Date.now(), dir, tasks };
    return tasks;
  }

  private readAll(dir: string): Task[] {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const tasks: Task[] = [];
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const task = asTask(JSON.parse(readFileSync(join(dir, name), 'utf8')));
        if (task) tasks.push(task);
      } catch {
        // half written, or not a task: left out
      }
    }
    return tasks.sort((a, b) => Number(a.id) - Number(b.id));
  }

  get(id: string): Task | undefined {
    return this.list().find((task) => task.id === id);
  }

  /** Makes a task; it starts as pending. */
  create(input: { subject: string; description?: string; activeForm?: string; metadata?: Record<string, unknown> }): Task {
    const next = Math.max(0, ...this.list().map((task) => Number(task.id))) + 1;
    const task: Task = { id: String(next), subject: input.subject, status: 'pending', blocks: [], blockedBy: [], ...withoutEmpty(input, ['description', 'activeForm', 'metadata']) };
    this.write(task);
    return task;
  }

  /** Changes a task; returns it as it is now, or undefined when it was removed. */
  update(id: string, change: TaskChange): Task | undefined {
    const task = this.get(id);
    if (!task) throw new TaskListError(`There is no task ${id}. task_list shows the tasks there are.`);
    if (change.status === 'deleted') {
      rmSync(this.file(id), { force: true });
      this.read = undefined;
      // The others no longer wait for it, nor does it block them.
      for (const other of this.list()) {
        if (other.blocks.includes(id) || other.blockedBy.includes(id)) this.write({ ...other, blocks: other.blocks.filter((item) => item !== id), blockedBy: other.blockedBy.filter((item) => item !== id) });
      }
      return undefined;
    }
    for (const other of [...(change.addBlocks ?? []), ...(change.addBlockedBy ?? [])]) {
      if (other === id) throw new TaskListError(`Task ${id} cannot wait for itself.`);
      if (!this.get(other)) throw new TaskListError(`There is no task ${other} to wait for or to block.`);
    }
    const { addBlocks = [], addBlockedBy = [], status, ...fields } = change;
    const changed: Task = {
      ...task,
      ...withoutEmpty(fields, ['subject', 'description', 'activeForm', 'owner', 'metadata']),
      ...(status ? { status } : {}),
      blocks: [...new Set([...task.blocks, ...addBlocks])],
      blockedBy: [...new Set([...task.blockedBy, ...addBlockedBy])],
    };
    this.write(changed);
    // A link is kept on both sides.
    for (const other of addBlocks) this.link(other, 'blockedBy', id);
    for (const other of addBlockedBy) this.link(other, 'blocks', id);
    return changed;
  }

  /** The tasks a task still waits for: those it is blocked by that are not done yet. */
  waiting(task: Task, all = this.list()): string[] {
    return task.blockedBy.filter((other) => all.find((item) => item.id === other)?.status !== 'completed');
  }

  private link(id: string, side: 'blocks' | 'blockedBy', other: string): void {
    const task = this.get(id)!;
    if (!task[side].includes(other)) this.write({ ...task, [side]: [...task[side], other] });
  }

  private file(id: string): string {
    return join(this.dir(), `${id}.json`);
  }

  private write(task: Task): void {
    mkdirSync(this.dir(), { recursive: true });
    const temp = `${this.file(task.id)}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(task, null, 2)}\n`);
    renameSync(temp, this.file(task.id));
    this.read = undefined;
  }
}

/** The fields of `input` named in `keys` that have a value. */
function withoutEmpty<T extends object, K extends keyof T>(input: T, keys: K[]): Partial<Pick<T, K>> {
  const kept: Partial<Pick<T, K>> = {};
  for (const key of keys) if (input[key] !== undefined && input[key] !== '') kept[key] = input[key];
  return kept;
}
