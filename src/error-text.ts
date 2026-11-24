/** The message of something thrown, which need not be an Error. */
export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
