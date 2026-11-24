import type { ModelMessage } from 'ai';
import type { ContextTrimmer } from '../compact.js';
import type { Checkpoint } from '../session.js';
import { lastWithChanges, putBack, stateBefore } from './checkpoints.js';
import { estimatedSize } from './conversation.js';
import { AgentError } from './errors.js';

/** Going back: to the state before a message of the user (/rewind), or before the latest file changes (/undo). */

/** The conversation of a session, as far as going back or summarizing changes it. */
export interface ConversationState {
  messages: ModelMessage[];
  /** The state before each message of the user, oldest first. */
  checkpoints: Checkpoint[];
  /** Size of the conversation in tokens, as of the last request. */
  contextTokens: number;
  /** Tells the model something with the next message. */
  note(text: string): void;
}

/** What going back needs of the session. */
export interface ConversationHost {
  readonly session: ConversationState;
  readonly opts: { readonly cwd: string };
  readonly trimmer: Pick<ContextTrimmer, 'reset'>;
  /** Files the model has read; one that is put back must be read again before it is changed. */
  readonly seen: Map<string, number>;
  save(): void;
  saveCheckpoints(): void;
}

/**
 * Goes back to the state before the message of a checkpoint: the files the model changed since
 * (`code`), the conversation (`conversation`), or both. Returns the files put back and the text
 * of the message, so that it can be put into the input line again.
 */
export function rewind(host: ConversationHost, index: number, what: 'both' | 'code' | 'conversation'): { files: string[]; text: string } {
  const { session } = host;
  const target = session.checkpoints[index];
  if (!target) throw new AgentError('There is no such checkpoint.');
  let files: string[] = [];
  if (what !== 'conversation') {
    files = putBack(stateBefore(session.checkpoints, index), host.opts.cwd, (file) => host.seen.delete(file));
    for (const checkpoint of session.checkpoints.slice(index)) checkpoint.files = {};
  }
  if (what !== 'code') {
    session.messages = session.messages.slice(0, target.at);
    session.checkpoints = session.checkpoints.slice(0, index);
    session.contextTokens = session.messages.length ? estimatedSize(session.messages) : 0;
    host.trimmer.reset();
  }
  if (files.length) session.note(`The user put these files back to an earlier state: ${files.join(', ')}. Read them again before you rely on or change them.`);
  host.save();
  host.saveCheckpoints();
  return { files, text: target.text };
}

/** Puts back the files changed by the latest message that changed any. Returns their paths. */
export function undo(host: ConversationHost): string[] {
  const latest = lastWithChanges(host.session.checkpoints);
  if (!latest) return [];
  // Only that message's own changes: those of later messages (if any) stay.
  const files = putBack(Object.entries(latest.files), host.opts.cwd, (file) => host.seen.delete(file));
  latest.files = {};
  host.saveCheckpoints();
  host.session.note(`The user undid your file changes. These files are back to how they were before: ${files.join(', ')}. Read them again before changing them.`);
  return files;
}
