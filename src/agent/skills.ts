import { tool, wrapLanguageModel, type LanguageModel, type ToolSet } from 'ai';
import { z } from 'zod';
import { agentKind } from '../agents.js';
import { shellRequest, type Approver } from '../approval.js';
import type { Effort } from '../config.js';
import { describeCall } from '../display.js';
import type { ModelChoice } from '../model-tiers.js';
import { renderSkill, type Skill } from '../skills.js';
import type { ToolContext } from '../tools/index.js';
import { runShell } from '../tools/shell.js';
import { pc, preview } from '../ui.js';
import { AgentError, errorText } from './errors.js';
import type { AgentOptions } from './options.js';
import type { SubAgents, TaskInput } from './subagents.js';

/** A skill that cannot be prepared or loaded. The message says why, for the user or the model. */
export class SkillError extends AgentError {}

/** The kind of sub-agent a skill names; the names Claude Code uses for the built-in ones are understood. */
export const skillAgent = (name: string | undefined): string => (name ? agentKind(name) : 'general');

/** Commands that search: finding nothing ends them with 1, which is no failure. */
const SEARCHING = /^(grep|rg|diff|cmp|findstr|fc|select-string)\b/i;

export interface SkillCommandContext {
  approver: Pick<Approver, 'precheck'>;
  cwd: string;
  sandbox?: ToolContext['sandbox'];
  /** The administrator does not let skills run commands. */
  noSkillCommands?: boolean;
}

/**
 * Runs a command a skill asks for while it is prepared, and returns what it printed. Nobody can
 * be asked then, so it has to be allowed already.
 */
export async function runSkillCommand(command: string, timeoutMs: number, signal: AbortSignal | undefined, { approver, cwd, sandbox, noSkillCommands }: SkillCommandContext): Promise<string> {
  if (noSkillCommands) return '[The administrator does not let skills run commands, so this one was left out.]';
  const why = approver.precheck(shellRequest(command, cwd, { sandboxed: Boolean(sandbox) }));
  if (why) throw new SkillError(`to prepare itself it runs the command "${command}", and ${why}. Allow the command (with --allow, or "allowed-tools" in the skill) and run the skill again.`);
  const result = await runShell(command, cwd, timeoutMs, signal, sandbox ? { wrap: sandbox.wrap } : {});
  if (result.timedOut) throw new SkillError(`its command "${command}" took too long.`);
  if (result.code !== 0 && !(SEARCHING.test(command.trim()) && result.code === 1)) {
    throw new SkillError(`its command "${command}" failed with exit code ${result.code ?? 'unknown'}: ${preview(result.output.trim() || '(no output)', 2)}`);
  }
  return result.output.trim();
}

/** What skills in use set for the running turn: model, effort, and tools that are not offered. */
export interface TurnSkill {
  /** The model a skill chose, as it is made, before an effort is put on it. */
  chosen?: ModelChoice;
  /** The model the steps of the turn are sent to. */
  model?: LanguageModel;
  effort?: Effort;
  banned: Set<string>;
}

/**
 * The settings of the turn once `skill` is in use as well, on top of those of skills used before in
 * the turn (`before`). `modelNamed` makes the model a skill names (a size, or the name of a model);
 * `session` is the model of the session.
 */
export function withSkill(skill: Skill, before: TurnSkill | undefined, modelNamed: (name: string) => ModelChoice, session: ModelChoice): TurnSkill {
  const own = skill.model ? modelNamed(skill.model) : undefined;
  const chosen = own ?? before?.chosen;
  // The effort of a skill the model loads midway holds from its next step on: the model is asked with that level.
  const effort = skill.effort;
  const model = effort
    ? wrapLanguageModel({
        // A model of the session is always a model object of the SDK, never the name of one.
        model: (chosen ?? session).model as Parameters<typeof wrapLanguageModel>[0]['model'],
        middleware: { specificationVersion: 'v4', transformParams: async ({ params }) => ({ ...params, reasoning: effort }) },
      })
    : (own?.model ?? before?.model);
  return {
    chosen,
    model,
    effort: skill.effort ?? before?.effort,
    banned: new Set([...(before?.banned ?? []), ...(skill.disallowedTools ?? [])]),
  };
}

/** What the skills of a session need of it. */
export interface SkillHost {
  /** The options of the session; read at each use, since the folder of the session can change. */
  readonly opts: Pick<AgentOptions, 'approver' | 'cwd' | 'sandbox' | 'noSkillCommands' | 'term'>;
  /** The session; read at each use, since its id changes with a new conversation. */
  readonly session: { readonly sessionId: string; readonly skills: Skill[] };
  readonly tasks: Pick<SubAgents, 'run' | 'startInBackground'>;
  /** A skill the model loaded holds for the rest of the turn: what it allows, its hooks, model, effort and banned tools. */
  useForTurn(skill: Skill): void;
  /** Makes a command of the user and its result part of the conversation. */
  remember(command: string, report: string): void;
}

