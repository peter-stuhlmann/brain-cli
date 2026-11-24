import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CronSpec, nextRun, parseCron } from '../src/cron-expression.js';
import { CronError, describeCron, intervalToCron, type Job, parseLoopArgs, Scheduler } from '../src/cron.js';
import { itemAt } from './support/list.js';

/**
 * The time zone the tests run in, wherever the process lets itself be put into one. It is
 * set before anything is imported, and so before anything makes a Date.
 */
const zone = vi.hoisted(() => {
  const before = process.env.TZ;
  process.env.TZ = 'Europe/Berlin';
  return { home: 'Europe/Berlin', before };
});
const HOME_ZONE = zone.home;

// Whatever runs in this process afterwards finds the time zone as it was.
afterAll(() => {
  if (zone.before === undefined) delete process.env.TZ;
  else process.env.TZ = zone.before;
});

/**
 * Whether this process can be put into a time zone and the zone then has the clock changes
 * the tests count on. Each fact is a moment and how many minutes the zone is ahead of UTC then.
 */
function zoneWorks(zone: string, facts: Array<[moment: string, minutesAhead: number]>): boolean {
  process.env.TZ = zone;
  const works = facts.every(([moment, minutesAhead]) => new Date(moment).getTimezoneOffset() === -minutesAhead);
  process.env.TZ = HOME_ZONE;
  return works;
}

// 2026: the clocks go forward on 29 March at 02:00 (to 03:00) and back on 25 October at 03:00 (to 02:00).
const BERLIN = zoneWorks('Europe/Berlin', [
  ['2026-01-15T12:00:00Z', 60],
  ['2026-03-29T00:59:00Z', 60],
  ['2026-03-29T01:00:00Z', 120],
  ['2026-10-25T00:59:00Z', 120],
  ['2026-10-25T01:00:00Z', 60],
]);
// 2026: forward on 8 March at 02:00 (to 03:00), back on 1 November at 02:00 (to 01:00).
const NEW_YORK = zoneWorks('America/New_York', [
  ['2026-01-15T12:00:00Z', -300],
  ['2026-03-08T06:59:00Z', -300],
  ['2026-03-08T07:00:00Z', -240],
  ['2026-11-01T05:59:00Z', -240],
  ['2026-11-01T06:00:00Z', -300],
]);
// Half an hour only, and in the south: back on 5 April at 02:00 (to 01:30), forward on 4 October at 02:00 (to 02:30).
const LORD_HOWE = zoneWorks('Australia/Lord_Howe', [
  ['2026-01-15T12:00:00Z', 660],
  ['2026-04-04T14:59:00Z', 660],
  ['2026-04-04T15:00:00Z', 630],
  ['2026-10-03T15:29:00Z', 630],
  ['2026-10-03T15:30:00Z', 660],
]);
// The change is at midnight: forward on 8 March at 00:00 (to 01:00), back on 1 November at 01:00 (to 00:00).
const HAVANA = zoneWorks('America/Havana', [
  ['2026-01-15T12:00:00Z', -300],
  ['2026-03-08T04:59:00Z', -300],
  ['2026-03-08T05:00:00Z', -240],
  ['2026-11-01T04:59:00Z', -240],
  ['2026-11-01T05:00:00Z', -300],
]);

/** Puts the tests of a group into a time zone. */
function inZone(zone: string): void {
  beforeAll(() => {
    process.env.TZ = zone;
  });
  afterAll(() => {
    process.env.TZ = HOME_ZONE;
  });
}

/** A time on the clock here: at(2026, 1, 14, 10, 30) is 14 January 2026, 10:30. */
const at = (year: number, month: number, day: number, hour = 0, minute = 0, second = 0) => new Date(year, month - 1, day, hour, minute, second);

/** A time on the clock here as "2026-01-14 10:30", or "never". */
function stamp(time: Date | number | undefined): string {
  if (time === undefined) return 'never';
  const date = new Date(time);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The next run after a time, on the clock here. */
const next = (expression: string, after: Date) => stamp(nextRun(parseCron(expression), after));

/** The next runs one after the other, each asked for from the one before. */
function runs(expression: string, after: Date, count: number): Date[] {
  const spec = parseCron(expression);
  const times: Date[] = [];
  for (let from = after; times.length < count; from = itemAt(times, -1)) {
    const time = nextRun(spec, from);
    if (!time) break;
    times.push(time);
  }
  return times;
}

/** The same in UTC, for the nights the clocks change: asked from a moment like "2026-03-28T12:00:00Z". */
const runsInUtc = (expression: string, after: string, count: number) => runs(expression, new Date(after), count).map((time) => time.toISOString());

/** The values from..to, every `step`. */
function range(from: number, to: number, step = 1): number[] {
  const values: number[] = [];
  for (let value = from; value <= to; value += step) values.push(value);
  return values;
}

/** The message of the CronError an action ends with. */
function refusalOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CronError);
    return (error as Error).message;
  }
  throw new Error('nothing was refused');
}

