import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LanguageModelUsage } from 'ai';
import { configDir } from './config.js';
import { formatCost } from './prices.js';
import { isRecord } from './values.js';

/** Token counts as the providers report them. `cached` and `cacheWrite` are parts of `input`. */
export interface Usage {
  /** Number of requests sent to the model. */
  requests: number;
  /** All input tokens, including the cached ones. */
  input: number;
  /** Input tokens the provider read from its cache (cheaper and faster). */
  cached: number;
  /** Input tokens the provider wrote to its cache. */
  cacheWrite: number;
  output: number;
}

export const emptyUsage = (): Usage => ({ requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0 });

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    requests: a.requests + b.requests,
    input: a.input + b.input,
    cached: a.cached + b.cached,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  };
}

const firstNumber = (...values: unknown[]): number => {
  for (const value of values) if (typeof value === 'number' && value > 0) return value;
  return 0;
};

/**
 * The usage of one request. Cache numbers come from the SDK where it knows the provider's
 * format; servers behind an OpenAI-compatible API name them differently, so the fields
 * in common use are read from the raw answer as well.
 */
export function usageOfStep(usage: LanguageModelUsage): Usage {
  const raw = (usage.raw ?? {}) as Record<string, unknown>;
  const details = (raw.prompt_tokens_details ?? {}) as Record<string, unknown>;
  return {
    requests: 1,
    input: usage.inputTokens ?? 0,
    cached: firstNumber(usage.inputTokenDetails?.cacheReadTokens, details.cached_tokens, raw.prompt_cache_hit_tokens, raw.cache_read_input_tokens, raw.cached_tokens),
    cacheWrite: firstNumber(usage.inputTokenDetails?.cacheWriteTokens, details.created_cache_tokens, details.cache_creation_tokens, raw.cache_creation_input_tokens),
    output: usage.outputTokens ?? 0,
  };
}

/**
 * How many tokens the conversation takes after a request, as the provider counted them: what
 * went in and what came out. Undefined when the provider counted nothing.
 */
export function conversationTokens(usage: Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens'> | undefined): number | undefined {
  if (usage?.inputTokens === undefined) return undefined;
  return usage.inputTokens + (usage.outputTokens ?? 0);
}

/** What a model used on one day, and what that cost in US dollars; no cost when its price was not known. */
export interface DayUsage extends Usage {
  cost?: number;
}

/** Everything ever used, kept in `~/.brain/usage.json`: in all, per model, and per model and day. */
export interface UsageStore {
  since: string;
  total: Usage;
  /** Per model, keyed "model (provider)". */
  models: Record<string, Usage>;
  /** Per day ("2026-11-25", the local date) and model. */
  days: Record<string, Record<string, DayUsage>>;
}

export function usagePath(): string {
  return join(configDir(), 'usage.json');
}

/** Counts as they are kept, with what is missing or no number as 0; anything that is no object counts as nothing. */
function readUsage(value: unknown): Usage {
  const usage = emptyUsage();
  if (!isRecord(value)) return usage;
  for (const key of Object.keys(usage) as Array<keyof Usage>) {
    const count = value[key];
    if (typeof count === 'number') usage[key] = count;
  }
  return usage;
}

export function loadUsageStore(): UsageStore {
  const fresh = (): UsageStore => ({ since: new Date().toISOString(), total: emptyUsage(), models: {}, days: {} });
  if (!existsSync(usagePath())) return fresh();
  try {
    const raw = JSON.parse(readFileSync(usagePath(), 'utf8')) as Partial<UsageStore>;
    const models: Record<string, Usage> = {};
    for (const [name, value] of Object.entries(raw.models ?? {})) models[name] = readUsage(value);
    const days: UsageStore['days'] = {};
    for (const [day, perModel] of Object.entries(raw.days ?? {})) {
      days[day] = {};
      for (const [name, value] of Object.entries(isRecord(perModel) ? perModel : {})) {
        const cost = isRecord(value) && typeof value.cost === 'number' ? value.cost : undefined;
        days[day][name] = { ...readUsage(value), ...(cost === undefined ? {} : { cost }) };
      }
    }
    return { since: raw.since ?? new Date().toISOString(), total: readUsage(raw.total), models, days };
  } catch {
    return fresh(); // an unreadable file must not stop the session
  }
}

