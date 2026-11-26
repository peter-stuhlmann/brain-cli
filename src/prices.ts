import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, type ResolvedProfile } from './config.js';
import type { Usage } from './usage.js';
import { isRecord } from './values.js';

/**
 * What the tokens of a model cost, in US dollars. brain knows the prices from a public list that
 * the LiteLLM project keeps of the models of the big providers; it is fetched at most once a day
 * and kept in `~/.brain/prices.json`. Prices the user sets in the config (`prices`) win, and a
 * model on this machine or in the local network costs nothing unless a price is set for it.
 */

/** The price of a model, in US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Input read from the provider's cache; without it the price of `input`. */
  cacheRead?: number;
  /** Input written to the provider's cache; without it the price of `input`. */
  cacheWrite?: number;
}

/** The list, as it is kept: when it was fetched, and the prices by the name of the model. */
interface PriceList {
  fetched: string;
  prices: Record<string, Price>;
}

/** Where the list comes from. `BRAIN_PRICE_LIST_URL` can name another one, or "off" for none. */
export const PRICE_LIST_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
/** How old the kept list may be before it is fetched again. */
const MAX_AGE_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const PER_MILLION = 1_000_000;

export function priceListPath(): string {
  return join(configDir(), 'prices.json');
}

const isPrice = (value: unknown): value is Price =>
  isRecord(value) &&
  typeof value.input === 'number' &&
  typeof value.output === 'number' &&
  value.input >= 0 &&
  value.output >= 0 &&
  (value.cacheRead === undefined || typeof value.cacheRead === 'number') &&
  (value.cacheWrite === undefined || typeof value.cacheWrite === 'number');

/** The kept list; undefined when there is none or it cannot be read. */
export function loadPriceList(): PriceList | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(priceListPath(), 'utf8'));
    if (!isRecord(raw) || typeof raw.fetched !== 'string' || !isRecord(raw.prices)) return undefined;
    const prices: Record<string, Price> = {};
    for (const [name, price] of Object.entries(raw.prices)) if (isPrice(price)) prices[name] = price;
    return { fetched: raw.fetched, prices };
  } catch {
    return undefined;
  }
}

/** The prices of LiteLLM's list: per token there, per million tokens here. Entries that are no chat model, or have no price, are left out. */
export function readLiteLlmList(raw: unknown): Record<string, Price> {
  const prices: Record<string, Price> = {};
  if (!isRecord(raw)) return prices;
  for (const [name, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || (entry.mode !== undefined && entry.mode !== 'chat' && entry.mode !== 'responses')) continue;
    const { input_cost_per_token: input, output_cost_per_token: output, cache_read_input_token_cost: cacheRead, cache_creation_input_token_cost: cacheWrite } = entry;
    if (typeof input !== 'number' || typeof output !== 'number') continue;
    prices[name.toLowerCase()] = {
      input: input * PER_MILLION,
      output: output * PER_MILLION,
      ...(typeof cacheRead === 'number' ? { cacheRead: cacheRead * PER_MILLION } : {}),
      ...(typeof cacheWrite === 'number' ? { cacheWrite: cacheWrite * PER_MILLION } : {}),
    };
  }
  return prices;
}

/**
 * Fetches the list again when the kept one is older than a day, or there is none. Returns true
 * when a new list was kept. Fails quietly: without a list the costs are just not known.
 */
