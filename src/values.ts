/** Tests for what JSON and YAML read from a file turn out to be. */

/** An object of keys and values, not a list and not null. */
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A text, a number or true/false. */
export const isScalar = (value: unknown): value is string | number | boolean => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
