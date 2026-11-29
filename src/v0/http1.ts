/**
 * Pulsely v0: HTTP/1.1 framing and serialization, by hand (Ch 2).
 *
 * The socket gives us a river of bytes. HTTP/1.1 is only an *agreement* about
 * how to carve that river into messages:
 *
 *   request-line CRLF  (headers CRLF)*  CRLF  body[Content-Length bytes]
 *
 * Invariants enforced here (Ch 2 §3, §8):
 *  - The head ends at the first CRLFCRLF; nothing is parsed before it arrives.
 *  - The body length is NEVER guessed. v0 supports exactly ONE framing rule:
 *    Content-Length. Ambiguous or unsupported framing is REJECTED, not
 *    best-effort parsed (this is the request-smuggling defense).
 *  - We consume exactly `totalBytes` per message so the next pipelined request
 *    on a kept-alive connection starts at the right offset.
 *  - Limits are checked BEFORE buffering: an oversized head → 431, a declared
 *    body over the cap → 413, without waiting for the body bytes.
 */

import { PROBLEM_CONTENT_TYPE, problemDocument, type ProblemType } from '../lib/problem.js';
export const CRLF = '\r\n';
const CRLFCRLF = Buffer.from('\r\n\r\n');

/** A protocol-level failure. The connection is answered with `status` and then closed. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type HttpVersion = 'HTTP/1.0' | 'HTTP/1.1';

export interface ParsedRequest {
  method: string;
  /** The raw request-target, e.g. `/patients/p-1001?x=1`. */
  target: string;
  /** The target without its query string. */
  path: string;
  /** The query string without the leading `?` ('' if none). */
  query: string;
  version: HttpVersion;
  /** Header names are lower-cased (they are case-insensitive on the wire). */
  headers: Record<string, string>;
  body: Buffer;
  /** Whether the connection should stay open after this exchange. */
  keepAlive: boolean;
}

export interface ParsedFrame {
  request: ParsedRequest;
  /** Exactly how many bytes of the buffer this request occupied. */
  totalBytes: number;
}

export interface ParserLimits {
  /** Max bytes for request-line + headers (Node's default is 16 KiB). */
  maxHeaderBytes: number;
  /** Max declared Content-Length we are willing to buffer. */
  maxBodyBytes: number;
}

export const DEFAULT_LIMITS: ParserLimits = {
  maxHeaderBytes: 16 * 1024,
  maxBodyBytes: 1024 * 1024,
};

// RFC 9110 "token" characters: what a method or a header name may contain.
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// origin-form request-target: starts with '/', visible ASCII only (no spaces, no controls).
const ORIGIN_FORM = /^\/[\x21-\x7e]*$/;
const VERSION = /^HTTP\/(\d)\.(\d)$/;

/** True once the buffer contains the whole head (request-line + headers + blank line). */
export function isHeadComplete(buf: Buffer): boolean {
  return buf.indexOf(CRLFCRLF) !== -1;
}

/**
 * Try to frame ONE request from the front of `buf`.
 *
 * Returns `null` if the message is not complete yet (wait for more bytes),
 * a frame if it is, and THROWS `HttpError` if the bytes can never form a valid
 * request (the caller must answer and close: after a framing error we no longer
 * know where the next request would begin).
 */
export function tryParseRequest(buf: Buffer, limits: ParserLimits = DEFAULT_LIMITS): ParsedFrame | null {
  const headEnd = buf.indexOf(CRLFCRLF);

  if (headEnd === -1) {
    // Head incomplete. If it is already larger than allowed, it can only get worse.
    if (buf.length > limits.maxHeaderBytes) {
      throw new HttpError(431, 'request header block too large');
    }
    return null; // wait for more bytes
  }
  if (headEnd > limits.maxHeaderBytes) {
    throw new HttpError(431, 'request header block too large');
  }

  // latin1 maps each byte to one char, so no byte is silently altered or dropped.
  const headText = buf.subarray(0, headEnd).toString('latin1');
  const lines = headText.split(CRLF);
  const { method, target, version } = parseRequestLine(lines[0] ?? '');
  const headers = parseHeaderLines(lines.slice(1));

  if (version === 'HTTP/1.1' && headers['host'] === undefined) {
    // RFC 9112 §3.2: a server MUST respond 400 to an HTTP/1.1 request without Host.
    throw new HttpError(400, 'missing Host header');
  }

  const contentLength = resolveBodyLength(headers, limits);

  const bodyStart = headEnd + CRLFCRLF.length;
  // THE line that makes keep-alive work: never respond before the whole body has
  // arrived, and never read past it (the next byte belongs to the next request).
  if (buf.length - bodyStart < contentLength) return null;

  const body = buf.subarray(bodyStart, bodyStart + contentLength);
  const totalBytes = bodyStart + contentLength;

  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? '' : target.slice(q + 1);

  return {
    request: {
      method,
      target,
      path,
      query,
      version,
      headers,
      // Copy so the connection's buffer can be released/reused independently.
      body: Buffer.from(body),
      keepAlive: wantsKeepAlive(version, headers['connection']),
    },
    totalBytes,
  };
}

