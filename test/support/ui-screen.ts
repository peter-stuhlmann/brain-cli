/** Helpers to read the parts of the chat's input area off a screen that `test/support/ui-tty.ts` gives. */

/** True for a rule of the input area: a row of line characters. */
const isRule = (line: string) => /^─{10,}$/.test(line);

/** The rows between the last two rules: the input line, and the lines of the message above it. */
export function inputRows(screen: string): string[] {
  const lines = screen.split('\n');
  const rules = lines.flatMap((line, i) => (isRule(line) ? [i] : []));
  const [upper, lower] = rules.slice(-2);
  return upper === undefined || lower === undefined ? [] : lines.slice(upper + 1, lower);
}

/** The rows below the last rule: suggestions, queued messages, the status line, extra lines. */
export function footerRows(screen: string): string[] {
  const lines = screen.split('\n');
  const last = lines.findLastIndex(isRule);
  return last < 0 ? [] : lines.slice(last + 1);
}

/** The rows above the first of the last two rules: the output. */
export function outputRows(screen: string): string[] {
  const lines = screen.split('\n');
  const rules = lines.flatMap((line, i) => (isRule(line) ? [i] : []));
  const upper = rules.at(-2);
  return upper === undefined ? lines : lines.slice(0, upper);
}
