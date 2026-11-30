/**
 * The v1 process bootstrap, shared by both transports since Ch 13:
 *   src/v1/main.ts       → the node:http dispatcher (Ch 7–12)
 *   src/express/main.ts  → the same handlers behind an Express middleware pipeline (Ch 13)
 *
 * Everything that is about the PROCESS, not the transport, lives here once: the
 * parsed environment (exit 78 on any problem), pools, the Postgres pool, the
 * idempotency sweeper, the cursor secret, rate limiter, orders gRPC channel,
 * webhook secrets, optional TLS, the ADR-008 lifecycle and its closers, signals.
 * An entry point supplies only its name and, optionally, the request listener.
 *
 * Ch 14: split in two. `buildRuntime(config)` builds the runtime pieces and lists
 * their closers (no globals, no signals, no listen): the Nest service's CoreModule
 * calls it from a `useFactory` and lets the container own shutdown. `boot()` is the
 * hand-wired entry (node:http, Express): parse → buildRuntime → server → ADR-008 →
 * signals → listen.
 */
import type http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import pg from 'pg';
import { errorMessage } from '../lib/errors.js';
import { EnvError, parseEnv, type Config } from './env.js';
import { createLifecycle, type Lifecycle } from './lifecycle.js';
import { createLoopLagMonitor } from './loop-lag.js';
import { createProcessPool, type OffloadPool } from './offload.js';
import { rankPanelSync } from './panel.js';
import { createCpuPool, type CpuPool } from './piscina-pool.js';
import { createClearinghouse } from './clearinghouse.js';
import { createClinicalStore } from './clinical-store.js';
import { createGrpcOrdersClient } from './orders-client.js';
import { CursorCodec } from './cursor.js';
import { DEFAULT_RATE_POLICY, InProcessBuckets, RateLimiter, type BucketPolicy } from './rate-limit.js';
import { IdempotencyStore } from './idempotency.js';
import { createV1Server, type V1ServerOptions } from './server.js';
import { analyzeBundle } from './tasks.js';
import { createStore } from '../v0/store.js';
import { createPool as createDbPool } from '../db/pool.js';
import { ensureSchedulingReferenceData, PostgresSlotStore } from '../modules/scheduling/postgres-slot-store.js';
import { PostgresEncounterStore } from '../modules/encounters/postgres-encounter-store.js';
import { PostgresPatientDirectory } from '../modules/patients/postgres-patient-directory.js';
import { ensureClinicalReferenceData } from '../db/reference-data.js';

export interface Entry {
  /** printed in the "listening" line */
  name: string;
  /** the transport; absent → the node:http dispatcher (createV1Handler) */
  listener?: (options: V1ServerOptions, config: Config) => http.RequestListener;
}

export interface Closer {
  name: string;
  close: () => Promise<unknown>;
}

export interface Runtime {
  config: Config;
  options: V1ServerOptions;
  /** What to close after the last request, in order (ADR-008). */
  closers: Closer[];
  /** The lifecycle exists only once the server does: readiness and work tracking are wired late. */
  attachLifecycle(l: Lifecycle): void;
  /** Lines that are printed even when PULSELY_QUIET=1 (lifecycle, warnings). */
  always: (line: string) => void;
  hasDb: boolean;
}

/** Synthetic charts: explicit env, else found from src/v1 (tsx), dist/src/v1 (compiled), or the CWD. */
function findChartsDir(c: Config): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    c.PULSELY_CHARTS_DIR,
    path.resolve(here, '../../data/synthetic/charts'),
    path.resolve(here, '../../../data/synthetic/charts'),
    path.resolve(process.cwd(), 'data/synthetic/charts'),
  ].filter((x): x is string => Boolean(x));
  const found = candidates.find((x) => fs.existsSync(x));
  if (!found) throw new Error(`synthetic charts directory not found (tried ${candidates.join(', ')})`);
  return found;
}

/**
 * Build everything the service needs from a PARSED config. Throws EnvError when a
 * configured file can't be read (TLS material is configuration too: EX_CONFIG, not a stack trace).
 */
