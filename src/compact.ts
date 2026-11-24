import type { ModelMessage } from 'ai';

export { isContextOverflow } from './agent/errors.js';

/**
 * Keeping a long conversation inside the model's context window.
 *
 * Two steps, the cheap one first:
 * 1. Old tool results (file contents, command output) are replaced by a short note.
 *    They are the bulk of a coding session and can be fetched again.
 * 2. If that is not enough, the model writes a summary that replaces the conversation.
 */

/** Old tool results are cleared once the conversation fills this share of the window. */
export const TRIM_AT = 0.6;
/** The conversation is summarized before a new message once it fills this share. */
export const SUMMARIZE_AT = 0.85;
/** This many of the latest tool results always stay complete. */
export const KEEP_RECENT_RESULTS = 8;
/** Above this share the window is about to overflow: clear all but the last few results at once. */
export const URGENT_AT = 0.8;
export const KEEP_WHEN_URGENT = 3;

export const CLEARED = '[Old tool output cleared to save space. Run the tool again if you need it.]';

/** What an image is counted as; its base64 data says nothing about its size in tokens. */
const IMAGE_TOKENS = 1500;

/** A rough token count: providers differ, but about 3.5 characters per token holds for code and prose. */
export function estimateTokens(value: unknown): number {
  let images = 0;
  const text = JSON.stringify(value ?? '', (key, part: unknown) => {
    if ((key === 'data' || key === 'image') && typeof part === 'string' && part.length > 2000) {
      images++;
      return '';
    }
    return part;
  });
  return Math.ceil(text.length / 3.5) + images * IMAGE_TOKENS;
}

/** The index before which tool results may be cleared, keeping the latest `keep` complete. */
export function cutIndex(messages: ModelMessage[], keep = KEEP_RECENT_RESULTS): number {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'tool' && ++seen === keep) return i;
  }
  return 0;
}

/** Returns the messages with the tool results before index `before` replaced by a note. */
export function clearToolResults(messages: ModelMessage[], before: number): ModelMessage[] {
  if (before <= 0) return messages;
  return messages.map((message, index) => {
    if (index >= before || message.role !== 'tool') return message;
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== 'tool-result' || JSON.stringify(part.output).length < 400) return part;
      changed = true;
      return { ...part, output: { type: 'text' as const, value: CLEARED } };
    });
    return changed ? { ...message, content } : message;
  });
}

/**
 * Decides which old tool results are cleared as a conversation grows. Clearing changes
 * the start of the conversation, which costs the provider's cache, so it happens in
 * large steps: only once enough new results have piled up, or when the window is nearly full.
 */
export class ContextTrimmer {
  /** Tool results before this index are cleared. */
  private cut = 0;

  constructor(private window: () => number) {}

  /** The messages to send, given the size of the conversation in tokens as far as it is known. */
  apply(messages: ModelMessage[], size: number): ModelMessage[] {
    const share = size / this.window();
    const uncleared = messages.slice(this.cut).filter((message) => message.role === 'tool').length;
    if (share > URGENT_AT && uncleared > KEEP_WHEN_URGENT) this.cut = Math.max(this.cut, cutIndex(messages, KEEP_WHEN_URGENT));
    else if (share > TRIM_AT && uncleared >= KEEP_RECENT_RESULTS * 2) this.cut = Math.max(this.cut, cutIndex(messages));
    return clearToolResults(messages, this.cut);
  }

  /** Clears what was decided to be cleared, without deciding anew. */
  clear(messages: ModelMessage[]): ModelMessage[] {
    return clearToolResults(messages, this.cut);
  }

  reset(): void {
    this.cut = 0;
  }
}

export const SUMMARY_INSTRUCTIONS =
  'You write handover notes for a coding assistant. The conversation you are given is about to be replaced by your ' +
  'summary, and the assistant will continue the work knowing only what you write. Be complete and specific; do not call tools.';

export function summaryRequest(extra?: string): string {
  return [
    'Summarize the conversation so far so that the work can continue without it. Cover, in this order:',
    '1. What the user wants: the overall goal and each request, in their own words where it matters.',
    '2. What was done: decisions, the approach taken, and why.',
    '3. Files: every file that was read, created or changed, with the details that matter (functions, signatures, key lines).',
    '4. Commands that were run and what they showed, including errors and how they were fixed.',
    '5. The current state: what works, what is unfinished, what was being worked on last.',
    '6. Next steps, and anything the user asked to remember (preferences, constraints).',
    'Write plain text with these six headings. Leave out pleasantries.',
    extra ? `Additional instructions from the user: ${extra}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export const SUMMARY_INTRO =
  'This conversation continues an earlier one that became too long and was replaced by the following summary. ' +
  'File contents are no longer in view: read a file again before you rely on or change it.';
