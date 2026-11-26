import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { costOf, formatCost, isLocalAddress, loadPriceList, priceListPath, Prices, readLiteLlmList, refreshPriceList, type Price } from '../src/prices.js';

/** The prices of models: the public list, the user's own, and what tokens cost at them. */

let dir: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.BRAIN_CONFIG_DIR;
  dir = mkdtempSync(join(tmpdir(), 'brain-prices-'));
  process.env.BRAIN_CONFIG_DIR = dir;
});
afterEach(() => {
  process.env.BRAIN_CONFIG_DIR = before;
  rmSync(dir, { recursive: true, force: true });
});

const LITELLM = {
  sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0, mode: 'one of: chat, embedding' },
  'GPT-4o': { input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001, cache_read_input_token_cost: 0.00000125, mode: 'chat' },
  'claude-sonnet-4-5': { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 0.00000375, mode: 'chat' },
  'o3-pro': { input_cost_per_token: 0.00002, output_cost_per_token: 0.00008, mode: 'responses' },
  'no-mode': { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
  'text-embedding-3-small': { input_cost_per_token: 2e-8, output_cost_per_token: 0, mode: 'embedding' },
  'no-price': { mode: 'chat' },
  broken: 'not an object',
};

/** A response as fetch gives it. */
const answer = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;

describe('the public price list', () => {
  it('takes the chat models of LiteLLM’s list, per million tokens, by their name in small letters', () => {
    const prices = readLiteLlmList(LITELLM);
    expect(Object.keys(prices).sort()).toEqual(['claude-sonnet-4-5', 'gpt-4o', 'no-mode', 'o3-pro']);
    expect(prices['gpt-4o']).toEqual({ input: 2.5, output: 10, cacheRead: 1.25 });
    expect(prices['claude-sonnet-4-5']).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    expect(readLiteLlmList(['not', 'an', 'object'])).toEqual({});
  });

  it('is kept in prices.json, and only what can be read of it is used', () => {
    expect(loadPriceList()).toBeUndefined();
    writeFileSync(priceListPath(), '{ broken');
    expect(loadPriceList()).toBeUndefined();
    writeFileSync(priceListPath(), JSON.stringify({ fetched: 5, prices: {} }));
    expect(loadPriceList()).toBeUndefined();
    writeFileSync(priceListPath(), JSON.stringify({ fetched: 'x', prices: [] }));
    expect(loadPriceList()).toBeUndefined();
    writeFileSync(
      priceListPath(),
      JSON.stringify({
        fetched: '2026-11-25T00:00:00.000Z',
        prices: { good: { input: 1, output: 2, cacheRead: 0.5 }, negative: { input: -1, output: 1 }, wrong: { input: 1, output: 'x' }, odd: { input: 1, output: 1, cacheRead: 'x' }, odder: { input: 1, output: 1, cacheWrite: 'x' }, none: 3 },
      }),
    );
    expect(loadPriceList()).toEqual({ fetched: '2026-11-25T00:00:00.000Z', prices: { good: { input: 1, output: 2, cacheRead: 0.5 } } });
  });

  it('is fetched when there is none or it is older than a day, and kept', async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      return answer(LITELLM);
    }) as typeof fetch;
    const now = Date.parse('2026-11-25T12:00:00Z');
    expect(await refreshPriceList(fetcher, 'http://list.invalid/prices.json', now)).toBe(true);
    expect(asked).toEqual(['http://list.invalid/prices.json']);
    expect(loadPriceList()?.prices['gpt-4o']).toEqual({ input: 2.5, output: 10, cacheRead: 1.25 });
    // A day later it is still fresh enough; then it is fetched again.
    expect(await refreshPriceList(fetcher, undefined, now + 23 * 3_600_000)).toBe(false);
    expect(asked).toHaveLength(1);
    expect(await refreshPriceList(fetcher, undefined, now + 25 * 3_600_000)).toBe(true);
    expect(asked[1]).toContain('raw.githubusercontent.com/BerriAI/litellm');
    expect(existsSync(`${priceListPath()}.${process.pid}.tmp`)).toBe(false);
  });

  it('keeps what it had when the list cannot be fetched, is refused, or holds no prices', async () => {
    const failing = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    expect(await refreshPriceList(failing, 'http://x.invalid')).toBe(false);
    expect(await refreshPriceList((async () => answer({}, false)) as typeof fetch, 'http://x.invalid')).toBe(false);
    expect(await refreshPriceList((async () => answer({ only: { mode: 'embedding' } })) as typeof fetch, 'http://x.invalid')).toBe(false);
    expect(loadPriceList()).toBeUndefined();
    // A folder in the way of the file: it cannot be written.
    mkdirSync(join(dir, `prices.json.${process.pid}.tmp`), { recursive: true });
    expect(await refreshPriceList((async () => answer(LITELLM)) as typeof fetch, 'http://x.invalid')).toBe(false);
  });
});