export function buildRuntime(c: Config): Runtime {
  // TLS first: nothing else is built (no pool, no timer) if the config is unusable
  let tls: V1ServerOptions['tls'];
  if (c.PULSELY_TLS_CERT_FILE && c.PULSELY_TLS_KEY_FILE) {
    try {
      tls = { cert: fs.readFileSync(c.PULSELY_TLS_CERT_FILE), key: fs.readFileSync(c.PULSELY_TLS_KEY_FILE) };
    } catch (err) {
      throw new EnvError([`TLS: ${errorMessage(err)}`]);
    }
  }

  const log = c.PULSELY_QUIET ? () => {} : (line: string) => console.log(line);
  const always = (line: string) => console.log(line); // lifecycle lines are logged even when quiet

  let cpuPool: CpuPool | undefined;
  let processPool: OffloadPool | undefined;
  const getCpuPool = () => (cpuPool ??= createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: c.PULSELY_CPU_THREADS, maxQueue: c.PULSELY_CPU_QUEUE }));
  const getProcessPool = () => (processPool ??= createProcessPool(rankPanelSync, c.PULSELY_PANEL_POOL_SIZE));

  // Postgres pool: sized to what the DATABASE can take, not to the app's appetite (Ch 8 §5). ONE per process.
  const db = c.DATABASE_URL ? new pg.Pool({ connectionString: c.DATABASE_URL, max: c.PULSELY_DB_POOL_MAX, connectionTimeoutMillis: 5_000 }) : undefined;
  db?.on('error', (err) => always(`[db] idle client error: ${err.message}`));

  if (c.PULSELY_EXPORT_TIME_CAP_MS >= c.PULSELY_DRAIN_DEADLINE_MS)
    always(`[WARNING] export time cap (${c.PULSELY_EXPORT_TIME_CAP_MS} ms) ≥ drain deadline (${c.PULSELY_DRAIN_DEADLINE_MS} ms): deploys will force-kill exports`);
  if (c.PULSELY_LAB_LEAK !== 'none') always(`[WARNING] PULSELY_LAB_LEAK=${c.PULSELY_LAB_LEAK}: a memory leak is planted on purpose (lab only)`);
  if (c.PULSELY_LAB_REASON_GATE !== 'safe') always(`[WARNING] PULSELY_LAB_REASON_GATE=${c.PULSELY_LAB_REASON_GATE}: POST /encounters is ReDoS-able on purpose (lab only)`);

  // The idempotency store's cleanup job (ADR-010 §c): expired keys of callers who
  // never come back are dropped on a timer, not only when that caller returns.
  const idempotency = new IdempotencyStore({ ttlMs: c.PULSELY_IDEMPOTENCY_TTL_MS, maxKeysPerPrincipal: c.PULSELY_IDEMPOTENCY_MAX_KEYS });
  const sweeper = setInterval(() => {
    const removed = idempotency.sweepExpired();
    if (removed) log(`[idempotency] swept ${removed} expired key(s)`);
  }, c.PULSELY_IDEMPOTENCY_SWEEP_MS);
  sweeper.unref();

  // Cursor signing (Ch 11). A per-process secret works for ONE instance only: behind a
  // load balancer, instance B would refuse every cursor instance A minted.
  if (!c.PULSELY_CURSOR_SECRET) always('[WARNING] PULSELY_CURSOR_SECRET is not set: cursors are signed with a per-process secret (they die on restart and do not cross instances)');
  const cursors = c.PULSELY_CURSOR_SECRET ? new CursorCodec(c.PULSELY_CURSOR_SECRET) : CursorCodec.ephemeral();

  // Rate limiting (Ch 11, ADR-011 b): in-process buckets, i.e. PER INSTANCE (Ch 21 shares them).
  const unlimited: BucketPolicy = { capacity: Number.MAX_SAFE_INTEGER, refillPerSec: Number.MAX_SAFE_INTEGER };
  const rateLimiter = new RateLimiter(
    new InProcessBuckets(),
    c.PULSELY_RATE_LIMIT ? DEFAULT_RATE_POLICY : { anon: { read: unlimited, write: unlimited }, user: { read: unlimited, write: unlimited }, partner: { read: unlimited, write: unlimited } },
  );
  if (!c.PULSELY_RATE_LIMIT) always('[WARNING] PULSELY_RATE_LIMIT=0: rate limiting is OFF (lab only)');

  // Ch 12: the east-west hop and the partner ingress.
  const orders = c.PULSELY_ORDERS_ADDR ? createGrpcOrdersClient(c.PULSELY_ORDERS_ADDR) : undefined;
  if (!orders) always('[WARNING] PULSELY_ORDERS_ADDR is not set: the GraphQL worklist will report lab orders as unavailable');
  if (!c.PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET) always('[WARNING] PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET is not set: POST /v1/webhooks/claims answers 503');
  if (c.PULSELY_GRAPHQL_MODE !== 'production') always('[WARNING] PULSELY_GRAPHQL_MODE=development: free-form GraphQL queries and introspection are allowed');
  if (c.PULSELY_LAB_GRAPHQL_LOADERS !== 'request') always(`[WARNING] PULSELY_LAB_GRAPHQL_LOADERS=${c.PULSELY_LAB_GRAPHQL_LOADERS}: GraphQL loaders are deliberately wrong (lab only)`);

  // Ch 17/19: the data ports on Postgres (ADR-016/017): correct across instances, unlike memory.
  // ONE application pool for every port (Ch 19: pools sum, ADR-019b); through PgBouncer when configured.
  const directory = createStore();
  const wantsDb = c.PULSELY_SCHEDULING_STORE === 'postgres' || c.PULSELY_CLINICAL_STORE === 'postgres';
  const appPool =
    wantsDb && c.DATABASE_URL
      ? createDbPool(c.DATABASE_URL, c.PULSELY_DB_POOL_MAX, c.PULSELY_DB_POOLER === 'pgbouncer' ? { pooler: 'pgbouncer' } : { searchPath: c.PULSELY_DB_SCHEMA })
      : undefined;
  appPool?.on('error', (err) => always(`[db] application pool idle client error: ${err.message}`));
  const migratedTo = async (pool: pg.Pool, version: string) => {
    const applied = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version]).catch(() => ({ rowCount: 0 }));
    if (!applied.rowCount) throw new Error(`schema ${c.PULSELY_DB_SCHEMA} is not migrated to ${version}: run \`npm run db:migrate\``);
  };
  let slotStore: PostgresSlotStore | undefined;
  if (c.PULSELY_SCHEDULING_STORE === 'postgres' && appPool) {
    const ready = (async () => {
      await migratedTo(appPool, '0008_appointments_and_on_call');
      await ensureSchedulingReferenceData(appPool, directory);
    })();
    ready.catch((err: unknown) => always(`[scheduling] postgres store unavailable: ${errorMessage(err)}`)); // each call re-surfaces it as a 500
    slotStore = new PostgresSlotStore(appPool, ready);
  }
  always(`[scheduling] slots live in ${slotStore ? `postgres (schema ${c.PULSELY_DB_SCHEMA})` : 'this process (memory: NOT shared across instances)'}`);
  let encounterStore: PostgresEncounterStore | undefined;
  let patientDirectory: PostgresPatientDirectory | undefined;
  if (c.PULSELY_CLINICAL_STORE === 'postgres' && appPool) {
    const ready = (async () => {
      await migratedTo(appPool, '0009_encounters_for_the_api');
      const seed = c.PULSELY_SEED_WORKLIST ? createClinicalStore({ worklist: true }).listEncounters() : [];
      await ensureClinicalReferenceData(appPool, directory, seed);
    })();
    ready.catch((err: unknown) => always(`[clinical] postgres store unavailable: ${errorMessage(err)}`));
    encounterStore = new PostgresEncounterStore(appPool, ready);
    patientDirectory = new PostgresPatientDirectory(appPool, ready);
  }
  always(`[clinical] encounters and patient reads in ${encounterStore ? `postgres (schema ${c.PULSELY_DB_SCHEMA}${c.PULSELY_DB_POOLER === 'pgbouncer' ? ', via PgBouncer' : ''})` : 'this process (memory)'}`);

  let lifecycleRef: Lifecycle | undefined;
  const options: V1ServerOptions = {
    store: directory,
    ...(slotStore ? { slotStore } : {}),
    ...(encounterStore ? { encounterStore } : {}),
    ...(patientDirectory ? { patientDirectory } : {}),
    lifecycle: { isReady: () => lifecycleRef?.isReady() ?? true, track: (work) => lifecycleRef?.track(work) },
    chartsDir: findChartsDir(c),
    lag: createLoopLagMonitor(10),
    panelIterations: c.PULSELY_PANEL_ITERATIONS,
    defaultPanelMode: c.PULSELY_PANEL_MODE,
    pools: { cpu: getCpuPool, process: getProcessPool },
    maxBodyBytes: c.PULSELY_MAX_BODY_BYTES,
    ...(db ? { db } : {}), // exactOptionalPropertyTypes: "absent" and "present but undefined" are different things
    exportMaxRows: c.PULSELY_EXPORT_MAX_ROWS,
    exportTimeCapMs: c.PULSELY_EXPORT_TIME_CAP_MS,
    exportMaxConcurrent: c.PULSELY_EXPORT_MAX_CONCURRENT,
    fhirMaxBodyBytes: c.PULSELY_FHIR_MAX_BODY_BYTES,
    chartCacheEntries: c.PULSELY_CHART_CACHE_ENTRIES,
    leak: c.PULSELY_LAB_LEAK,
    reasonGate: c.PULSELY_LAB_REASON_GATE,
    idempotency,
    clearinghouse: createClearinghouse(c.PULSELY_CLEARINGHOUSE_LATENCY_MS),
    cursors,
    rateLimiter,
    clinical: createClinicalStore({ worklist: c.PULSELY_SEED_WORKLIST }),
    requestBudgetMs: c.PULSELY_REQUEST_BUDGET_MS,
    ...(orders ? { orders } : {}),
    graphql: { mode: c.PULSELY_GRAPHQL_MODE, loaders: c.PULSELY_LAB_GRAPHQL_LOADERS },
    ...(c.PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET
      ? {
          webhooks: {
            clearinghouse: {
              current: c.PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET,
              ...(c.PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET_PREVIOUS ? { previous: c.PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET_PREVIOUS } : {}),
            },
          },
        }
      : {}),
    trustedProxies: c.PULSELY_TRUSTED_PROXIES,
    labRoutes: c.PULSELY_LAB_ROUTES,
    pbkdf2Iterations: c.PULSELY_PBKDF2_ITERATIONS,
    headersTimeoutMs: c.PULSELY_HEADERS_TIMEOUT_MS,
    requestTimeoutMs: c.PULSELY_REQUEST_TIMEOUT_MS,
    keepAliveTimeoutMs: c.PULSELY_KEEPALIVE_TIMEOUT_MS,
    maxHeaderBytes: c.PULSELY_MAX_HEADER_BYTES,
    log,
    ...(tls ? { tls } : {}),
  };
  return {
    config: c,
    options,
    closers: [
      { name: 'idempotency sweeper', close: async () => clearInterval(sweeper) },
      { name: 'orders gRPC channel', close: async () => orders?.close() },
      { name: 'cpu pool', close: async () => cpuPool?.close() },
      { name: 'process pool', close: async () => processPool?.close() },
      { name: 'postgres pool', close: async () => db?.end() },
      { name: 'application postgres pool', close: async () => appPool?.end() },
    ],
    attachLifecycle: (l) => void (lifecycleRef = l),
    always,
    hasDb: Boolean(db),
  };
}