describe('parseCron', () => {
  it('reads a star as every value of the field', () => {
    expect(parseCron('* * * * *')).toEqual({
      minute: range(0, 59),
      hour: range(0, 23),
      dayOfMonth: range(1, 31),
      month: range(1, 12),
      dayOfWeek: range(0, 6),
      anyDayOfMonth: true,
      anyDayOfWeek: true,
    });
  });

  it('reads single numbers', () => {
    expect(parseCron('5 4 3 2 1')).toEqual({ minute: [5], hour: [4], dayOfMonth: [3], month: [2], dayOfWeek: [1], anyDayOfMonth: false, anyDayOfWeek: false });
    expect(parseCron('05 04 03 02 01').minute).toEqual([5]);
    expect(parseCron('0 0 1 1 0')).toMatchObject({ minute: [0], hour: [0], dayOfMonth: [1], month: [1], dayOfWeek: [0] });
    expect(parseCron('59 23 31 12 6')).toMatchObject({ minute: [59], hour: [23], dayOfMonth: [31], month: [12], dayOfWeek: [6] });
  });

  it('reads lists, sorted and without doubles', () => {
    expect(parseCron('1,15 * * * *').minute).toEqual([1, 15]);
    expect(parseCron('15,1,15,30 22,6 * * *')).toMatchObject({ minute: [1, 15, 30], hour: [6, 22] });
  });

  it('reads ranges', () => {
    expect(parseCron('0 9 * * 1-5').dayOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron('10-12 9-17 28-31 6-8 *')).toMatchObject({ minute: [10, 11, 12], hour: range(9, 17), dayOfMonth: [28, 29, 30, 31], month: [6, 7, 8] });
    expect(parseCron('7-7 * * * *').minute).toEqual([7]);
  });

  it('reads steps over a whole field', () => {
    expect(parseCron('*/5 */6 */10 */3 */2')).toMatchObject({
      minute: range(0, 55, 5),
      hour: [0, 6, 12, 18],
      dayOfMonth: [1, 11, 21, 31],
      month: [1, 4, 7, 10],
      dayOfWeek: [0, 2, 4, 6],
    });
    expect(parseCron('*/1 * * * *').minute).toEqual(range(0, 59));
    expect(parseCron('*/59 * * * *').minute).toEqual([0, 59]);
  });

  it('reads steps over a range', () => {
    expect(parseCron('10-40/10 8-18/5 1-31/7 * *')).toMatchObject({ minute: [10, 20, 30, 40], hour: [8, 13, 18], dayOfMonth: [1, 8, 15, 22, 29] });
  });

  it('reads lists of numbers, ranges and steps mixed', () => {
    expect(parseCron('0,30,45-50/5 */12,5 * * *')).toMatchObject({ minute: [0, 30, 45, 50], hour: [0, 5, 12] });
  });

  it('reads the names of the months', () => {
    expect(parseCron('0 0 1 jan,JUL *').month).toEqual([1, 7]);
    expect(parseCron('0 0 1 mar-may *').month).toEqual([3, 4, 5]);
    expect(parseCron('0 0 1 jan,feb,mar,apr,may,jun,jul,aug,sep,oct,nov,dec *').month).toEqual(range(1, 12));
    expect(parseCron('0 0 1 Feb-10/4 *').month).toEqual([2, 6, 10]);
  });

  it('reads the names of the weekdays', () => {
    expect(parseCron('0 9 * * mon-fri').dayOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron('0 9 * * SUN').dayOfWeek).toEqual([0]);
    expect(parseCron('0 9 * * sun,mon,tue,wed,thu,fri,sat').dayOfWeek).toEqual(range(0, 6));
    expect(parseCron('0 9 * * Mon,Wed').dayOfWeek).toEqual([1, 3]);
  });

  it('takes 7 as Sunday', () => {
    expect(parseCron('0 0 * * 7').dayOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 0,7').dayOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 5-7').dayOfWeek).toEqual([0, 5, 6]);
    expect(parseCron('0 0 * * 0-7').dayOfWeek).toEqual(range(0, 6));
  });

  it('says for the two day fields whether they were a star', () => {
    expect(parseCron('0 0 1 * *')).toMatchObject({ anyDayOfMonth: false, anyDayOfWeek: true });
    expect(parseCron('0 0 * * 1')).toMatchObject({ anyDayOfMonth: true, anyDayOfWeek: false });
    expect(parseCron('0 0 13 * 5')).toMatchObject({ anyDayOfMonth: false, anyDayOfWeek: false });
    // Only a plain star counts: a star with a step and a range over everything are restrictions.
    expect(parseCron('0 0 */2 * 0-6')).toMatchObject({ anyDayOfMonth: false, anyDayOfWeek: false });
  });

  it.each([
    ['@hourly', '0 * * * *'],
    ['@daily', '0 0 * * *'],
    ['@midnight', '0 0 * * *'],
    ['@weekly', '0 0 * * 0'],
    ['@monthly', '0 0 1 * *'],
    ['@yearly', '0 0 1 1 *'],
    ['@annually', '0 0 1 1 *'],
    ['  @Daily ', '0 0 * * *'],
  ])('understands %s as "%s"', (shorthand, writtenOut) => {
    expect(parseCron(shorthand)).toEqual(parseCron(writtenOut));
  });

  it('does not mind spaces and tabs around and between the fields', () => {
    expect(parseCron('  */5 \t *   * * *  ')).toEqual(parseCron('*/5 * * * *'));
  });

  it.each([
    ['', /it is empty/],
    ['   ', /it is empty/],
    ['*', /1 field instead of five/],
    ['* * * *', /4 fields instead of five/],
    ['every 5 minutes', /3 fields instead of five/],
    ['0 */5 * * * *', /six fields.*no field for seconds or for the year/],
    ['* * * * * * *', /7 fields instead of five/],
    ['@reboot', /no start-up/],
    ['@REBOOT', /no start-up/],
    ['@fortnightly', /only shorthands are @hourly, @daily, @weekly, @monthly and @yearly/],
    ['@every 5m', /only shorthands are/],
    ['@daily 5', /only shorthands are/],
    ['60 * * * *', /the minute "60" is not possible: it takes 0-59/],
    ['* 24 * * *', /the hour "24" is not possible: it takes 0-23/],
    ['* * 0 * *', /the day-of-month "0" is not possible: it takes 1-31/],
    ['* * 32 * *', /the day-of-month "32" is not possible/],
    ['* * * 0 *', /the month "0" is not possible: it takes 1-12 or jan-dec/],
    ['* * * 13 *', /the month "13" is not possible/],
    ['* * * * 8', /the day-of-week "8" is not possible: it takes 0-7 or sun-sat/],
    ['* * * foo *', /the month "foo" is not possible/],
    ['* * * * funday', /the day-of-week "funday" is not possible/],
    ['* * * mon *', /the month "mon" is not possible/],
    ['* * * * jan', /the day-of-week "jan" is not possible/],
    ['jan * * * *', /the minute "jan" is not possible/],
    ['10-70 * * * *', /the minute "70" is not possible/],
    ['99999999999999999999 * * * *', /is not possible/],
    ['-1 * * * *', /the minute "-1" cannot be read/],
    ['1.5 * * * *', /the minute "1.5" cannot be read/],
    ['1-2-3 * * * *', /the minute "1-2-3" cannot be read/],
    ['1- * * * *', /the minute "1-" cannot be read/],
    ['1,,2 * * * *', /the minute "" cannot be read/],
    [', * * * *', /the minute "" cannot be read/],
    ['*/x * * * *', /cannot be read/],
    ['*/ * * * *', /cannot be read/],
    ['*-5 * * * *', /cannot be read/],
    ['? * * * *', /the minute "\?" cannot be read/],
    ['* * * * 1#2', /the day-of-week "1#2" cannot be read/],
    ['* * L * *', /the day-of-month "L" is not possible/],
    ['*/0 * * * *', /the step in "\*\/0" has to be between 1 and 59 for the minute/],
    ['*/90 * * * *', /the step in "\*\/90" has to be between 1 and 59 for the minute/],
    ['0 */24 * * *', /the step in "\*\/24" has to be between 1 and 23 for the hour/],
    ['5/15 * * * *', /"5\/15" has a step but no range to step through: write "5-59\/15"/],
    ['30-10 * * * *', /the range "30-10" runs backwards: write it in two parts, "30-59,0-10"/],
    ['0 22-6 * * *', /the range "22-6" runs backwards: write it in two parts, "22-23,0-6"/],
    ['0 0 * * fri-mon', /the range "fri-mon" runs backwards/],
    ['nonsense', /1 field instead of five/],
  ])('refuses "%s"', (expression, problem) => {
    const message = refusalOf(() => parseCron(expression));
    expect(message).toMatch(problem);
    // Every refusal names the expression and shows what a good one looks like.
    expect(message).toContain(`"${expression.trim()}"`);
    expect(message).toContain('for example "*/5 * * * *"');
  });

  it('accepts what a refusal proposes instead', () => {
    expect(parseCron('5-59/15 * * * *').minute).toEqual([5, 20, 35, 50]);
    expect(parseCron('0 22-23,0-6 * * *').hour).toEqual([0, 1, 2, 3, 4, 5, 6, 22, 23]);
    expect(parseCron('0 0 * * fri-7,0-mon').dayOfWeek).toEqual([0, 1, 5, 6]);
  });
});