describe('local models', () => {
  it('a model on this machine or in the local network costs nothing', () => {
    for (const local of ['http://localhost:11434/v1', 'http://ollama.localhost/v1', 'http://box.local:8080', 'http://host.docker.internal:1234', 'http://[::1]:8000', 'http://127.0.0.1:1234', 'http://10.0.0.5/v1', 'http://192.168.1.20/v1', 'http://172.16.0.1', 'http://172.31.255.1', 'http://169.254.1.1']) {
      expect(isLocalAddress(local), local).toBe(true);
    }
    for (const remote of [undefined, '', 'not a url', 'https://api.openai.com/v1', 'http://172.32.0.1', 'http://8.8.8.8', 'http://1.2.3', 'http://300.1.1.1x']) {
      expect(isLocalAddress(remote), String(remote)).toBe(false);
    }
  });
});

describe('the price of a model', () => {
  const list = {
    fetched: '2026-11-25T00:00:00.000Z',
    prices: {
      'gpt-4o': { input: 2.5, output: 10 },
      'anthropic/claude-x': { input: 3, output: 15 },
      'openrouter/meta/llama': { input: 0.1, output: 0.2 },
      'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3 },
      'mistral-large': { input: 2, output: 6 },
    } satisfies Record<string, Price>,
  };

  it('is the user’s own price first, by the name of the model or with its provider', () => {
    const prices = new Prices({ 'gpt-4o': { input: 1, output: 1 }, 'm (openai-compatible)': { input: 7, output: 8 }, broken: { input: 'x' } }, () => list);
    expect(prices.of({ provider: 'openai', model: 'gpt-4o' })).toEqual({ input: 1, output: 1 });
    expect(prices.of({ provider: 'openai-compatible', model: 'm', baseURL: 'http://localhost:1/v1' })).toEqual({ input: 7, output: 8 });
    expect(prices.of({ provider: 'openai', model: 'broken' })).toBeUndefined();
  });

  it('is nothing for a local model, and otherwise found in the list under the names it may have there', () => {
    const prices = new Prices(undefined, () => list);
    expect(prices.of({ provider: 'openai-compatible', model: 'gpt-4o', baseURL: 'http://127.0.0.1:9/v1' })).toEqual({ input: 0, output: 0 });
    expect(prices.of({ provider: 'openai', model: 'GPT-4o' })).toEqual({ input: 2.5, output: 10 });
    expect(prices.of({ provider: 'anthropic', model: 'claude-x' })).toEqual({ input: 3, output: 15 });
    expect(prices.of({ provider: 'openai-compatible', model: 'meta/llama', baseURL: 'https://openrouter.ai/api/v1' })).toEqual({ input: 0.1, output: 0.2 });
    expect(prices.of({ provider: 'openai-compatible', model: 'anthropic/claude-sonnet-4.5', baseURL: 'https://gateway.invalid/v1' })?.cacheRead).toBe(0.3);
    expect(prices.of({ provider: 'openai-compatible', model: 'mistral-large', baseURL: 'nonsense' })).toEqual({ input: 2, output: 6 });
    expect(prices.of({ provider: 'openai', model: 'unknown' })).toBeUndefined();
  });

  it('reads the list when it is first needed, and again after forget()', () => {
    let reads = 0;
    const prices = new Prices('not an object', () => {
      reads++;
      return reads === 1 ? undefined : list;
    });
    expect(prices.of({ provider: 'openai', model: 'gpt-4o' })).toBeUndefined();
    expect(prices.of({ provider: 'openai', model: 'gpt-4o' })).toBeUndefined();
    expect(reads).toBe(1);
    prices.forget();
    expect(prices.of({ provider: 'openai', model: 'gpt-4o' })).toEqual({ input: 2.5, output: 10 });
  });

  it('reads prices.json without being told where it is', () => {
    writeFileSync(priceListPath(), JSON.stringify(list));
    expect(new Prices(undefined).of({ provider: 'openai', model: 'gpt-4o' })).toEqual({ input: 2.5, output: 10 });
    expect(JSON.parse(readFileSync(priceListPath(), 'utf8')).fetched).toBe(list.fetched);
  });
});

describe('what tokens cost', () => {
  it('counts cached input and input written to the cache at their own prices, or at that of the input', () => {
    const usage = { requests: 1, input: 1_000_000, cached: 400_000, cacheWrite: 100_000, output: 200_000 };
    expect(costOf(usage, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })).toBeCloseTo(1.5 + 0.12 + 0.375 + 3);
    expect(costOf(usage, { input: 2, output: 10 })).toBeCloseTo(2 + 2);
    expect(costOf({ requests: 1, input: 10, cached: 20, cacheWrite: 0, output: 0 }, { input: 1, output: 1, cacheRead: 0 })).toBe(0);
  });

  it('shows small amounts with more digits', () => {
    expect([0, 0.0042, 0.01, 1.234, 12].map(formatCost)).toEqual(['$0', '$0.0042', '$0.01', '$1.23', '$12.00']);
  });
});
