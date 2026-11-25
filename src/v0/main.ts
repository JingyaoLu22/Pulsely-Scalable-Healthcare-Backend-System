/**
 * Pulsely v0 entry point.
 *
 *   npm run start:v0                      # 0.0.0.0:3000
 *   PORT=3001 npm run start:v0
 *
 * Limits and timeouts can be overridden (0 disables a timeout). The break-it
 * exercise (Ch 2) uses this to reproduce the unprotected behaviour:
 *   PULSELY_HEADERS_TIMEOUT_MS=0 PULSELY_REQUEST_TIMEOUT_MS=0 npm run start:v0
 *
 * Process-level behaviour (Ch 3):
 *   SIGTERM / SIGINT → graceful drain (stop accepting, finish in-flight, exit 0),
 *                      with a forced exit(1) after PULSELY_DRAIN_TIMEOUT_MS.
 *                      PULSELY_GRACEFUL=0 disables the handler (the "before" baseline).
 *   SIGUSR2          → print one JSON line of process stats (the three meters).
 *   PULSELY_STATS_INTERVAL_MS=N → print that stats line every N ms.
 *   PULSELY_BACKPRESSURE=0 → ignore socket.write() === false (pre-Ch 5 behaviour).
 *
 * Behind the edge (Ch 6):
 *   PULSELY_TLS_CERT_FILE / PULSELY_TLS_KEY_FILE → serve TLS (the re-encrypted
 *                      internal hop from the edge proxy, ADR-006)
 *   PULSELY_TRUSTED_PROXIES=10.60.0.2,10.60.1.0/24 → honour X-Forwarded-* only from these peers
 *   PULSELY_READINESS_DRAIN_DELAY_MS=N → on SIGTERM, fail /readyz first and keep
 *                      serving for N ms so the load balancer stops routing here
 *                      BEFORE we stop accepting (preview of Ch 8's ADR-008)
 *   PULSELY_LAB_UNSAFE_CHART_CACHE=1 → lab-only: make /patients/:id/chart publicly
 *                      cacheable (the Ch 6 cache-leak drill). NEVER in production.
 */
import fs from 'node:fs';
import { createApp } from './app.js';
import { createServer, DEFAULT_OPTIONS, type ServerOptions } from './server.js';
import { countOpenFds, fdSoftLimit, processStats } from './stats.js';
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
// 0.0.0.0 = all IPv4 interfaces. 127.0.0.1 would work on a laptop and serve
// nothing but refused connections inside a container (Ch 2 §5).
const host = process.env.HOST ?? '0.0.0.0';
const quiet = process.env.PULSELY_QUIET === '1';

