/**
 * Cron expressions: the five fields that say at which times of the clock a job runs, read in
 * LOCAL time. Here they are read, the next time they match is found, and they are put into
 * a few English words for the user.
 */

export class CronError extends Error {}

/** The five fields of a cron expression, each as the sorted list of values it allows. */
export interface CronSpec {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  /** 1 is January. */
  month: number[];
  /** 0 is Sunday. */
  dayOfWeek: number[];
  /** The day-of-month field was "*". */
  anyDayOfMonth: boolean;
  /** The day-of-week field was "*". */
  anyDayOfWeek: boolean;
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "jan", "mon": the three letters a name is written with in an expression. */
const threeLetters = (name: string) => name.slice(0, 3).toLowerCase();

interface Field {
  name: string;
  lowest: number;
  highest: number;
  /** Names that may be written instead of numbers; the first stands for the lowest value. */
  names?: string[];
}

const MINUTE_FIELD: Field = { name: 'minute', lowest: 0, highest: 59 };
const HOUR_FIELD: Field = { name: 'hour', lowest: 0, highest: 23 };
const DAY_OF_MONTH_FIELD: Field = { name: 'day-of-month', lowest: 1, highest: 31 };
const MONTH_FIELD: Field = { name: 'month', lowest: 1, highest: 12, names: MONTH_NAMES.map(threeLetters) };
/** Sunday may be written as 0 or as 7. */
const DAY_OF_WEEK_FIELD: Field = { name: 'day-of-week', lowest: 0, highest: 7, names: WEEKDAY_NAMES.map(threeLetters) };

/** Shorthands for whole expressions. */
const SHORTHANDS = new Map([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
]);

/** Said with every refusal: what an expression looks like. */
const EXAMPLE =
  'A schedule has five fields, "minute hour day-of-month month day-of-week", for example "*/5 * * * *" (every 5 minutes) or "0 9 * * 1-5" (weekdays at 09:00).';

function refusal(expression: string, problem: string): CronError {
  return new CronError(`The schedule "${expression}" cannot be used: ${problem}. ${EXAMPLE}`);
}

/** The values a field takes, for a message: "0-59", "1-12 or jan-dec". */
function takes(field: Field): string {
  const numbers = `${field.lowest}-${field.highest}`;
  return field.names ? `${numbers} or ${field.names[0]}-${field.names.at(-1)}` : numbers;
}

/** The texts of the five fields, in their order. */
type FieldTexts = [minute: string, hour: string, dayOfMonth: string, month: string, dayOfWeek: string];

const hasFiveFields = (fields: string[]): fields is FieldTexts => fields.length === 5;

/** The five fields as text, with a shorthand such as "@daily" written out. */
function fieldTexts(expression: string): FieldTexts {
  if (!expression) throw refusal(expression, 'it is empty');
  const lower = expression.toLowerCase();
  if (lower === '@reboot') throw refusal(expression, 'a job runs at times of the clock while the session is open, and there is no start-up it could run at');
  const writtenOut = expression.startsWith('@') ? SHORTHANDS.get(lower) : expression;
  if (writtenOut === undefined) throw refusal(expression, 'the only shorthands are @hourly, @daily, @weekly, @monthly and @yearly');
  const fields = writtenOut.split(/\s+/);
  if (fields.length === 6) throw refusal(expression, 'it has six fields, and there is no field for seconds or for the year');
  if (!hasFiveFields(fields)) throw refusal(expression, `it has ${fields.length} ${fields.length === 1 ? 'field' : 'fields'} instead of five`);
  return fields;
}

/** One value of a field, written as a number or as a name. */
function fieldValue(expression: string, text: string, field: Field): number {
  const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
  const value = named >= 0 ? field.lowest + named : /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= field.lowest && value <= field.highest)) throw refusal(expression, `the ${field.name} "${text}" is not possible: it takes ${takes(field)}`);
  return value;
}

