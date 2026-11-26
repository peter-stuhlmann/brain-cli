import { generateText } from 'ai';
import type { ApprovalRequest, Approver, CallScope } from '../approval.js';
import type { Effort, ResolvedProfile } from '../config.js';
import { mergeHooks, runHooks, type Hook, type HookConfig, type HookEvent, type HookOutcome } from '../hooks.js';
import { sessionFile } from '../session.js';
import type { ModelChoice, Tier } from '../model-tiers.js';
import { pc, preview } from '../ui.js';
import { usageOfStep, type Usage } from '../usage.js';
import type { AgentOptions } from './options.js';
import type { SubAgents } from './subagents.js';

/** The hooks of a session as the agent runs them: those of the user, of the skills in use, and the check of the goal. */

/** What hooks come to when none runs. */
const NO_OUTCOME: HookOutcome = { blocked: false, reason: '', output: '', warnings: [] };

/** What the model is told when a hook asks it for a verdict. */
const VERDICT_RULES =
  'You are checking a condition for an automated check of the user. Decide, then answer with one JSON object and nothing else: ' +
  '{"ok": true} when the condition holds, or {"ok": false, "reason": "<one or two sentences>"} when it does not.';

/** The hook that checks the goal of the session (/goal) after each turn; none without a goal. */
export function goalHook(goal: string | undefined): HookConfig {
  if (!goal) return {};
  const prompt =
    `The user set this goal for the session: "${goal}". Below is what the assistant said last, as JSON ($ARGUMENTS). ` +
    'Is the goal reached, completely? Answer ok true only if it clearly is; otherwise ok false, and give as reason what is still missing.';
  return { Stop: [{ type: 'prompt', prompt }] };
}

/** How much the user is asked, in the words hooks are told it. */
export function permissionModeOf(approver: Pick<Approver, 'autoApprove' | 'mode'>): string {
  if (approver.autoApprove) return 'bypassPermissions';
  return approver.mode === 'edits' ? 'acceptEdits' : approver.mode === 'plan' ? 'plan' : 'default';
}

/** The verdict in what the model answered. An answer that cannot be read does not block anything. */
export function readVerdict(answer: string): { ok: boolean; reason?: string } {
  try {
    // What the regular expression finds starts with "{", so it parses to an object or not at all.
    const verdict = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? '') as { ok?: unknown; reason?: unknown };
    return { ok: verdict.ok !== false, reason: typeof verdict.reason === 'string' ? verdict.reason : undefined };
  } catch {
    return { ok: true };
  }
}

/** What running hooks needs of the session. */
export interface HookHost {
  readonly opts: Pick<AgentOptions, 'hooks' | 'cwd' | 'approver' | 'callMcp' | 'term'>;
  /** The session; read at each use, since its id, effort, goal and profile change. */
  readonly session: HookSession;
  /** The model for work of a size, and the model a hook names (a size, or the name of a model). */
  modelFor(tier: Tier): ModelChoice;
  modelNamed(name: string): ModelChoice;
  readonly tasks: Pick<SubAgents, 'run'>;
  count(usage: Usage, profile?: ResolvedProfile): void;
}

/** The session, as far as its hooks are told about it. */
export interface HookSession {
  readonly sessionId: string;
  readonly effort?: Effort;
  /** What the session works towards (/goal). */
  readonly goal?: string;
  readonly profile: ResolvedProfile;
  /** Tells the model something with the next message. */
  note(text: string): void;
}

export class SessionHooks {
  /** Hooks that hold for the running turn only: those a skill brought along. */
  turnHooks: HookConfig[] = [];
  /** Hooks marked "once" that ran already. */
  private ran = new Set<Hook>();

  constructor(private host: HookHost) {}

  /** The hooks in force right now: those of the session, the check of the goal, and those of the skills of the running turn. */
  inForce(): HookConfig | undefined {
    const goal = goalHook(this.host.session.goal);
    return this.turnHooks.length || goal.Stop ? mergeHooks(this.host.opts.hooks ?? {}, goal, ...this.turnHooks) : this.host.opts.hooks;
  }

  /** Runs the hooks for an event, reports those that failed, and shows what they have to say to the user. */
  async run(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal, extra?: HookConfig): Promise<HookOutcome> {
    const config = extra ? mergeHooks(this.inForce() ?? {}, extra) : this.inForce();
    if (!config?.[event]?.length) return { ...NO_OUTCOME, warnings: [] };
    const { opts, session } = this.host;
    const { term } = opts;
    const outcome = await runHooks(config, event, details, {
      cwd: opts.cwd,
      sessionId: session.sessionId,
      signal,
      transcriptPath: sessionFile(session.sessionId),
      permissionMode: permissionModeOf(opts.approver),
      effort: session.effort,
      judge: (kind, prompt, model, stop) => this.judge(kind, prompt, model, stop),
      callMcp: opts.callMcp,
      busy: (label) => term.startSpinner(label, true),
      later: (text) => session.note(text),
      ran: this.ran,
    });
    for (const warning of outcome.warnings) term.log(pc.yellow(`  ${warning}`));
    for (const notice of outcome.notices ?? []) term.log(pc.dim(`  A hook says: ${preview(notice, 3)}`));
    return outcome;
  }

  /** What the hooks for "PermissionRequest" answer to a request for approval; undefined leaves it to the user. */
  async answerPermission(request: ApprovalRequest, scope: CallScope | undefined): Promise<{ behavior: 'allow' | 'deny'; message?: string } | undefined> {
    const outcome = await this.run('PermissionRequest', { tool_name: scope?.tool ?? request.kind, tool_input: scope?.input ?? {}, ...(request.subject ? { subject: request.subject } : {}) });
    if (outcome.permission === 'deny' || outcome.blocked) return { behavior: 'deny', message: outcome.reason };
    return outcome.permission === 'allow' ? { behavior: 'allow' } : undefined;
  }

  /**
   * For hooks that ask the model for a verdict. A "prompt" hook is one question to the model (to
   * another one where the hook names it); an "agent" hook lets a sub-agent look things up first.
   */
  private async judge(kind: 'prompt' | 'agent', prompt: string, model: string | undefined, signal?: AbortSignal): Promise<{ ok: boolean; reason?: string }> {
    const { host } = this;
    if (kind === 'agent') return readVerdict(await host.tasks.run({ description: 'hook check', prompt: `${prompt}\n\n${VERDICT_RULES}`, type: 'explore' }, signal, 1, { live: { quiet: true } }));
    // A quick verdict: the small model gives it, unless the hook names another.
    const chosen = model ? host.modelNamed(model) : host.modelFor('small');
    const result = await generateText({
      model: chosen.model,
      instructions: VERDICT_RULES,
      messages: [{ role: 'user', content: prompt }],
      abortSignal: signal,
    });
    host.count(usageOfStep(result.usage), chosen.profile);
    return readVerdict(result.text);
  }
}