const options: Partial<ServerOptions> = {
  maxHeaderBytes: intFromEnv('PULSELY_MAX_HEADER_BYTES', DEFAULT_OPTIONS.maxHeaderBytes),
  maxBodyBytes: intFromEnv('PULSELY_MAX_BODY_BYTES', DEFAULT_OPTIONS.maxBodyBytes),
  headersTimeoutMs: intFromEnv('PULSELY_HEADERS_TIMEOUT_MS', DEFAULT_OPTIONS.headersTimeoutMs),
  requestTimeoutMs: intFromEnv('PULSELY_REQUEST_TIMEOUT_MS', DEFAULT_OPTIONS.requestTimeoutMs),
  keepAliveTimeoutMs: intFromEnv('PULSELY_KEEPALIVE_TIMEOUT_MS', DEFAULT_OPTIONS.keepAliveTimeoutMs),
  respectBackpressure: process.env.PULSELY_BACKPRESSURE !== '0',
  trustedProxies: (process.env.PULSELY_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  log: quiet ? () => {} : (line) => console.log(line),
};
const certFile = process.env.PULSELY_TLS_CERT_FILE;
const keyFile = process.env.PULSELY_TLS_KEY_FILE;
if (certFile && keyFile) {
  // Read once at boot. (Node can't hot-reload a cert: one more reason the
  // PUBLIC edge terminates TLS in a proxy, Ch 6 §4.)
  options.tls = { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
}

let ready = true;
const unsafeChartCaching = process.env.PULSELY_LAB_UNSAFE_CHART_CACHE === '1';
if (unsafeChartCaching) console.warn('[WARNING] PULSELY_LAB_UNSAFE_CHART_CACHE=1: charts are publicly cacheable (lab drill only)');
const pulsely = createServer(createApp(createStore(), { isReady: () => ready }, { unsafeChartCaching }), options);
const { server } = pulsely;
let listening = false;
let acceptErrors = 0;

const statsLine = () => JSON.stringify({ t: new Date().toISOString(), openConnections: pulsely.openConnections(), acceptErrors, ...processStats() });

server.on('error', (err: NodeJS.ErrnoException) => {
  if (!listening) {
    // bind/listen failed (EADDRINUSE, EACCES): the kernel refused to give us
    // the port. Fatal. Find the holder with `lsof -nP -iTCP:<port> -sTCP:LISTEN`.
    console.error(`[listen] ${err.code ?? ''} ${err.message}`);
    process.exit(1);
  }
  // After startup, errors here come from accept(). Never fatal: keep serving
  // the connections we have. NOTE: EMFILE usually does NOT arrive here. libuv
  // swallows it with its "EMFILE trick" (free a reserved fd, accept the
  // pending connection, close it immediately), so the app logs stay clean
  // while new clients get hung up on. Hence the fd watchdog below.
  acceptErrors++;
  console.error(`[accept-error] ${err.code ?? ''} ${err.message} (count=${acceptErrors}) ${statsLine()}`);
});

server.listen(port, host, () => {
  listening = true;
  console.log(`Pulsely v0 listening on ${host}:${port}${options.tls ? ' (TLS)' : ''} (pid ${process.pid})`);
  console.log(`limits: ${JSON.stringify({ ...options, tls: options.tls ? 'enabled' : undefined, log: undefined })}`);
});

// ── the three meters, on demand ────────────────────────────────────────────
process.on('SIGUSR2', () => {
  // Measurement aid: under `node --expose-gc`, collect garbage first so a
  // per-connection delta of a few KB isn't buried in uncollected garbage.
  globalThis.gc?.(); // @types/node declares `gc` as possibly undefined: no cast needed
  console.log(`[stats] ${statsLine()}`);
});
const statsEvery = intFromEnv('PULSELY_STATS_INTERVAL_MS', 0);
if (statsEvery > 0) setInterval(() => console.log(`[stats] ${statsLine()}`), statsEvery).unref();

// ── fd watchdog (Ch 3 §5: "alert on fds approaching the ulimit") ───────────
// The EMFILE outage is invisible to the app's own error handling (see above),
// so watch the meter itself and warn at 80% of the soft limit. Logs on state
// transitions only, so it can't flood.
{
  const limit = fdSoftLimit();
  let pressured = false;
  if (limit !== null && Number.isFinite(limit)) {
    setInterval(() => {
      const open = countOpenFds();
      if (open === null) return;
      const now = open >= 0.8 * limit;
      if (now !== pressured) {
        pressured = now;
        console.error(`[fd-pressure] ${now ? 'WARNING' : 'recovered'}: ${open}/${limit} fds open (${Math.round((100 * open) / limit)}%)`);
      }
    }, 1000).unref();
  }
}

// ── graceful shutdown (preview; Ch 8 owns the full state machine) ───────────
if (process.env.PULSELY_GRACEFUL !== '0') {
  const drainTimeoutMs = intFromEnv('PULSELY_DRAIN_TIMEOUT_MS', 10_000);
  const readinessDelayMs = intFromEnv('PULSELY_READINESS_DRAIN_DELAY_MS', 0);
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const started = Date.now();
    // Backstop: never outlive the orchestrator's grace period. SIGKILL would
    // come anyway; leaving on our own terms lets us log why.
    setTimeout(() => {
      console.error(`[shutdown] drain deadline hit with ${pulsely.openConnections()} connection(s) open; forcing exit`);
      process.exit(1);
    }, readinessDelayMs + drainTimeoutMs).unref();
    // 1. Fail readiness FIRST, while still serving everything normally, so
    //    the load balancer's health checks stop routing NEW requests here.
    //    (Closing the listener first would race the LB's next routing decision.)
    ready = false;
    console.log(`[shutdown] ${signal}: /readyz now 503; serving for ${readinessDelayMs} ms while the LB notices`);
    setTimeout(() => {
      // 2. Then stop accepting, close idle connections, finish in-flight, exit.
      const openAtStart = pulsely.openConnections();
      console.log(`[shutdown] draining ${openAtStart} connection(s), deadline ${drainTimeoutMs} ms`);
      void pulsely.beginDrain().then(() => {
        console.log(`[shutdown] drained ${openAtStart} connection(s) in ${Date.now() - started} ms total; exiting`);
        process.exit(0);
      });
    }, readinessDelayMs);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
