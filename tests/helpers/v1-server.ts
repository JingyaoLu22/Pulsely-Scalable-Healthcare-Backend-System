/**
 * Start a real v1 server (node:http) on an ephemeral port for HTTP-level tests.
 * The Ch 10 collaborators (clinical store, idempotency store, clearinghouse) are
 * returned so a test can look BEHIND the contract: "exactly one claim exists",
 * "the clearinghouse saw one submission".
 */
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createClearinghouse, type Clearinghouse } from '../../src/v1/clearinghouse.js';
import { createClinicalStore, type ClinicalStore } from '../../src/v1/clinical-store.js';
import { IdempotencyStore } from '../../src/v1/idempotency.js';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool } from '../../src/v1/offload.js';
import { rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool, type CpuPool } from '../../src/v1/piscina-pool.js';
import { InProcessBuckets, RateLimiter, type RatePolicy } from '../../src/v1/rate-limit.js';
import { createV1Server, type V1ServerOptions } from '../../src/v1/server.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createStore } from '../../src/v0/store.js';
import { createExpressApp, type ExpressAppOptions } from '../../src/express/app.js';
import { AppModule } from '../../src/nest/app.module.js';
import { createNestApp } from '../../src/nest/create.js';

/** Which pipeline serves the requests: the hand-written node:http dispatch (Ch 7), Express (Ch 13), NestJS (Ch 14). */
export type Transport = 'node' | 'express' | 'nest';

export interface V1Harness {
  base: string;
  server: http.Server;
  clinical: ClinicalStore;
  idempotency: IdempotencyStore;
  clearinghouse: Clearinghouse;
  logs: string[];
  close(): Promise<void>;
}

/**
 * Tests about OTHER behaviour (idempotency bursts, contract scenarios) must not
 * trip the Ch 11 limiter by accident: they get budgets no test reaches. The
 * rate-limit tests pass their own `rateLimiter` with the real or a tiny policy.
 */
const roomy = { capacity: 1_000_000, refillPerSec: 1_000_000 };
export const UNLIMITED: RatePolicy = { anon: { read: roomy, write: roomy }, user: { read: roomy, write: roomy }, partner: { read: roomy, write: roomy } };

export interface V1Fixture {
  options: V1ServerOptions;
  clinical: ClinicalStore;
  idempotency: IdempotencyStore;
  clearinghouse: Clearinghouse;
  logs: string[];
  /** closes the lazily created worker pool, if a test made one */
  closePools(): Promise<void>;
}

/** The test options without a server (Ch 13: supertest drives an Express `app` directly). */
export function v1Options(overrides: Partial<V1ServerOptions> = {}): V1Fixture {
  const clinical = overrides.clinical ?? createClinicalStore();
  const idempotency = overrides.idempotency ?? new IdempotencyStore();
  const clearinghouse = overrides.clearinghouse ?? createClearinghouse(5);
  const logs: string[] = [];
  let cpu: CpuPool | undefined;
  const options: V1ServerOptions = {
    store: createStore(),
    lifecycle: { isReady: () => true },
    chartsDir: path.resolve('data/synthetic/charts'),
    lag: createLoopLagMonitor(10),
    panelIterations: 1000,
    defaultPanelMode: 'block',
    pools: { cpu: () => (cpu ??= createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: 1, maxQueue: 4 })), process: () => createProcessPool(rankPanelSync, 1) },
    maxBodyBytes: 64 * 1024,
    exportMaxRows: 10,
    exportTimeCapMs: 1000,
    fhirMaxBodyBytes: 1024 * 1024,
    chartCacheEntries: 10,
    trustedProxies: [],
    labRoutes: false,
    pbkdf2Iterations: 1000,
    headersTimeoutMs: 10_000,
    requestTimeoutMs: 30_000,
    keepAliveTimeoutMs: 5_000,
    maxHeaderBytes: 16 * 1024,
    log: (line) => logs.push(line),
    rateLimiter: new RateLimiter(new InProcessBuckets(), UNLIMITED),
    ...overrides,
    clinical,
    idempotency,
    clearinghouse,
  };
  return { options, clinical, idempotency, clearinghouse, logs, closePools: async () => void (await cpu?.close()) };
}

export async function startV1(overrides: Partial<V1ServerOptions> = {}, transport: Transport = 'node', express: ExpressAppOptions = {}): Promise<V1Harness> {
  const { options, clinical, idempotency, clearinghouse, logs, closePools } = v1Options(overrides);
  let nest: Awaited<ReturnType<typeof createNestApp>> | undefined;
  if (transport === 'nest') nest = await createNestApp(AppModule.fromOptions(options, express));
  const server = nest ? createV1Server(options, nest.listener) : transport === 'express' ? createV1Server(options, createExpressApp(options, express).app) : createV1Server(options);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo; // boundary-ok: listen() on a TCP port always yields an AddressInfo
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    clinical,
    idempotency,
    clearinghouse,
    logs,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await nest?.app.close();
      await closePools();
    },
  };
}

export const SESSIONS = {
  reyes: 'pulsely_session=sess-reyes', // care team p-1001, p-1003; the rendering provider of the encounters this session schedules
  okafor: 'pulsely_session=sess-okafor', // care team p-1002
  nakamura: 'pulsely_session=sess-nakamura', // COVERING on p-1001, p-1003: sees Reyes's encounters, may not bill them
  acme: 'pulsely_session=sess-acme-labs', // Ch 11: an integration PARTNER (reference lab): sees the orders routed to it, nothing clinical
} as const;

export const ENCOUNTER = {
  patientId: 'p-1001',
  reason: 'Follow-up: BP check (home readings high)',
  durationMinutes: 20,
  scheduledFor: '2026-12-01T09:00:00-05:00',
};

/**
 * Ch 14: SIGNED-BEFORE-BILLED. A test that bills needs a signed encounter: create
 * one, then sign the version just read (If-Match = the ETag the create returned).
 * `prefix` is '/v1' or '' (the deprecated alias). Returns the encounter id.
 */
export async function signedEncounter(base: string, o: { cookie?: string; prefix?: string; body?: unknown } = {}): Promise<string> {
  const cookie = o.cookie ?? SESSIONS.reyes;
  const prefix = o.prefix ?? '/v1';
  const created = await fetch(`${base}${prefix}/encounters`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(o.body ?? ENCOUNTER) });
  if (created.status !== 201) throw new Error(`create encounter: ${created.status} ${await created.text()}`);
  const { id } = (await created.json()) as { id: string };
  const signed = await fetch(`${base}${prefix}/encounters/${id}/signature`, { method: 'POST', headers: { cookie, 'if-match': created.headers.get('etag') ?? '' } });
  if (signed.status !== 200) throw new Error(`sign encounter: ${signed.status} ${await signed.text()}`);
  return id;
}
