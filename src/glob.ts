/**
 * Glob patterns as rules use them for the files they apply to: `*` (any run without a slash),
 * `**` (any number of folders), `?`, character classes such as `[a-z]` or `[!a]`, and brace
 * lists such as `{ts,tsx}`. Matching never hands a pattern to the regular expression engine,
 * so a pattern written to take very long cannot.
 */

/** How many patterns the brace lists of one pattern may stand for. */
const MAX_ALTERNATIVES = 1000;

/** A pattern with its brace lists written out. One that stands for more than MAX_ALTERNATIVES patterns gives none, so it matches nothing. */
export function expandBraces(pattern: string): string[] {
  const done: string[] = [];
  const open = [pattern];
  while (open.length) {
    const next = open.pop()!;
    const list = findBraces(next);
    if (list) open.push(...list.options.map((option) => next.slice(0, list.start) + option + next.slice(list.end)));
    else done.push(next);
    if (done.length + open.length > MAX_ALTERNATIVES) return [];
  }
  return done;
}

/**
 * The first brace list of a pattern: where it stands and what it offers. Of lists inside each other
 * that is the outer one. `{a}` without a comma is no list, and neither is a brace that is never closed.
 */
function findBraces(pattern: string): { start: number; end: number; options: string[] } | undefined {
  const open: Array<{ start: number; commas: number[] }> = [];
  let first: { start: number; commas: number[]; end: number } | undefined;
  // Once a list is found and no brace is open any more, nothing further on can stand before it.
  for (let i = 0; i < pattern.length && !(first && !open.length); i++) {
    const char = pattern[i];
    if (char === '{') {
      open.push({ start: i, commas: [] });
    } else if (char === ',') {
      open[open.length - 1]?.commas.push(i);
    } else if (char === '}' && open.length) {
      const closed = open.pop()!;
      if (closed.commas.length && (!first || closed.start < first.start)) first = { ...closed, end: i };
    }
  }
  if (!first) return undefined;
  const bounds = [first.start, ...first.commas, first.end];
  return { start: first.start, end: first.end + 1, options: bounds.slice(1).map((to, n) => pattern.slice(bounds[n]! + 1, to)) };
}

/**
 * One step of a glob: a test for a single character, `*` (any run without a slash), `**` (anything),
 * or `**` with its slash where a folder name would stand (any number of folders, also none).
 */
type Step = ((char: string) => boolean) | '*' | '**' | '**/';

/** True when a glob without brace lists matches the path. One without a slash only has to match the file name. */
export function globMatches(glob: string, path: string): boolean {
  if (!glob.includes('/')) return stepsMatch(globSteps(glob), [...path.slice(path.lastIndexOf('/') + 1)]);
  const fromBase = glob.replace(/^\.?\//, '');
  return stepsMatch(globSteps(fromBase.endsWith('/') ? `${fromBase}**` : fromBase), [...path]);
}

/** Reads a glob without brace lists into its steps. A `[` that is never closed is a plain character. */
function globSteps(glob: string): Step[] {
  const chars = [...glob];
  const steps: Step[] = [];
  for (let i = 0; i < chars.length; ) {
    const char = chars[i]!;
    const group = char === '[' ? readClass(chars, i) : undefined;
    if (char === '*' && chars[i + 1] === '*') {
      const folders = chars[i + 2] === '/' && (i === 0 || chars[i - 1] === '/');
      addWildcard(steps, folders ? '**/' : '**');
      i += folders ? 3 : 2;
    } else if (char === '*') {
      addWildcard(steps, '*');
      i++;
    } else if (group) {
      steps.push(group.fits);
      i = group.end;
    } else {
      steps.push(char === '?' ? (other) => other !== '/' : (other) => other === char);
      i++;
    }
  }
  return steps;
}

/**
 * Adds a wildcard to the steps. Of two next to each other the wider one is enough: `***` is `**`,
 * and so is `****`. (A `*` step is never followed by a `**` step: three stars are read as `**` and `*`.)
 */
function addWildcard(steps: Step[], wildcard: '*' | '**' | '**/'): void {
  const last = steps[steps.length - 1];
  if (last === wildcard || (last === '**' && wildcard === '*')) return;
  steps.push(wildcard);
}

/** Reads the character class that opens at `at`, e.g. `[abc]`, `[a-z]` or `[!a]`: a test for one character, and where the class ends. Undefined when it is never closed. */
function readClass(glob: string[], at: number): { fits: (char: string) => boolean; end: number } | undefined {
  const negated = glob[at + 1] === '!' || glob[at + 1] === '^';
  const first = at + (negated ? 2 : 1);
  const ranges: Array<[from: string, to: string]> = [];
  let i = first;
  while (i < glob.length && (glob[i] !== ']' || i === first)) {
    const range = glob[i + 1] === '-' && i + 2 < glob.length && glob[i + 2] !== ']';
    ranges.push([glob[i]!, glob[range ? i + 2 : i]!]);
    i += range ? 3 : 1;
  }
  if (i >= glob.length) return undefined;
  return { fits: (char) => char !== '/' && ranges.some(([from, to]) => char >= from && char <= to) !== negated, end: i + 1 };
}

/**
 * True when the steps match the whole path. Filled in from the end, step by step, instead of handing a
 * regular expression to the engine: a pattern with many wildcards then cannot take long.
 */
function stepsMatch(steps: Step[], path: string[]): boolean {
  const end = path.length;
  // Every test for a single character needs a character of its own.
  if (steps.filter((step) => typeof step === 'function').length > end) return false;
  // rest[i]: the steps behind the current one match the path from character i on.
  let rest = new Uint8Array(end + 2);
  rest[end] = 1;
  for (let s = steps.length - 1; s >= 0; s--) {
    const step = steps[s]!;
    const here = new Uint8Array(end + 2);
    let afterSlash = 0; // for `**/`: the rest matches behind a slash further on
    for (let i = end; i >= 0; i--) {
      const char: string | undefined = path[i];
      if (typeof step === 'function') {
        here[i] = char !== undefined && step(char) ? rest[i + 1]! : 0;
      } else if (step === '*') {
        here[i] = rest[i]! || (char !== undefined && char !== '/' ? here[i + 1]! : 0);
      } else if (step === '**') {
        here[i] = rest[i]! || (char !== undefined ? here[i + 1]! : 0);
      } else {
        if (char === '/' && rest[i + 1]) afterSlash = 1;
        here[i] = rest[i]! || afterSlash;
      }
    }
    rest = here;
  }
  return rest[0] === 1;
}