/** SIGTERM/SIGINT → the ADR-008 drain; SIGUSR2 → a heap snapshot (Ch 8 Ex 3). */
export function installSignals(lifecycle: Lifecycle, rt: Pick<Runtime, 'config' | 'always'>): void {
  process.on('SIGTERM', () => lifecycle.shutdown('SIGTERM'));
  process.on('SIGINT', () => lifecycle.shutdown('SIGINT'));
  // Heap snapshot on demand. It photographs EVERYTHING live, PHI included, so it is
  // written owner-only into a private directory.
  process.on('SIGUSR2', () => {
    const dir = rt.config.PULSELY_HEAP_DIR ?? path.join(os.tmpdir(), 'pulsely-heap');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = v8.writeHeapSnapshot(path.join(dir, `pulsely-${process.pid}-${Date.now()}.heapsnapshot`));
    fs.chmodSync(file, 0o600);
    const m = process.memoryUsage();
    rt.always(
      `[heap-snapshot] ${file} rssKB=${Math.round(m.rss / 1024)} heapUsedKB=${Math.round(m.heapUsed / 1024)} externalKB=${Math.round(m.external / 1024)} arrayBuffersKB=${Math.round(m.arrayBuffers / 1024)}`,
    );
  });
}

/** Parse the environment or exit 78 (EX_CONFIG): refuse to take traffic with a configuration we can't trust. */
export function configOrExit(env: NodeJS.ProcessEnv = process.env): Config {
  try {
    return parseEnv(env);
  } catch (err) {
    console.error(`[config] ${err instanceof EnvError ? err.message : errorMessage(err)}`);
    process.exit(78);
  }
}

