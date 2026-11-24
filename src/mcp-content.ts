import { formatBytes, inlineImage, MAX_IMAGES_PER_MESSAGE, type ImageSink, type InlineImage } from './images.js';

/**
 * What MCP servers return: the content of a tool result, the contents of a resource, or the
 * content of a prompt message. Text stays text and images stay images; everything else is
 * named, not included.
 */

/** Thrown when a tool of an MCP server reports that its call failed; the message is the server's. */
export class McpToolError extends Error {}

/** One piece of what a server returned: text, or an image that a model may be shown. */
export type ContentPiece = { text: string } | { image: InlineImage; name: string; fallback: string };

/** Decides what stands in the text in place of an image; undefined leaves a note that it is not shown. */
export type ImageHandler = (image: InlineImage, name: string) => string | undefined;

/** An image a server returned, with the name it is known by. */
export interface ReturnedImage {
  image: InlineImage;
  name: string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A string field of what a server sent, or "" when it is missing or not a string. */
const stringField = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Takes apart a list of content items. What is not an object at all is left out. */
export function contentPieces(items: readonly unknown[]): ContentPiece[] {
  return items.flatMap((item) => (isRecord(item) ? piecesOf(item) : []));
}

function piecesOf(item: Record<string, unknown>): ContentPiece[] {
  const mediaType = stringField(item.mimeType);
  const described = mediaType ? ` ${mediaType}` : '';
  if (item.type === 'text' && typeof item.text === 'string') return [{ text: item.text }];
  if (item.type === 'image' && typeof item.data === 'string') {
    return [{ image: { mediaType, data: item.data }, name: 'image', fallback: `[image${described}, not shown]` }];
  }
  if (item.type === 'resource' && isRecord(item.resource)) return piecesOf(item.resource);
  if (item.type === 'resource_link') return [{ text: `[link ${stringField(item.uri)}]` }];
  if (typeof item.type === 'string') return [{ text: `[${item.type}${described}, not shown]` }];
  // Without a type it is the content of a resource: text, or binary data.
  if (typeof item.text === 'string') return [{ text: item.text }];
  const uri = stringField(item.uri);
  const blob = typeof item.blob === 'string' ? item.blob : undefined;
  const size = blob === undefined ? '' : `, ${formatBytes(Buffer.from(blob, 'base64').length)}`;
  const fallback = `[${mediaType || 'binary data'}${size}, not shown: ${uri}]`;
  if (blob !== undefined && mediaType.startsWith('image/')) return [{ image: { mediaType, data: blob }, name: uri || 'image', fallback }];
  return [{ text: fallback }];
}

/** Puts pieces together as text. An image goes to `onImage`; what that returns stands in its place. */
export function joinPieces(pieces: ContentPiece[], onImage?: ImageHandler): string {
  return pieces
    .map((piece) => ('text' in piece ? piece.text : (onImage?.(piece.image, piece.name) ?? piece.fallback)))
    .join('\n')
    .trim();
}

/**
 * Collects the images a model can be shown into `into`, leaving a note in the text where each one
 * stood. `rename` gives an image its name from the one it came with and its number.
 */
export function collectImages(into: ReturnedImage[], rename: (name: string, count: number) => string = (name) => name): ImageHandler {
  return (image, found) => {
    const name = rename(found, into.length + 1);
    try {
      inlineImage(image, name);
    } catch {
      return undefined; // a kind of image no model is shown, or one that is too large
    }
    into.push({ image, name });
    return `[image ${name}: attached to the message]`;
  };
}

/** Shows the images of a tool result to the model that made the call, as far as it can be shown images. */
export function showImages(sink: ImageSink | undefined, origin: string): ImageHandler | undefined {
  if (!sink) return undefined;
  let shown = 0;
  return (image, name) => {
    if (shown >= MAX_IMAGES_PER_MESSAGE) return undefined;
    try {
      const note = sink(inlineImage(image, name === 'image' ? `${origin} #${shown + 1}` : name), 'returned');
      shown++;
      return note;
    } catch {
      return undefined;
    }
  };
}

/** The text of a tool result. Images go to `onImage`; without it they, like all binary content, are named, not included. */
export function resultText(result: unknown, onImage?: ImageHandler): string {
  const data = isRecord(result) ? result : {};
  const pieces = contentPieces(Array.isArray(data.content) ? data.content : []);
  if (pieces.length) return joinPieces(pieces, onImage);
  if (data.structuredContent !== undefined) return JSON.stringify(data.structuredContent, null, 2).trim();
  if (data.toolResult !== undefined) return (typeof data.toolResult === 'string' ? data.toolResult : JSON.stringify(data.toolResult, null, 2)).trim();
  return '';
}

/** The text of a tool result, or a `McpToolError` when the server says the call failed. */
export function toolResultText(result: unknown, onImage?: ImageHandler): string {
  if (isRecord(result) && result.isError === true) throw new McpToolError(resultText(result) || 'The tool reported an error without a message.');
  return resultText(result, onImage);
}
