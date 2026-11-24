import { isRecord } from './lsp-convert.js';

/**
 * How messages travel between brain and a language server: each one is a header with the
 * length of its text in bytes, an empty line, and the text, which is JSON-RPC.
 */

/** A message of JSON-RPC: a request (id and method), a notification (method alone), or an answer (id and result or error). */
export type WireMessage = Record<string, unknown>;

/** Output without a message header is not the protocol; more than this of it is thrown away. */
export const MAX_HEADER_BYTES = 65_536;

/** One message as it goes over the wire. */
export function encodeMessage(message: WireMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

/** Cuts what a server writes into messages. A chunk may hold several messages, or only a part of one. */
export class MessageReader {
  private input: Buffer = Buffer.alloc(0);

  /** Takes in a chunk and returns the messages that are complete now. What is not a JSON object is skipped. */
  push(chunk: Buffer): WireMessage[] {
    this.input = this.input.length ? Buffer.concat([this.input, chunk]) : chunk;
    const messages: WireMessage[] = [];
    for (;;) {
      const headerEnd = this.input.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (this.input.length > MAX_HEADER_BYTES) this.input = Buffer.alloc(0);
        return messages;
      }
      const length = /content-length:\s*(\d+)/i.exec(this.input.toString('latin1', 0, headerEnd));
      const start = headerEnd + 4;
      if (!length) {
        this.input = this.input.subarray(start);
        continue;
      }
      // The length counts bytes, and a character may be several of them: cut the bytes, then read them as text.
      const end = start + Number(length[1]);
      if (this.input.length < end) return messages;
      const body = this.input.toString('utf8', start, end);
      this.input = this.input.subarray(end);
      const message = parse(body);
      if (isRecord(message)) messages.push(message);
    }
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
