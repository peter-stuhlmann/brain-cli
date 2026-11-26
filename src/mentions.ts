import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { errorText } from './agent/errors.js';
import { realPath } from './approval.js';
import { findImagePaths, formatBytes, imageType, inlineImage, loadImage, MAX_IMAGES_PER_MESSAGE, type ImageAttachment, type InlineImage } from './images.js';
import { looksBinary } from './tools/files.js';

/**
 * "@path" in a message names a file or folder. Its content is attached to the
 * message, so the model does not have to ask for it first. Images are attached
 * as images, also when their full path is simply written (or dropped) into the message.
 * "@server:uri" names a resource of an MCP server, which is attached the same way.
 */

const MAX_FILES = 8;
const MAX_BYTES = 60_000;
const MAX_ENTRIES = 200;

export interface Attachment {
  /** Path relative to the working directory, with forward slashes; for a resource "server:uri". */
  path: string;
  kind: 'file' | 'folder' | 'image' | 'resource';
  /** Lines of a file or resource, entries of a folder, bytes of an image. */
  count: number;
}

export interface Mentioned {
  /** The message with the content of the mentioned files and folders appended. */
  text: string;
  attached: Attachment[];
  images: ImageAttachment[];
  /** What could not be attached, for the user. */
  problems: string[];
}

/**
 * An image that goes with a message without being named by a path in it: one pasted from
 * the clipboard (a file), or one that an MCP prompt brought along (the data itself).
 */
export type PastedImage = {
  /** How it is called in the message and in the transcript, e.g. "[Image #1]". */
  label: string;
} & ({ file: string } | { image: InlineImage });

/** Where the resources of MCP servers come from. */
export interface ResourceSource {
  /** True when a connected server of that name offers resources. */
  hasResources(server: string): boolean;
  /** The text of a resource, and the images in it. */
  readResource(server: string, uri: string): Promise<{ text: string; images: Array<{ image: InlineImage; name: string }> }>;
}

/** The paths mentioned with "@" in `text`. An "@" inside a word (an e-mail address) does not count. */
export function findMentions(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:^|[\s(])@("[^"\n]+"|[^\s@]+)/g)) {
    const raw = match[1]!;
    const path = raw.startsWith('"') ? raw.slice(1, -1) : raw.replace(/[.,;:!?)\]]+$/, '');
    if (path && !found.includes(path)) found.push(path);
  }
  return found;
}

/** How an attachment is described under the message, e.g. "src/a.ts (12 lines)". */
export function describeAttachment(item: Attachment): string {
  if (item.kind === 'image') return `${item.path} (image, ${formatBytes(item.count)})`;
  if (item.kind === 'resource') return `${item.path} (resource, ${item.count} ${item.count === 1 ? 'line' : 'lines'})`;
  const unit = item.kind === 'file' ? ['line', 'lines'] : ['entry', 'entries'];
  return `${item.path} (${item.count} ${item.count === 1 ? unit[0] : unit[1]})`;
}

/**
 * Collects what a message mentions. Text files are recorded in `seen` (path →
 * modification time), which lets the model change them without reading them again.
 * Mentions that do not name anything are left alone. `pasted` are image files
 * to attach in any case (from the clipboard). With `onlyProject` (the user did not type the
 * text) files outside the project are not attached: reading them asks first.
 */