/** The local date of a moment, as the days are kept: "2026-11-25". */
export function localDay(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * Adds `delta` to the numbers of all time and of today, with what it cost (undefined when the
 * price of the model is not known). Failures are ignored: counting must never break a conversation.
 */
export function recordUsage(model: string, delta: Usage, cost?: number, now = new Date()): void {
  if (!delta.requests) return;
  try {
    const store = loadUsageStore();
    store.total = addUsage(store.total, delta);
    store.models[model] = addUsage(store.models[model] ?? emptyUsage(), delta);
    const day = (store.days[localDay(now)] ??= {});
    const before = day[model];
    // A day's cost is only known while the cost of every request of it is.
    const dayCost = cost !== undefined && (!before || before.cost !== undefined) ? (before?.cost ?? 0) + cost : undefined;
    day[model] = { ...addUsage(before ?? emptyUsage(), delta), ...(dayCost === undefined ? {} : { cost: dayCost }) };
    mkdirSync(configDir(), { recursive: true });
    const temp = `${usagePath()}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`);
    renameSync(temp, usagePath()); // replace in one step, so a crash cannot leave half a file
  } catch {
    // ignore
  }
}

/** The spans of time the usage can be asked for. */
export const PERIODS = ['today', 'week', 'month', 'all'] as const;
export type Period = (typeof PERIODS)[number];

export const isPeriod = (value: string): value is Period => (PERIODS as readonly string[]).includes(value);

/** The first day of a span of time that ends `now`; undefined for all of it. A week starts on Monday. */
export function periodStart(period: Period, now = new Date()): string | undefined {
  if (period === 'all') return undefined;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'week') start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  if (period === 'month') start.setDate(1);
  return localDay(start);
}

/** Usage with what it cost: `unpriced` when the price of some of it is not known, so the cost is less than all. */
export interface Spent {
  usage: Usage;
  cost: number;
  unpriced: boolean;
}

export const nothingSpent = (): Spent => ({ usage: emptyUsage(), cost: 0, unpriced: false });

function addSpent(spent: Spent, day: DayUsage): Spent {
  const { cost, ...usage } = day;
  return { usage: addUsage(spent.usage, usage), cost: spent.cost + (cost ?? 0), unpriced: spent.unpriced || cost === undefined };
}

/** What was used in a span of time, in all and per model. */
export function usageIn(store: UsageStore, period: Period, now = new Date()): { total: Spent; models: Record<string, Spent> } {
  const from = periodStart(period, now) ?? '';
  const to = localDay(now);
  let total = nothingSpent();
  const models: Record<string, Spent> = {};
  for (const [day, perModel] of Object.entries(store.days)) {
    if (day < from || day > to) continue;
    for (const [name, used] of Object.entries(perModel)) {
      total = addSpent(total, used);
      models[name] = addSpent(models[name] ?? nothingSpent(), used);
    }
  }
  return { total, models };
}

const number = new Intl.NumberFormat('en-US');

/** Formats a token count compactly: 950, 1.2k, 34k, 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** What a cost cell shows: the amount, with "*" when part of it is not known, and "?" when none of it is. */
function costCell(spent: Pick<Spent, 'cost' | 'unpriced'> | undefined, requests: number): string {
  if (!spent) return '';
  if (spent.unpriced && spent.cost === 0 && requests > 0) return '?';
  return `${formatCost(spent.cost)}${spent.unpriced ? '*' : ''}`;
}

/** Renders usage rows as an aligned table with exact numbers; with a cost column when a row has a cost. */
export function usageTable(rows: Array<[label: string, usage: Usage, spent?: Pick<Spent, 'cost' | 'unpriced'>]>): string[] {
  const withCacheWrite = rows.some(([, usage]) => usage.cacheWrite > 0);
  const withCost = rows.some(([, , spent]) => spent);
  const header = ['', 'Requests', 'Input', 'Cached', ...(withCacheWrite ? ['Cache write'] : []), 'Output', ...(withCost ? ['Cost'] : [])];
  const body = rows.map(([label, usage, spent]) => [
    label,
    number.format(usage.requests),
    number.format(usage.input),
    usage.input ? `${number.format(usage.cached)} (${Math.round((usage.cached / usage.input) * 100)}%)` : '0',
    ...(withCacheWrite ? [number.format(usage.cacheWrite)] : []),
    number.format(usage.output),
    ...(withCost ? [costCell(spent, usage.requests)] : []),
  ]);
  const widths = header.map((_, column) => Math.max(...[header, ...body].map((row) => row[column]!.length)));
  return [header, ...body].map((row) =>
    row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('   '),
  );
}