function parseRequestLine(line: string): { method: string; target: string; version: HttpVersion } {
  // method SP request-target SP HTTP-version: exactly three parts, single spaces.
  const parts = line.split(' ');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new HttpError(400, 'malformed request line');
  }
  const [method = '', target = '', versionText = ''] = parts; // exactly 3 non-empty parts (checked above): no assertion needed
  if (!TOKEN.test(method)) throw new HttpError(400, 'invalid method');
  if (!ORIGIN_FORM.test(target)) throw new HttpError(400, 'invalid request target');

  const v = VERSION.exec(versionText);
  if (!v) throw new HttpError(400, 'malformed HTTP version');
  if (versionText !== 'HTTP/1.1' && versionText !== 'HTTP/1.0') {
    throw new HttpError(505, `unsupported HTTP version ${versionText}`);
  }
  return { method, target, version: versionText };
}

function parseHeaderLines(lines: string[]): Record<string, string> {
  const headers: Record<string, string> = Object.create(null);
  for (const line of lines) {
    // Obsolete line folding (a continuation line starting with SP/HTAB) is a
    // classic parser-disagreement vector: reject instead of guessing.
    if (line.startsWith(' ') || line.startsWith('\t')) {
      throw new HttpError(400, 'obsolete header line folding');
    }
    // A bare CR or LF inside a line means a peer that treats bare LF as a line
    // terminator would see DIFFERENT headers than we do. Refuse.
    if (/[\r\n\0]/.test(line)) throw new HttpError(400, 'invalid character in header');

    const colon = line.indexOf(':');
    if (colon <= 0) throw new HttpError(400, 'malformed header line');
    const rawName = line.slice(0, colon);
    // RFC 9112 §5.1: no whitespace between field name and colon. MUST reject.
    if (!TOKEN.test(rawName)) throw new HttpError(400, `invalid header name "${rawName}"`);

    const name = rawName.toLowerCase(); // header names are case-insensitive
    const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, ''); // trim OWS

    const existing = headers[name];
    if (existing === undefined) {
      headers[name] = value;
    } else if (name === 'content-length') {
      // Duplicate lengths: identical values are harmless; conflicting ones are
      // exactly the ambiguity request smuggling exploits.
      if (existing !== value) throw new HttpError(400, 'conflicting Content-Length headers');
    } else if (name === 'host') {
      throw new HttpError(400, 'multiple Host headers');
    } else {
      headers[name] = `${existing}, ${value}`; // RFC 9110 §5.3 field-line combination
    }
  }
  return headers;
}

function resolveBodyLength(headers: Record<string, string>, limits: ParserLimits): number {
  const te = headers['transfer-encoding'];
  const cl = headers['content-length'];

  if (te !== undefined && cl !== undefined) {
    // Two framing rules that may disagree: a front proxy could trust one and
    // us the other → smuggling. One framing rule, no guessing.
    throw new HttpError(400, 'ambiguous framing: both Transfer-Encoding and Content-Length');
  }
  if (te !== undefined) {
    // v0 implements exactly one framing rule (Content-Length). We cannot find
    // the end of a chunked body, so we must refuse it, and close.
    throw new HttpError(501, 'Transfer-Encoding is not supported by Pulsely v0');
  }
  if (cl === undefined) return 0;
  if (!/^\d+$/.test(cl)) throw new HttpError(400, 'invalid Content-Length');

  const length = Number(cl);
  // Reject BEFORE buffering: a hostile `Content-Length: 5000000000` must not be
  // allowed to drive memory up until the OOM killer arrives (Ch 2 §8).
  if (length > limits.maxBodyBytes) {
    throw new HttpError(413, `body of ${length} bytes exceeds the ${limits.maxBodyBytes}-byte limit`);
  }
  return length;
}