describe('nextRun', () => {
  it('gives the first whole minute strictly after the given time', () => {
    expect(next('* * * * *', at(2026, 1, 14, 10, 0, 0))).toBe('2026-01-14 10:01');
    expect(next('* * * * *', at(2026, 1, 14, 10, 0, 59))).toBe('2026-01-14 10:01');
    const run = nextRun(parseCron('* * * * *'), new Date(at(2026, 1, 14, 10, 0, 59).getTime() + 999));
    expect(stamp(run)).toBe('2026-01-14 10:01');
    expect([run?.getSeconds(), run?.getMilliseconds()]).toEqual([0, 0]);
  });

  it('does not give the time it was asked from, even when that one matches', () => {
    expect(next('30 10 * * *', at(2026, 1, 14, 10, 29, 59))).toBe('2026-01-14 10:30');
    expect(next('30 10 * * *', at(2026, 1, 14, 10, 30))).toBe('2026-01-15 10:30');
    expect(next('*/5 * * * *', at(2026, 1, 14, 10, 5))).toBe('2026-01-14 10:10');
  });

  it('goes through the minutes of an hour and on into the next hour', () => {
    expect(next('*/5 * * * *', at(2026, 1, 14, 10, 2))).toBe('2026-01-14 10:05');
    expect(next('*/5 * * * *', at(2026, 1, 14, 10, 57))).toBe('2026-01-14 11:00');
    expect(next('30 * * * *', at(2026, 1, 14, 10, 30))).toBe('2026-01-14 11:30');
    expect(runs('*/20 * * * *', at(2026, 1, 14, 10, 5), 4).map(stamp)).toEqual(['2026-01-14 10:20', '2026-01-14 10:40', '2026-01-14 11:00', '2026-01-14 11:20']);
  });

  it('goes through the named hours and minutes of a day in order', () => {
    expect(runs('15,45 9,17 * * *', at(2026, 1, 14, 9, 20), 4).map(stamp)).toEqual(['2026-01-14 09:45', '2026-01-14 17:15', '2026-01-14 17:45', '2026-01-15 09:15']);
    expect(runs('0 */8 * * *', at(2026, 1, 14, 7, 0), 3).map(stamp)).toEqual(['2026-01-14 08:00', '2026-01-14 16:00', '2026-01-15 00:00']);
  });

  it('crosses midnight', () => {
    expect(next('0 9 * * *', at(2026, 1, 14, 9, 0))).toBe('2026-01-15 09:00');
    expect(next('*/15 * * * *', at(2026, 1, 14, 23, 50))).toBe('2026-01-15 00:00');
    expect(next('0 0 * * *', at(2026, 1, 14, 0, 0))).toBe('2026-01-15 00:00');
  });

  it('crosses the end of a month', () => {
    expect(next('30 8 * * *', at(2026, 1, 31, 9, 0))).toBe('2026-02-01 08:30');
    expect(next('0 0 1 * *', at(2026, 1, 15))).toBe('2026-02-01 00:00');
    expect(next('*/30 * * * *', at(2026, 4, 30, 23, 45))).toBe('2026-05-01 00:00');
  });

  it('crosses the end of a year', () => {
    expect(next('0 0 1 1 *', at(2026, 6, 15))).toBe('2027-01-01 00:00');
    expect(next('*/10 * * * *', at(2026, 12, 31, 23, 55))).toBe('2027-01-01 00:00');
    expect(next('0 12 15 6 *', at(2026, 6, 15, 12, 0))).toBe('2027-06-15 12:00');
  });

  it('keeps to the months that are named', () => {
    expect(runs('0 12 1 mar,sep *', at(2026, 1, 14), 3).map(stamp)).toEqual(['2026-03-01 12:00', '2026-09-01 12:00', '2027-03-01 12:00']);
    expect(next('*/5 * * 7 *', at(2026, 1, 14, 10, 0))).toBe('2026-07-01 00:00');
  });

  it('knows how long each month is', () => {
    expect(runs('0 12 31 * *', at(2026, 1, 31, 12, 0), 4).map(stamp)).toEqual(['2026-03-31 12:00', '2026-05-31 12:00', '2026-07-31 12:00', '2026-08-31 12:00']);
    expect(runs('0 12 30 * *', at(2026, 1, 30, 12, 0), 2).map(stamp)).toEqual(['2026-03-30 12:00', '2026-04-30 12:00']);
    expect(next('0 12 * * *', at(2026, 2, 28, 12, 0))).toBe('2026-03-01 12:00');
    expect(next('0 12 * * *', at(2026, 4, 30, 12, 0))).toBe('2026-05-01 12:00');
  });

  it('knows leap years', () => {
    expect(next('0 12 29 2 *', at(2026, 3, 1))).toBe('2028-02-29 12:00');
    expect(next('0 12 29 * *', at(2027, 1, 29, 12, 0))).toBe('2027-03-29 12:00');
    expect(next('0 12 29 * *', at(2028, 1, 29, 12, 0))).toBe('2028-02-29 12:00');
    expect(next('0 12 * * *', at(2028, 2, 28, 12, 0))).toBe('2028-02-29 12:00');
    // 2100 is no leap year: after 2096 the next 29 February is that of 2104.
    expect(next('0 12 29 2 *', at(2099, 3, 1))).toBe('2104-02-29 12:00');
  });

  it('looks five years ahead and no further', () => {
    expect(next('0 12 29 2 *', at(2096, 3, 1))).toBe('never');
    expect(next('0 12 29 2 *', at(2099, 2, 28))).toBe('never');
    expect(next('0 12 14 1 *', at(2026, 1, 14, 12, 0))).toBe('2027-01-14 12:00');
  });

  it('runs on the days of the week that are named', () => {
    // 14 January 2026 is a Wednesday.
    expect(next('0 9 * * 1', at(2026, 1, 14, 12, 0))).toBe('2026-01-19 09:00');
    expect(next('0 9 * * 1-5', at(2026, 1, 16, 9, 0))).toBe('2026-01-19 09:00');
    for (const sunday of ['0', '7', 'sun']) expect(next(`0 9 * * ${sunday}`, at(2026, 1, 14, 12, 0))).toBe('2026-01-18 09:00');
    expect(runs('0 9 * * sat,sun', at(2026, 1, 14), 3).map(stamp)).toEqual(['2026-01-17 09:00', '2026-01-18 09:00', '2026-01-24 09:00']);
  });

  it('takes the day of the month OR the day of the week when both are restricted', () => {
    // The 13th or a Friday. 13 January 2026 is a Tuesday, 13 February a Friday.
    expect(runs('0 12 13 * 5', at(2026, 1, 8, 12, 0), 7).map(stamp)).toEqual([
      '2026-01-09 12:00',
      '2026-01-13 12:00',
      '2026-01-16 12:00',
      '2026-01-23 12:00',
      '2026-01-30 12:00',
      '2026-02-06 12:00',
      '2026-02-13 12:00',
    ]);
  });

  it('takes only the restricted one when the other day field is a star', () => {
    expect(runs('0 12 * * 5', at(2026, 1, 8, 12, 0), 3).map(stamp)).toEqual(['2026-01-09 12:00', '2026-01-16 12:00', '2026-01-23 12:00']);
    expect(runs('0 12 13 * *', at(2026, 1, 8, 12, 0), 3).map(stamp)).toEqual(['2026-01-13 12:00', '2026-02-13 12:00', '2026-03-13 12:00']);
  });

  it.each(['0 0 31 2 *', '0 0 30 2 *', '0 0 30,31 feb *', '0 0 31 4,6,9,11 *', '*/5 * 31 2 *'])('gives nothing for "%s", which never comes', (expression) => {
    expect(nextRun(parseCron(expression), at(2026, 1, 14, 10, 0))).toBeUndefined();
  });

  it('agrees with reading the clock minute by minute, for expressions of many kinds', () => {
    const choices = [
      ['*', '*/5', '*/15', '0', '30', '59', '7,22,53', '10-20/3'],
      ['*', '*/6', '0', '9', '23', '8-17', '0,12'],
      ['*', '1', '15', '31', '1-7', '*/10', '28-31'],
      ['*', '1', '2', 'jan-mar'],
      ['*', '0', '1-5', '6,7', 'mon', '3'],
    ];
    // Always the same choices, so that a failure shows again on the next run.
    let seed = 20260114;
    const pick = (count: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % count;
    };
    const matches = (spec: CronSpec, time: Date) => {
      if (!spec.minute.includes(time.getMinutes()) || !spec.hour.includes(time.getHours()) || !spec.month.includes(time.getMonth() + 1)) return false;
      const byDate = spec.dayOfMonth.includes(time.getDate());
      const byWeekday = spec.dayOfWeek.includes(time.getDay());
      if (spec.anyDayOfMonth || spec.anyDayOfWeek) return (spec.anyDayOfMonth || byDate) && (spec.anyDayOfWeek || byWeekday);
      return byDate || byWeekday;
    };
    // Three weeks in which the clocks change nowhere.
    const end = at(2026, 2, 4).getTime();
    let found = 0;
    for (let round = 0; round < 120; round++) {
      const expression = choices.map((field) => field[pick(field.length)]).join(' ');
      const spec = parseCron(expression);
      const after = new Date(at(2026, 1, 14).getTime() + pick(6 * 24 * 60) * 60_000 + pick(60_000));
      let expected: number | undefined;
      for (let moment = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000; moment <= end && expected === undefined; moment += 60_000) {
        if (matches(spec, new Date(moment))) expected = moment;
      }
      const run = nextRun(spec, after)?.getTime();
      if (expected === undefined) expect(run === undefined || run > end, `"${expression}" after ${stamp(after)} gave ${stamp(run)}`).toBe(true);
      else expect(stamp(run), `"${expression}" after ${stamp(after)}`).toBe(stamp(expected));
      if (expected !== undefined) found++;
    }
    // Most of them run within the three weeks; the comparison is not an empty one.
    expect(found).toBeGreaterThan(60);
  });

  it('gives nothing for a spec without minutes or hours, and for a broken date', () => {
    const everyMinute = parseCron('* * * * *');
    expect(nextRun({ ...everyMinute, minute: [] }, at(2026, 1, 14))).toBeUndefined();
    expect(nextRun({ ...everyMinute, hour: [] }, at(2026, 1, 14))).toBeUndefined();
    expect(nextRun(everyMinute, new Date(Number.NaN))).toBeUndefined();
  });
});

describe('time zones in this process', () => {
  it.skipIf(!NEW_YORK)('can be changed through process.env.TZ', () => {
    process.env.TZ = 'America/New_York';
    const there = new Date('2026-07-01T12:00:00Z').getHours();
    process.env.TZ = 'Australia/Lord_Howe';
    const elsewhere = new Date('2026-07-01T12:00:00Z').getHours();
    process.env.TZ = HOME_ZONE;
    expect([there, elsewhere]).toEqual([8, 22]);
  });
});

