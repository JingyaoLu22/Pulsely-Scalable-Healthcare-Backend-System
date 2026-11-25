/**
 * Pulsely v1 server: node:http with deliberate timeouts (Ch 2 §5's three
 * timeouts, now as node:http options) and a readiness-flip drain (Ch 3/6).
 */
import http from 'node:http';
import { createV1Handler, type V1Options } from './app.js';

export interface V1ServerOptions extends V1Options {
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  keepAliveTimeoutMs: number;
  maxHeaderBytes: number;
}

export function createV1Server(o: V1ServerOptions): http.Server {
  const server = http.createServer(
    {
      // The defaults these replace were historically lenient: be explicit.
      headersTimeout: o.headersTimeoutMs,
      requestTimeout: o.requestTimeoutMs,
      keepAliveTimeout: o.keepAliveTimeoutMs,
      maxHeaderSize: o.maxHeaderBytes,
    },
    createV1Handler(o),
  );
  // A rude client (RST) must never crash the process (Ch 2 §6). node:http
  // already answers framing errors with 400; log and destroy the socket.
  server.on('clientError', (err, socket) => {
    o.log(`[clientError] ${err.message}`);
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  return server;
}