/** The values one part of a field stands for: "*", "7" or "1-5", the first and the last also with a step ("10-40/10"). */
function valuesOfPart(expression: string, part: string, field: Field): number[] {
  const match = /^(?:\*|([a-z\d]+)(?:-([a-z\d]+))?)(?:\/(\d+))?$/i.exec(part);
  if (!match) throw refusal(expression, `the ${field.name} "${part}" cannot be read`);
  const [, from, to, stepText] = match;
  const step = stepText === undefined ? 1 : Number(stepText);
  const first = from === undefined ? field.lowest : fieldValue(expression, from, field);
  const last = from === undefined ? field.highest : to === undefined ? first : fieldValue(expression, to, field);
  if (stepText !== undefined && from !== undefined && to === undefined) {
    throw refusal(expression, `"${part}" has a step but no range to step through: write "${from}-${field.highest}/${step}"`);
  }
  if (first > last) {
    throw refusal(expression, `the range "${from}-${to}" runs backwards: write it in two parts, "${from}-${field.highest},${field.lowest}-${to}"`);
  }
  // A step that is wider than the field would allow one value only, which is never what was meant.
  const widest = field.highest - field.lowest;
  if (step < 1 || step > widest) throw refusal(expression, `the step in "${part}" has to be between 1 and ${widest} for the ${field.name}`);
  const values: number[] = [];
  for (let value = first; value <= last; value += step) values.push(value);
  return values;
}

const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);

/** All values a field allows: its parts, which commas separate, taken together. */
function valuesOfField(expression: string, text: string, field: Field): number[] {
  return sorted(text.split(',').flatMap((part) => valuesOfPart(expression, part, field)));
}

/**
 * Reads a standard cron expression of five fields: minute, hour, day-of-month, month and
 * day-of-week. A field is "*", a number, a list ("1,15"), a range ("1-5"), or a star or
 * a range with a step ("10-40/10"); months and weekdays may be named ("jan", "mon"), and
 * Sunday is 0 or 7. "@hourly", "@daily", "@weekly", "@monthly" and "@yearly" are understood.
 *
 * Anything else is refused with a message that says what is wrong and shows an example:
 * six fields, "@reboot", values outside a field, a range that runs backwards, a step
 * without a range or wider than its field.
 */
export function parseCron(expression: string): CronSpec {
  const written = expression.trim();
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fieldTexts(written);
  const values = (text: string, field: Field) => valuesOfField(written, text, field);
  return {
    minute: values(minute, MINUTE_FIELD),
    hour: values(hour, HOUR_FIELD),
    dayOfMonth: values(dayOfMonth, DAY_OF_MONTH_FIELD),
    month: values(month, MONTH_FIELD),
    dayOfWeek: sorted(values(dayOfWeek, DAY_OF_WEEK_FIELD).map((day) => day % 7)),
    anyDayOfMonth: dayOfMonth === '*',
    anyDayOfWeek: dayOfWeek === '*',
  };
}

const MINUTE = 60_000;
/** How far ahead a run is looked for before an expression counts as never matching. */
const YEARS_AHEAD = 5;

/** A day of the calendar. Months count from 1, as in an expression. */
interface CalendarDay {
  year: number;
  month: number;
  day: number;
}

/** The day a moment falls on, on the clock here. */
function dayOf(time: Date): CalendarDay {
  return { year: time.getFullYear(), month: time.getMonth() + 1, day: time.getDate() };
}

function dayAfter({ year, month, day }: CalendarDay): CalendarDay {
  // Day 0 of the following month is the last day of this one.
  const lastOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < lastOfMonth) return { year, month, day: day + 1 };
  return month < 12 ? { year, month: month + 1, day: 1 } : { year: year + 1, month: 1, day: 1 };
}

/** A number that grows with the calendar, for telling which of two days is the later one. */
const position = (date: CalendarDay) => date.year * 10_000 + date.month * 100 + date.day;