describe.skipIf(!BERLIN)('nextRun when the clocks go forward (Europe/Berlin, 29 March 2026, 02:00 becomes 03:00)', () => {
  inZone('Europe/Berlin');

  it('skips a time that does not exist that night', () => {
    // 02:30 on the 28th, none on the 29th, 02:30 summer time on the 30th.
    expect(runsInUtc('30 2 * * *', '2026-03-27T12:00:00Z', 2)).toEqual(['2026-03-28T01:30:00.000Z', '2026-03-30T00:30:00.000Z']);
    expect(runsInUtc('0 2 * * *', '2026-03-28T12:00:00Z', 1)).toEqual(['2026-03-30T00:00:00.000Z']);
    const run = runs('30 2 * * *', new Date('2026-03-28T12:00:00Z'), 1)[0];
    expect(stamp(run)).toBe('2026-03-30 02:30');
  });

  it('does not put a skipped time at the hour after it', () => {
    // 02:30 on the 29th would be 03:30 on a clock that is simply read on: asked from there, the next 02:30 is tomorrow's.
    expect(runsInUtc('30 2 * * *', '2026-03-29T01:30:00Z', 1)).toEqual(['2026-03-30T00:30:00.000Z']);
    expect(runsInUtc('30 2,3 * * *', '2026-03-29T00:00:00Z', 2)).toEqual(['2026-03-29T01:30:00.000Z', '2026-03-30T00:30:00.000Z']);
  });

  it('runs at the times that do exist that night', () => {
    expect(runsInUtc('0 3 * * *', '2026-03-28T12:00:00Z', 1)).toEqual(['2026-03-29T01:00:00.000Z']);
    expect(runsInUtc('0 2,3 * * *', '2026-03-29T00:30:00Z', 1)).toEqual(['2026-03-29T01:00:00.000Z']);
    expect(runsInUtc('59 1 * * *', '2026-03-28T12:00:00Z', 1)).toEqual(['2026-03-29T00:59:00.000Z']);
  });

  it('keeps a job that runs in every hour at its rhythm', () => {
    expect(runsInUtc('*/15 * * * *', '2026-03-29T00:30:00Z', 4)).toEqual(['2026-03-29T00:45:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T01:15:00.000Z', '2026-03-29T01:30:00.000Z']);
    expect(runsInUtc('0 * * * *', '2026-03-28T23:30:00Z', 3)).toEqual(['2026-03-29T00:00:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T02:00:00.000Z']);
    expect(runs('0 * * * *', new Date('2026-03-28T23:30:00Z'), 3).map(stamp)).toEqual(['2026-03-29 01:00', '2026-03-29 03:00', '2026-03-29 04:00']);
  });

  it('keeps a daily job at its time of the clock, 23 hours after the run before', () => {
    expect(runsInUtc('0 9 * * *', '2026-03-27T12:00:00Z', 3)).toEqual(['2026-03-28T08:00:00.000Z', '2026-03-29T07:00:00.000Z', '2026-03-30T07:00:00.000Z']);
  });
});

