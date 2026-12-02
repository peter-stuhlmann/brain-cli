/**
 * Small helpers for values that come from outside, such as the JSON lines of brain. Both the
 * extension and the page of the chat window use this file: it needs neither Node nor a browser.
 */

/** An object with fields, such as a parsed JSON object; not null and not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A string, or "" for anything else. */
export const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

/** An array, or an empty one for anything else. */
export const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
