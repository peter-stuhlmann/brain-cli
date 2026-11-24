/**
 * Intervals as a user writes them for `/loop` ("5m", "every 2 hours", "daily"), turned into
 * the cron expressions that keep them.
 */

interface Unit {
  name: string;
  seconds: number;
  /** The ways it is written after a number. */
  written: string[];
}

const SECOND: Unit = { name: 'second', seconds: 1, written: ['s', 'sec', 'secs', 'second', 'seconds'] };
const MINUTE: Unit = { name: 'minute', seconds: 60, written: ['m', 'min', 'mins', 'minute', 'minutes'] };
const HOUR: Unit = { name: 'hour', seconds: 3600, written: ['h', 'hr', 'hrs', 'hour', 'hours'] };
const DAY: Unit = { name: 'day', seconds: 86_400, written: ['d', 'day', 'days'] };
const WEEK: Unit = { name: 'week', seconds: 604_800, written: ['w', 'wk', 'wks', 'week', 'weeks'] };
const UNITS = [SECOND, MINUTE, HOUR, DAY, WEEK];

/** Single words that are an interval. */
const ADVERBS = new Map([
  ['hourly', 'hour'],
  ['daily', 'day'],
  ['weekly', 'week'],
]);

/**
 * The intervals an inexact one is rounded to, in minutes: the round ones people use, each of
 * which fits into the hour, the day or the week without a remainder.
 */
const ROUND_INTERVALS = [1, 2, 3, 4, 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440, 10_080];

/** What an interval says: how many of which unit. "every 5 minutes" is 5 minutes, "hourly" and "hour" are 1 hour. */
function readInterval(text: string): { amount: number; unit: Unit } | undefined {
  const words = text.trim().toLowerCase().replace(/^every\s+/, '');
  const match = /^(\d+(?:\.\d+)?)?\s*([a-z]+)$/.exec(ADVERBS.get(words) ?? words);
  if (!match) return undefined;
  const [, number, unitText = ''] = match;
  const unit = UNITS.find((candidate) => candidate.written.includes(unitText));
  if (!unit) return undefined;
  // Without a number only the whole word counts, as in "every hour": a lone "m" or "days" says nothing.
  if (number === undefined && unitText !== unit.name) return undefined;
  const amount = number === undefined ? 1 : Number(number);
  return amount > 0 ? { amount, unit } : undefined;
}

/**
 * Whether cron can run exactly every so-many minutes: the interval has to fit into the hour,
 * the day or the week without a remainder. From an hour on, only whole hours can be kept: an
 * hour and a half fits into the day, but not onto the hours of the clock.
 */
function fitsTheClock(minutes: number): boolean {
  if (minutes < 60) return 60 % minutes === 0;
  const hours = minutes / 60;
  if (!Number.isInteger(hours)) return false;
  return hours < 24 ? 24 % hours === 0 : hours === 24 || hours === 24 * 7;
}

/** The expression that runs every so-many minutes, for an interval that fits the clock. */
function cronEvery(minutes: number): string {
  if (minutes === 1) return '* * * * *';
  if (minutes < 60) return `*/${minutes} * * * *`;
  const hours = minutes / 60;
  if (hours === 1) return '0 * * * *';
  if (hours < 24) return `0 */${hours} * * *`;
  return hours === 24 ? '0 0 * * *' : '0 0 * * 0';
}

/** The round interval nearest to one that cannot be kept exactly. Between two that are equally near it is the longer one. */
function nearestRound(minutes: number): number {
  return ROUND_INTERVALS.reduce((best, candidate) => (Math.abs(candidate - minutes) <= Math.abs(best - minutes) ? candidate : best));
}

/** "every 5 minutes", "every hour", "every day": an interval of so-many minutes in its largest unit. */
function intervalInWords(minutes: number): string {
  const unit = [WEEK, DAY, HOUR].find((candidate) => (minutes * 60) % candidate.seconds === 0) ?? MINUTE;
  const count = (minutes * 60) / unit.seconds;
  return count === 1 ? `every ${unit.name}` : `every ${count} ${unit.name}s`;
}

/**
 * Turns what a user writes for an interval into a cron expression: "5m", "30 minutes", "2h",
 * "1d", "every 5 minutes", "every hour", "hourly", "daily", "weekly", "45s". Undefined when
 * the text is no interval.
 *
 * Cron knows no seconds, so those are rounded up to whole minutes. An interval cron cannot
 * keep exactly (7m, 90m: it has to fit into the hour or the day without a remainder) becomes
 * the nearest round one, and `note` says what was done: "7 minutes is not possible exactly:
 * using every 5 minutes". The runs are on the clock, not counted from now: minutes from the
 * full hour, hours at :00, days at 00:00, weeks on Sunday at 00:00.
 */
export function intervalToCron(text: string): { cron: string; note?: string } | undefined {
  const interval = readInterval(text);
  if (!interval) return undefined;
  const seconds = Math.round(interval.amount * interval.unit.seconds);
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const used = fitsTheClock(minutes) ? minutes : nearestRound(minutes);
  const cron = cronEvery(used);
  if (used * 60 === seconds) return { cron };
  const asked = `${interval.amount} ${interval.unit.name}${interval.amount === 1 ? '' : 's'}`;
  return { cron, note: `${asked} is not possible exactly: using ${intervalInWords(used)}` };
}

/** The interval and the prompt that the arguments of `/loop` hold. */
interface LoopParts {
  interval: string;
  prompt: string;
}

/** An interval the arguments begin with: "5m …", "30 minutes …", "every 2 hours …", "every hour …". */
function leadingInterval(text: string): LoopParts | undefined {
  const every = /^every\s+/i.exec(text);
  const rest = every ? text.slice(every[0].length) : text;
  for (const pattern of [/^(\S+\s+\S+)(?:\s+([\s\S]*))?$/, /^(\S+)(?:\s+([\s\S]*))?$/]) {
    const match = pattern.exec(rest);
    if (!match) continue;
    const [, interval = '', prompt = ''] = match;
    // Without "every" in front, only a number can begin an interval: "daily notes" is a prompt.
    if ((every || /^\d/.test(interval)) && intervalToCron(interval)) return { interval, prompt };
  }
  return undefined;
}

/** An interval the arguments end with: "… every 2 hours", "… every 20m". "check every PR" has none. */
function trailingInterval(text: string): LoopParts | undefined {
  for (const pattern of [/^([\s\S]*\S)\s+every\s+(\S+\s+\S+)$/i, /^([\s\S]*\S)\s+every\s+(\S+)$/i]) {
    const match = pattern.exec(text);
    if (!match) continue;
    const [, prompt = '', written = ''] = match;
    const interval = written.replace(/[.!]+$/, '');
    if (intervalToCron(interval)) return { interval, prompt: prompt.replace(/[\s,]+$/, '') };
  }
  return undefined;
}

/**
 * Splits the arguments of `/loop` into the interval and the prompt to repeat. The interval
 * stands in front ("5m check the build", "every 5 minutes check the build") or at the end
 * after "every" ("check the build every 2 hours"), and comes back the way `intervalToCron`
 * takes it: "5m", "5 minutes", "2 hours". Without one ("check the build") the caller lets
 * the model pace itself. The prompt may itself start with "/": a command to repeat.
 */
export function parseLoopArgs(args: string): { interval?: string; prompt: string } {
  const text = args.trim();
  return leadingInterval(text) ?? trailingInterval(text) ?? { prompt: text };
}
