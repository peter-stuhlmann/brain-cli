import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockImageModelV4, MockLanguageModelV4, MockTranscriptionModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { silentWav, solidPng } from '../src/capabilities.js';
import { ConfigError, type ResolvedProfile } from '../src/config.js';
import { createImageModel, createTranscriptionModel, imageMakerByChat, imageMakerOf, transcriberByChat, transcriberOf } from '../src/media.js';
import { ModelTiers } from '../src/model-tiers.js';
import { formatBytes } from '../src/images.js';
import { removeDir } from './helpers.js';
import { CoreModel } from './support/core-model.js';
import { ScriptedTerminal } from './support/core-terminal.js';

/** Making images and writing down speech: the models of each provider, and the tool that saves an image. */

type Generated = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const answer = (content: Generated['content']): Generated => ({ content, finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });
const response = { timestamp: new Date(), modelId: 'x', headers: {} };
const PNG = solidPng(0, 0, 255, 2);

describe('the models of the providers', () => {
  const profiles: ResolvedProfile[] = [
    { provider: 'openai-compatible', model: 'img', baseURL: 'http://x/v1', name: 'local' },
    { provider: 'openai-compatible', model: 'img', baseURL: 'http://x/v1' },
    { provider: 'openai', model: 'gpt-image-1', apiKey: 'k' },
    { provider: 'google', model: 'imagen', apiKey: 'k' },
    { provider: 'azure', model: 'dall-e', resourceName: 'r', apiKey: 'k' },
    { provider: 'bedrock', model: 'nova-canvas', region: 'eu-west-1', apiKey: 'k' },
    { provider: 'bedrock', model: 'nova-canvas', region: 'eu-west-1' },
  ];

  it('make images where the provider has models for it', () => {
    for (const profile of profiles) expect(createImageModel(profile, {}).modelId, profile.provider).toBe(profile.model);
    expect(() => createImageModel({ provider: 'anthropic', model: 'x' }, {})).toThrow('Anthropic has no models that make images.');
    expect(() => createImageModel({ provider: 'openai-compatible', model: 'x' }, {})).toThrow('needs a base URL');
    expect(() => createImageModel({ provider: 'openai', model: 'x', apiKey: 'env:GONE' }, {})).toThrow(ConfigError);
  });

  it('write down speech where the provider has models for it; an OpenAI-compatible server is asked like OpenAI', () => {
    for (const profile of [{ provider: 'openai-compatible', model: 'whisper', baseURL: 'http://x/v1' }, { provider: 'openai', model: 'whisper-1', apiKey: 'k' }, { provider: 'google', model: 'gemini', apiKey: 'k' }, { provider: 'azure', model: 'whisper', resourceName: 'r', apiKey: 'k' }] satisfies ResolvedProfile[]) {
      expect(createTranscriptionModel(profile, {}).modelId, profile.provider).toBe(profile.model);
    }
    expect(() => createTranscriptionModel({ provider: 'anthropic', model: 'x' }, {})).toThrow('anthropic has no models that write down speech.');
    expect(() => createTranscriptionModel({ provider: 'bedrock', model: 'x' }, {})).toThrow('bedrock has no models that write down speech.');
  });
});

describe('making images and writing down speech', () => {
  it('an image model makes the image, of the size asked for', async () => {
    const sizes: unknown[] = [];
    const model = new MockImageModelV4({
      doGenerate: async (options) => {
        sizes.push(options.size);
        return { images: [PNG.toString('base64')], warnings: [], response };
      },
    });
    const made = await imageMakerOf(model)('a blue square', '256x256');
    expect([made.mediaType, Buffer.from(made.data).equals(PNG)]).toEqual(['image/png', true]);
    await imageMakerOf(model)('again', undefined);
    expect(sizes).toEqual(['256x256', undefined]);
  });

  it('a chat model that draws answers with the image; without one, what it said is the reason', async () => {
    const drawing = new MockLanguageModelV4({ doGenerate: async () => answer([{ type: 'text', text: 'Here.' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: PNG.toString('base64') } }]) });
    expect((await imageMakerByChat(drawing)('a blue square', undefined)).mediaType).toBe('image/png');
    const talking = new MockLanguageModelV4({ doGenerate: async () => answer([{ type: 'text', text: ' I cannot draw. ' }]) });
    await expect(imageMakerByChat(talking)('x', undefined)).rejects.toThrow('The model made no image; it said: I cannot draw.');
    const silent = new MockLanguageModelV4({ doGenerate: async () => answer([]) });
    await expect(imageMakerByChat(silent)('x', undefined)).rejects.toThrow('The model made no image.');
  });

  it('speech is written down by a model for it, or by a chat model that takes in audio', async () => {
    const whisper = new MockTranscriptionModelV4({ doGenerate: async () => ({ text: ' hello there ', segments: [], language: 'en', durationInSeconds: 1, warnings: [], response }) });
    expect(await transcriberOf(whisper)(new Uint8Array([1, 2]))).toBe('hello there');
    const heard: string[] = [];
    const chat = new MockLanguageModelV4({
      doGenerate: async (options) => {
        heard.push(JSON.stringify(options.prompt));
        return answer([{ type: 'text', text: ' guten Tag \n' }]);
      },
    });
    expect(await transcriberByChat(chat)(new Uint8Array([1, 2]))).toBe('guten Tag');
    expect(heard[0]).toContain('audio/wav');
  });
});

