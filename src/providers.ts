import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createAzure } from '@ai-sdk/azure';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel, ModelMessage } from 'ai';
import { errorText } from './agent/errors.js';
import { resolveApiKey, type ResolvedProfile } from './config.js';

/** A profile that cannot become a model, or AWS credentials that cannot be found. The message says what to do. */
export class ProviderError extends Error {}

export type AwsCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

/** Finds AWS credentials, the way the AWS tools do: a provider chain for an optional named profile. */
export type CredentialChainLoader = (awsProfile: string | undefined) => Promise<() => Promise<AwsCredentials>>;

/** The chain of the AWS library: environment variables, the profiles in ~/.aws (including SSO sign-ins), or the role of the machine. */
export const awsProviderChain: CredentialChainLoader = async (awsProfile) => {
  const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers');
  return fromNodeProviderChain(awsProfile ? { profile: awsProfile } : {});
};

/**
 * The AWS credentials for Bedrock. The chain (and with it the AWS library) is only loaded when
 * a request is actually signed, and only once.
 */
export function awsCredentials(awsProfile: string | undefined, loadChain: CredentialChainLoader = awsProviderChain): () => Promise<AwsCredentials> {
  let chain: Promise<() => Promise<AwsCredentials>> | undefined;
  return async () => {
    chain ??= loadChain(awsProfile);
    try {
      return await (await chain)();
    } catch (err) {
      const said = errorText(err);
      throw new ProviderError(
        `No AWS credentials found (${said}). Sign in with "aws sso login", set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, ` +
          'or use a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK or "apiKey" in the profile).',
      );
    }
  };
}

/**
 * Turns a profile into an AI SDK model. Missing keys fall back to each provider's standard env
 * variable. `env` is where the Bedrock API key is looked for; `loadChain` finds AWS credentials.
 */
export function createModel(profile: ResolvedProfile, env: NodeJS.ProcessEnv = process.env, loadChain?: CredentialChainLoader): LanguageModel {
  const apiKey = resolveApiKey(profile.apiKey, env);
  const { baseURL, headers, model } = profile;

  switch (profile.provider) {
    case 'openai-compatible':
      if (!baseURL) throw new ProviderError('Provider "openai-compatible" needs a base URL (--base-url or "baseURL" in the profile).');
      return createOpenAICompatible({ name: profile.name ?? 'custom', baseURL, apiKey, headers, includeUsage: true })(model);
    case 'openai':
      return createOpenAI({ apiKey, baseURL, headers })(model);
    case 'anthropic':
      return createAnthropic({ apiKey, baseURL, headers })(model);
    case 'google':
      return createGoogle({ apiKey, baseURL, headers })(model);
    case 'azure':
      return createAzure({ apiKey, baseURL, headers, resourceName: profile.resourceName, apiVersion: profile.apiVersion })(model);
    case 'bedrock': {
      // A Bedrock API key (in the profile or in AWS_BEARER_TOKEN_BEDROCK) wins; otherwise requests are signed with AWS credentials.
      const withKey = apiKey ?? (env.AWS_BEARER_TOKEN_BEDROCK?.trim() || undefined);
      return createAmazonBedrock({
        region: profile.region,
        baseURL,
        headers,
        ...(withKey ? { apiKey: withKey } : { credentialProvider: awsCredentials(profile.awsProfile, loadChain) }),
      })(model);
    }
  }
}

type ProviderOptions = NonNullable<ModelMessage['providerOptions']>;

/**
 * What marks a message as the end of a part the provider should cache. Only the providers
 * that need such a mark get one; the others cache on their own or not at all.
 */
export function cacheMarker(profile: Pick<ResolvedProfile, 'provider' | 'model'>): ProviderOptions | undefined {
  if (profile.provider === 'anthropic') return { anthropic: { cacheControl: { type: 'ephemeral' } } };
  // On Bedrock only some model families accept cache points; others reject the request.
  if (profile.provider === 'bedrock' && /anthropic\.|amazon\.nova/.test(profile.model)) return { bedrock: { cachePoint: { type: 'default' } } };
  return undefined;
}
