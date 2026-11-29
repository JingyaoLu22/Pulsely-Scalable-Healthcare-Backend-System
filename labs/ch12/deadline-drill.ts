/**
 * Ch 12 Ex 3 (deadline half): the edge's deadline, propagated across a REAL
 * process boundary. `npm run start:orders` (slowed on purpose) and
 * `npm run start:v1` (PULSELY_ORDERS_ADDR, PULSELY_REQUEST_BUDGET_MS) run as two
 * processes; the worklist is fetched through v1's GraphQL endpoint.
 *
 *   npx tsx labs/ch12/deadline-drill.ts [--delay 1500] [--budget 300]
 *
 * Contrast: the same call made with NO deadline (raw generated client) waits for
 * the slow leaf in full; that is the "missing deadline" outage of book §6.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as grpc from '@grpc/grpc-js';
import { loadOrdersProto } from '../../src/orders/proto.js';
import { sha256Hex } from '../../src/v1/graphql/persisted.js';
import { seedOrders } from '../../src/v1/domain/orders.js';

const { values } = parseArgs({ options: { delay: { type: 'string', default: '1500' }, budget: { type: 'string', default: '300' } } });
const DELAY = Number(values.delay);
const BUDGET = Number(values.budget);
const ORDERS_PORT = 3261;
const V1_PORT = 3262;
const WORKLIST = fs.readFileSync('api/graphql/operations/RoundingWorklist.graphql', 'utf8').trim();

function start(script: string, env: Record<string, string>, out: string[]): ChildProcess {
  const child = spawn(path.resolve('node_modules/.bin/tsx'), [script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (d: Buffer) => out.push(...d.toString().trim().split('\n')));
  child.stderr?.on('data', (d: Buffer) => out.push(...d.toString().trim().split('\n')));
  return child;
}
const until = async (ok: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await ok().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('did not start');
};

const ordersLog: string[] = [];
const v1Log: string[] = [];
const ordersProc = start('src/orders/main.ts', { PULSELY_ORDERS_PORT: String(ORDERS_PORT), PULSELY_LAB_ORDERS_DELAY_MS: String(DELAY) }, ordersLog);
const v1Proc = start('src/v1/main.ts', { PORT: String(V1_PORT), HOST: '127.0.0.1', PULSELY_QUIET: '1', PULSELY_ORDERS_ADDR: `127.0.0.1:${ORDERS_PORT}`, PULSELY_REQUEST_BUDGET_MS: String(BUDGET) }, v1Log);
try {
  await until(async () => ordersLog.some((l) => l.includes('listening')));
  await until(async () => (await fetch(`http://127.0.0.1:${V1_PORT}/healthz`)).ok);
  console.log(`deadline drill · two processes: orders service (+${DELAY} ms per call, pid ${ordersProc.pid}) and v1 (budget ${BUDGET} ms, pid ${v1Proc.pid}) · node ${process.version}\n`);

  // 1. through the edge: the worklist with a slow orders service
  const t = performance.now();
  const res = await fetch(`http://127.0.0.1:${V1_PORT}/graphql`, {
    method: 'POST',
    headers: { cookie: 'pulsely_session=sess-reyes', 'content-type': 'application/json' },
    body: JSON.stringify({ extensions: { persistedQuery: { version: 1, sha256Hash: sha256Hex(WORKLIST) } } }),
  });
  const body = await res.json();
  const ms = performance.now() - t;
  const rows: Array<{ patient: { name: string }; labOrder: unknown }> = body.data?.worklist ?? [];
  const codes = new Set((body.errors ?? []).map((e: { extensions?: { code?: string } }) => e.extensions?.code));
  console.log(`1. GraphQL worklist through v1, budget ${BUDGET} ms, orders service slowed to ${DELAY} ms:`);
  console.log(`   HTTP ${res.status} in ${ms.toFixed(0)} ms · ${rows.length} encounters, ${rows.filter((r) => r.patient?.name).length} with their patient, ${rows.filter((r) => r.labOrder === null).length} lab orders null · errors: ${[...codes].join(', ')} (${(body.errors ?? []).length})`);

  // 2. the orders service's view: it saw the cancel and stopped
  await new Promise((r) => setTimeout(r, DELAY + 200));
  console.log(`2. orders service log: ${ordersLog.filter((l) => l.includes('cancelled')).length} call(s) cancelled by the caller`);
  for (const l of ordersLog.filter((x) => x.includes('cancelled')).slice(0, 2)) console.log(`   ${l}`);

  // 3. the same RPC without any deadline: the caller waits for the slow leaf in full
  const proto = loadOrdersProto();
  const raw = new proto.pulsely.orders.v1.OrderService(`127.0.0.1:${ORDERS_PORT}`, grpc.credentials.createInsecure());
  const id = seedOrders()[0]?.id ?? '';
  for (const [label, options] of [
    ['NO deadline', () => ({})],
    [`deadline ${BUDGET} ms`, () => ({ deadline: new Date(Date.now() + BUDGET) })], // computed at CALL time: a deadline is absolute
  ] as const) {
    const s = performance.now();
    const outcome = await new Promise<string>((resolve) => raw.getOrder({ id }, options(), (err) => resolve(err ? grpc.status[err.code] : 'OK')));
    console.log(`3. raw GetOrder, ${label.padEnd(16)} → ${outcome.padEnd(17)} after ${(performance.now() - s).toFixed(0)} ms`);
  }
  raw.close();
} finally {
  v1Proc.kill('SIGTERM');
  ordersProc.kill('SIGTERM');
}
