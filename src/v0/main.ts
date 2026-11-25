/**
 * Pulsely v0 entry point.
 *
 *   npm run start:v0                      # 0.0.0.0:3000
 *   PORT=3001 npm run start:v0
 *
 * Limits and timeouts can be overridden (0 disables a timeout). The break-it
 * exercise uses this to reproduce the unprotected behaviour:
 *   PULSELY_HEADERS_TIMEOUT_MS=0 PULSELY_REQUEST_TIMEOUT_MS=0 npm run start:v0
 */
import { createApp } from './app.js';
import { createServer, DEFAULT_OPTIONS, type ServerOptions } from './server.js';
import { createStore } from './store.js';

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
    process.exit(1);
  }
  return n;
}

const port = intFromEnv('PORT', 3000);
// 0.0.0.0 = all interfaces. 127.0.0.1 would work on a laptop and serve nothing
// but refused connections inside a container (Ch 2 §5).
const host = process.env.HOST ?? '0.0.0.0';

const options: Partial<ServerOptions> = {
  maxHeaderBytes: intFromEnv('PULSELY_MAX_HEADER_BYTES', DEFAULT_OPTIONS.maxHeaderBytes),
  maxBodyBytes: intFromEnv('PULSELY_MAX_BODY_BYTES', DEFAULT_OPTIONS.maxBodyBytes),
  headersTimeoutMs: intFromEnv('PULSELY_HEADERS_TIMEOUT_MS', DEFAULT_OPTIONS.headersTimeoutMs),
  requestTimeoutMs: intFromEnv('PULSELY_REQUEST_TIMEOUT_MS', DEFAULT_OPTIONS.requestTimeoutMs),
  keepAliveTimeoutMs: intFromEnv('PULSELY_KEEPALIVE_TIMEOUT_MS', DEFAULT_OPTIONS.keepAliveTimeoutMs),
  log: process.env.PULSELY_QUIET === '1' ? () => {} : (line) => console.log(line),
};

const { server } = createServer(createApp(createStore()), options);

server.on('error', (err: NodeJS.ErrnoException) => {
  // EADDRINUSE: the kernel refused bind() because another socket holds this
  // (IP, port). Don't "fix" this by changing the port: find the holder
  // (`lsof -nP -iTCP:<port> -sTCP:LISTEN`).
  console.error(`[listen] ${err.code ?? ''} ${err.message}`);
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`Pulsely v0 listening on ${host}:${port} (pid ${process.pid})`);
  console.log(`limits: ${JSON.stringify({ ...options, log: undefined })}`);
});