/**
 * Whether the day-of-month, month and day-of-week fields allow a day. As in cron, when the
 * day of the month and the day of the week are both restricted, one of them is enough.
 */
function dayAllowed(spec: CronSpec, { year, month, day }: CalendarDay): boolean {
  if (!spec.month.includes(month)) return false;
  const byDate = spec.dayOfMonth.includes(day);
  const byWeekday = spec.dayOfWeek.includes(new Date(Date.UTC(year, month - 1, day)).getUTCDay());
  if (spec.anyDayOfMonth) return spec.anyDayOfWeek || byWeekday;
  return spec.anyDayOfWeek ? byDate : byDate || byWeekday;
}

/**
 * The first run on a day, not before `earliest`, for an expression that names its hours.
 * Each time of the clock is taken once: when the clocks go back and a time comes twice, it
 * is the first of the two, and a time the clocks jump over does not come at all.
 */
function firstRunAtNamedHours(spec: CronSpec, date: CalendarDay, earliest: number): Date | undefined {
  for (const hour of spec.hour) {
    for (const minute of spec.minute) {
      // For a time that comes twice this gives the earlier one; for one that is jumped over, a later time of the clock.
      const time = new Date(date.year, date.month - 1, date.day, hour, minute);
      const exists = time.getHours() === hour && time.getMinutes() === minute && time.getDate() === date.day;
      if (exists && time.getTime() >= earliest) return time;
    }
  }
  return undefined;
}

/**
 * The same for an expression that runs in every hour. Here the clock is followed minute by
 * minute through the day, so that such a job keeps its rhythm when the clocks change: an
 * hour that comes twice counts twice, and one that is jumped over is simply not there.
 */
function firstRunInEveryHour(spec: CronSpec, date: CalendarDay, earliest: number): Date | undefined {
  const startOfDay = new Date(date.year, date.month - 1, date.day).getTime();
  for (let moment = Math.max(earliest, startOfDay); ; moment += MINUTE) {
    const time = new Date(moment);
    if (time.getDate() !== date.day || time.getMonth() !== date.month - 1) return undefined; // the day is over
    if (spec.minute.includes(time.getMinutes())) return time;
  }
}

/**
 * The first time strictly after `after` that the expression matches, in LOCAL time, or
 * undefined when there is none up to the same day five years later (as for "0 0 31 2 *").
 *
 * When the clocks change for daylight saving: a time that does not exist on that day is
 * skipped ("30 2 * * *" does not run in the night the clocks go forward over 02:30), and
 * a time that comes twice runs once, the first time. An expression that runs in every hour
 * ("0 * * * *", every 5 minutes) is the exception to the second rule: it goes on at its
 * rhythm through the repeated hour instead of pausing for it.
 */
export function nextRun(spec: CronSpec, after: Date): Date | undefined {
  // Runs are on whole minutes: the first that can be meant is the minute following `after`.
  const earliest = Math.floor(after.getTime() / MINUTE) * MINUTE + MINUTE;
  if (Number.isNaN(earliest) || !spec.minute.length || !spec.hour.length) return undefined;
  const latest = new Date(after);
  latest.setFullYear(latest.getFullYear() + YEARS_AHEAD);
  const lastDay = position(dayOf(latest));
  const firstRun = spec.hour.length === 24 ? firstRunInEveryHour : firstRunAtNamedHours;
  for (let date = dayOf(new Date(earliest)); position(date) <= lastDay; date = dayAfter(date)) {
    const time = dayAllowed(spec, date) ? firstRun(spec, date, earliest) : undefined;
    if (time) return time;
  }
  return undefined;
}

const twoDigits = (value: number) => String(value).padStart(2, '0');

/** The one value a field allows; undefined when it allows more. */
const onlyValue = (values: number[]) => (values.length === 1 ? values[0] : undefined);

/** "1st", "2nd", "3rd", "11th", "22nd". */
function ordinal(value: number): string {
  const teens = value % 100 >= 11 && value % 100 <= 13;
  return `${value}${teens ? 'th' : (['th', 'st', 'nd', 'rd'][value % 10] ?? 'th')}`;
}