export async function refreshPriceList(fetcher: typeof fetch, url: string = PRICE_LIST_URL, now = Date.now()): Promise<boolean> {
  const kept = loadPriceList();
  if (kept && now - Date.parse(kept.fetched) < MAX_AGE_MS) return false;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return false;
    const prices = readLiteLlmList(await response.json());
    if (!Object.keys(prices).length) return false;
    mkdirSync(configDir(), { recursive: true });
    const temp = `${priceListPath()}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ fetched: new Date(now).toISOString(), prices } satisfies PriceList));
    renameSync(temp, priceListPath());
    return true;
  } catch {
    return false;
  }
}

/** True for an address on this machine or in a local network: a model there costs nothing. */
export function isLocalAddress(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  let host: string;
  try {
    host = new URL(baseURL).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === 'host.docker.internal' || host === '::1') return true;
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** The prefix LiteLLM's list puts before the models of a service that speaks the OpenAI API, by its host. */
const HOST_PREFIX: Array<[host: RegExp, prefix: string]> = [
  [/(^|\.)openrouter\.ai$/, 'openrouter/'],
  [/(^|\.)groq\.com$/, 'groq/'],
  [/(^|\.)mistral\.ai$/, 'mistral/'],
  [/(^|\.)deepseek\.com$/, 'deepseek/'],
  [/(^|\.)together\.(ai|xyz)$/, 'together_ai/'],
  [/(^|\.)fireworks\.ai$/, 'fireworks_ai/'],
  [/(^|\.)x\.ai$/, 'xai/'],
  [/(^|\.)perplexity\.ai$/, 'perplexity/'],
  [/(^|\.)googleapis\.com$/, 'gemini/'],
];

const PROVIDER_PREFIX: Partial<Record<ResolvedProfile['provider'], string>> = { anthropic: 'anthropic/', google: 'gemini/', azure: 'azure/', bedrock: 'bedrock/' };

/** The names a model may have in the list, best first. */
function candidates(profile: Pick<ResolvedProfile, 'provider' | 'model' | 'baseURL'>): string[] {
  const model = profile.model.toLowerCase();
  const names = [model];
  const prefix = PROVIDER_PREFIX[profile.provider];
  if (prefix) names.push(prefix + model);
  let host = '';
  try {
    host = profile.baseURL ? new URL(profile.baseURL).hostname.toLowerCase() : '';
  } catch {
    // an address that cannot be read names no service
  }
  const service = HOST_PREFIX.find(([pattern]) => pattern.test(host));
  if (service) names.push(service[1] + model);
  // "anthropic/claude-sonnet-4.5" at a service that passes models on is "claude-sonnet-4-5" in the list.
  const last = model.split('/').at(-1)!;
  names.push(last, last.replace(/(\d)\.(\d)/g, '$1-$2'));
  return [...new Set(names)];
}

/** The prices of a session: those the user set, the list, and nothing for local models. */
export class Prices {
  private list?: Record<string, Price>;

  /** `own` are the prices of the config ("prices"), by the name of the model. */
  constructor(
    private own: unknown,
    private load: () => PriceList | undefined = loadPriceList,
  ) {}

  /** The price of the model of a profile; undefined when it is not known. */
  of(profile: Pick<ResolvedProfile, 'provider' | 'model' | 'baseURL'>): Price | undefined {
    if (isRecord(this.own)) {
      const set = this.own[profile.model] ?? this.own[`${profile.model} (${profile.provider})`];
      if (isPrice(set)) return set;
    }
    if (isLocalAddress(profile.baseURL)) return { input: 0, output: 0 };
    this.list ??= this.load()?.prices ?? {};
    const list = this.list;
    const found = candidates(profile).find((name) => list[name]);
    return found ? list[found] : undefined;
  }

  /** The list is read again with the next price asked for, e.g. after it was fetched anew. */
  forget(): void {
    this.list = undefined;
  }
}

/** What tokens cost at a price, in US dollars. `cached` and `cacheWrite` are parts of `input`. */
export function costOf(usage: Usage, price: Price): number {
  const plain = Math.max(0, usage.input - usage.cached - usage.cacheWrite);
  const dollars = plain * price.input + usage.cached * (price.cacheRead ?? price.input) + usage.cacheWrite * (price.cacheWrite ?? price.input) + usage.output * price.output;
  return dollars / PER_MILLION;
}

/** An amount of US dollars for the user: small ones with more digits. */
export function formatCost(dollars: number): string {
  if (dollars === 0) return '$0';
  if (dollars < 0.01) return `$${dollars.toFixed(4)}`;
  return `$${dollars.toFixed(2)}`;
}
