import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { TASK_STATES, type Task, type TaskList } from '../tasks.js';
import { ToolError } from './files.js';

/**
 * The tools of the task list, as Claude Code has them (TaskCreate, TaskGet, TaskList, TaskUpdate):
 * the model keeps the steps of its work as tasks, marks them as it goes, and lets tasks wait for
 * others. Sub-agents use the same list.
 */

/** Hooks of the user that may refuse a new task or the end of one (TaskCreated, TaskCompleted); they return the reason. */
export type TaskHook = (event: 'TaskCreated' | 'TaskCompleted', task: Task) => Promise<string | undefined>;

/** One line of a task for the model: "#2 [in_progress] Write the tests (owner: helper; waits for #1)". */
function line(list: TaskList, task: Task, all: Task[]): string {
  const waits = list.waiting(task, all);
  const notes = [task.owner ? `owner: ${task.owner}` : '', waits.length ? `waits for ${waits.map((id) => `#${id}`).join(', ')}` : ''].filter(Boolean);
  return `#${task.id} [${task.status}] ${task.subject}${notes.length ? ` (${notes.join('; ')})` : ''}`;
}

/** The whole list, for the model. */
function overview(list: TaskList): string {
  const all = list.list();
  return all.length ? all.map((task) => line(list, task, all)).join('\n') : 'There are no tasks.';
}

const ids = z.array(z.string()).optional();

export function taskTools(list: TaskList, hook: TaskHook): ToolSet {
  return {
    task_create: tool({
      description:
        'Add a task to the task list, for work that takes several steps: one task per step, in the order they are to be done. ' +
        'Mark a task in_progress with task_update when you start it and completed as soon as it is done.',
      inputSchema: z.object({
        subject: z.string().min(1).describe('What is to be done, in a few words, e.g. "Write the tests"'),
        description: z.string().optional().describe('More about it, if needed'),
        activeForm: z.string().optional().describe('What is shown while it is worked on, e.g. "Writing the tests"'),
        metadata: z.record(z.string(), z.unknown()).optional(),
      }),
      execute: async (input) => {
        const refused = await hook('TaskCreated', { id: '?', status: 'pending', blocks: [], blockedBy: [], ...input });
        if (refused) throw new ToolError(`A hook of the user did not let the task be added: ${refused}`);
        const task = list.create(input);
        return `Added task #${task.id}: ${task.subject}\n\n${overview(list)}`;
      },
    }),

    task_update: tool({
      description:
        'Change a task of the task list: its status (pending, in_progress, completed, or deleted to remove it), its subject, ' +
        'who works on it (owner), or what it waits for (addBlockedBy) and which tasks wait for it (addBlocks).',
      inputSchema: z.object({
        taskId: z.string().describe('The id of the task, e.g. "2"'),
        status: z.enum([...TASK_STATES, 'deleted']).optional(),
        subject: z.string().min(1).optional(),
        description: z.string().optional(),
        activeForm: z.string().optional(),
        owner: z.string().optional(),
        addBlocks: ids.describe('Tasks that cannot start before this one is done'),
        addBlockedBy: ids.describe('Tasks that must be done before this one'),
        metadata: z.record(z.string(), z.unknown()).optional(),
      }),
      execute: async ({ taskId, ...change }) => {
        const before = list.get(taskId);
        if (!before) throw new ToolError(`There is no task ${taskId}. task_list shows the tasks there are.`);
        if (change.status === 'completed' && before.status !== 'completed') {
          const refused = await hook('TaskCompleted', { ...before, status: 'completed' });
          if (refused) throw new ToolError(`A hook of the user does not count the task as done yet: ${refused}`);
        }
        // What is wrong with the change (a link to a task that is not there) goes to the model as the result.
        const task = list.update(taskId, change);
        return `${task ? `Updated task #${taskId}` : `Removed task #${taskId}`}.\n\n${overview(list)}`;
      },
    }),

    task_get: tool({
      description: 'Read one task of the task list in full: its description, status, owner, and what it waits for.',
      inputSchema: z.object({ taskId: z.string() }),
      execute: async ({ taskId }) => {
        const task = list.get(taskId);
        if (!task) throw new ToolError(`There is no task ${taskId}. task_list shows the tasks there are.`);
        return JSON.stringify({ ...task, waitsFor: list.waiting(task) }, null, 2);
      },
    }),

    task_list: tool({
      description: 'Show the task list: every task with its id, status and owner, and what it waits for.',
      inputSchema: z.object({}),
      execute: async () => overview(list),
    }),
  };
}
