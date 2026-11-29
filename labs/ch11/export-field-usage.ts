/**
 * Ch 11 Ex 4: produce api/field-usage.json, the snapshot the contract guard reads.
 *
 * In production this is a scheduled export of /metrics.deprecations (a week of
 * traffic, say). Here a SYNTHETIC client fleet with a fixed mix drives an
 * in-process v1, so the snapshot is reproducible:
 *   portal-ios 4.2.0 (old: reads note) · portal-ios 4.3.0 (reads noteContent)
 *   portal-android 4.1.7 (old) · clinician-web 2.0.3 (old: reads AND sends note)
 *   clinician-web 2.1.0 (migrated) · unidentified callers (counted: conservative)
 *
 *   npx tsx labs/ch11/export-field-usage.ts [api/field-usage.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool } from '../../src/v1/offload.js';
import { rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool } from '../../src/v1/piscina-pool.js';
import { InProcessBuckets, RateLimiter } from '../../src/v1/rate-limit.js';
import { createV1Server } from '../../src/v1/server.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createStore } from '../../src/v0/store.js';

const out = process.argv[2] ?? 'api/field-usage.json';
const roomy = { capacity: 1e6, refillPerSec: 1e6 };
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
  labRoutes: false,
  pbkdf2Iterations: 1000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  maxHeaderBytes: 16 * 1024,
  log: () => {},
  rateLimiter: new RateLimiter(new InProcessBuckets(), { anon: { read: roomy, write: roomy }, user: { read: roomy, write: roomy }, partner: { read: roomy, write: roomy } }),
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`; // boundary-ok: TCP listen
const cookie = 'pulsely_session=sess-reyes';
const as = (client: string | undefined) => ({ cookie, 'content-type': 'application/json', ...(client ? { 'pulsely-client': client } : {}) });

// one encounter for the fleet to read and edit (created by a migrated client: not counted)
const created = await fetch(`${base}/encounters`, {
  method: 'POST',
  headers: as('clinician-web/2.1.0'),
  body: JSON.stringify({ patientId: 'p-1001', reason: 'Follow-up: BP check', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00Z' }),
});
const enc = (await created.json()).id as string;
let etag = created.headers.get('etag') ?? '"v1"';

const reads: Array<[string | undefined, number]> = [
  ['portal-ios/4.2.0', 30],
  ['portal-ios/4.3.0', 60],
  ['portal-android/4.1.7', 20],
  ['clinician-web/2.0.3', 15],
  ['clinician-web/2.1.0', 25],
  [undefined, 10],
];
for (const [client, n] of reads) for (let i = 0; i < n; i++) await (await fetch(`${base}/encounters/${enc}`, { headers: as(client) })).text();

// writers: the old web client still SENDS `note`; the new one sends `noteContent`
for (const [client, field] of [
  ['clinician-web/2.0.3', 'note'],
  ['clinician-web/2.1.0', 'noteContent'],
] as const) {
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${base}/encounters/${enc}`, {
      method: 'PUT',
      headers: { ...as(client), 'if-match': etag },
      body: JSON.stringify({ reason: 'Follow-up: BP check', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00Z', [field]: `${client} edit ${i}` }),
    });
    etag = res.headers.get('etag') ?? etag;
    await res.text();
  }
}

const metrics = await (await fetch(`${base.replace(/\/v1$/, '')}/metrics`)).json();
const snapshot = {
  $comment: 'Usage of deprecated fields, exported from /metrics.deprecations. The removal gate for the contract step of expand/contract (Ch 11 Ex 4, ADR-011 c): labs/tools/contract-guard.ts fails the build if a field listed here is removed from api/openapi.yaml while uses > 0.',
  exportedAt: new Date().toISOString(),
  source: 'labs/ch11/export-field-usage.ts: a synthetic client fleet with a fixed mix (no real traffic)',
  fields: metrics.deprecations,
};
fs.writeFileSync(out, `${JSON.stringify(snapshot, null, 2)}\n`);
console.log(`wrote ${out}`);
for (const [field, u] of Object.entries<{ direction: string; uses: number; byClient: Record<string, number> }>(metrics.deprecations))
  console.log(`  ${field} (${u.direction}): ${u.uses} uses  ${JSON.stringify(u.byClient)}`);
server.closeAllConnections();
server.close();
process.exit(0);
