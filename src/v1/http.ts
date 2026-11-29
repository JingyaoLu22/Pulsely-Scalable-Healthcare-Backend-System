/**
 * HTTP mechanics for v1's contract routes (Ch 10): the byte slots a framework
 * would fill for us (status line, headers, body), written by hand because Express
 * is Ch 13. Errors are never written here ad hoc: handlers THROW ProblemError and
 * the chokepoint in app.ts calls writeProblem().
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PROBLEM_CONTENT_TYPE, problemDocument, ProblemError } from '../lib/problem.js';

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  // Explicit, so a HEAD (same handler, body suppressed by node:http) still reports the
  // size a GET would send: the book's "existence/size probe". node omits it otherwise,
  // which RFC 9110 §9.3.2 allows, but then HEAD can't answer "how big?".
  res.setHeader('Content-Length', bytes.byteLength);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(bytes);
}

/** 204 / 304: status and headers, no body. */
export function sendEmpty(res: ServerResponse, status: 204 | 304, headers: Record<string, string> = {}): void {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end();
}

/**
 * Headers that describe the REQUEST or the transport's POLICY, so they survive into
 * a problem. Ch 13: the Express pipeline sets security headers (helmet) and CORS
 * before any route runs. An error response needs them more than a success does: a
 * 401 without `nosniff`/CSP is still a document a browser renders, and a 4xx without
 * `Access-Control-Allow-Origin` is unreadable to the SPA that has to show it.
 */
const KEEP_ON_PROBLEM = new RegExp(
  '^(' +
    ['x-request-id', 'ratelimit-(limit|remaining|reset)', 'deprecation', 'sunset', 'link'].join('|') +
    '|' +
    // helmet (Ch 13)
    ['content-security-policy', 'cross-origin-(opener|resource|embedder)-policy', 'origin-agent-cluster', 'referrer-policy', 'strict-transport-security'].join('|') +
    '|' +
    ['x-content-type-options', 'x-dns-prefetch-control', 'x-download-options', 'x-frame-options', 'x-permitted-cross-domain-policies', 'x-xss-protection'].join('|') +
    '|' +
    // cors (Ch 13); Vary: Origin keeps shared caches from replaying one origin's answer to another
    'access-control-[a-z-]+|vary' +
    // ADR-008: the lifecycle's `Connection: close` during a drain is transport policy too
    '|connection' +
    ')$',
);

/**
 * THE chokepoint's writer: one shape, `instance` = the correlation id.
 * Problems are `no-store` unless the error says otherwise: an error is a fact
 * about ONE caller's request (a 404 for an encounter you may not see is not a
 * 404 for the clinician who can), so no shared cache may replay it to someone else.
 */
export function writeProblem(res: ServerResponse, err: ProblemError, instance: string | undefined): void {
  const doc = problemDocument(err.type, err.message, instance, err.extensions);
  // Whatever a handler staged before it threw (an ETag, a Location) described a
  // success that did not happen. What survives is what describes the REQUEST, not
  // the outcome: the correlation id, the caller's rate-limit budget (Ch 11: on
  // every response, errors included) and the deprecation notice of the path used.
  for (const name of res.getHeaderNames()) if (!KEEP_ON_PROBLEM.test(name)) res.removeHeader(name);
  res.statusCode = doc.status;
  res.setHeader('Content-Type', PROBLEM_CONTENT_TYPE);
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
  res.end(JSON.stringify(doc));
}

// ── content negotiation (RFC 9110 §12.5.1) ──────────────────────────────────
/**
 * Does the Accept header admit our JSON? Absent Accept means "anything". We
 * produce application/json and application/problem+json, so any of those,
 * `application/*` or `*\/*` with q > 0 is fine. The server never guesses: if
 * the client excludes JSON, the answer is 406.
 */
export function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined || accept.trim() === '') return true;
  return accept.split(',').some((range) => {
    const [mediaRaw = '', ...params] = range.split(';');
    const media = mediaRaw.trim().toLowerCase();
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    if (q !== undefined && Number(q.slice(2)) <= 0) return false;
    return media === '*/*' || media === 'application/*' || media === 'application/json' || media === PROBLEM_CONTENT_TYPE;
  });
}

export function requireJsonAcceptable(req: IncomingMessage): void {
  if (!acceptsJson(req.headers.accept)) throw new ProblemError('not-acceptable', 'this resource is only available as application/json');
}

// ── validators and conditional requests (RFC 9110 §8.8, §13) ───────────────
/** Strong ETag from the resource version: the cheapest correct validator (no hashing). */
export const etagFor = (version: number): string => `"v${version}"`;

const tagsOf = (header: string) => header.split(',').map((t) => t.trim()).filter(Boolean);

/** If-None-Match uses WEAK comparison: W/"v3" matches "v3". `*` matches any current representation. */
export function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return tagsOf(header).some((t) => t === '*' || t.replace(/^W\//, '') === etag);
}

/** If-Match uses STRONG comparison: a weak tag never matches. `*` matches if the resource exists. */
export function ifMatchHolds(header: string, etag: string): boolean {
  return tagsOf(header).some((t) => t === '*' || (!t.startsWith('W/') && t === etag));
}

// ── bounded body reading ─────────────────────────────────────────────────────
/**
 * Bytes a framework's body-parsing link already read (Ch 13). A request body is a
 * ONE-SHOT stream: once a parser has drained it, reading `req` again waits for
 * data that will never come (the "request that vanished", from our own code). So
 * the parser hands its bytes over here, and readBody uses them instead.
 */
const preRead = new WeakMap<IncomingMessage, Buffer>();
export function presetBody(req: IncomingMessage, body: Buffer): void {
  preRead.set(req, body);
}

/**
 * Read at most `cap` bytes. Over the cap: reject with a 413 ProblemError (the
 * chokepoint answers) and keep DISCARDING the rest, up to 4× cap, instead of
 * closing, so the client can read the 413 rather than get EPIPE (Ch 7 lesson).
 */
export function readBody(req: IncomingMessage, cap: number): Promise<Buffer> {
  const already = preRead.get(req);
  if (already) return already.length > cap ? Promise.reject(new ProblemError('payload-too-large', `body exceeds ${cap} bytes`)) : Promise.resolve(already);
  return new Promise((resolve, reject) => {
    const tooBig = () => new ProblemError('payload-too-large', `body exceeds ${cap} bytes`);
    const discardBudget = 4 * cap;
    let discarded = 0;
    const discard = (chunk: Buffer) => {
      discarded += chunk.length;
      if (discarded > discardBudget) req.destroy(); // an abusive uploader: stop paying for it
    };
    if (Number(req.headers['content-length'] ?? 0) > cap) {
      req.on('data', discard); // refuse BEFORE buffering anything
      reject(tooBig());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return discard(chunk);
      size += chunk.length;
      if (size > cap) {
        rejected = true; // chunked bodies have no declared length: enforce while reading
        chunks.length = 0;
        reject(tooBig());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => !rejected && resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
