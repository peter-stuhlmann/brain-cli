import { APICallError, RetryError } from 'ai';
import type { ResolvedProfile } from '../config.js';

/** Something the session cannot do as asked. The message says why, for the user or the model. */
export class AgentError extends Error {}

/** The message of anything that was thrown. */
export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The error of the last attempt, when the SDK gave up after retrying; otherwise the error itself. */
export function lastAttempt(err: unknown): unknown {
  return RetryError.isInstance(err) && err.lastError ? err.lastError : err;
}

/** True when an API error says that the request was too long for the model. */
export function isContextOverflow(err: unknown): boolean {
  const error = lastAttempt(err);
  const text = APICallError.isInstance(error) ? `${error.message} ${error.responseBody ?? ''}` : errorText(error);
  return /context[ _-]?(length|window|size)|maximum context|too many tokens|token limit|prompt is too long|exceeds? the (model'?s? )?(maximum|max|limit)|reduce the length/i.test(text);
}

/** The hint that goes with an error of the provider's API, if there is one for it. */
function apiHint(error: APICallError, profile: ResolvedProfile): string | undefined {
  const status = error.statusCode;
  const said = `${error.message} ${error.responseBody ?? ''}`;
  if (isContextOverflow(error)) return 'Hint: the conversation is too long for the model. Run /compact, or /clear to start over.';
  if ((status === 401 || status === 403) && profile.provider === 'bedrock')
    return `Hint: check your AWS sign-in, and that you have access to the model "${profile.model}" in the region ${profile.region ?? 'you use'}.`;
  if (status === 401 || status === 403) return 'Hint: check the API key of this profile.';
  if (status === 404) return `Hint: check the base URL and the model name "${profile.model}".`;
  if (status === 429) return 'Hint: the provider is limiting requests. Wait a moment and send the message again.';
  if (status === 400 && /image|vision|multimodal|multi-modal/i.test(said)) return 'Hint: this model may not accept images. Send the message again without the image.';
  if (status === 400 && /tool/i.test(said)) return 'Hint: this model may not support tool calls. Try --no-tools or "tools": false in the profile.';
  return undefined;
}

/** Turns SDK and network errors into a message with a hint about what to fix. */
export function formatError(err: unknown, profile: ResolvedProfile): string {
  const error = lastAttempt(err);
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const body = (error.responseBody ?? '').slice(0, 500);
    const lines = [`API error${status ? ` ${status}` : ''}: ${error.message}`];
    if (body && !error.message.includes(body.slice(0, 40))) lines.push(body);
    const hint = apiHint(error, profile);
    if (hint) lines.push(hint);
    if (!status) lines.push(`Hint: is the server reachable at ${profile.baseURL ?? 'the provider URL'}?`);
    return lines.join('\n');
  }
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
  return `Error: ${errorText(error)}${cause}`;
}

/** True when an error says that the model is overloaded or not there, so another one may help. */
export function isUnavailable(err: unknown): boolean {
  const error = lastAttempt(err);
  if (!APICallError.isInstance(error)) return false;
  const status = error.statusCode;
  return status === 529 || status === 503 || status === 502 || (status === 404 && /model/i.test(`${error.message} ${error.responseBody ?? ''}`));
}

/** The kind of error a request ended with, in the words the hooks for failed turns are told. */
export function errorKind(err: unknown): string {
  const error = lastAttempt(err);
  if (!APICallError.isInstance(error)) return 'unknown';
  const status = error.statusCode ?? 0;
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'authentication_failed';
  if (status === 402) return 'billing_error';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'invalid_request';
  return 'unknown';
}
