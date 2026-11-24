import { describe, expect, it } from 'vitest';
import type { ImageAttachment } from '../src/images.js';
import { collectImages, contentPieces, joinPieces, McpToolError, resultText, showImages, toolResultText, type ReturnedImage } from '../src/mcp-content.js';

const PNG = { mediaType: 'image/png', data: 'AAAA' };

describe('what MCP servers return', () => {
  it('names every kind of content it does not include', () => {
    const content = [
      null,
      'a string',
      { type: 'text', text: 'text' },
      { type: 'image', data: 'AAAA' },
      { type: 'resource', resource: 'not an object' },
      { type: 'resource_link', uri: 'file:///a' },
      { type: 'resource_link' },
      { type: 'audio', mimeType: 'audio/wav' },
      { type: 'video' },
      { uri: 'note://1', text: 'resource text' },
      { uri: 'blob://1', mimeType: 'application/pdf', blob: 'AAAA' },
      { blob: 'AAAA', mimeType: 'image/png' },
      {},
    ];
    expect(resultText({ content }).split('\n')).toEqual([
      'text',
      '[image, not shown]',
      '[resource, not shown]',
      '[link file:///a]',
      '[link ]',
      '[audio audio/wav, not shown]',
      '[video, not shown]',
      'resource text',
      '[application/pdf, 3 B, not shown: blob://1]',
      '[image/png, 3 B, not shown: ]',
      '[binary data, not shown: ]',
    ]);
  });

  it('falls back to structured content and older results', () => {
    expect(resultText({ content: 'not a list', structuredContent: { a: 1 } })).toBe('{\n  "a": 1\n}');
    expect(resultText({ toolResult: { b: [1] } })).toBe('{\n  "b": [\n    1\n  ]\n}');
    expect(resultText({ toolResult: '  legacy  ' })).toBe('legacy');
    expect(resultText('not a result')).toBe('');
  });

  it('reports a failed call with the text of the server', () => {
    expect(() => toolResultText({ isError: true, content: [{ type: 'text', text: 'nope' }] })).toThrow(new McpToolError('nope'));
    expect(() => toolResultText({ isError: true })).toThrow('The tool reported an error without a message.');
    expect(toolResultText({ isError: false, content: [{ type: 'text', text: 'fine' }] })).toBe('fine');
    expect(toolResultText(null)).toBe('');
  });

  it('collects the images a model can be shown, under their own or a given name', () => {
    const images: ReturnedImage[] = [];
    const pieces = contentPieces([
      { type: 'image', ...{ mimeType: 'image/png', data: 'AAAA' } },
      { uri: 'pic://2', mimeType: 'image/png', blob: 'AAAA' },
      { type: 'image', mimeType: 'image/tiff', data: 'AAAA' },
    ]);
    expect(joinPieces(pieces, collectImages(images))).toBe('[image image: attached to the message]\n[image pic://2: attached to the message]\n[image image/tiff, not shown]');
    expect(images.map((image) => image.name)).toEqual(['image', 'pic://2']);
    const renamed: ReturnedImage[] = [];
    expect(joinPieces(pieces.slice(0, 2), collectImages(renamed, (name, count) => `${name}#${count}`))).toBe('[image image#1: attached to the message]\n[image pic://2#2: attached to the message]');
  });

  it('hands images to the model that called, as long as it can take them', () => {
    expect(showImages(undefined, 'x')).toBeUndefined();
    const seen: string[] = [];
    const sink = (image: ImageAttachment) => (seen.push(image.path), 'shown');
    const show = showImages(sink, 'srv/tool')!;
    expect(show(PNG, 'image')).toBe('shown');
    expect(show(PNG, 'named')).toBe('shown');
    expect(show({ mediaType: 'image/bmp', data: 'AAAA' }, 'image')).toBeUndefined();
    expect(seen).toEqual(['srv/tool #1', 'named']);
  });
});
