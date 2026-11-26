import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inflateSync } from 'node:zlib';
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { capabilitiesOf, endpointModels, probeModel, silentWav, solidPng } from '../src/capabilities.js';
import type { ResolvedProfile } from '../src/config.js';

/** Finding out what a model can do: tools, images, audio, images of its own, and the models of the endpoint. */

/** What the mock model is asked with, and what it answers. */
type CallOptions = Parameters<MockLanguageModelV4['doGenerate']>[0];
type Generated = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const text = (value: string): Generated => ({ content: [{ type: 'text', text: value }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });

/** Which check a request is: by what it sends. */
function kindOf(options: CallOptions): 'tools' | 'image' | 'audio' | 'draw' {
  if (options.tools?.length) return 'tools';
  if (options.providerOptions?.google) return 'draw';
  const parts = options.prompt.flatMap((message) => (message.role === 'user' ? message.content : []));
  return parts.some((part) => part.type === 'file' && part.mediaType === 'audio/wav') ? 'audio' : 'image';
}

/** A model that answers each check with what `answers` gives for it, or fails as it says. */
function model(answers: Record<ReturnType<typeof kindOf>, () => Generated | Error>) {
  const asked: string[] = [];
  const mock = new MockLanguageModelV4({
    doGenerate: async (options) => {
      const kind = kindOf(options);
      asked.push(kind);
      const answer = answers[kind]();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { make: () => mock, asked };
}
const refused = (status: number) => new APICallError({ message: 'refused', url: 'http://x', requestBodyValues: {}, statusCode: status });
const toolCall = (): Generated => ({ ...text(''), content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'get_number', input: '{}' }], finishReason: { unified: 'tool-calls', raw: 'tool_calls' } });
const profile: ResolvedProfile = { provider: 'openai-compatible', model: 'm', baseURL: 'http://127.0.0.1:9/v1' };
const now = new Date('2026-11-25T10:00:00Z');

describe('the check', () => {
  it('finds a model that calls tools, reads images and takes in audio, and the models of the endpoint for images and speech', async () => {
    const { make, asked } = model({ tools: toolCall, image: () => text('Red.'), audio: () => text('NONE'), draw: () => text('') });
    const found = await probeModel(profile, { make, listModels: async () => ['m', 'gpt-image-1', 'whisper-1', 'dall-e-3', 'other'], now });
    expect(found).toEqual({
      capabilities: { tools: true, images: true, audio: true, imageOutput: false, checked: '2026-11-25' },
      imageModels: ['gpt-image-1', 'dall-e-3'],
      voiceModels: ['whisper-1'],
    });
    // Only Gemini is asked to draw.
    expect(asked.sort()).toEqual(['audio', 'image', 'tools']);
  });

  it('a request the provider refuses means no; a wrong answer too; any other failure means not found out', async () => {
    const { make } = model({ tools: () => text('I have no tools.'), image: () => text('Blue.'), audio: () => refused(400), draw: () => text('') });
    expect((await probeModel(profile, { make, listModels: async () => [], now })).capabilities).toEqual({ tools: false, images: false, audio: false, imageOutput: false, checked: '2026-11-25' });
    const noStatus = new APICallError({ message: 'cut off', url: 'http://x', requestBodyValues: {} });
    const broken = model({ tools: () => refused(500), image: () => new Error('offline'), audio: () => noStatus, draw: () => text('') });
    expect((await probeModel(profile, { make: broken.make, listModels: async () => [], now })).capabilities).toEqual({ imageOutput: false, checked: '2026-11-25' });
  });

  it('asks Gemini to draw, and finds out whether it can', async () => {
    const drawing: Generated = { ...text('Here.'), content: [{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: solidPng(255, 0, 0).toString('base64') } }] };
    const google: ResolvedProfile = { provider: 'google', model: 'gemini-image' };
    const can = model({ tools: toolCall, image: () => text('red'), audio: () => text('x'), draw: () => drawing });
    expect((await probeModel(google, { make: can.make, listModels: async () => [] })).capabilities.imageOutput).toBe(true);
    const cannot = model({ tools: toolCall, image: () => text('red'), audio: () => text('x'), draw: () => text('I cannot draw.') });
    expect((await probeModel(google, { make: cannot.make, listModels: async () => [] })).capabilities.imageOutput).toBe(false);
    const failing = model({ tools: toolCall, image: () => text('red'), audio: () => text('x'), draw: () => new Error('offline') });
    expect((await probeModel(google, { make: failing.make, listModels: async () => [] })).capabilities).not.toHaveProperty('imageOutput');
  });

  it('what is known of a model of a profile', () => {
    expect(capabilitiesOf({ model: 'm' })).toEqual({});
    expect(capabilitiesOf({ model: 'm', capabilities: { m: { images: false }, other: { images: true } } })).toEqual({ images: false });
  });
});

describe('a real endpoint', () => {
  let server: Server;
  let base: string;
  const requests: Array<{ url: string; auth?: string; body: string }> = [];
  beforeEach(async () => {
    requests.length = 0;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        requests.push({ url: req.url ?? '', auth: req.headers.authorization, body });
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm' }, { id: 'whisper-large-v3' }] }));
          return;
        }
        if (req.url === '/junk/models') {
          res.writeHead(200, { 'content-type': 'application/json' }).end('not json');
          return;
        }
        if (req.url === '/bad/models') {
          res.writeHead(500).end('broken');
          return;
        }
        const reply = body.includes('get_number')
          ? { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'get_number', arguments: '{}' } }] }
          : { role: 'assistant', content: body.includes('image_url') ? 'Red' : 'NONE' };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: reply, finish_reason: 'stop' }] }));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((done) => server.close(done));
  });

  it('is asked with the key of the profile, and lists its models', async () => {
    const found = await probeModel({ provider: 'openai-compatible', model: 'm', baseURL: `${base}/v1/`, apiKey: 'env:THE_KEY', headers: { 'x-extra': '1' } }, { env: { THE_KEY: 'secret' }, now });
    expect(found).toEqual({ capabilities: { tools: true, images: true, audio: true, imageOutput: false, checked: '2026-11-25' }, imageModels: [], voiceModels: ['whisper-large-v3'] });
    expect(requests.find((request) => request.url === '/v1/models')?.auth).toBe('Bearer secret');
  });

  it('lists no models where it cannot be asked, does not answer, or the key is missing', async () => {
    expect(await endpointModels({ provider: 'anthropic', model: 'x' }, {})).toEqual([]);
    expect(await endpointModels({ provider: 'openai-compatible', model: 'x', baseURL: `${base}/bad` }, {})).toEqual([]);
    expect(await endpointModels({ provider: 'openai-compatible', model: 'x', baseURL: `${base}/junk` }, {})).toEqual([]);
    expect(await endpointModels({ provider: 'openai', model: 'x', apiKey: 'env:NOT_SET' }, {})).toEqual([]);
    expect(await endpointModels({ provider: 'openai-compatible', model: 'x', baseURL: 'http://127.0.0.1:9/v1' }, {})).toEqual([]);
    expect(await endpointModels({ provider: 'openai-compatible', model: 'x', baseURL: `${base}/v1` }, {})).toEqual(['m', 'whisper-large-v3']);
  });
});

describe('what the check sends', () => {
  it('a PNG of one colour', () => {
    const png = solidPng(255, 0, 0, 4);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(4);
    // The CRC of IHDR, as every PNG reader checks it.
    expect(png.readUInt32BE(29).toString(16)).toBe('26930929');
    const dataLength = png.readUInt32BE(33);
    const pixels = inflateSync(png.subarray(41, 41 + dataLength));
    expect([...pixels.subarray(0, 4)]).toEqual([0, 255, 0, 0]);
    expect(pixels).toHaveLength(4 * (1 + 4 * 3));
  });

  it('half a second of silence as WAV', () => {
    const wav = silentWav();
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(40)).toBe(16_000);
    expect(wav).toHaveLength(44 + 16_000);
    expect(wav.subarray(44).every((byte) => byte === 0)).toBe(true);
  });
});