/** "a", "a and b", "a, b and c". */
function listed(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** The step when the values are every so-many of `size`, counted from 0, as 0, 15, 30 and 45 are of 60: 15. */
function stepOf(values: number[], size: number): number | undefined {
  if (values.length < 2 || size % values.length !== 0) return undefined;
  const step = size / values.length;
  return values.every((value, index) => value === index * step) ? step : undefined;
}

/** A job that repeats within every day: "every 5 minutes", "every hour at :30", "every 2 hours". */
function rhythmInWords(spec: CronSpec): string | undefined {
  if (!spec.anyDayOfMonth || !spec.anyDayOfWeek || spec.month.length !== 12) return undefined;
  const everyHour = spec.hour.length === 24;
  const minutes = stepOf(spec.minute, 60);
  if (everyHour && minutes) return minutes === 1 ? 'every minute' : `every ${minutes} minutes`;
  const hours = everyHour ? 1 : stepOf(spec.hour, 24);
  const minute = onlyValue(spec.minute);
  if (!hours || minute === undefined) return undefined;
  const span = hours === 1 ? 'every hour' : `every ${hours} hours`;
  return minute === 0 ? span : `${span} at :${twoDigits(minute)}`;
}

/** "Mon": a day of the week as it is shown. */
const SHORT_WEEKDAYS = WEEKDAY_NAMES.map((name) => name.slice(0, 3));

/** "on weekdays", "on Mon, Wed": the days of the week, Monday first. */
function weekdaysInWords(days: number[]): string {
  if (days.length === 7) return 'every day';
  if (days.join() === '1,2,3,4,5') return 'on weekdays';
  if (days.join() === '0,6') return 'on weekends';
  const mondayFirst = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return `on ${mondayFirst.map((day) => SHORT_WEEKDAYS[day]).join(', ')}`;
}

/** The days a job runs on, when that can be said shortly: "every day", "on weekdays", "on the 1st of every month". */
function daysInWords(spec: CronSpec): string | undefined {
  const everyMonth = spec.month.length === 12;
  if (spec.anyDayOfMonth) {
    if (!everyMonth) return undefined;
    return spec.anyDayOfWeek ? 'every day' : weekdaysInWords(spec.dayOfWeek);
  }
  if (!spec.anyDayOfWeek || spec.dayOfMonth.length > 3) return undefined;
  const dates = listed(spec.dayOfMonth.map(ordinal));
  if (everyMonth) return `on the ${dates} of every month`;
  const month = onlyValue(spec.month);
  return month === undefined ? undefined : `every year on the ${dates} of ${MONTH_NAMES[month - 1]}`;
}

/** A job that runs at up to three times of the day: "every day at 09:00", "on weekdays at 09:00 and 17:00". */
function timesInWords(spec: CronSpec): string | undefined {
  const minute = onlyValue(spec.minute);
  if (minute === undefined || spec.hour.length > 3) return undefined;
  const days = daysInWords(spec);
  const times = spec.hour.map((hour) => `${twoDigits(hour)}:${twoDigits(minute)}`);
  return days && `${days} at ${listed(times)}`;
}

/**
 * A short English description for showing a job to the user: "every 5 minutes", "every hour
 * at :30", "every 2 hours", "every day at 09:00", "on weekdays at 09:00", "on Mon, Wed at
 * 14:30", "on the 1st of every month at 00:00". Anything that cannot be said as shortly,
 * and anything that is no expression, comes back as `cron "<expression>"`.
 */
export function describeCron(expression: string): string {
  const written = expression.trim().split(/\s+/).join(' ');
  try {
    const spec = parseCron(written);
    return rhythmInWords(spec) ?? timesInWords(spec) ?? `cron "${written}"`;
  } catch {
    return `cron "${written}"`;
  }
}
