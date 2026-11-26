import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAzure } from '@ai-sdk/azure';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateImage, generateText, transcribe, type ImageModel, type LanguageModel, type TranscriptionModel } from 'ai';
import { resolveApiKey, type ResolvedProfile } from './config.js';
import { ProviderError } from './providers.js';

/**
 * Images and speech: making an image from a description (the create_image tool), and writing
 * down what was said (speech input). Each is done by the model the settings name for it
 * ("models.image", "models.voice"), or else by the model of the conversation, when it can.
 */

/** An image that was made. */
export interface MadeImage {
  data: Uint8Array;
  mediaType: string;
}

/** Makes an image from a description; `size` is "1024x1024" and the like. */
export type ImageMaker = (prompt: string, size: `${number}x${number}` | undefined, signal?: AbortSignal) => Promise<MadeImage>;

/** Writes down what is said in a recording (WAV). */
export type Transcriber = (audio: Uint8Array, signal?: AbortSignal) => Promise<string>;

/** The model of a profile that makes images. Not every provider has such models. */
export function createImageModel(profile: ResolvedProfile, env: NodeJS.ProcessEnv = process.env): Exclude<ImageModel, string> {
  const apiKey = resolveApiKey(profile.apiKey, env);
  const { baseURL, headers, model } = profile;
  switch (profile.provider) {
    case 'openai-compatible':
      if (!baseURL) throw new ProviderError('Provider "openai-compatible" needs a base URL (--base-url or "baseURL" in the profile).');
      return createOpenAICompatible({ name: profile.name ?? 'custom', baseURL, apiKey, headers }).imageModel(model);
    case 'openai':
      return createOpenAI({ apiKey, baseURL, headers }).image(model);
    case 'google':
      return createGoogle({ apiKey, baseURL, headers }).image(model);
    case 'azure':
      return createAzure({ apiKey, baseURL, headers, resourceName: profile.resourceName, apiVersion: profile.apiVersion }).image(model);
    case 'bedrock':
      return createAmazonBedrock({ region: profile.region, baseURL, headers, ...(apiKey ? { apiKey } : {}) }).image(model);
    case 'anthropic':
      throw new ProviderError('Anthropic has no models that make images. Set "models.image" to a model of another profile, e.g. "@openai gpt-image-1".');
  }
}

/**
 * The model of a profile that writes down speech. A server that speaks the OpenAI API is asked
 * at its `/audio/transcriptions`, as OpenAI's own is.
 */
export function createTranscriptionModel(profile: ResolvedProfile, env: NodeJS.ProcessEnv = process.env): Exclude<TranscriptionModel, string> {
  const apiKey = resolveApiKey(profile.apiKey, env);
  const { baseURL, headers, model } = profile;
  switch (profile.provider) {
    case 'openai-compatible':
    case 'openai':
      return createOpenAI({ apiKey: apiKey ?? 'none', baseURL, headers }).transcription(model);
    case 'google':
      return createGoogle({ apiKey, baseURL, headers }).transcription(model);
    case 'azure':
      return createAzure({ apiKey, baseURL, headers, resourceName: profile.resourceName, apiVersion: profile.apiVersion }).transcription(model);
    case 'anthropic':
    case 'bedrock':
      throw new ProviderError(`${profile.provider} has no models that write down speech. Set "models.voice" to a model of another profile, e.g. "@openai whisper-1".`);
  }
}

/** Makes images with an image model. */
export function imageMakerOf(model: ImageModel): ImageMaker {
  return async (prompt, size, signal) => {
    const { image } = await generateImage({ model, prompt, ...(size ? { size } : {}), abortSignal: signal });
    return { data: image.uint8Array, mediaType: image.mediaType };
  };
}

/** Makes images with a chat model that answers with images of its own (Gemini). */
export function imageMakerByChat(model: LanguageModel): ImageMaker {
  return async (prompt, _size, signal) => {
    const result = await generateText({ model, prompt, providerOptions: { google: { responseModalities: ['TEXT', 'IMAGE'] } }, abortSignal: signal });
    const image = result.files.find((file) => file.mediaType.startsWith('image/'));
    if (!image) throw new ProviderError(`The model made no image${result.text.trim() ? `; it said: ${result.text.trim().slice(0, 200)}` : '.'}`);
    return { data: image.uint8Array, mediaType: image.mediaType };
  };
}

/** Writes down speech with a model for that. */
export function transcriberOf(model: TranscriptionModel): Transcriber {
  return async (audio, signal) => (await transcribe({ model, audio, abortSignal: signal })).text.trim();
}

/** Writes down speech with a chat model that takes in audio. */
export function transcriberByChat(model: LanguageModel): Transcriber {
  return async (audio, signal) => {
    const result = await generateText({
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Write down exactly what is said in this recording, in the language it is spoken in, and nothing else. If nothing is said, answer with nothing.' }, { type: 'file', data: audio, mediaType: 'audio/wav' }] }],
      abortSignal: signal,
    });
    return result.text.trim();
  };
}