/** Skills as the user runs them ("/deploy") and as the model loads them (the skill tool). */
export class SessionSkills {
  constructor(private host: SkillHost) {}

  /** The skill of that name that the user may run as a command. */
  find(name: string): Skill | undefined {
    return this.host.session.skills.find((skill) => skill.name === name && skill.userInvocable);
  }

  /** The text of a skill, ready to use. What the skill allows is in force while its commands run, for them only. */
  async prepare(skill: Skill, args: string, signal?: AbortSignal): Promise<string> {
    const { approver, cwd, sandbox, noSkillCommands } = this.host.opts;
    try {
      return await approver.withGrants(skill.allowedRules, () =>
        renderSkill(skill, args, { cwd, sessionId: this.host.session.sessionId, run: (command, timeout) => runSkillCommand(command, timeout, signal, { approver, cwd, sandbox, noSkillCommands }) }),
      );
    } catch (err) {
      throw new SkillError(`The skill /${skill.name} cannot be used: ${errorText(err)}`);
    }
  }

  /** The tool with which the model loads a skill. */
  tool(): ToolSet[string] {
    return tool({
      description:
        'Load a skill: instructions the user prepared for a particular kind of work. You get the instructions back and then follow them. ' +
        'Which skills there are, and what each is for, stands in your instructions.',
      inputSchema: z.object({
        name: z.string().describe('The name of the skill'),
        arguments: z.string().optional().describe('What the skill is to work on, as one would type it after its name'),
      }),
      execute: ({ name, arguments: args }, { abortSignal }) => this.load(name, args ?? '', abortSignal),
    });
  }

  /** The task for the sub-agent that works on a skill. */
  private taskOf(skill: Skill, content: string): TaskInput {
    return { description: skill.name, prompt: content, type: skillAgent(skill.agent) };
  }

  /** For the model: loads a skill and returns its instructions, or the report of the sub-agent that worked on it. */
  private async load(name: string, args: string, signal?: AbortSignal): Promise<string> {
    const wanted = name.trim().replace(/^\//, '');
    const loadable = this.host.session.skills.filter((candidate) => candidate.modelInvocable);
    const skill = loadable.find((candidate) => candidate.name === wanted);
    if (!skill) throw new SkillError(`There is no skill "${wanted}" that you can load. The skills: ${loadable.map((candidate) => candidate.name).join(', ')}.`);
    const content = await this.prepare(skill, args, signal);
    if (!skill.fork) {
      this.host.useForTurn(skill);
      return `The skill "${skill.name}". The files that belong to it are in the folder ${skill.dir}.\n\n${content}`;
    }
    const task = this.taskOf(skill, content);
    if (skill.background) return this.host.tasks.startInBackground(task, skill.allowedRules);
    // What the skill allows holds for the sub-agent that works on it, not for others at work meanwhile.
    return this.host.opts.approver.withGrants(skill.allowedRules, () => this.host.tasks.run(task, signal, 1));
  }

  /**
   * For the user: what running a skill as a command comes to. Mostly a message for the model
   * (`send`), with what the skill allows during that turn (`grant`). A skill that a sub-agent
   * works on runs right here; nothing is left to send then (`done`).
   */
  async use(skill: Skill, args: string, signal: AbortSignal): Promise<{ send: string; grant: string[]; skill: Skill } | { done: true }> {
    const { term, approver } = this.host.opts;
    const content = await this.prepare(skill, args, signal);
    if (!skill.fork) return { send: content, grant: skill.allowedRules, skill };

    const task = this.taskOf(skill, content);
    if (skill.background) {
      const started = this.host.tasks.startInBackground(task, skill.allowedRules);
      term.log(pc.dim(`  ${started.split('.')[0]}. Its result follows when it is done.`));
      return { done: true };
    }
    term.log(describeCall('task', task));
    let report: string;
    try {
      report = await approver.withGrants(skill.allowedRules, () => this.host.tasks.run(task, signal, 1));
    } finally {
      term.stopSpinner();
    }
    term.out(report);
    term.endLine();
    // The result becomes part of the conversation, so that the next message can build on it.
    this.host.remember(`/${skill.name}${args.trim() ? ` ${args.trim()}` : ''}`, report);
    return { done: true };
  }
}
