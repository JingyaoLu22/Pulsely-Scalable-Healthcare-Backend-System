/**
 * Pulsely v1 entry point (node:http, Ch 7).
 *
 *   npm run start:v1                      # 0.0.0.0:3100
 *   UV_THREADPOOL_SIZE=8 npm run start:v1 # must be set BEFORE start: read once by libuv
 *
 * Env:
 *   PORT, HOST
 *   PULSELY_PANEL_MODE=block|chunk|worker|process   default strategy for /panel (default: worker, see Ch 7 Ex 4)
 *   PULSELY_PANEL_ITERATIONS=30000000                size of the CPU stub (the book's 30 M)
 *   PULSELY_PANEL_POOL_SIZE=N                        threads/processes in each off-loop pool (default 4)
 *   PULSELY_LAB_ROUTES=1                             enable /lab/pbkdf2
 *   PULSELY_PBKDF2_ITERATIONS=N                      cost of /lab/pbkdf2
 *   PULSELY_TRUSTED_PROXIES, PULSELY_READINESS_DRAIN_DELAY_MS, PULSELY_QUIET as in v0
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLoopLagMonitor } from './loop-lag.js';
import { createProcessPool, createWorkerPool, type OffloadPool } from './offload.js';
import { PANEL_MODES, type PanelMode } from './app.js';
import { rankPanelSync } from './panel.js';
import { createV1Server } from './server.js';
import { createStore } from '../v0/store.js';

const env = process.env;
const int = (name: string, fallback: number) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got ${raw}`);
  return n;
};

/** Synthetic charts: explicit env, else found from src/v1 (tsx), dist/src/v1 (compiled), or the CWD. */
function findChartsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    env.PULSELY_CHARTS_DIR,
    path.resolve(here, '../../data/synthetic/charts'),
    path.resolve(here, '../../../data/synthetic/charts'),
    path.resolve(process.cwd(), 'data/synthetic/charts'),
  ].filter((c): c is string => Boolean(c));
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error(`synthetic charts directory not found (tried ${candidates.join(', ')})`);
  return found;
}

const defaultPanelMode = (env.PULSELY_PANEL_MODE ?? 'worker') as PanelMode;
if (!PANEL_MODES.includes(defaultPanelMode)) throw new Error(`PULSELY_PANEL_MODE must be one of ${PANEL_MODES.join(', ')}`);
const poolSize = int('PULSELY_PANEL_POOL_SIZE', 4);
const quiet = env.PULSELY_QUIET === '1';
const log = quiet ? () => {} : (line: string) => console.log(line);

const lazy = (make: () => OffloadPool) => {
  let pool: OffloadPool | undefined;
  return { get: () => (pool ??= make()), close: () => pool?.close() };
};
const workerPool = lazy(() => createWorkerPool(rankPanelSync, poolSize));
const processPool = lazy(() => createProcessPool(rankPanelSync, poolSize));

let ready = true;
const server = createV1Server({
  store: createStore(),
  lifecycle: { isReady: () => ready },
  chartsDir: findChartsDir(),
  lag: createLoopLagMonitor(10),
  panelIterations: int('PULSELY_PANEL_ITERATIONS', 30_000_000),
  defaultPanelMode,
  pools: { worker: workerPool.get, process: processPool.get },
  maxBodyBytes: int('PULSELY_MAX_BODY_BYTES', 1024 * 1024),
  trustedProxies: (env.PULSELY_TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  labRoutes: env.PULSELY_LAB_ROUTES === '1',
  pbkdf2Iterations: int('PULSELY_PBKDF2_ITERATIONS', 200_000),
  headersTimeoutMs: int('PULSELY_HEADERS_TIMEOUT_MS', 10_000),
  requestTimeoutMs: int('PULSELY_REQUEST_TIMEOUT_MS', 30_000),
  keepAliveTimeoutMs: int('PULSELY_KEEPALIVE_TIMEOUT_MS', 5_000),
  maxHeaderBytes: int('PULSELY_MAX_HEADER_BYTES', 16 * 1024),
  log,
});

const port = int('PORT', 3100);
const host = env.HOST ?? '0.0.0.0';
server.listen(port, host, () => {
  const bound = (server.address() as { port: number }).port; // PORT=0 → an ephemeral port
  console.log(
    `Pulsely v1 (node:http) listening on ${host}:${bound} pid=${process.pid} panel=${defaultPanelMode} pool=${poolSize} UV_THREADPOOL_SIZE=${env.UV_THREADPOOL_SIZE ?? '4 (default)'}`,
  );
});

// Graceful shutdown: readiness flip → delay → stop accepting + close idle → drain → close pools.
const readinessDelayMs = int('PULSELY_READINESS_DRAIN_DELAY_MS', 0);
const drainTimeoutMs = int('PULSELY_DRAIN_TIMEOUT_MS', 10_000);
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  console.log(`[shutdown] ${signal}: /readyz now 503; serving for ${readinessDelayMs} ms`);
  setTimeout(() => process.exit(1), readinessDelayMs + drainTimeoutMs).unref();
  setTimeout(() => {
    server.close(async () => {
      await Promise.all([workerPool.close(), processPool.close()]);
      console.log('[shutdown] drained; exiting');
      process.exit(0);
    });
    server.closeIdleConnections();
  }, readinessDelayMs);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
