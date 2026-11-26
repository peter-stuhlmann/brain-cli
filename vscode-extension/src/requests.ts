import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import type { DiagnosticLike, UriLike } from './editor-api.js';

/** How requests from brain are read and answered, apart from what they ask for. */

const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** In the order of `vscode.DiagnosticSeverity`. */
const SEVERITIES = ['error', 'warning', 'info', 'hint'] as const;
export const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

/** The JSON object a request carries. */
export type RequestBody = Record<string, unknown>;

/** A request that is not served, with the HTTP status that says why. */
export class RequestProblem extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The token of an `Authorization: Bearer …` header; empty when there is none. */
export function bearerToken(header: string | undefined): string {
  const match = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '');
  return match?.[1] ?? '';
}

/** True when `given` is the token. Both are hashed first, so the comparison takes the same time whatever was sent. */
export function sameToken(given: string, token: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(token));
}

/**
 * Only requests addressed to this machine by its own name are served. A web page that
 * points a domain of its own at 127.0.0.1 (DNS rebinding) sends that domain here.
 */
export function hostAllowed(header: string | undefined, port: number): boolean {
  const host = (header ?? '').toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** The body of a request as text. One that is too large is read to its end and then refused, so that the client gets the answer. */
export function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on('end', () => {
      if (size > MAX_BODY_BYTES) reject(new RequestProblem(413, 'The request is larger than 5 MB.'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', reject);
  });
}

/** The JSON object a request carries; none at all counts as an empty one. */
export function parseJson(text: string): RequestBody {
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RequestProblem(400, `The request is not valid JSON: ${reason(error)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestProblem(400, 'The request must be a JSON object.');
  return value as RequestBody;
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const text = JSON.stringify(value);
  response.writeHead(status, { ...JSON_HEADERS, 'Content-Length': Buffer.byteLength(text) });
  response.end(text);
}

/** A path named in a request. Relative ones are refused: the editor and brain may be in different folders. */
export function absoluteFile(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new RequestProblem(400, '"file" must be an absolute path.');
  return value;
}

/** The name brain gave a diff, or a new one. It becomes part of an address, so only plain characters are allowed. */
export function diffIdFrom(value: unknown): string {
  if (value === undefined) return randomUUID();
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new RequestProblem(400, '"id" may only contain letters, digits, "-" and "_".');
  return value;
}

/** Which diff a made-up document belongs to. */
export function diffIdOf(uri: UriLike): string {
  return new URLSearchParams(uri.query).get('id') ?? '';
}

/** A problem as brain is told it, with line and column counted from 1. */
export interface Diagnostic {
  file: string;
  line: number;
  column: number;
  severity: (typeof SEVERITIES)[number];
  message: string;
  source?: string;
  code?: string;
}

export function toDiagnostic(uri: UriLike, item: DiagnosticLike): Diagnostic {
  const code = item.code !== null && typeof item.code === 'object' ? item.code.value : item.code;
  const diagnostic: Diagnostic = {
    file: uri.fsPath,
    line: item.range.start.line + 1,
    column: item.range.start.character + 1,
    severity: SEVERITIES[item.severity] ?? 'error',
    message: String(item.message),
  };
  if (item.source) diagnostic.source = String(item.source);
  if (code !== undefined && code !== null && code !== '') diagnostic.code = String(code);
  return diagnostic;
}
