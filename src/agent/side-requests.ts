import { generateObject, generateText, jsonSchema, type ModelMessage, type SystemModelMessage, type ToolSet } from 'ai';
import { clearToolResults, cutIndex } from '../compact.js';
import type { ResolvedProfile } from '../config.js';
import { withContext } from '../context.js';
import type { ModelChoice, Tier } from '../model-tiers.js';
import { usageOfStep, type Usage } from '../usage.js';

/**
 * Requests on the side: the model is asked with the conversation (/btw, a guess at the next
 * message, the result as data), and neither the request nor the answer become part of it.
 */

/** What the model is asked for a guess at the user's next message. */
const NEXT_MESSAGE_REQUEST =
  'Guess the message I will most likely send you next, written as I would write it: one short line, in my language, with nothing before or after it. ' +
  'If there is no good guess, answer only NONE. Do not use tools.';
/** A longer answer is no guess at a message but something else, and is not offered. */
const MAX_GUESS_CHARS = 200;

/** What a request on the side needs of the session. */
export interface SideRequestHost {
  readonly session: { readonly messages: ModelMessage[] };
  /** The model for work of a size (see model-tiers.ts). */
  modelFor(tier: Tier): ModelChoice;
  instructions(): string | SystemModelMessage;
  tools(): ToolSet | undefined;
  /** Counts what a request used, for the model of `profile` (the session's when it is left out). */
  count(usage: Usage, profile?: ResolvedProfile): void;
}

/**
 * The tools, declared but not to be called. A history with tool calls needs them declared for
 * some providers, even when the answer is to come without tools.
 */
export function declaredOnly(tools: ToolSet | undefined): { tools?: ToolSet; toolChoice?: 'none' } {
  return tools ? { tools, toolChoice: 'none' } : {};
}

/** The conversation as it is sent for a request on the side: all but the latest tool results cleared. */
function shortened(messages: ModelMessage[]): ModelMessage[] {
  return clearToolResults(messages, cutIndex(messages, 3));
}

/** A request with the conversation that is answered without tools and is not kept in it. */
async function onTheSide(host: SideRequestHost, content: string, signal: AbortSignal): Promise<string> {
  const tools = host.tools();
  // Quick jobs: the small model does them.
  const { model, profile } = host.modelFor('small');
  const result = await generateText({
    model,
    instructions: host.instructions(),
    messages: [...shortened(host.session.messages), { role: 'user', content }],
    ...declaredOnly(tools),
    abortSignal: signal,
  });
  host.count(usageOfStep(result.usage), profile);
  return result.text.trim();
}

/** A question on the side (/btw), answered from what the conversation holds. */
export function aside(host: SideRequestHost, question: string, signal: AbortSignal): Promise<string> {
  return onTheSide(host, withContext(`${question}\n\n(This is a quick question on the side. Answer it briefly from what you know already; do not use tools.)`), signal);
}

/** A guess at the message the user will type next: one short line, or empty when there is no good guess. */
export async function guessNext(host: SideRequestHost, signal: AbortSignal): Promise<string> {
  if (!host.session.messages.length) return '';
  const answer = await onTheSide(host, NEXT_MESSAGE_REQUEST, signal);
  // A guess that arrives after the user went on is of no use any more.
  signal.throwIfAborted();
  const firstLine = answer.replace(/\n[\s\S]*$/, '');
  const guess = firstLine.trim().replace(/^["'„“]+|["'“”]+$/g, '');
  return guess === 'NONE' || guess.length > MAX_GUESS_CHARS ? '' : guess;
}

/** The result of the work as an object that fits a JSON schema (`--json-schema`). */
export async function structured(host: Pick<SideRequestHost, 'session' | 'modelFor' | 'count'>, schema: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const { model, profile } = host.modelFor('medium');
  const result = await generateObject({
    model,
    // The schema comes from the user as JSON; the SDK checks it when it builds the request.
    schema: jsonSchema(schema as Parameters<typeof jsonSchema>[0]),
    messages: [...shortened(host.session.messages), { role: 'user', content: 'Give the result of the work above as one JSON object that fits the schema you were given. Only data from the conversation; nothing invented.' }],
    abortSignal: signal,
  });
  host.count(usageOfStep(result.usage), profile);
  return result.object;
}