function wantsKeepAlive(version: HttpVersion, connection: string | undefined): boolean {
  const tokens = (connection ?? '')
    .toLowerCase()
    .split(',')
    .map((t) => t.trim());
  // HTTP/1.1 is persistent by default; HTTP/1.0 is close-by-default.
  if (version === 'HTTP/1.1') return !tokens.includes('close');
  return tokens.includes('keep-alive');
}

// ───────────────────────────── responses ─────────────────────────────

export interface HttpResponse {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

const REASONS: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  400: 'Bad Request',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  413: 'Content Too Large',
  431: 'Request Header Fields Too Large',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  503: 'Service Unavailable',
  505: 'HTTP Version Not Supported',
};

const SERIALIZER_OWNED = new Set(['content-length', 'connection', 'date', 'transfer-encoding']);

export function reasonPhrase(status: number): string {
  return REASONS[status] ?? 'Unknown';
}

/**
 * An RFC 9457 problem response (Ch 10): the ONLY way a v0 handler reports an error.
 * Built from the shared registry in src/lib/problem.ts, so v0 and v1 speak one error shape.
 */
export function problemResponse(
  type: ProblemType,
  detail: string,
  opts: { instance?: string | undefined; extensions?: Record<string, unknown>; headers?: Record<string, string> } = {},
): HttpResponse {
  const doc = problemDocument(type, detail, opts.instance, opts.extensions);
  return {
    status: doc.status,
    // no-store by default: an error answers ONE caller's request and must not be replayed from a shared cache
    headers: { 'Content-Type': PROBLEM_CONTENT_TYPE, 'Cache-Control': 'no-store', ...opts.headers },
    body: Buffer.from(JSON.stringify(doc), 'utf8'),
  };
}

/** Build a JSON response. The body is encoded to a Buffer HERE, so its length is a byte count. */
export function json(status: number, payload: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: Buffer.from(JSON.stringify(payload), 'utf8'),
  };
}

/**
 * Serialize a response to the exact bytes that go on the wire.
 *
 * Content-Length is derived from the ENCODED Buffer: `Buffer.byteLength`, never
 * `string.length`. 'José Muñoz' is 10 UTF-16 code units but 12 UTF-8 bytes.
 */
export function serializeResponse(res: HttpResponse, opts: { keepAlive: boolean; now?: Date }): Buffer {
  const body = res.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body, 'utf8');

  const headerLines: string[] = [
    `HTTP/1.1 ${res.status} ${reasonPhrase(res.status)}`,
    `Date: ${(opts.now ?? new Date()).toUTCString()}`,
  ];
  for (const [name, value] of Object.entries(res.headers ?? {})) {
    // Response-splitting defense: a CR/LF in a header would let a value smuggle
    // its own headers (or a whole second response) onto the wire.
    if (!TOKEN.test(name) || /[\r\n\0]/.test(value)) {
      throw new Error(`refusing to serialize unsafe header ${JSON.stringify(name)}`);
    }
    // Framing headers are owned by the serializer, never by a handler: a
    // handler-supplied Content-Length that disagrees with the body would desync
    // every later response on the connection.
    if (SERIALIZER_OWNED.has(name.toLowerCase())) {
      throw new Error(`header ${name} is set by the serializer, not by handlers`);
    }
    headerLines.push(`${name}: ${value}`);
  }
  headerLines.push(`Content-Length: ${body.length}`); // BYTES on the wire
  headerLines.push(`Connection: ${opts.keepAlive ? 'keep-alive' : 'close'}`);

  // Each line ends in CRLF, and one extra CRLF (the blank line) ends the head.
  const head = Buffer.from(headerLines.join(CRLF) + CRLF + CRLF, 'latin1');
  return Buffer.concat([head, body]);
}
