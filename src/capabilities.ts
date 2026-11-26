import { deflateSync } from 'node:zlib';
import { APICallError, generateText, tool, type LanguageModel, type ModelMessage } from 'ai';
import { z } from 'zod';
import { resolveApiKey, type Profile, type ResolvedProfile } from './config.js';
import { modelIds } from './doctor.js';
import { createModel } from './providers.js';
import { localDay } from './usage.js';

/**
 * What a model can do, found out by asking it: whether it calls tools, reads images, takes in
 * audio and makes images. `brain config` checks it in the background when a profile is set up
 * (and `brain config check` again later), and keeps the answer in the profile, per model:
 *
 *   "capabilities": { "llama3": { "tools": true, "images": false, "audio": false, "imageOutput": false, "checked": "2026-11-25" } }
 *
 * What was not found out (the server could not be reached, say) is left out: brain then just tries.
 */
export interface Capabilities {
  tools?: boolean;
  /** It reads images in a message. */
  images?: boolean;
  /** It takes in audio in a message, so it can write down what was said. */
  audio?: boolean;
  /** It answers with images of its own. */
  imageOutput?: boolean;
  /** The day it was checked. */
  checked?: string;
}

/** What is known of the model of a profile. */
export function capabilitiesOf(profile: Pick<Profile, 'model' | 'capabilities'>): Capabilities {
  return profile.capabilities?.[profile.model] ?? {};
}

/** What a check found, and the models of the endpoint that make images or write down speech. */
export interface ProbeResult {
  capabilities: Capabilities;
  imageModels: string[];
  voiceModels: string[];
}

export interface ProbeOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Makes the model of a profile; the real one by default. */
  make?: (profile: ResolvedProfile) => LanguageModel;
  /** The models the endpoint offers; by default asked of `/models` where the provider has that. */
  listModels?: (profile: ResolvedProfile, env: NodeJS.ProcessEnv) => Promise<string[]>;
  now?: Date;
}

/** Models of the endpoint by what they are for, by their name. */
const IMAGE_MODEL = /gpt-image|dall-e|imagen|flux|stable-diffusion|sdxl|sd3|playground-v|recraft|ideogram/i;
const VOICE_MODEL = /whisper|transcribe|speech-to-text|\bstt\b|parakeet|canary/i;

/** The models the endpoint lists, for those that speak the OpenAI API; none where it cannot be asked. */
export async function endpointModels(profile: ResolvedProfile, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (profile.provider !== 'openai-compatible' && profile.provider !== 'openai') return [];
  const base = (profile.baseURL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  try {
    const key = resolveApiKey(profile.apiKey, env);
    const response = await fetch(`${base}/models`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...profile.headers }, signal: AbortSignal.timeout(10_000) });
    return response.ok ? modelIds(await response.json().catch(() => undefined)) : [];
  } catch {
    return [];
  }
}

/**
 * The answer to a check: yes or no, or undefined when it could not be found out. A request the
 * provider refuses (400, 404, 415, 422) means the model cannot do it; any other failure says nothing.
 */
async function check(run: () => Promise<boolean>): Promise<boolean | undefined> {
  try {
    return await run();
  } catch (err) {
    if (APICallError.isInstance(err) && [400, 404, 415, 422].includes(err.statusCode ?? 0)) return false;
    return undefined;
  }
}

/** Checks what the model of a profile can do. A few small requests; they run at the same time. */
export async function probeModel(profile: ResolvedProfile, options: ProbeOptions = {}): Promise<ProbeResult> {
  const { signal, env = process.env, make = (one: ResolvedProfile) => createModel(one, env), listModels = endpointModels, now = new Date() } = options;
  const model = make(profile);
  const ask = (messages: ModelMessage[]) => generateText({ model, messages, abortSignal: signal, maxRetries: 1 });
  const [tools, images, audio, imageOutput, listed] = await Promise.all([
    check(async () => {
      const result = await generateText({
        model,
        tools: { get_number: tool({ description: 'Returns the secret number.', inputSchema: z.object({}) }) },
        prompt: 'Call the tool get_number to find out the secret number.',
        abortSignal: signal,
        maxRetries: 1,
      });
      return result.toolCalls.length > 0;
    }),
    check(async () => {
      const result = await ask([{ role: 'user', content: [{ type: 'text', text: 'What colour is this picture? Answer with one English word.' }, { type: 'file', data: solidPng(255, 0, 0), mediaType: 'image/png' }] }]);
      return /\bred\b/i.test(result.text);
    }),
    check(async () => {
      await ask([{ role: 'user', content: [{ type: 'text', text: 'Write down what is said in this recording. If nothing is said, answer NONE.' }, { type: 'file', data: silentWav(), mediaType: 'audio/wav' }] }]);
      return true;
    }),
    // Only Gemini answers with images in a chat; other providers make them with a model of their own.
    profile.provider === 'google'
      ? check(async () => {
          const result = await generateText({ model, prompt: 'Draw a small red square.', providerOptions: { google: { responseModalities: ['TEXT', 'IMAGE'] } }, abortSignal: signal, maxRetries: 1 });
          return result.files.some((file) => file.mediaType.startsWith('image/'));
        })
      : Promise.resolve(false),
    listModels(profile, env),
  ]);
  const capabilities: Capabilities = {
    ...(tools === undefined ? {} : { tools }),
    ...(images === undefined ? {} : { images }),
    ...(audio === undefined ? {} : { audio }),
    ...(imageOutput === undefined ? {} : { imageOutput }),
    checked: localDay(now),
  };
  return { capabilities, imageModels: listed.filter((id) => IMAGE_MODEL.test(id)), voiceModels: listed.filter((id) => VOICE_MODEL.test(id)) };
}

/** The table of CRC-32, for the chunks of a PNG. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A PNG of 32 by 32 pixels in one colour. */
export function solidPng(red: number, green: number, blue: number, size = 32): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits per channel, RGB
  // Each row starts with the filter type 0, then the pixels.
  const row = Buffer.from([0, ...Array.from({ length: size }, () => [red, green, blue]).flat()]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

/** Half a second of silence as a WAV file: 16 kHz, one channel, 16 bits. */
export function silentWav(seconds = 0.5, rate = 16_000): Buffer {
  const data = Math.round(seconds * rate) * 2;
  const wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16); // the size of the format block
  wav.writeUInt16LE(1, 20); // plain samples
  wav.writeUInt16LE(1, 22); // one channel
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28); // bytes per second
  wav.writeUInt16LE(2, 32); // bytes per sample
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(data, 40);
  return wav;
}