describe('the create_image tool', () => {
  const chat = new CoreModel();
  let dir: string;
  let server: Server;
  let images: string;
  const asked: string[] = [];
  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-media-')));
    asked.length = 0;
    chat.script = [];
    chat.requests.length = 0;
    await chat.start();
    // An endpoint that makes images the way OpenAI's does.
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        asked.push(`${req.url} ${body}`);
        // It writes down speech too, as OpenAI's does.
        const reply = req.url?.endsWith('/audio/transcriptions') ? { text: ' spoken words ' } : { created: 1, data: [{ b64_json: PNG.toString('base64') }] };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    images = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterEach(async () => {
    await chat.stop();
    await new Promise((done) => server.close(done));
    await removeDir(dir);
  });

  const makeAgent = (settings: unknown, profile: Partial<ResolvedProfile> = {}, yes = true) => {
    const term = new ScriptedTerminal();
    const approver = new Approver(term.term, { yes });
    const tiers = new ModelTiers(() => settings, () => ({ provider: 'openai-compatible', name: 'images', model: 'painter', baseURL: images }));
    const agent = new Agent({ provider: 'openai-compatible', name: 'test', model: 'm', baseURL: chat.baseURL, ...profile }, { term: term.term, approver, cwd: dir, maxSteps: 5, tools: true, tiers });
    return { agent, term };
  };
  const never = () => new AbortController().signal;
  /** The model calls create_image once, then says it is done; returns what the tool answered. */
  const create = async (agent: Agent, args: Record<string, unknown>) => {
    chat.script = [{ tools: [{ name: 'create_image', args }] }, { text: 'Done.' }];
    await agent.send('make it', never());
    return chat.toolResults().at(-1);
  };

  it('is offered when a model for images is set, or the model draws itself; not otherwise', () => {
    expect(makeAgent(undefined).agent.toolNames).not.toContain('create_image');
    expect(makeAgent({ image: '@images' }).agent.toolNames).toContain('create_image');
    expect(makeAgent({ image: '@' }).agent.toolNames).not.toContain('create_image');
    const drawing = makeAgent(undefined, { capabilities: { m: { imageOutput: true } } }).agent;
    expect(drawing.toolNames).toContain('create_image');
  });

  it('asks, makes the image with the model of "models.image", and saves it as a new file', async () => {
    const { agent, term } = makeAgent({ image: '@images' });
    expect(await create(agent, { prompt: 'a blue square', path: 'art/square.png', size: '512x512' })).toBe(`Created art/square.png (image/png, ${formatBytes(PNG.length)}).`);
    expect(readFileSync(join(dir, 'art', 'square.png')).equals(PNG)).toBe(true);
    expect(asked[0]).toContain('/images/generations');
    expect(asked[0]).toContain('"model":"painter"');
    expect(asked[0]).toContain('"size":"512x512"');
    expect(term.text).toContain('A new image, art/square.png:');
    // A file that is there already is not replaced.
    writeFileSync(join(dir, 'taken.png'), 'old');
    expect(await create(agent, { prompt: 'x', path: 'taken.png' })).toContain('taken.png exists already. Choose a new path; an existing file is not replaced.');
  });

  it('speech is written down by the model of "models.voice", by the model of the conversation if it hears, or not at all', async () => {
    const { agent } = makeAgent({ voice: '@images whisper-1' });
    expect(await agent.transcriber!(new Uint8Array(silentWav(0.1)))).toBe('spoken words');
    expect(asked[0]).toContain('/audio/transcriptions');
    expect(asked[0]).toContain('whisper-1');
    expect(makeAgent(undefined).agent.transcriber).toBeUndefined();
    expect(makeAgent({ voice: '@' }).agent.transcriber).toBeUndefined();
    expect(makeAgent(undefined, { capabilities: { m: { audio: true } } }).agent.transcriber).toBeDefined();
  });

  it('makes nothing when the user says no', async () => {
    const { agent } = makeAgent({ image: '@images' }, {}, false);
    await create(agent, { prompt: 'x', path: 'no.png' });
    expect(existsSync(join(dir, 'no.png'))).toBe(false);
    expect(asked).toEqual([]);
  });
});
