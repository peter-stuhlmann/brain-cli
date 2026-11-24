/**
 * Versions, and the ranges of them a plugin can ask for, written the way npm writes them.
 */

export interface Version {
  numbers: [number, number, number];
  /** What stands behind a "-": the parts of a version before its release, such as "beta.2". */
  pre: string[];
}

/** One version in a range, where parts may be left open: "1", "1.2", "1.2.x". */
interface OpenVersion {
  numbers: [number | undefined, number | undefined, number | undefined];
  pre: string[];
}

interface Comparator {
  op: '<' | '<=' | '>' | '>=' | '=';
  version: Version;
}

const at = (major: number, minor: number, patch: number, pre: string[] = []): Version => ({ numbers: [major, minor, patch], pre });

const VERSION = /^[v=\s]*(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Reads a version whose parts may be left open. Nothing at all leaves every part open. */
function parseOpenVersion(text: string): OpenVersion | undefined {
  if (!text.trim()) return { numbers: [undefined, undefined, undefined], pre: [] };
  const match = VERSION.exec(text.trim());
  if (!match) return undefined;
  const number = (part: string | undefined) => (part === undefined || /^[xX*]$/.test(part) ? undefined : Number(part));
  return { numbers: [number(match[1]), number(match[2]), number(match[3])], pre: match[4] ? match[4].split('.') : [] };
}

/** Reads a version. "1.2" is taken as "1.2.0"; undefined for what is none. */
export function parseVersion(text: string): Version | undefined {
  const open = parseOpenVersion(text);
  const [major, minor, patch] = open?.numbers ?? [];
  if (!open || major === undefined) return undefined;
  return { numbers: [major, minor ?? 0, patch ?? 0], pre: open.pre };
}

/** Below 0 when `a` comes before `b`, above when after. A version before its release comes before the release. */
export function compareVersions(a: Version, b: Version): number {
  const [aMajor, aMinor, aPatch] = a.numbers;
  const [bMajor, bMinor, bPatch] = b.numbers;
  const difference = aMajor - bMajor || aMinor - bMinor || aPatch - bPatch;
  if (difference) return difference;
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const [xNumber, yNumber] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumber && yNumber) return Number(x) - Number(y);
    // A part of digits comes before a part of letters; parts of letters are in the order of the alphabet.
    return xNumber ? -1 : yNumber ? 1 : x < y ? -1 : 1;
  }
  return 0;
}

/** The limits one term of a range sets: "^1.2.3", "~1.2", ">=2", "1.x". Undefined for what cannot be read. */
function comparators(term: string): Comparator[] | undefined {
  const op = /^(\^|~>?|>=|<=|>|<|=)/.exec(term)?.[0] ?? '';
  const open = parseOpenVersion(term.slice(op.length));
  if (!open) return undefined;
  const [major, minor, patch] = open.numbers;
  if (major === undefined) return op === '<' || op === '>' ? [{ op: '<', version: at(0, 0, 0) }] : [];
  const from = at(major, minor ?? 0, patch ?? 0, open.pre);
  /** The first version after everything the term's own parts cover: "1.2" is followed by 1.3.0. */
  const after = minor === undefined ? at(major + 1, 0, 0) : patch === undefined ? at(major, minor + 1, 0) : undefined;
  switch (op) {
    case '^': {
      const next = major > 0 || minor === undefined ? at(major + 1, 0, 0) : minor > 0 || patch === undefined ? at(0, minor + 1, 0) : at(0, 0, patch + 1);
      return [{ op: '>=', version: from }, { op: '<', version: next }];
    }
    case '~':
    case '~>':
      return [{ op: '>=', version: from }, { op: '<', version: minor === undefined ? at(major + 1, 0, 0) : at(major, minor + 1, 0) }];
    case '>':
      return [after ? { op: '>=', version: after } : { op: '>', version: from }];
    case '>=':
      return [{ op: '>=', version: from }];
    case '<':
      return [{ op: '<', version: from }];
    case '<=':
      return [after ? { op: '<', version: after } : { op: '<=', version: from }];
    default:
      return after ? [{ op: '>=', version: from }, { op: '<', version: after }] : [{ op: '=', version: from }];
  }
}

function meets(version: Version, { op, version: limit }: Comparator): boolean {
  const order = compareVersions(version, limit);
  return op === '<' ? order < 0 : op === '<=' ? order <= 0 : op === '>' ? order > 0 : op === '>=' ? order >= 0 : order === 0;
}

const isDefined = <T>(value: T | undefined): value is T => value !== undefined;

/** The limits of one alternative of a range: terms that all have to hold, or "1.2.0 - 2.0.0". */
function limitsOf(alternative: string): Comparator[] | undefined {
  const span = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(alternative);
  const terms = span ? [`>=${span[1]}`, `<=${span[2]}`] : alternative.replace(/(\^|~>?|>=|<=|>|<|=)\s+/g, '$1').trim().split(/\s+/);
  const limits = terms.map(comparators);
  return limits.every(isDefined) ? limits.flat() : undefined;
}

/**
 * Whether a version lies in a range, written the way npm writes ranges: "^1.2.0",
 * "~1.2", ">=1.0.0 <2", "1.x", "1.2.0 - 1.9.0", alternatives with "||". A version before
 * its release ("2.0.0-beta.1") only counts where the range names one before that same release.
 */
export function versionSatisfies(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  return range.split('||').some((alternative) => {
    const limits = limitsOf(alternative);
    if (!limits || !limits.every((limit) => meets(parsed, limit))) return false;
    return !parsed.pre.length || limits.some((limit) => limit.version.pre.length > 0 && limit.version.numbers.every((number, i) => number === parsed.numbers[i]));
  });
}

/** Whether a range can be read at all. */
export const isRange = (range: string) => range.split('||').every((alternative) => limitsOf(alternative) !== undefined);
