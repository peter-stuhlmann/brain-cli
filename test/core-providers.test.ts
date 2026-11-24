import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateText, type LanguageModel } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, type ResolvedProfile } from '../src/config.js';
import { awsCredentials, awsProviderChain, cacheMarker, createModel, ProviderError, type AwsCredentials } from '../src/providers.js';

/** Models for every provider, and how Bedrock finds its credentials. Requests go only to a server on 127.0.0.1. */

/** A server that records the headers of each request and refuses it. */
let server: Server;
let baseURL = '';
const seen: IncomingHttpHeaders[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    req.on('end', () => res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'refused by the test server' })));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((done) => server.close(done)));

const profile = (over: Partial<ResolvedProfile>): ResolvedProfile => ({ provider: 'openai', model: 'm1', ...over });
/** The provider and model of a model object; a model given by name has neither. */
const describeModel = (model: LanguageModel) => (typeof model === 'string' ? { provider: 'by name', modelId: model } : { provider: model.provider, modelId: model.modelId });

describe('createModel', () => {
  it('makes a model of each provider with the profile model', () => {
    expect(describeModel(createModel(profile({ provider: 'openai-compatible', name: 'local', baseURL: 'http://127.0.0.1:1/v1' })))).toEqual({ provider: 'local.chat', modelId: 'm1' });
    expect(describeModel(createModel(profile({ provider: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1' }))).provider).toBe('custom.chat');
    expect(describeModel(createModel(profile({ provider: 'openai', apiKey: 'k' }))).provider).toMatch(/^openai\./);
    expect(describeModel(createModel(profile({ provider: 'anthropic', apiKey: 'k' }))).provider).toMatch(/^anthropic\./);
    expect(describeModel(createModel(profile({ provider: 'google', apiKey: 'k' }))).provider).toMatch(/^google\./);
    expect(describeModel(createModel(profile({ provider: 'azure', apiKey: 'k', resourceName: 'r', apiVersion: 'v1' }))).provider).toMatch(/^azure\./);
    expect(describeModel(createModel(profile({ provider: 'bedrock', apiKey: 'k', region: 'eu-central-1' }))).provider).toMatch(/bedrock/);
  });

  it('refuses an OpenAI-compatible profile without a base URL', () => {
    expect(() => createModel(profile({ provider: 'openai-compatible' }))).toThrow(ProviderError);
    expect(() => createModel(profile({ provider: 'openai-compatible' }))).toThrow('needs a base URL');
  });

  it('reads a key from the environment variable the profile names', () => {
    expect(() => createModel(profile({ apiKey: 'env:BRAIN_TEST_MISSING_KEY' }), {})).toThrow(ConfigError);
    expect(describeModel(createModel(profile({ apiKey: 'env:KEY' }), { KEY: 'secret' })).modelId).toBe('m1');
  });

  const ask = async (model: LanguageModel) => {
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0 })).rejects.toThrow();
    return seen.at(-1)!;
  };

  it('sends a Bedrock API key from the profile, or else from AWS_BEARER_TOKEN_BEDROCK', async () => {
    const bedrock = profile({ provider: 'bedrock', region: 'eu-central-1', baseURL });
    expect((await ask(createModel({ ...bedrock, apiKey: 'from-profile' }, {}))).authorization).toBe('Bearer from-profile');
    expect((await ask(createModel(bedrock, { AWS_BEARER_TOKEN_BEDROCK: ' from-env ' }))).authorization).toBe('Bearer from-env');
  });

  it('signs Bedrock requests with AWS credentials when there is no key', async () => {
    const asked: Array<string | undefined> = [];
    const chain = async (awsProfile: string | undefined) => {
      asked.push(awsProfile);
      return async (): Promise<AwsCredentials> => ({ accessKeyId: 'AKIATESTTESTTESTTEST', secretAccessKey: 'secret' });
    };
    const model = createModel(profile({ provider: 'bedrock', region: 'eu-central-1', baseURL, awsProfile: 'work' }), { AWS_BEARER_TOKEN_BEDROCK: '  ' }, chain);
    expect((await ask(model)).authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATESTTESTTESTTEST\/\d{8}\/eu-central-1\/bedrock\/aws4_request/);
    expect(asked).toEqual(['work']);
  });
});

describe('cacheMarker', () => {
  it('marks messages for the providers that cache only what is marked', () => {
    expect(cacheMarker({ provider: 'anthropic', model: 'x' })).toEqual({ anthropic: { cacheControl: { type: 'ephemeral' } } });
    expect(cacheMarker({ provider: 'bedrock', model: 'amazon.nova-pro-v1:0' })).toEqual({ bedrock: { cachePoint: { type: 'default' } } });
    expect(cacheMarker({ provider: 'bedrock', model: 'meta.llama3' })).toBeUndefined();
    expect(cacheMarker({ provider: 'openai', model: 'gpt' })).toBeUndefined();
  });
});

describe('awsCredentials', () => {
  it('loads the chain once and asks it each time', async () => {
    let loads = 0;
    let asks = 0;
    const credentials = awsCredentials(undefined, async () => {
      loads++;
      return async () => ({ accessKeyId: `id${++asks}`, secretAccessKey: 's' });
    });
    expect((await credentials()).accessKeyId).toBe('id1');
    expect((await credentials()).accessKeyId).toBe('id2');
    expect(loads).toBe(1);
  });

  it('says how to sign in when no credentials are found', async () => {
    const failing = awsCredentials('p', async () => async () => {
      throw new Error('Could not load credentials from any providers');
    });
    await expect(failing()).rejects.toThrow(ProviderError);
    await expect(failing()).rejects.toThrow(/^No AWS credentials found \(Could not load credentials from any providers\)\. Sign in with "aws sso login"/);
    const odd = awsCredentials(undefined, async () => async () => Promise.reject('just text'));
    await expect(odd()).rejects.toThrow('No AWS credentials found (just text).');
  });

  it('builds the chain of the AWS library, for a named profile or the default one', async () => {
    expect(typeof (await awsProviderChain('work'))).toBe('function');
    expect(typeof (await awsProviderChain(undefined))).toBe('function');
  });
});