export function listeningLine(name: string, rt: Runtime, server: http.Server): string {
  const c = rt.config;
  const address = server.address();
  const bound = typeof address === 'object' && address !== null ? address.port : c.PORT; // PORT=0 → an ephemeral port
  return `${name} listening on ${c.HOST}:${bound}${rt.options.tls ? ' (TLS)' : ''} pid=${process.pid} panel=${c.PULSELY_PANEL_MODE} db=${rt.hasDb ? 'yes' : 'no'} UV_THREADPOOL_SIZE=${c.UV_THREADPOOL_SIZE}`;
}

export function boot(entry: Entry): void {
  const c = configOrExit();
  let rt: Runtime;
  try {
    rt = buildRuntime(c);
  } catch (err) {
    console.error(`[config] ${err instanceof EnvError ? err.message : errorMessage(err)}`);
    process.exit(78);
  }
  const server = createV1Server(rt.options, entry.listener?.(rt.options, c));
  const lifecycle = createLifecycle({
    server,
    readinessDelayMs: c.PULSELY_READINESS_DRAIN_DELAY_MS,
    drainDeadlineMs: c.PULSELY_DRAIN_DEADLINE_MS,
    killGraceMs: c.PULSELY_KILL_GRACE_MS,
    closers: rt.closers,
    log: rt.always,
  });
  rt.attachLifecycle(lifecycle);
  installSignals(lifecycle, rt);
  server.listen(c.PORT, c.HOST, () => rt.always(listeningLine(entry.name, rt, server)));
}
