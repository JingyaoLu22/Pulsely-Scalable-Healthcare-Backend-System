/**
 * Ch 12 Ex 1: "turn on query logging and COUNT the DB hits", then batch, then break it.
 *
 *   npx tsx labs/ch12/n-plus-one.ts [--runs 30] [--rpc-ms 2]
 *
 * The rounding worklist (20 encounters + patients + lab orders/results from the
 * orders service over gRPC), resolved three ways:
 *   none       one patient query and one GetOrder RPC per encounter (the N+1)
 *   request    request-scoped DataLoaders (1 patients query, 1 BatchGetOrders)
 *   singleton  one loader for every request (the cross-clinician leak)
 * `--rpc-ms` adds latency per orders-service call (a network hop that costs something).
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { startOrdersServer } from '../../src/orders/server.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { sha256Hex } from '../../src/v1/graphql/persisted.js';
import { resetSharedLoaders, type LoaderMode } from '../../src/v1/graphql/schema.js';
import { createGrpcOrdersClient } from '../../src/v1/orders-client.js';
import { startLabV1 } from './harness.js';

const { values } = parseArgs({ options: { runs: { type: 'string', default: '30' }, 'rpc-ms': { type: 'string', default: '2' } } });
const RUNS = Number(values.runs);
const RPC_MS = Number(values['rpc-ms']);
const WORKLIST = fs.readFileSync('api/graphql/operations/RoundingWorklist.graphql', 'utf8').trim();
const CARD = fs.readFileSync('api/graphql/operations/PatientCard.graphql', 'utf8').trim();
const reyes = 'pulsely_session=sess-reyes';
const okafor = 'pulsely_session=sess-okafor';

const orders = await startOrdersServer({ host: '127.0.0.1', port: 0, service: { delayMs: () => RPC_MS } });
const client = createGrpcOrdersClient(`127.0.0.1:${orders.port}`);
const post = (base: string, text: string, variables: Record<string, unknown>, cookie: string) =>
  fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ extensions: { persistedQuery: { version: 1, sha256Hash: sha256Hex(text) } }, variables }),
  }).then((r) => r.json());

console.log(`N+1 drill · RoundingWorklist (first: 20) · orders service over gRPC, +${RPC_MS} ms per call · ${RUNS} runs per mode · node ${process.version}\n`);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
let firstData = '';
for (const mode of ['none', 'request'] as LoaderMode[]) {
  const v1 = await startLabV1({ clinical: createClinicalStore({ worklist: true }), orders: client, graphql: { mode: 'production', loaders: mode } });
  const before = orders.stats.calls;
  const snapshot = { ...before };
  const t: number[] = [];
  let last: { data?: unknown; extensions?: { backend: { db: number; rpc: number } } } = {};
  for (let i = 0; i < RUNS; i++) {
    const s = performance.now();
    last = await post(v1.base, WORKLIST, {}, reyes);
    t.push(performance.now() - s);
  }
  const served = (orders.stats.calls.GetOrder ?? 0) - (snapshot.GetOrder ?? 0) + (orders.stats.calls.BatchGetOrders ?? 0) - (snapshot.BatchGetOrders ?? 0);
  const data = JSON.stringify(last.data);
  if (!firstData) firstData = data;
  console.log(`── loaders: ${mode}`);
  console.log(`   backend per request: ${last.extensions?.backend.db} DB queries + ${last.extensions?.backend.rpc} RPCs   (orders service handled ${served / RUNS} calls/request)`);
  console.log(`   latency median ${median(t).toFixed(1)} ms   same data as 'none': ${data === firstData ? 'yes' : 'NO'}`);
  await v1.close();
}

// the query log of ONE request in each mode
for (const mode of ['none', 'request'] as LoaderMode[]) {
  const v1 = await startLabV1({ clinical: createClinicalStore({ worklist: true }), orders: client, graphql: { mode: 'development', loaders: mode } });
  // development mode lets us ask for 3 rows to keep the log short
  const res = await fetch(`${v1.base}/graphql`, {
    method: 'POST',
    headers: { cookie: reyes, 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ worklist(first: 3) { id patient { name } labOrder { testName } } }' }),
  }).then((r) => r.json());
  console.log(`\nquery log, worklist(first: 3), loaders=${mode}: ${res.extensions.backend.db} DB + ${res.extensions.backend.rpc} RPC`);
  for (const line of res.extensions.backend.log as string[]) console.log(`   ${line}`);
  await v1.close();
}

console.log('\nthe singleton-loader leak (PatientCard p-1001; Dr. Okafor is NOT on p-1001’s care team):');
for (const mode of ['request', 'singleton'] as LoaderMode[]) {
  resetSharedLoaders();
  const v1 = await startLabV1({ clinical: createClinicalStore({ worklist: true }), orders: client, graphql: { mode: 'production', loaders: mode } });
  const a = await post(v1.base, CARD, { id: 'p-1001' }, reyes);
  const b = await post(v1.base, CARD, { id: 'p-1001' }, okafor);
  console.log(`   loaders=${mode.padEnd(9)} Dr. Reyes sees ${JSON.stringify(a.data.patient?.name ?? null)}; then Dr. Okafor sees ${JSON.stringify(b.data.patient?.name ?? null)}${b.data.patient ? '   ← LEAK' : ''}`);
  await v1.close();
}
client.close();
await orders.close();
