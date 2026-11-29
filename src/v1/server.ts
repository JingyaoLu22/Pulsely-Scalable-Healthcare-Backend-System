/**
 * Pulsely v1 server: node:http with deliberate timeouts (Ch 2 §5's three
 * timeouts, now as node:http options) and a readiness-flip drain (Ch 3/6).
 */
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { errnoCode } from '../lib/errors.js';
import { PROBLEM_CONTENT_TYPE, problemDocument, problemTypeForStatus } from '../lib/problem.js';
import { reasonPhrase } from '../v0/http1.js';
import { createV1Handler, type V1Options } from './app.js';

export interface V1ServerOptions extends V1Options {
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  keepAliveTimeoutMs: number;
  maxHeaderBytes: number;
  /**
   * Ch 13: serve TLS (ADR-006: the edge RE-ENCRYPTS to its upstreams, so the
   * service behind it terminates TLS on the internal hop too).
   */
  tls?: { cert: Buffer; key: Buffer };
}

/**
 * `listener` (Ch 13): another pipeline over the same options, e.g. the Express app.
 * The server-level concerns (timeouts, header limits, framing errors as problem
 * documents) stay here, whichever pipeline answers the requests.
 */
export function createV1Server(o: V1ServerOptions, listener: http.RequestListener = createV1Handler(o)): http.Server {
  const options = {
    // The defaults these replace were historically lenient: be explicit.
    headersTimeout: o.headersTimeoutMs,
    requestTimeout: o.requestTimeoutMs,
    keepAliveTimeout: o.keepAliveTimeoutMs,
    maxHeaderSize: o.maxHeaderBytes,
  };
  const server = o.tls ? https.createServer({ ...options, cert: o.tls.cert, key: o.tls.key, minVersion: 'TLSv1.2' }, listener) : http.createServer(options, listener);
  // A rude client (RST) must never crash the process (Ch 2 §6). Bytes node:http
  // could not even frame never reach the handler (and so never reach app.ts's
  // chokepoint), so this is the second, protocol-level door. Ch 10: it speaks the
  // same problem+json as everything else; the parser's own message stays in the log.
  server.on('clientError', (err, socket) => {
    const code = errnoCode(err);
    const status = code === 'HPE_HEADER_OVERFLOW' ? 431 : code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    const requestId = randomUUID();
    o.log(`[clientError] ${status} ${code ?? ''} ${err.message} requestId=${requestId}`);
    if (!socket.writable || code === 'ECONNRESET') return void socket.destroy();
    const detail = status === 431 ? 'request header fields too large' : status === 408 ? 'request timed out' : 'malformed HTTP request';
    const body = JSON.stringify(problemDocument(problemTypeForStatus(status), detail, requestId));
    socket.end(
      `HTTP/1.1 ${status} ${reasonPhrase(status)}\r\nContent-Type: ${PROBLEM_CONTENT_TYPE}\r\nCache-Control: no-store\r\n` +
        `X-Request-Id: ${requestId}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
  return server;
}
