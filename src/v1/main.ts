/**
 * Pulsely v1 entry point (node:http; Ch 7 + Ch 8).
 *
 *   npm run start:v1                      # 0.0.0.0:3100
 *   UV_THREADPOOL_SIZE=8 npm run start:v1 # must be set BEFORE start: read once by libuv
 *
 * Env:
 *   PORT, HOST
 *   DATABASE_URL=postgres://...           enables /exports/encounters (lab Postgres: Appendix A, port 5433)
 *   PULSELY_PANEL_MODE=block|chunk|worker|process   default /panel strategy (default: worker = piscina)
 *   PULSELY_PANEL_ITERATIONS=300000000    size of the CPU stub
 *   PULSELY_CPU_THREADS=N / PULSELY_CPU_QUEUE=N      piscina pool bounds (default 4 / 64)
 *   PULSELY_PANEL_POOL_SIZE=N             child processes for /panel?mode=process (default 4)
 *   PULSELY_EXPORT_MAX_ROWS=N             synchronous export row cap (default 1,000,000; 0 = unlimited, lab only)
 *   PULSELY_EXPORT_TIME_CAP_MS=N          export time cap (default 25,000; must stay < drain deadline)
 *   PULSELY_EXPORT_MAX_CONCURRENT=N       concurrent exports per process (default 4; the rest get 429)
 *   PULSELY_FHIR_MAX_BODY_BYTES=N         FHIR bundle cap (default 64 MiB)
 *   PULSELY_READINESS_DRAIN_DELAY_MS=N    readiness-flip window before the listener closes (default 0)
 *   PULSELY_DRAIN_DEADLINE_MS=N           drain deadline (default 30,000; see ADR-008)
 *   PULSELY_KILL_GRACE_MS=N               after a forced kill, time for handlers' audit writes (default 1,000)
 *   PULSELY_LAB_ROUTES=1                  /lab/pbkdf2, /lab/exports/encounters/naive
 *   PULSELY_LAB_LEAK=unbounded-map|buffer plant the Ch 8 Ex 3 leaks (LAB ONLY)
 *   PULSELY_TRUSTED_PROXIES, PULSELY_QUIET as in v0
 * Signals: SIGTERM/SIGINT → graceful drain (ADR-008); SIGUSR2 → write a heap snapshot (contains PHI!).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import pg from 'pg';
import { PANEL_MODES, type PanelMode } from './app.js';
import { createLifecycle } from './lifecycle.js';
import { createLoopLagMonitor } from './loop-lag.js';
import { createProcessPool, type OffloadPool } from './offload.js';
import { rankPanelSync } from './panel.js';
import { createCpuPool, type CpuPool } from './piscina-pool.js';
import { createV1Server } from './server.js';
import { analyzeBundle } from './tasks.js';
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
const leak = (env.PULSELY_LAB_LEAK ?? 'none') as 'none' | 'unbounded-map' | 'buffer';
const quiet = env.PULSELY_QUIET === '1';
const log = quiet ? () => {} : (line: string) => console.log(line);
const always = (line: string) => console.log(line); // lifecycle lines are logged even when quiet

let cpuPool: CpuPool | undefined;
let processPool: OffloadPool | undefined;
const getCpuPool = () =>
  (cpuPool ??= createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: int('PULSELY_CPU_THREADS', 4), maxQueue: int('PULSELY_CPU_QUEUE', 64) }));
const getProcessPool = () => (processPool ??= createProcessPool(rankPanelSync, int('PULSELY_PANEL_POOL_SIZE', 4)));

// Postgres pool: sized to what the DATABASE can take, not to the app's appetite (Ch 8 §5).
const db = env.DATABASE_URL
  ? new pg.Pool({ connectionString: env.DATABASE_URL, max: int('PULSELY_DB_POOL_MAX', 10), connectionTimeoutMillis: 5_000 })
  : undefined;
db?.on('error', (err) => always(`[db] idle client error: ${err.message}`));

const exportTimeCapMs = int('PULSELY_EXPORT_TIME_CAP_MS', 25_000);
const drainDeadlineMs = int('PULSELY_DRAIN_DEADLINE_MS', 30_000);
if (exportTimeCapMs >= drainDeadlineMs) always(`[WARNING] export time cap (${exportTimeCapMs} ms) ≥ drain deadline (${drainDeadlineMs} ms): deploys will force-kill exports`);
if (leak !== 'none') always(`[WARNING] PULSELY_LAB_LEAK=${leak}: a memory leak is planted on purpose (lab only)`);

let lifecycleRef: ReturnType<typeof createLifecycle> | undefined;
const server = createV1Server({
  store: createStore(),
  lifecycle: { isReady: () => lifecycleRef?.isReady() ?? true, track: (work) => lifecycleRef?.track(work) },
  chartsDir: findChartsDir(),
  lag: createLoopLagMonitor(10),
  panelIterations: int('PULSELY_PANEL_ITERATIONS', 300_000_000),
  defaultPanelMode,
  pools: { cpu: getCpuPool, process: getProcessPool },
  maxBodyBytes: int('PULSELY_MAX_BODY_BYTES', 1024 * 1024),
  db,
  exportMaxRows: int('PULSELY_EXPORT_MAX_ROWS', 1_000_000),
  exportTimeCapMs,
  exportMaxConcurrent: int('PULSELY_EXPORT_MAX_CONCURRENT', 4),
  fhirMaxBodyBytes: int('PULSELY_FHIR_MAX_BODY_BYTES', 64 * 1024 * 1024),
  chartCacheEntries: int('PULSELY_CHART_CACHE_ENTRIES', 1000),
  leak,
  trustedProxies: (env.PULSELY_TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  labRoutes: env.PULSELY_LAB_ROUTES === '1',
  pbkdf2Iterations: int('PULSELY_PBKDF2_ITERATIONS', 200_000),
  headersTimeoutMs: int('PULSELY_HEADERS_TIMEOUT_MS', 10_000),
  requestTimeoutMs: int('PULSELY_REQUEST_TIMEOUT_MS', 30_000),
  keepAliveTimeoutMs: int('PULSELY_KEEPALIVE_TIMEOUT_MS', 5_000),
  maxHeaderBytes: int('PULSELY_MAX_HEADER_BYTES', 16 * 1024),
  log,
});

const lifecycle = createLifecycle({
  server,
  readinessDelayMs: int('PULSELY_READINESS_DRAIN_DELAY_MS', 0),
  drainDeadlineMs,
  killGraceMs: int('PULSELY_KILL_GRACE_MS', 1_000),
  closers: [
    { name: 'cpu pool', close: async () => cpuPool?.close() },
    { name: 'process pool', close: async () => processPool?.close() },
    { name: 'postgres pool', close: async () => db?.end() },
  ],
  log: always,
});
lifecycleRef = lifecycle;
process.on('SIGTERM', () => lifecycle.shutdown('SIGTERM'));
process.on('SIGINT', () => lifecycle.shutdown('SIGINT'));

// Heap snapshot on demand (Ch 8 Ex 3). It photographs EVERYTHING live, PHI
// included, so it is written owner-only into a private directory.
process.on('SIGUSR2', () => {
  const dir = env.PULSELY_HEAP_DIR ?? path.join(os.tmpdir(), 'pulsely-heap');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = v8.writeHeapSnapshot(path.join(dir, `pulsely-${process.pid}-${Date.now()}.heapsnapshot`));
  fs.chmodSync(file, 0o600);
  const m = process.memoryUsage();
  always(
    `[heap-snapshot] ${file} rssKB=${Math.round(m.rss / 1024)} heapUsedKB=${Math.round(m.heapUsed / 1024)} externalKB=${Math.round(m.external / 1024)} arrayBuffersKB=${Math.round(m.arrayBuffers / 1024)}`,
  );
});

const port = int('PORT', 3100);
const host = env.HOST ?? '0.0.0.0';
server.listen(port, host, () => {
  const bound = (server.address() as { port: number }).port; // PORT=0 → an ephemeral port
  always(
    `Pulsely v1 (node:http) listening on ${host}:${bound} pid=${process.pid} panel=${defaultPanelMode} db=${db ? 'yes' : 'no'} UV_THREADPOOL_SIZE=${env.UV_THREADPOOL_SIZE ?? '4 (default)'}`,
  );
});