describe.skipIf(!BERLIN)('nextRun when the clocks go back (Europe/Berlin, 25 October 2026, 03:00 becomes 02:00)', () => {
  inZone('Europe/Berlin');

  it('runs a time that comes twice once, the first time', () => {
    // 02:30 summer time is 00:30 UTC; the second 02:30, an hour later, is left out.
    expect(runsInUtc('30 2 * * *', '2026-10-24T12:00:00Z', 2)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z']);
    expect(runsInUtc('0 2 * * *', '2026-10-24T12:00:00Z', 2)).toEqual(['2026-10-25T00:00:00.000Z', '2026-10-26T01:00:00.000Z']);
  });

  it('does not run it again when asked between the two', () => {
    // 01:10 UTC is 02:10 for the second time.
    expect(runsInUtc('30 2 * * *', '2026-10-25T01:10:00Z', 1)).toEqual(['2026-10-26T01:30:00.000Z']);
    expect(runsInUtc('30 2 * * *', '2026-10-25T00:45:00Z', 1)).toEqual(['2026-10-26T01:30:00.000Z']);
  });

  it('runs every time of a named hour once', () => {
    expect(runsInUtc('*/30 2 * * *', '2026-10-24T12:00:00Z', 4)).toEqual(['2026-10-25T00:00:00.000Z', '2026-10-25T00:30:00.000Z', '2026-10-26T01:00:00.000Z', '2026-10-26T01:30:00.000Z']);
    expect(runsInUtc('0 */2 * * *', '2026-10-24T21:30:00Z', 4)).toEqual(['2026-10-24T22:00:00.000Z', '2026-10-25T00:00:00.000Z', '2026-10-25T03:00:00.000Z', '2026-10-25T05:00:00.000Z']);
  });

  it('runs at the hour after the repeated one', () => {
    expect(runsInUtc('0 3 * * *', '2026-10-25T00:30:00Z', 1)).toEqual(['2026-10-25T02:00:00.000Z']);
    expect(runsInUtc('0 3 * * *', '2026-10-25T01:30:00Z', 1)).toEqual(['2026-10-25T02:00:00.000Z']);
  });

  it('keeps a job that runs in every hour at its rhythm through the repeated hour', () => {
    expect(runsInUtc('0 * * * *', '2026-10-24T22:30:00Z', 4)).toEqual(['2026-10-24T23:00:00.000Z', '2026-10-25T00:00:00.000Z', '2026-10-25T01:00:00.000Z', '2026-10-25T02:00:00.000Z']);
    expect(runs('0 * * * *', new Date('2026-10-24T22:30:00Z'), 4).map(stamp)).toEqual(['2026-10-25 01:00', '2026-10-25 02:00', '2026-10-25 02:00', '2026-10-25 03:00']);
    expect(runsInUtc('*/20 * * * *', '2026-10-25T00:30:00Z', 4)).toEqual(['2026-10-25T00:40:00.000Z', '2026-10-25T01:00:00.000Z', '2026-10-25T01:20:00.000Z', '2026-10-25T01:40:00.000Z']);
  });

  it('keeps a daily job at its time of the clock, 25 hours after the run before', () => {
    expect(runsInUtc('0 9 * * *', '2026-10-23T12:00:00Z', 3)).toEqual(['2026-10-24T07:00:00.000Z', '2026-10-25T08:00:00.000Z', '2026-10-26T08:00:00.000Z']);
  });

  it('lets the Scheduler hand out a job at 02:30 once that night', () => {
    let clock = Date.parse('2026-10-24T12:00:00Z');
    const scheduler = new Scheduler({ now: () => clock });
    scheduler.create({ cron: '30 2 * * *', prompt: 'look after the night run' });
    clock = Date.parse('2026-10-25T00:30:00Z');
    expect(scheduler.due()).toHaveLength(1);
    clock = Date.parse('2026-10-25T01:30:00Z');
    expect(scheduler.due()).toEqual([]);
    expect(new Date(scheduler.nextDue() ?? 0).toISOString()).toBe('2026-10-26T01:30:00.000Z');
  });
});

describe.skipIf(!NEW_YORK)('nextRun in America/New_York (8 March 2026 forward at 02:00, 1 November back at 02:00)', () => {
  inZone('America/New_York');

  it('skips 02:30 in the night the clocks go forward', () => {
    expect(runsInUtc('30 2 * * *', '2026-03-07T12:00:00Z', 1)).toEqual(['2026-03-09T06:30:00.000Z']);
    expect(runsInUtc('0 * * * *', '2026-03-08T06:30:00Z', 2)).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z']);
  });

  it('runs 01:30 once in the night the clocks go back', () => {
    expect(runsInUtc('30 1 * * *', '2026-10-31T12:00:00Z', 2)).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z']);
  });

  it('keeps an hourly job going through the repeated hour', () => {
    expect(runsInUtc('0 * * * *', '2026-11-01T04:30:00Z', 3)).toEqual(['2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z', '2026-11-01T07:00:00.000Z']);
  });
});

describe.skipIf(!LORD_HOWE)('nextRun in Australia/Lord_Howe, where the clocks change by half an hour', () => {
  inZone('Australia/Lord_Howe');

  it('works in a zone that is not whole hours from UTC', () => {
    // 09:00 at ten and a half hours ahead of UTC.
    expect(runsInUtc('0 9 * * *', '2026-07-01T00:00:00Z', 1)).toEqual(['2026-07-01T22:30:00.000Z']);
    expect(runs('*/20 * * * *', new Date('2026-07-01T00:00:00Z'), 2).map(stamp)).toEqual(['2026-07-01 10:40', '2026-07-01 11:00']);
  });

  it('skips only the half hour that does not exist (4 October, 02:00 becomes 02:30)', () => {
    expect(runsInUtc('15 2 * * *', '2026-10-03T00:00:00Z', 1)).toEqual(['2026-10-04T15:15:00.000Z']);
    expect(runsInUtc('45 2 * * *', '2026-10-03T00:00:00Z', 1)).toEqual(['2026-10-03T15:45:00.000Z']);
  });

  it('runs a time in the repeated half hour once (5 April, 02:00 becomes 01:30)', () => {
    expect(runsInUtc('45 1 * * *', '2026-04-04T00:00:00Z', 2)).toEqual(['2026-04-04T14:45:00.000Z', '2026-04-05T15:15:00.000Z']);
  });

  it('keeps a job that runs in every hour going through the repeated half hour', () => {
    expect(runsInUtc('*/15 * * * *', '2026-04-04T14:40:00Z', 4)).toEqual(['2026-04-04T14:45:00.000Z', '2026-04-04T15:00:00.000Z', '2026-04-04T15:15:00.000Z', '2026-04-04T15:30:00.000Z']);
  });
});

describe.skipIf(!HAVANA)('nextRun in America/Havana, where the clocks change at midnight', () => {
  inZone('America/Havana');

  it('skips midnight on the day that begins at 01:00 (8 March)', () => {
    expect(runsInUtc('0 0 * * *', '2026-03-07T12:00:00Z', 1)).toEqual(['2026-03-09T04:00:00.000Z']);
    expect(runsInUtc('30 1 * * *', '2026-03-07T12:00:00Z', 1)).toEqual(['2026-03-08T05:30:00.000Z']);
  });

  it('keeps a job that runs in every hour going over that midnight', () => {
    expect(runsInUtc('*/30 * * * *', '2026-03-08T04:20:00Z', 3)).toEqual(['2026-03-08T04:30:00.000Z', '2026-03-08T05:00:00.000Z', '2026-03-08T05:30:00.000Z']);
    expect(runsInUtc('0 * 8 3 *', '2026-03-07T12:00:00Z', 2)).toEqual(['2026-03-08T05:00:00.000Z', '2026-03-08T06:00:00.000Z']);
  });

  it('runs midnight once on the day it comes twice (1 November)', () => {
    expect(runsInUtc('0 0 * * *', '2026-10-31T12:00:00Z', 2)).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
    expect(runsInUtc('15 0 1 11 *', '2026-10-31T12:00:00Z', 1)).toEqual(['2026-11-01T04:15:00.000Z']);
  });

  it('begins that day at the first of the two midnights for a job that runs in every hour', () => {
    expect(runsInUtc('0 * 1 11 *', '2026-11-01T03:30:00Z', 3)).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z']);
  });
});

describe('describeCron', () => {
  it.each([
    ['* * * * *', 'every minute'],
    ['*/5 * * * *', 'every 5 minutes'],
    ['*/15 * * * *', 'every 15 minutes'],
    ['0,30 * * * *', 'every 30 minutes'],
    ['30 * * * *', 'every hour at :30'],
    ['5 * * * *', 'every hour at :05'],
    ['0 * * * *', 'every hour'],
    ['@hourly', 'every hour'],
    ['0 */2 * * *', 'every 2 hours'],
    ['0 0,12 * * *', 'every 12 hours'],
    ['15 */6 * * *', 'every 6 hours at :15'],
    ['0 9 * * *', 'every day at 09:00'],
    ['5 7 * * *', 'every day at 07:05'],
    ['@daily', 'every day at 00:00'],
    ['0 9,17 * * *', 'every day at 09:00 and 17:00'],
    ['30 8,12,18 * * *', 'every day at 08:30, 12:30 and 18:30'],
    ['0 9 * * 1-5', 'on weekdays at 09:00'],
    ['0 9 * * mon-fri', 'on weekdays at 09:00'],
    ['0 0,12 * * 1-5', 'on weekdays at 00:00 and 12:00'],
    ['0 10 * * 0,6', 'on weekends at 10:00'],
    ['0 10 * * 6,7', 'on weekends at 10:00'],
    ['30 14 * * 1,3', 'on Mon, Wed at 14:30'],
    ['30 14 * * wed,mon', 'on Mon, Wed at 14:30'],
    ['0 8 * * 0', 'on Sun at 08:00'],
    ['0 8 * * 0,1', 'on Mon, Sun at 08:00'],
    ['@weekly', 'on Sun at 00:00'],
    ['0 8 * * 0-6', 'every day at 08:00'],
    ['0 0 1 * *', 'on the 1st of every month at 00:00'],
    ['@monthly', 'on the 1st of every month at 00:00'],
    ['0 12 2,3,22 * *', 'on the 2nd, 3rd and 22nd of every month at 12:00'],
    ['0 6 11,12,13 * *', 'on the 11th, 12th and 13th of every month at 06:00'],
    ['0 6 21,31 * *', 'on the 21st and 31st of every month at 06:00'],
    ['0 0 1 1 *', 'every year on the 1st of January at 00:00'],
    ['@yearly', 'every year on the 1st of January at 00:00'],
    ['30 9 24 dec *', 'every year on the 24th of December at 09:30'],
  ])('says "%s" as "%s"', (expression, words) => {
    expect(describeCron(expression)).toBe(words);
  });

  it.each([
    ['*/7 * * * *'],
    ['5,10 * * * *'],
    ['*/5 9-17 * * *'],
    ['*/5 * * * 1-5'],
    ['30 * * * 1-5'],
    ['0 9 13 * 5'],
    ['0 9 * 6 *'],
    ['0 9 1 1,7 *'],
    ['0 9 */2 * *'],
    ['0 9 1,2,3,4 * *'],
    ['0 9,10,11,12 * * *'],
    ['*/30 */2 * * *'],
  ])('gives "%s" back as it is, which cannot be said shortly', (expression) => {
    expect(describeCron(expression)).toBe(`cron "${expression}"`);
  });

  it('gives back what is no expression, with the spaces tidied', () => {
    expect(describeCron('nonsense')).toBe('cron "nonsense"');
    expect(describeCron('  0   9 13 *  5 ')).toBe('cron "0 9 13 * 5"');
    expect(describeCron('  0  9 * *   1 ')).toBe('on Mon at 09:00');
    expect(describeCron('0 0 * * * *')).toBe('cron "0 0 * * * *"');
    expect(describeCron('')).toBe('cron ""');
  });
});

describe('intervalToCron', () => {
  it.each([
    ['1m', '* * * * *'],
    ['1 minute', '* * * * *'],
    ['every minute', '* * * * *'],
    ['5m', '*/5 * * * *'],
    ['every 5 minutes', '*/5 * * * *'],
    ['5 min', '*/5 * * * *'],
    ['Every 10 Mins', '*/10 * * * *'],
    ['6m', '*/6 * * * *'],
    ['12m', '*/12 * * * *'],
    ['30 minutes', '*/30 * * * *'],
    ['0.5h', '*/30 * * * *'],
    ['1h', '0 * * * *'],
    ['60m', '0 * * * *'],
    ['hourly', '0 * * * *'],
    ['every hour', '0 * * * *'],
    ['hour', '0 * * * *'],
    ['2h', '0 */2 * * *'],
    ['every 2 hours', '0 */2 * * *'],
    ['120m', '0 */2 * * *'],
    ['2 hrs', '0 */2 * * *'],
    ['12h', '0 */12 * * *'],
    ['1d', '0 0 * * *'],
    ['daily', '0 0 * * *'],
    ['every day', '0 0 * * *'],
    ['24h', '0 0 * * *'],
    ['1 day', '0 0 * * *'],
    ['1w', '0 0 * * 0'],
    ['7d', '0 0 * * 0'],
    ['weekly', '0 0 * * 0'],
    ['every week', '0 0 * * 0'],
    ['60s', '* * * * *'],
    ['300s', '*/5 * * * *'],
    ['  5m  ', '*/5 * * * *'],
  ])('turns "%s" into "%s" without a note', (text, cron) => {
    expect(intervalToCron(text)).toEqual({ cron });
    expect(intervalToCron(text)).not.toHaveProperty('note');
  });

  it.each([
    ['45s', '* * * * *', '45 seconds is not possible exactly: using every minute'],
    ['1s', '* * * * *', '1 second is not possible exactly: using every minute'],
    ['90s', '*/2 * * * *', '90 seconds is not possible exactly: using every 2 minutes'],
    ['90 seconds', '*/2 * * * *', '90 seconds is not possible exactly: using every 2 minutes'],
    ['400s', '*/5 * * * *', '400 seconds is not possible exactly: using every 5 minutes'],
    ['7m', '*/5 * * * *', '7 minutes is not possible exactly: using every 5 minutes'],
    ['every 7 minutes', '*/5 * * * *', '7 minutes is not possible exactly: using every 5 minutes'],
    ['8m', '*/10 * * * *', '8 minutes is not possible exactly: using every 10 minutes'],
    ['13m', '*/15 * * * *', '13 minutes is not possible exactly: using every 15 minutes'],
    ['25m', '*/30 * * * *', '25 minutes is not possible exactly: using every 30 minutes'],
    ['40m', '*/30 * * * *', '40 minutes is not possible exactly: using every 30 minutes'],
    ['45m', '0 * * * *', '45 minutes is not possible exactly: using every hour'],
    ['90m', '0 */2 * * *', '90 minutes is not possible exactly: using every 2 hours'],
    ['1.5h', '0 */2 * * *', '1.5 hours is not possible exactly: using every 2 hours'],
    ['5h', '0 */6 * * *', '5 hours is not possible exactly: using every 6 hours'],
    ['every 9 hours', '0 */8 * * *', '9 hours is not possible exactly: using every 8 hours'],
    ['20h', '0 0 * * *', '20 hours is not possible exactly: using every day'],
    ['3d', '0 0 * * *', '3 days is not possible exactly: using every day'],
    ['5 days', '0 0 * * 0', '5 days is not possible exactly: using every week'],
    ['2w', '0 0 * * 0', '2 weeks is not possible exactly: using every week'],
  ])('turns "%s" into "%s" and says so', (text, cron, note) => {
    expect(intervalToCron(text)).toEqual({ cron, note });
  });

  it('gives every number of minutes up to two days an expression that runs at even gaps', () => {
    const exact: number[] = [];
    for (let minutes = 1; minutes <= 2 * 24 * 60; minutes++) {
      const result = intervalToCron(`${minutes}m`);
      const times = runs(result?.cron ?? '', at(2026, 1, 14, 10, 0), 4).map((time) => time.getTime());
      const gaps = [...new Set(times.slice(1).map((time, index) => time - itemAt(times, index)))];
      expect(gaps, `${minutes}m became "${result?.cron}"`).toHaveLength(1);
      if (result?.note) expect(result.note).toMatch(new RegExp(`^${minutes} minutes? is not possible exactly: using every `));
      else exact.push(minutes);
      // Without a note the gap is the interval that was asked for.
      if (!result?.note) expect(gaps, `${minutes}m became "${result?.cron}"`).toEqual([minutes * 60_000]);
    }
    expect(exact).toEqual([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440]);
  });

  it('gives expressions that can be used for the other units as well', () => {
    for (const text of ['45s', '90s', '1.5h', '2h', '5h', '36h', '1d', '3d', '1w', '3w']) {
      const cron = intervalToCron(text)?.cron ?? '';
      expect(nextRun(parseCron(cron), at(2026, 1, 14, 10, 0)), `${text} became "${cron}"`).toBeInstanceOf(Date);
    }
  });

  it.each(['', '   ', 'soon', 'm', 'days', 'every', '5', '5 parsecs', '0m', '0.0h', '-5m', '5m now', 'every PR', 'check the build', 'five minutes', '5 m m', 'constructor'])(
    'has nothing for "%s", which is no interval',
    (text) => {
      expect(intervalToCron(text)).toBeUndefined();
    },
  );
});

describe('parseLoopArgs', () => {
  it.each([
    ['5m check the build', '5m', 'check the build'],
    ['2h run the tests', '2h', 'run the tests'],
    ['45s poll the queue', '45s', 'poll the queue'],
    ['30 minutes check the build', '30 minutes', 'check the build'],
    ['every 5 minutes check the build', '5 minutes', 'check the build'],
    ['every 20m check the build', '20m', 'check the build'],
    ['every hour check the build', 'hour', 'check the build'],
    ['Every 2 Hours check the build', '2 Hours', 'check the build'],
    ['check the build every 2 hours', '2 hours', 'check the build'],
    ['check the build every 20m', '20m', 'check the build'],
    ['check the build every hour', 'hour', 'check the build'],
    ['check the build, every 5 minutes.', '5 minutes', 'check the build'],
    ['check every PR every 10m', '10m', 'check every PR'],
    ['5m /babysit-prs', '5m', '/babysit-prs'],
    ['/babysit-prs every 20m', '20m', '/babysit-prs'],
    ['/review-pr 123 every 2 hours', '2 hours', '/review-pr 123'],
    ['5m', '5m', ''],
    ['every 5 minutes', '5 minutes', ''],
    ['   2h   run the tests\nand report  ', '2h', 'run the tests\nand report'],
    ['5m check the build every 2 hours', '5m', 'check the build every 2 hours'],
  ])('splits "%s" into the interval "%s" and the prompt "%s"', (args, interval, prompt) => {
    expect(parseLoopArgs(args)).toEqual({ interval, prompt });
    // What comes back as the interval is something intervalToCron takes.
    expect(intervalToCron(interval)).toBeDefined();
  });

  it.each([
    ['check the build'],
    ['/babysit-prs'],
    ['/review-pr 123'],
    ['check every PR'],
    ['123 is the issue to fix'],
    ['10 files changed, sum them up'],
    ['daily notes for the team'],
    ['every one of the tests has to pass'],
    ['tell me what changed every time the build breaks'],
    ['5 check the build'],
    [''],
  ])('finds no interval in "%s"', (args) => {
    const parsed = parseLoopArgs(args);
    expect(parsed).toEqual({ prompt: args });
    expect(parsed).not.toHaveProperty('interval');
  });
});

describe('Scheduler', () => {
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  let clock: number;
  let work: string;
  const file = () => join(work, 'deep', 'down', 'scheduled.json');
  const scheduler = (options: ConstructorParameters<typeof Scheduler>[0] = {}) => new Scheduler({ now: () => clock, ...options });
  const stored = () => (JSON.parse(readFileSync(file(), 'utf8')) as { jobs: Job[] }).jobs;
  /** Puts a file where the Scheduler looks for it, as somebody else might have left it. */
  const leave = (content: string) => {
    mkdirSync(dirname(file()), { recursive: true });
    writeFileSync(file(), content);
  };

  beforeEach(() => {
    // A Wednesday, half a minute past ten.
    clock = at(2026, 1, 14, 10, 0, 30).getTime();
    work = mkdtempSync(join(tmpdir(), 'brain-cron-'));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('makes a job with its next run', () => {
    const job = scheduler().create({ cron: '  */5 *  * * * ', prompt: '  check the build\n' });
    expect(job).toEqual({ id: 'job1', cron: '*/5 * * * *', prompt: 'check the build', recurring: true, created: clock, next: at(2026, 1, 14, 10, 5).getTime(), durable: false });
  });

  it('goes by the clock of the computer when it is given no clock', () => {
    vi.useFakeTimers({ now: clock, toFake: ['Date'] });
    try {
      const jobs = new Scheduler();
      expect(jobs.create({ cron: '*/5 * * * *', prompt: 'check the build' })).toMatchObject({ created: clock, next: at(2026, 1, 14, 10, 5).getTime() });
      expect(jobs.due()).toEqual([]);
      vi.setSystemTime(at(2026, 1, 14, 10, 5));
      expect(jobs.due().map((job) => job.id)).toEqual(['job1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('makes a job that runs once when asked to', () => {
    const job = scheduler().create({ cron: '30 10 * * *', prompt: 'remind me', recurring: false });
    expect(job).toMatchObject({ recurring: false, durable: false });
    expect(stamp(job.next)).toBe('2026-01-14 10:30');
  });

  it('gives short ids that count up and are never used twice', () => {
    const jobs = scheduler();
    expect([1, 2, 3].map(() => jobs.create({ cron: '* * * * *', prompt: 'look' }).id)).toEqual(['job1', 'job2', 'job3']);
    expect(jobs.delete('job3')).toBe(true);
    expect(jobs.delete('job1')).toBe(true);
    expect(jobs.create({ cron: '* * * * *', prompt: 'look' }).id).toBe('job4');
  });

  it('lists the jobs by their next run', () => {
    const jobs = scheduler();
    jobs.create({ cron: '0 12 * * *', prompt: 'noon' });
    jobs.create({ cron: '*/5 * * * *', prompt: 'often' });
    jobs.create({ cron: '30 10 * * *', prompt: 'soon' });
    jobs.create({ cron: '0 9 * * *', prompt: 'tomorrow' });
    expect(jobs.list().map((job) => job.prompt)).toEqual(['often', 'soon', 'noon', 'tomorrow']);
    expect(jobs.list().map((job) => stamp(job.next))).toEqual(['2026-01-14 10:05', '2026-01-14 10:30', '2026-01-14 12:00', '2026-01-15 09:00']);
  });

  it('lists jobs that run at the same time in the order they were made', () => {
    const jobs = scheduler();
    for (const prompt of ['first', 'second', 'third']) jobs.create({ cron: '0 12 * * *', prompt });
    expect(jobs.list().map((job) => job.prompt)).toEqual(['first', 'second', 'third']);
  });

  it('hands out copies: changing one changes nothing in the Scheduler', () => {
    const jobs = scheduler();
    const job = jobs.create({ cron: '*/5 * * * *', prompt: 'check' });
    job.prompt = 'changed';
    itemAt(jobs.list(), 0).next = 0;
    expect(jobs.list()[0]).toMatchObject({ prompt: 'check', next: at(2026, 1, 14, 10, 5).getTime() });
    expect(jobs.due()).toEqual([]);
  });

  it('deletes a job, and says when there was none', () => {
    const jobs = scheduler();
    const job = jobs.create({ cron: '*/5 * * * *', prompt: 'check' });
    expect(jobs.delete('job7')).toBe(false);
    expect(jobs.delete(job.id)).toBe(true);
    expect(jobs.delete(job.id)).toBe(false);
    expect(jobs.list()).toEqual([]);
  });

  it('knows when the earliest job runs', () => {
    const jobs = scheduler();
    expect(jobs.nextDue()).toBeUndefined();
    jobs.create({ cron: '0 12 * * *', prompt: 'noon' });
    jobs.create({ cron: '30 10 * * *', prompt: 'soon' });
    expect(stamp(jobs.nextDue())).toBe('2026-01-14 10:30');
    jobs.delete('job2');
    expect(stamp(jobs.nextDue())).toBe('2026-01-14 12:00');
  });

  it('hands out a job when its time has come, once, and moves it on', () => {
    const jobs = scheduler();
    jobs.create({ cron: '*/5 * * * *', prompt: 'check' });
    expect(jobs.due()).toEqual([]);
    clock = at(2026, 1, 14, 10, 4, 59).getTime();
    expect(jobs.due()).toEqual([]);
    clock = at(2026, 1, 14, 10, 5).getTime();
    const ran = jobs.due();
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ id: 'job1', prompt: 'check' });
    expect(stamp(itemAt(ran, 0).next)).toBe('2026-01-14 10:05');
    expect(jobs.expired(itemAt(ran, 0))).toBe(false);
    expect(jobs.due()).toEqual([]);
    expect(stamp(jobs.nextDue())).toBe('2026-01-14 10:10');
    clock = at(2026, 1, 14, 10, 10, 20).getTime();
    expect(jobs.due()).toHaveLength(1);
    expect(stamp(jobs.nextDue())).toBe('2026-01-14 10:15');
  });

  it('hands out several jobs in the order their time came', () => {
    const jobs = scheduler();
    jobs.create({ cron: '0 11 * * *', prompt: 'eleven' });
    jobs.create({ cron: '*/5 * * * *', prompt: 'often' });
    jobs.create({ cron: '30 10 * * *', prompt: 'half past', recurring: false });
    jobs.create({ cron: '0 12 * * *', prompt: 'noon' });
    clock = at(2026, 1, 14, 11, 0).getTime();
    expect(jobs.due().map((job) => job.prompt)).toEqual(['often', 'half past', 'eleven']);
    expect(jobs.list().map((job) => [job.prompt, stamp(job.next)])).toEqual([
      ['often', '2026-01-14 11:05'],
      ['noon', '2026-01-14 12:00'],
      ['eleven', '2026-01-15 11:00'],
    ]);
  });

  it('collapses the runs that were missed into one', () => {
    const jobs = scheduler();
    jobs.create({ cron: '*/5 * * * *', prompt: 'check' });
    // An hour without anybody asking: twelve runs have gone by.
    clock = at(2026, 1, 14, 11, 2).getTime();
    const ran = jobs.due();
    expect(ran).toHaveLength(1);
    expect(stamp(itemAt(ran, 0).next)).toBe('2026-01-14 10:05');
    expect(stamp(itemAt(jobs.list(), 0).next)).toBe('2026-01-14 11:05');
    expect(jobs.due()).toEqual([]);
  });

  it('removes a one-shot job once it has run', () => {
    const jobs = scheduler();
    jobs.create({ cron: '30 10 * * *', prompt: 'remind me', recurring: false });
    jobs.create({ cron: '0 12 * * *', prompt: 'noon' });
    clock = at(2026, 1, 14, 10, 30).getTime();
    const ran = jobs.due();
    expect(ran.map((job) => job.prompt)).toEqual(['remind me']);
    expect(jobs.expired(itemAt(ran, 0))).toBe(false);
    expect(jobs.list().map((job) => job.prompt)).toEqual(['noon']);
    clock = at(2026, 1, 15, 10, 30).getTime();
    expect(jobs.due().map((job) => job.prompt)).toEqual(['noon']);
  });

  it('runs a recurring job one last time when its week is over, and removes it', () => {
    const jobs = scheduler();
    const job = jobs.create({ cron: '0 * * * *', prompt: 'every hour' });
    // One millisecond short of the week.
    clock = job.created + WEEK - 1;
    let ran = jobs.due();
    expect(ran).toHaveLength(1);
    expect(jobs.expired(itemAt(ran, 0))).toBe(false);
    expect(stamp(jobs.nextDue())).toBe('2026-01-21 11:00');
    clock = at(2026, 1, 21, 11, 0).getTime();
    ran = jobs.due();
    expect(ran.map((each) => each.id)).toEqual([job.id]);
    expect(jobs.expired(itemAt(ran, 0))).toBe(true);
    expect(jobs.list()).toEqual([]);
    expect(jobs.nextDue()).toBeUndefined();
    expect(jobs.due()).toEqual([]);
  });

  it('ends a recurring job exactly when the time it may live is over', () => {
    const jobs = scheduler();
    const job = jobs.create({ cron: '* * * * *', prompt: 'every minute' });
    clock = job.created + WEEK;
    expect(jobs.expired(itemAt(jobs.due(), 0))).toBe(true);
    expect(jobs.list()).toEqual([]);
  });

  it('keeps a recurring job past its week in the list until it has run that last time', () => {
    const jobs = scheduler();
    jobs.create({ cron: '0 0 1 6 *', prompt: 'in June' });
    clock = at(2026, 3, 1).getTime();
    expect(jobs.due()).toEqual([]);
    expect(jobs.list()).toHaveLength(1);
    clock = at(2026, 6, 1).getTime();
    const ran = jobs.due();
    expect(ran).toHaveLength(1);
    expect(jobs.expired(itemAt(ran, 0))).toBe(true);
    expect(jobs.list()).toEqual([]);
  });

  it('takes the time a job may live from the options', () => {
    const jobs = scheduler({ expireAfterMs: 60 * 60 * 1000 });
    jobs.create({ cron: '*/10 * * * *', prompt: 'check' });
    clock = at(2026, 1, 14, 10, 50).getTime();
    expect(jobs.expired(itemAt(jobs.due(), 0))).toBe(false);
    clock = at(2026, 1, 14, 11, 0, 30).getTime();
    const ran = jobs.due();
    expect(jobs.expired(itemAt(ran, 0))).toBe(true);
    expect(jobs.list()).toEqual([]);
  });

  it('does not let a one-shot job expire', () => {
    const jobs = scheduler();
    jobs.create({ cron: '0 0 1 6 *', prompt: 'in June', recurring: false });
    clock = at(2026, 6, 1).getTime();
    const ran = jobs.due();
    expect(ran).toHaveLength(1);
    expect(jobs.expired(itemAt(ran, 0))).toBe(false);
  });

  it('says of a job it never ended that it has not expired', () => {
    const jobs = scheduler();
    const job = jobs.create({ cron: '*/5 * * * *', prompt: 'check' });
    expect(jobs.expired(job)).toBe(false);
    expect(jobs.expired({ ...job, id: 'job99' })).toBe(false);
  });

  it('refuses more jobs than it may hold', () => {
    const jobs = scheduler({ maxJobs: 2 });
    jobs.create({ cron: '* * * * *', prompt: 'one' });
    jobs.create({ cron: '* * * * *', prompt: 'two' });
    const message = refusalOf(() => jobs.create({ cron: '* * * * *', prompt: 'three' }));
    expect(message).toMatch(/already 2 jobs, and 2 is the most/);
    expect(message).toMatch(/Delete one/);
    expect(jobs.list()).toHaveLength(2);
    jobs.delete('job1');
    expect(jobs.create({ cron: '* * * * *', prompt: 'three' }).id).toBe('job3');
  });

  it('holds 50 jobs unless told otherwise', () => {
    const jobs = scheduler();
    for (let count = 1; count <= 50; count++) jobs.create({ cron: '* * * * *', prompt: `number ${count}` });
    expect(refusalOf(() => jobs.create({ cron: '* * * * *', prompt: 'one too many' }))).toMatch(/50 is the most/);
    expect(jobs.list()).toHaveLength(50);
  });

  it('refuses a bad expression, an empty prompt and an expression that never comes', () => {
    const jobs = scheduler();
    expect(refusalOf(() => jobs.create({ cron: '61 * * * *', prompt: 'check' }))).toMatch(/the minute "61" is not possible/);
    expect(refusalOf(() => jobs.create({ cron: '0 */5 * * * *', prompt: 'check' }))).toMatch(/six fields/);
    expect(refusalOf(() => jobs.create({ cron: '@reboot', prompt: 'check' }))).toMatch(/no start-up/);
    expect(refusalOf(() => jobs.create({ cron: '*/5 * * * *', prompt: '' }))).toMatch(/needs a prompt/);
    expect(refusalOf(() => jobs.create({ cron: '*/5 * * * *', prompt: ' \n\t ' }))).toMatch(/needs a prompt/);
    const never = refusalOf(() => jobs.create({ cron: '0 0 31 2 *', prompt: 'check' }));
    expect(never).toMatch(/"0 0 31 2 \*" never comes/);
    expect(never).toMatch(/for example/);
    expect(jobs.list()).toEqual([]);
    // What was refused has used up no id.
    expect(jobs.create({ cron: '*/5 * * * *', prompt: 'check' }).id).toBe('job1');
  });

  it('understands the shorthands', () => {
    const job = scheduler().create({ cron: '@daily', prompt: 'at midnight' });
    expect(job.cron).toBe('@daily');
    expect(stamp(job.next)).toBe('2026-01-15 00:00');
  });

  it('refuses a durable job when it has no file to keep it in', () => {
    const jobs = scheduler();
    expect(refusalOf(() => jobs.create({ cron: '*/5 * * * *', prompt: 'check', durable: true }))).toMatch(/no file for it.*without "durable"/);
    expect(jobs.list()).toEqual([]);
  });

  it('writes nothing as long as no job is durable', () => {
    const jobs = scheduler({ file: file() });
    jobs.create({ cron: '*/5 * * * *', prompt: 'check' });
    jobs.delete('job1');
    expect(existsSync(file())).toBe(false);
  });

  it('keeps durable jobs in the file and reads them back', () => {
    const first = scheduler({ file: file() });
    const often = first.create({ cron: '*/5 * * * *', prompt: 'check the build', durable: true });
    first.create({ cron: '0 12 * * *', prompt: 'only in this session' });
    const once = first.create({ cron: '30 10 * * *', prompt: 'remind me', recurring: false, durable: true });
    expect(stored()).toEqual([often, once]);

    const second = scheduler({ file: file() });
    expect(second.list()).toEqual([often, once]);
    expect(second.list().every((job) => job.durable)).toBe(true);
    // Ids go on after those that came back.
    expect(second.create({ cron: '* * * * *', prompt: 'new' }).id).toBe('job4');
  });

  it('writes the file anew on every change of a durable job', () => {
    const jobs = scheduler({ file: file() });
    jobs.create({ cron: '*/5 * * * *', prompt: 'often', durable: true });
    jobs.create({ cron: '30 10 * * *', prompt: 'once', recurring: false, durable: true });
    expect(stored().map((job) => job.prompt)).toEqual(['often', 'once']);

    clock = at(2026, 1, 14, 10, 30).getTime();
    expect(jobs.due()).toHaveLength(2);
    expect(stored().map((job) => [job.prompt, stamp(job.next)])).toEqual([['often', '2026-01-14 10:35']]);

    jobs.delete('job1');
    expect(stored()).toEqual([]);
    expect(scheduler({ file: file() }).list()).toEqual([]);
  });

  it('writes the file whole: no temporary file is left beside it', () => {
    const jobs = scheduler({ file: file() });
    jobs.create({ cron: '*/5 * * * *', prompt: 'check', durable: true });
    jobs.create({ cron: '0 9 * * *', prompt: 'morning', durable: true });
    jobs.delete('job1');
    expect(readdirSync(dirname(file()))).toEqual(['scheduled.json']);
    expect(readFileSync(file(), 'utf8').endsWith('}\n')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps the file to its owner', () => {
    scheduler({ file: file() }).create({ cron: '*/5 * * * *', prompt: 'check', durable: true });
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('works the next run out anew when it reads the jobs back, without making up for missed runs', () => {
    scheduler({ file: file() }).create({ cron: '0 9 * * *', prompt: 'morning', durable: true });
    // Closed for two days.
    clock = at(2026, 1, 16, 12, 0).getTime();
    const later = scheduler({ file: file() });
    expect(later.list().map((job) => stamp(job.next))).toEqual(['2026-01-17 09:00']);
    expect(itemAt(later.list(), 0).created).toBe(at(2026, 1, 14, 10, 0, 30).getTime());
    expect(later.due()).toEqual([]);
  });

  it('runs a one-shot job whose time passed while brain was closed at the next due()', () => {
    scheduler({ file: file() }).create({ cron: '0 9 * * *', prompt: 'remind me', recurring: false, durable: true });
    clock = at(2026, 1, 16, 12, 0).getTime();
    const later = scheduler({ file: file() });
    expect(later.list().map((job) => stamp(job.next))).toEqual(['2026-01-15 09:00']);
    const ran = later.due();
    expect(ran.map((job) => job.prompt)).toEqual(['remind me']);
    expect(later.expired(itemAt(ran, 0))).toBe(false);
    expect(later.list()).toEqual([]);
    expect(stored()).toEqual([]);
    expect(scheduler({ file: file() }).due()).toEqual([]);
  });

  it('leaves a one-shot job whose time has not come at its time', () => {
    scheduler({ file: file() }).create({ cron: '0 0 1 6 *', prompt: 'in June', recurring: false, durable: true });
    // Longer than a week, which does not end a one-shot job.
    clock = at(2026, 3, 1).getTime();
    const later = scheduler({ file: file() });
    expect(later.list().map((job) => stamp(job.next))).toEqual(['2026-06-01 00:00']);
    expect(later.due()).toEqual([]);
  });

  it('drops a recurring job whose week ended while brain was closed', () => {
    const first = scheduler({ file: file() });
    first.create({ cron: '0 9 * * *', prompt: 'morning', durable: true });
    clock += WEEK - 1;
    expect(scheduler({ file: file() }).list()).toHaveLength(1);
    clock += 1;
    const later = scheduler({ file: file() });
    expect(later.list()).toEqual([]);
    expect(later.due()).toEqual([]);
  });

  it('drops the entries of the file it cannot use and keeps the others', () => {
    const entry = (changes: Record<string, unknown> = {}) => ({ id: 'job1', cron: '*/5 * * * *', prompt: 'check', recurring: true, created: clock, next: clock, durable: true, ...changes });
    const entries = [
      entry(),
      entry({ id: 'job2', cron: 'nonsense' }),
      entry({ id: 'job3', cron: '0 0 31 2 *' }),
      entry({ id: 'job4', prompt: '   ' }),
      entry({ id: 'job5', prompt: 7 }),
      entry({ id: 'job6', recurring: 'yes' }),
      entry({ id: 'job7', created: 'today' }),
      entry({ id: 'job8', created: null }),
      entry({ id: 'job9', created: clock - 8 * 24 * 60 * 60 * 1000 }),
      entry({ id: '' }),
      entry({ id: 12 }),
      entry({ id: 'job1', prompt: 'a second job1' }),
      'a line of text',
      null,
      7,
      [],
      entry({ id: 'job20', prompt: 'kept as well', recurring: false, next: 'unknown' }),
      entry({ id: 'nightly', prompt: 'a name of its own', cron: '@daily' }),
    ];
    leave(JSON.stringify({ jobs: entries }));
    const jobs = scheduler({ file: file() });
    expect(jobs.list().map((job) => [job.id, job.prompt, stamp(job.next)])).toEqual([
      ['job1', 'check', '2026-01-14 10:05'],
      ['job20', 'kept as well', '2026-01-14 10:05'],
      ['nightly', 'a name of its own', '2026-01-15 00:00'],
    ]);
    expect(jobs.create({ cron: '* * * * *', prompt: 'new' }).id).toBe('job21');
  });

  it.each([['not json {'], [''], ['null'], ['7'], ['"text"'], ['[]'], ['{}'], ['{"jobs": 5}'], ['{"jobs": {"id": "job1"}}'], ['{"jobs": [1, 2'], ['\u0000\u0001\u0002']])(
    'takes a broken file (%j) as empty and writes a good one over it',
    (content) => {
      leave(content);
      const jobs = scheduler({ file: file() });
      expect(jobs.list()).toEqual([]);
      expect(jobs.due()).toEqual([]);
      const job = jobs.create({ cron: '*/5 * * * *', prompt: 'check', durable: true });
      expect(stored()).toEqual([job]);
      expect(scheduler({ file: file() }).list()).toEqual([job]);
    },
  );

  it('takes a missing file, and a folder in its place, as empty', () => {
    expect(scheduler({ file: file() }).list()).toEqual([]);
    expect(existsSync(file())).toBe(false);
    expect(scheduler({ file: work }).list()).toEqual([]);
  });

  it('refuses a durable job it cannot write, and does not keep it', () => {
    // A file stands where the folder would have to be.
    writeFileSync(join(work, 'deep'), 'in the way');
    const jobs = scheduler({ file: file() });
    const message = refusalOf(() => jobs.create({ cron: '*/5 * * * *', prompt: 'check', durable: true }));
    expect(message).toMatch(/could not be written to .*scheduled\.json/);
    expect(message).toMatch(/without "durable"/);
    expect(jobs.list()).toEqual([]);
    expect(jobs.create({ cron: '*/5 * * * *', prompt: 'check' }).durable).toBe(false);
  });
});
