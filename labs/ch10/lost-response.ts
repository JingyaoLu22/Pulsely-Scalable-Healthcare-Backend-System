/**
 * Ch 10 §1 / Ex 2 drill: "a network hiccup becomes a money bug".
 *
 * A biller submits N claims. The clearinghouse takes `--latency` ms; the client
 * gives up after `--client-timeout` ms (shorter), so every first response is
 * LOST from the client's point of view: the server did the work, the client
 * never heard. The client then does what clients do. It retries, under the
 * book's retry contract:
 *   timeout (unknown outcome) → retry with backoff + jitter
 *   409 + Retry-After          → wait that long, retry (the first is still running)
 *   5xx                        → retry with backoff
 *   any other 4xx              → stop (the request is wrong; retrying can't fix it)
 *
 * Same client, two endpoints:
 *   naive   POST /lab/claims/naive  the Ch 9 shape: no Idempotency-Key
 *   keyed   POST /claims            Ch 10: Idempotency-Key, one key per LOGICAL submission
 * and we count what the payer would see: clearinghouse submissions.
 *
 *   npx tsx labs/ch10/lost-response.ts [--claims 10] [--latency 300] [--client-timeout 200]
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { AddressInfo } from 'node:net';
import { createClearinghouse } from '../../src/v1/clearinghouse.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { IdempotencyStore } from '../../src/v1/idempotency.js';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool } from '../../src/v1/offload.js';
import { rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool } from '../../src/v1/piscina-pool.js';
import { createV1Server } from '../../src/v1/server.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createStore } from '../../src/v0/store.js';

const { values } = parseArgs({
  options: {
    claims: { type: 'string', default: '10' },
    latency: { type: 'string', default: '300' },
    'client-timeout': { type: 'string', default: '200' },
    'max-attempts': { type: 'string', default: '6' },
  },
});
const N = Number(values.claims);
const LATENCY = Number(values.latency);
const CLIENT_TIMEOUT = Number(values['client-timeout']);
const MAX_ATTEMPTS = Number(values['max-attempts']);
const COOKIE = 'pulsely_session=sess-reyes';

async function run(mode: 'naive' | 'keyed') {
  const clinical = createClinicalStore();
  const clearinghouse = createClearinghouse(LATENCY);
  const server = createV1Server({
    store: createStore(),
    lifecycle: { isReady: () => true },
    chartsDir: path.resolve('data/synthetic/charts'),
    lag: createLoopLagMonitor(10),
    panelIterations: 1000,
    defaultPanelMode: 'block',
    pools: { cpu: () => createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: 1, maxQueue: 1 }), process: () => createProcessPool(rankPanelSync, 1) },
    maxBodyBytes: 64 * 1024,
    exportMaxRows: 10,
    exportTimeCapMs: 1000,
    fhirMaxBodyBytes: 1024,
    chartCacheEntries: 10,
    trustedProxies: [],
    labRoutes: true,
    pbkdf2Iterations: 1000,
    headersTimeoutMs: 10_000,
    requestTimeoutMs: 30_000,
    keepAliveTimeoutMs: 5_000,
    maxHeaderBytes: 16 * 1024,
    log: () => {},
    clinical,
    clearinghouse,
    idempotency: new IdempotencyStore(),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo; // boundary-ok: TCP listen
  const base = `http://127.0.0.1:${port}`;

  const encounters: string[] = [];
  for (let i = 0; i < N; i++) {
    const res = await fetch(`${base}/encounters`, {
      method: 'POST',
      headers: { cookie: COOKIE, 'content-type': 'application/json' },
      body: JSON.stringify({ patientId: 'p-1001', reason: `Visit ${i + 1}`, durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00Z' }),
    });
    const id = (await res.json()).id;
    // Ch 14: signed-before-billed
    await fetch(`${base}/encounters/${id}/signature`, { method: 'POST', headers: { cookie: COOKIE, 'if-match': res.headers.get('etag') ?? '' } });
    encounters.push(id);
  }

  const trail: string[][] = [];
  const outcomes = await Promise.all(
    encounters.map(async (encounterId, i) => {
      const key = randomUUID(); // ONE key per logical submission, reused by every retry of it
      const steps: string[] = [];
      trail[i] = steps;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        let res: Response;
        try {
          res = await fetch(`${base}${mode === 'naive' ? '/lab/claims/naive' : '/claims'}`, {
            method: 'POST',
            headers: { cookie: COOKIE, 'content-type': 'application/json', ...(mode === 'keyed' ? { 'idempotency-key': key } : {}) },
            body: JSON.stringify({ encounterId, cptCode: '99213', units: 1, chargeAmountCents: 9_000 }),
            // the last attempt is patient: the network "recovered"
            signal: AbortSignal.timeout(attempt === MAX_ATTEMPTS ? 10_000 : CLIENT_TIMEOUT),
          });
        } catch {
          steps.push('timeout');
          await sleep(backoff(attempt));
          continue;
        }
        steps.push(String(res.status) + (res.headers.get('idempotent-replayed') ? '(replay)' : ''));
        if (res.status === 201) return 'ok';
        if (res.status === 409) {
          await sleep(Number(res.headers.get('retry-after') ?? '1') * 1000);
          continue;
        }
        if (res.status >= 500) {
          await sleep(backoff(attempt));
          continue;
        }
        return `gave up on ${res.status}`;
      }
      return 'exhausted';
    }),
  );
  await sleep(LATENCY + 100); // let any still-running server-side submission finish before counting
  server.closeAllConnections();
  server.close();
  const perEncounter = encounters.map((id) => clinical.listClaims().filter((c) => c.encounterId === id).length);
  return { outcomes, trail, claims: clinical.listClaims().length, submissions: clearinghouse.submissions().length, perEncounter };
}

/** Exponential backoff with FULL jitter: a fleet that retried in lockstep would hammer us in waves. */
const backoff = (attempt: number) => Math.random() * Math.min(1000, 50 * 2 ** attempt);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log(`lost-response drill: ${N} logical claim submissions, clearinghouse ${LATENCY} ms, client timeout ${CLIENT_TIMEOUT} ms, ≤ ${MAX_ATTEMPTS} attempts`);
console.log(`node ${process.version} · ${new Date().toISOString()}\n`);
for (const mode of ['naive', 'keyed'] as const) {
  const r = await run(mode);
  console.log(`── ${mode === 'naive' ? 'naive  POST /lab/claims/naive (no key, the Ch 9 shape)' : 'keyed  POST /claims + Idempotency-Key (Ch 10)'}`);
  console.log(`   client saw success:          ${r.outcomes.filter((o) => o === 'ok').length}/${N}`);
  console.log(`   claims recorded by Pulsely:  ${r.claims}   (intended: ${N})`);
  console.log(`   clearinghouse submissions:   ${r.submissions}   (what the PAYER sees)`);
  console.log(`   claims per encounter:        ${r.perEncounter.join(' ')}`);
  console.log(`   attempts, claim #1:          ${(r.trail[0] ?? []).join(' → ')}`);
  console.log(`   attempts, claim #2:          ${(r.trail[1] ?? []).join(' → ')}\n`);
}
process.exit(0);
