import type { ModelMessage } from 'ai';
import { estimateTokens } from '../compact.js';
import { withoutContext } from '../context.js';
import { truncate } from '../text.js';
import { OVERHEAD_TOKENS } from './subagents.js';

/** What can be read off the messages of a conversation: its text, its title, and its size. */

/** The text of a message, without its images. */
export function textOf(content: ModelMessage['content']): string {
  return typeof content === 'string' ? content : content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** The text of the latest answer of the model; empty when it has not said anything yet. */
export function lastAnswerIn(messages: ModelMessage[]): string {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'assistant') continue;
    const text = textOf(message.content).trim();
    if (text) return text;
  }
  return '';
}

/** What a conversation is called when choosing one to continue: the first thing the user asked, without what it mentions. */
export function titleOf(messages: ModelMessage[]): string {
  const first = messages.find((message) => message.role === 'user');
  const asked = withoutContext(first ? textOf(first.content) : '');
  const mentions = asked.indexOf('\n\nContent of what the message mentions');
  const text = mentions < 0 ? asked : asked.slice(0, mentions);
  return truncate(text.replace(/\s+/g, ' ').trim() || '(no text)', 80);
}

/** The size of a conversation in tokens before the provider counted it, estimated. */
export const estimatedSize = (messages: ModelMessage[]): number => OVERHEAD_TOKENS + estimateTokens(messages);
