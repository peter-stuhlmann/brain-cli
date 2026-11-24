import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LanguageModelUsage } from 'ai';
import { configDir } from './config.js';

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

/** Everything ever used, kept in `~/.brain/usage.json`. */
export interface UsageStore {
  since: string;
  total: Usage;
  /** Per model, keyed "model (provider)". */
  models: Record<string, Usage>;
}

export function usagePath(): string {
  return join(configDir(), 'usage.json');
}

export function loadUsageStore(): UsageStore {
  const fresh = (): UsageStore => ({ since: new Date().toISOString(), total: emptyUsage(), models: {} });
  if (!existsSync(usagePath())) return fresh();
  try {
    const raw = JSON.parse(readFileSync(usagePath(), 'utf8')) as Partial<UsageStore>;
    const models: Record<string, Usage> = {};
    for (const [name, value] of Object.entries(raw.models ?? {})) models[name] = { ...emptyUsage(), ...value };
    return { since: raw.since ?? new Date().toISOString(), total: { ...emptyUsage(), ...raw.total }, models };
  } catch {
    return fresh(); // an unreadable file must not stop the session
  }
}

/** Adds `delta` to the all-time numbers. Failures are ignored: counting must never break a conversation. */
export function recordUsage(model: string, delta: Usage): void {
  if (!delta.requests) return;
  try {
    const store = loadUsageStore();
    store.total = addUsage(store.total, delta);
    store.models[model] = addUsage(store.models[model] ?? emptyUsage(), delta);
    mkdirSync(configDir(), { recursive: true });
    const temp = `${usagePath()}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`);
    renameSync(temp, usagePath()); // replace in one step, so a crash cannot leave half a file
  } catch {
    // ignore
  }
}

const number = new Intl.NumberFormat('en-US');

/** Formats a token count compactly: 950, 1.2k, 34k, 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Renders usage rows as an aligned table with exact numbers. */
export function usageTable(rows: Array<[label: string, usage: Usage]>): string[] {
  const withCacheWrite = rows.some(([, usage]) => usage.cacheWrite > 0);
  const header = ['', 'Requests', 'Input', 'Cached', ...(withCacheWrite ? ['Cache write'] : []), 'Output'];
  const body = rows.map(([label, usage]) => [
    label,
    number.format(usage.requests),
    number.format(usage.input),
    usage.input ? `${number.format(usage.cached)} (${Math.round((usage.cached / usage.input) * 100)}%)` : '0',
    ...(withCacheWrite ? [number.format(usage.cacheWrite)] : []),
    number.format(usage.output),
  ]);
  const widths = header.map((_, column) => Math.max(...[header, ...body].map((row) => row[column]!.length)));
  return [header, ...body].map((row) =>
    row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('   '),
  );
}
