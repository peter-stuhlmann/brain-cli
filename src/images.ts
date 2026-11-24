import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';

/** Images that are passed to the model: from "@file", a dropped path, the clipboard or the view_image tool. */

/** An image that cannot be shown to the model: of a kind models do not take, or too large. The message names it. */
export class ImageError extends Error {}

const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export const MAX_IMAGE_BYTES = 5_000_000;
export const MAX_IMAGES_PER_MESSAGE = 5;

export interface ImageAttachment {
  /** As the user or the model named it. */
  path: string;
  mediaType: string;
  /** The file, base64 encoded, so that it can be saved with the conversation. */
  data: string;
  bytes: number;
}

/** An image as an MCP server hands it over: the data itself, not a file. */
export interface InlineImage {
  mediaType: string;
  /** The image, base64 encoded. */
  data: string;
}

/**
 * Gives an image to the model that is working: it arrives as a message after the tool
 * call that produced it. Returns what the tool result should say about the image.
 * `why` says whether the model asked to see this image or a tool returned it.
 */
export type ImageSink = (image: ImageAttachment, why?: 'asked' | 'returned') => string;

const SHOWABLE = new Set(Object.values(MEDIA_TYPES));

const tooLarge = (shownAs: string, bytes: number) => new ImageError(`${shownAs} is too large to attach (${formatBytes(bytes)}, the limit is ${formatBytes(MAX_IMAGE_BYTES)}).`);

/** Checks an image that came as data and names it. Throws when a model cannot be shown it. */
export function inlineImage(image: InlineImage, shownAs: string): ImageAttachment {
  if (!SHOWABLE.has(image.mediaType)) throw new ImageError(`${shownAs} is not an image that can be shown (${image.mediaType || 'unknown type'}; png, jpg, gif and webp can).`);
  const bytes = Buffer.from(image.data, 'base64').length;
  if (bytes > MAX_IMAGE_BYTES) throw tooLarge(shownAs, bytes);
  return { path: shownAs, mediaType: image.mediaType, data: image.data, bytes };
}

/** The media type of an image file, judged by its name; undefined for anything else. */
export function imageType(path: string): string | undefined {
  return MEDIA_TYPES[extname(path).toLowerCase()];
}

export async function loadImage(file: string, shownAs = file): Promise<ImageAttachment> {
  const mediaType = imageType(file);
  if (!mediaType) throw new ImageError(`${shownAs} is not an image that can be shown (png, jpg, gif or webp).`);
  const buffer = await readFile(file);
  if (buffer.length > MAX_IMAGE_BYTES) throw tooLarge(shownAs, buffer.length);
  return { path: shownAs, mediaType, data: buffer.toString('base64'), bytes: buffer.length };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/**
 * Absolute paths of existing image files written into a message, e.g. by dropping
 * a file onto the terminal. Quoted paths may contain spaces.
 */
export function findImagePaths(text: string): string[] {
  const found: string[] = [];
  const pattern = /(?:^|\s)(?:"([^"\n]+)"|'([^'\n]+)'|(\S+))/g;
  for (const match of text.matchAll(pattern)) {
    const candidate = match[1] ?? match[2] ?? match[3]!;
    if (candidate.startsWith('@') || !imageType(candidate) || !isAbsolute(candidate) || found.includes(candidate)) continue;
    try {
      if (statSync(candidate).isFile()) found.push(candidate);
    } catch {
      // not a file: just text that looks like a path
    }
  }
  return found;
}

/** Runs a program and says whether it succeeded, with what it printed. */
export type ProgramRunner = (command: string, args: string[]) => Promise<{ ok: boolean; stdout: Buffer }>;

/** Runs a program of the operating system, with a time limit and room for one image on stdout. */
export const runProgram: ProgramRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { encoding: 'buffer', timeout: 15_000, maxBuffer: MAX_IMAGE_BYTES * 2, windowsHide: true }, (error, stdout) => resolve({ ok: !error, stdout }));
  });

/** How the clipboard is read: on which operating system, and with what runs its programs. */
export interface ClipboardAccess {
  platform?: NodeJS.Platform;
  run?: ProgramRunner;
}

/** The programs that print the clipboard's image to stdout on Linux: Wayland first, then X11. */
const LINUX_CLIPBOARD: Array<[command: string, args: string[]]> = [
  ['wl-paste', ['--type', 'image/png']],
  ['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']],
];

/** Has the operating system save the clipboard's image as a PNG file at `file`, if it holds one. */
async function saveClipboard(file: string, platform: NodeJS.Platform, run: ProgramRunner): Promise<void> {
  if (platform === 'win32') {
    const quoted = file.replace(/'/g, "''");
    const script =
      'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ' +
      '$image = [System.Windows.Forms.Clipboard]::GetImage(); ' +
      `if ($image) { $image.Save('${quoted}', [System.Drawing.Imaging.ImageFormat]::Png) }`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script]);
    return;
  }
  if (platform === 'darwin') {
    const script = [
      'try',
      '  set png to (the clipboard as «class PNGf»)',
      `  set handle to open for access POSIX file "${file.replace(/"/g, '\\"')}" with write permission`,
      '  write png to handle',
      '  close access handle',
      'end try',
    ];
    await run('osascript', script.flatMap((line) => ['-e', line]));
    return;
  }
  for (const [command, args] of LINUX_CLIPBOARD) {
    const result = await run(command, args);
    // A PNG file has an eight-byte signature; anything shorter is no image.
    if (result.ok && result.stdout.length > 8) {
      await writeFile(file, result.stdout);
      return;
    }
  }
}

/**
 * Saves the image in the clipboard as a PNG file and returns its path, or
 * undefined when the clipboard holds no image (or the needed program is missing).
 */
export async function clipboardImage(dir = join(tmpdir(), 'brain-clipboard'), { platform = process.platform, run = runProgram }: ClipboardAccess = {}): Promise<string | undefined> {
  mkdirSync(dir, { recursive: true });
  // A name of its own: a file left from an earlier paste must not pass for the image in the clipboard now.
  const file = join(dir, `clipboard-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
  await saveClipboard(file, platform, run);
  if (!existsSync(file)) return undefined;
  if (statSync(file).size === 0) {
    unlinkSync(file);
    return undefined;
  }
  return file;
}
