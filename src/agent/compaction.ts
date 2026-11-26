import { generateText, type ModelMessage, type ToolSet } from 'ai';
import { clearToolResults, cutIndex, SUMMARY_INSTRUCTIONS, SUMMARY_INTRO, summaryRequest } from '../compact.js';
import type { ResolvedProfile } from '../config.js';
import type { HookEvent, HookOutcome } from '../hooks.js';
import type { ModelChoice, Tier } from '../model-tiers.js';
import { GLYPH, pc, preview, theme } from '../ui.js';
import { formatTokens, usageOfStep, type Usage } from '../usage.js';
import { estimatedSize } from './conversation.js';
import { AgentError, formatError } from './errors.js';
import type { AgentOptions } from './options.js';
import type { ConversationHost, ConversationState } from './rewind.js';
import { declaredOnly } from './side-requests.js';

/** Compaction: the model replaces the conversation, or a part of it, by a summary, so that it fits the context window again. */

/** What the model answers to a summary it is given in place of the messages; a new message each time. */
const understood = (): ModelMessage => ({ role: 'assistant', content: 'Understood. I have the summary and will continue from there.' });

/** What summarizing needs of the session. */
export interface CompactionHost extends ConversationHost {
  readonly session: ConversationState & {
    readonly profile: ResolvedProfile;
    hook(event: HookEvent, details: Record<string, unknown>, signal?: AbortSignal): Promise<HookOutcome>;
  };
  readonly opts: Pick<AgentOptions, 'cwd' | 'term' | 'onEvent'>;
  /** The model for work of a size (see model-tiers.ts). */
  modelFor(tier: Tier): ModelChoice;
  tools(): ToolSet | undefined;
  count(usage: Usage, profile?: ResolvedProfile): void;
}

/** Lets the model summarize messages. Throws when that fails or the summary is empty. */
async function summarize(host: CompactionHost, messages: ModelMessage[], signal: AbortSignal, instructions?: string): Promise<string> {
  // The summary request itself must fit: send it with all but the latest tool results cleared.
  const source = clearToolResults(messages, cutIndex(messages, 3));
  const tools = host.tools();
  const { model, profile } = host.modelFor('medium');
  const result = await generateText({
    model,
    instructions: SUMMARY_INSTRUCTIONS,
    messages: [...source, { role: 'user', content: summaryRequest(instructions) }],
    ...declaredOnly(tools),
    abortSignal: signal,
  });
  host.count(usageOfStep(result.usage), profile);
  const summary = result.text.trim();
  if (!summary) throw new AgentError('The model returned an empty summary.');
  return summary;
}

/**
 * Replaces the conversation by a summary the model writes. Returns false if there
 * was nothing to do or it did not work; the conversation is then unchanged.
 */
export async function compact(host: CompactionHost, signal: AbortSignal, instructions: string | undefined, trigger: 'manual' | 'auto'): Promise<boolean> {
  const { session } = host;
  const { term } = host.opts;
  if (session.messages.length < 2) return false;
  const before = session.contextTokens || estimatedSize(session.messages);
  // Hooks can add to what the summary must keep, or say that now is not the time.
  const allowed = await session.hook('PreCompact', { trigger, custom_instructions: instructions ?? '' }, signal);
  if (allowed.blocked) {
    term.log(pc.yellow(`  A hook kept the conversation from being summarized: ${preview(allowed.reason, 2)}`));
    return false;
  }
  if (allowed.output) instructions = [instructions, allowed.output].filter(Boolean).join('\n');
  term.startSpinner('Summarizing the conversation');
  try {
    const summary = await summarize(host, session.messages, signal, instructions);
    replaceBySummary(host, summary, before);
    host.opts.onEvent?.({ type: 'compact', trigger });
    await session.hook('PostCompact', { trigger, compact_summary: summary }, signal);
    // What a session is told at its start is gone with the old messages, so the hooks for it run again.
    const again = await session.hook('SessionStart', { source: 'compact', model: session.profile.model }, signal);
    if (again.output) session.note(`Output of the user's hook for the start of a session:\n${again.output}`);
    return true;
  } catch (err) {
    term.stopSpinner();
    if (signal.aborted) return false;
    term.section();
    term.error(`Could not summarize the conversation. ${formatError(err, session.profile)}`);
    return false;
  }
}

/** Puts the summary in place of the whole conversation, and tells the user how much space that saved. */
function replaceBySummary(host: CompactionHost, summary: string, before: number): void {
  const { session } = host;
  const { term } = host.opts;
  session.messages = [{ role: 'user', content: `${SUMMARY_INTRO}\n\n${summary}` }, understood()];
  // The conversation before the summary is gone; the files of the checkpoints can still be put back.
  for (const checkpoint of session.checkpoints) checkpoint.at = session.messages.length;
  host.saveCheckpoints();
  host.trimmer.reset();
  host.seen.clear(); // the file contents are gone from view, so they must be read again before a change
  session.contextTokens = estimatedSize(session.messages);
  host.save();
  term.section();
  const saved = session.contextTokens < before ? ` ${pc.dim(`(${formatTokens(before)} → ${formatTokens(session.contextTokens)} tokens)`)}` : '';
  term.log(`${theme.accent(GLYPH.bullet)} Summarized the conversation to save space${saved}`);
}

/**
 * Replaces part of the conversation by a summary: the messages from a checkpoint on
 * (`from`), or those before it (`upTo`). The files stay as they are.
 */
export async function summarizePart(host: CompactionHost, index: number, part: 'from' | 'upTo', signal: AbortSignal): Promise<boolean> {
  const { session } = host;
  const target = session.checkpoints[index];
  if (!target) return false;
  const chosen = part === 'from' ? session.messages.slice(target.at) : session.messages.slice(0, target.at);
  if (chosen.length < 2) return false;
  const summary = await summarize(host, chosen, signal);
  const replacement: ModelMessage[] = [{ role: 'user', content: `${part === 'from' ? 'Summary of what was said from here on' : SUMMARY_INTRO}\n\n${summary}` }, understood()];
  session.messages = part === 'from' ? [...session.messages.slice(0, target.at), ...replacement] : [...replacement, ...session.messages.slice(target.at)];
  // Checkpoints point into the conversation by position, which has changed.
  session.checkpoints = part === 'from' ? session.checkpoints.slice(0, index) : [];
  host.trimmer.reset();
  session.contextTokens = estimatedSize(session.messages);
  host.save();
  host.saveCheckpoints();
  return true;
}