export async function attachMentions(
  text: string,
  cwd: string,
  seen: Map<string, number>,
  pasted: PastedImage[] = [],
  resources?: ResourceSource,
  onlyProject = false,
): Promise<Mentioned> {
  /** Inside the project, with links followed. */
  const inProject = (file: string) => {
    const inside = relative(realPath(cwd), realPath(file));
    return !inside.startsWith('..') && !isAbsolute(inside);
  };
  const attached: Attachment[] = [];
  const images: ImageAttachment[] = [];
  const problems: string[] = [];
  const blocks: string[] = [];
  const shown = (file: string) => relative(cwd, file).replace(/\\/g, '/') || '.';

  /** `source` is the path of an image file, or the image itself. */
  const addImage = async (source: string | InlineImage, label: string) => {
    if (images.some((image) => image.path === label)) return;
    if (images.length >= MAX_IMAGES_PER_MESSAGE) {
      problems.push(`${label} was not attached: at most ${MAX_IMAGES_PER_MESSAGE} images per message.`);
      return;
    }
    try {
      const image = typeof source === 'string' ? await loadImage(source, label) : inlineImage(source, label);
      images.push(image);
      attached.push({ path: label, kind: 'image', count: image.bytes });
    } catch (err) {
      problems.push(errorText(err));
    }
  };

  for (const mention of findMentions(text)) {
    // "@server:uri" is a resource of an MCP server, if a server of that name has any.
    const resource = /^([A-Za-z0-9_-]+):(.+)$/.exec(mention);
    if (resource && resources?.hasResources(resource[1]!)) {
      try {
        const content = await resources.readResource(resource[1]!, resource[2]!);
        blocks.push(`<resource server="${resource[1]}" uri="${resource[2]}">\n${content.text}\n</resource>`);
        attached.push({ path: mention, kind: 'resource', count: content.text ? content.text.split('\n').length : 0 });
        for (const { image, name } of content.images) await addImage(image, name);
      } catch (err) {
        problems.push(`${mention} could not be read: ${errorText(err)}`);
      }
      continue;
    }

    // "@src/app.ts#L10-20" names lines of a file, as the editor extension writes it.
    const range = /^(.+?)#L(\d+)(?:-L?(\d+))?$/.exec(mention);
    const file = resolve(cwd, range ? range[1]! : mention);
    const path = shown(file);
    if (onlyProject && !inProject(file)) {
      if (existsSync(file)) problems.push(`@${mention} was not attached: it is outside the project, and the message does not come from you.`);
      continue;
    }
    try {
      if (range) {
        const from = Number(range[2]);
        const to = Math.max(from, Number(range[3] ?? range[2]));
        const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
        const part = lines.slice(from - 1, to);
        blocks.push(`<file path="${path}" lines="${from}-${to}">\n${part.map((line, i) => `${from + i}\t${line}`).join('\n')}\n</file>`);
        attached.push({ path: `${path}#L${from}${to > from ? `-${to}` : ''}`, kind: 'file', count: part.length });
        continue;
      }
      const info = await stat(file);
      if (info.isFile() && imageType(file)) {
        await addImage(file, path);
        continue;
      }
      if (attached.filter((item) => item.kind === 'file' || item.kind === 'folder').length >= MAX_FILES) continue;
      if (info.isDirectory()) {
        const entries = (await readdir(file, { withFileTypes: true }))
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .sort();
        const listed = entries.slice(0, MAX_ENTRIES);
        const more = entries.length > listed.length ? `\n… (${entries.length - listed.length} more)` : '';
        blocks.push(`<folder path="${path}">\n${listed.join('\n')}${more}\n</folder>`);
        attached.push({ path, kind: 'folder', count: entries.length });
        continue;
      }
      if (!info.isFile()) continue;
      if (info.size > MAX_BYTES) {
        blocks.push(`<file path="${path}">\n(${info.size} bytes: too large to attach, read the parts you need with read_file)\n</file>`);
        continue;
      }
      const buffer = await readFile(file);
      if (looksBinary(buffer)) continue;
      const lines = buffer.toString('utf8').split(/\r?\n/);
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      blocks.push(`<file path="${path}">\n${lines.map((line, i) => `${i + 1}\t${line}`).join('\n')}\n</file>`);
      seen.set(file, info.mtimeMs);
      attached.push({ path, kind: 'file', count: lines.length });
    } catch {
      // not a path: the "@" meant something else
    }
  }

  // An image whose full path stands in the message, e.g. after dropping the file onto the terminal.
  for (const file of findImagePaths(text)) if (!onlyProject || inProject(file)) await addImage(file, file);
  for (const image of pasted) await addImage('file' in image ? image.file : image.image, image.label);

  const withBlocks = blocks.length ? `${text}\n\nContent of what the message mentions with "@":\n${blocks.join('\n')}` : text;
  return { text: withBlocks, attached, images, problems };
}
