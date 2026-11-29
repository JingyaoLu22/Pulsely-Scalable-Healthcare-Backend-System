/**
 * Ch 12 Ex 3 (increment A): the internal gRPC call, its deadline, and its wire identity.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generate } from '../../labs/tools/gen-proto.js';
import { compare, loadShape, type ProtoShape } from '../../labs/tools/proto-guard.js';
import { loadOrdersProto, ORDERS_PROTO } from '../../src/orders/proto.js';
import { startOrdersServer, type OrdersServer } from '../../src/orders/server.js';
import { runWithContext } from '../../src/v1/context.js';
import { seedOrders } from '../../src/v1/domain/orders.js';
import { LabOrderNode } from '../../src/v1/graphql/schema.js';
import { createGrpcOrdersClient, type OrdersClient } from '../../src/v1/orders-client.js';
import { ProblemError } from '../../src/lib/problem.js';

const seed = seedOrders();
const resulted = seed.find((o) => o.code === '4548-4' && o.result && o.result.valueNum > o.result.referenceHigh);
const pending = seed.find((o) => o.kind === 'lab' && !o.result);

let server: OrdersServer;
let client: OrdersClient;
let delay = 0;
beforeAll(async () => {
  server = await startOrdersServer({ host: '127.0.0.1', port: 0, service: { delayMs: () => delay } });
  client = createGrpcOrdersClient(`127.0.0.1:${server.port}`, { defaultBudgetMs: 250 });
});
afterAll(async () => {
  client.close();
  await server.close();
});

describe('the contract is the IDL, both ends generated from it', () => {
  it('src/generated is exactly what `npm run gen:proto` produces from proto/ (no hand edits, no drift)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsely-gen-'));
    generate(tmp);
    const list = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(path.join(dir, e.name)).map((f) => path.join(e.name, f)) : [e.name])).sort();
    expect(list(tmp)).toEqual(list('src/generated'));
    for (const f of list(tmp)) expect(fs.readFileSync(path.join(tmp, f), 'utf8'), f).toBe(fs.readFileSync(path.join('src/generated', f), 'utf8'));
  });
});

describe('GetOrder / BatchGetOrders over the wire', () => {
  it('a resulted lab carries value + reference; an unresulted one has NO valueNum key at all (presence, not 0)', async () => {
    const r = await client.getOrder(resulted?.id ?? '');
    expect(r).toMatchObject({ id: resulted?.id, testName: resulted?.display, valueNum: resulted?.result?.valueNum, referenceHigh: resulted?.result?.referenceHigh });
    const p = await client.getOrder(pending?.id ?? '');
    expect(p?.status).toBeDefined();
    expect(p && 'valueNum' in p).toBe(false);
  });

  it('NOT_FOUND → null; a malformed id → INVALID_ARGUMENT; one batch call returns every known id', async () => {
    expect(await client.getOrder('ffffffff-ffff-7fff-8fff-ffffffffffff')).toBeNull();
    await expect(client.getOrder('not-a-uuid')).rejects.toThrow(/INVALID_ARGUMENT|id must be/);
    const ids = seed.slice(0, 30).map((o) => o.id);
    const before = server.stats.calls.BatchGetOrders ?? 0;
    const got = await client.batchGetOrders([...ids, 'ffffffff-ffff-7fff-8fff-ffffffffffff']);
    expect(got.size).toBe(30);
    expect((server.stats.calls.BatchGetOrders ?? 0) - before).toBe(1);
  });
});

describe('deadline propagation (book §3)', () => {
  it('the call inherits what is LEFT of the request deadline: a 1 s leaf under a 150 ms budget fails at ~150 ms, and the server cancels', async () => {
    delay = 1_000;
    const cancelled = server.stats.cancelled;
    const t = performance.now();
    const err = await runWithContext(() => client.getOrder(resulted?.id ?? '').catch((e: unknown) => e), { requestId: 'r', deadline: Date.now() + 150 });
    const ms = performance.now() - t;
    delay = 0;
    expect(err).toBeInstanceOf(ProblemError);
    expect(err instanceof ProblemError ? err.type : '').toBe('upstream-timeout');
    expect(ms).toBeGreaterThanOrEqual(140);
    expect(ms).toBeLessThan(600);
    await new Promise((r) => setTimeout(r, 30));
    expect(server.stats.cancelled).toBe(cancelled + 1); // the leaf STOPPED working on it
  });

  it('outside any request, calls still get a bounded default deadline (never "wait forever")', async () => {
    delay = 1_000;
    const t = performance.now();
    await expect(client.getOrder(resulted?.id ?? '')).rejects.toBeInstanceOf(ProblemError);
    delay = 0;
    expect(performance.now() - t).toBeLessThan(700); // the 250 ms default, not the 1 s leaf
  });
});

describe('wire identity: tags, not names (Ex 3)', () => {
  it('a RENUMBERED server + the published client: the reference limit is read as the value, silently (H becomes N)', async () => {
    const renumbered = await startOrdersServer({ host: '127.0.0.1', port: 0, protoDir: path.resolve('labs/ch12/protos/renumbered') });
    const old = createGrpcOrdersClient(`127.0.0.1:${renumbered.port}`);
    try {
      const wire = await old.getOrder(resulted?.id ?? ''); // no error anywhere
      expect(wire?.valueNum).toBe(resulted?.result?.referenceHigh);
      expect(wire?.referenceHigh).toBe(resulted?.result?.valueNum);
      expect(wire ? new LabOrderNode(wire).result?.flag : undefined).toBe('N'); // truth: H
    } finally {
      old.close();
      await renumbered.close();
    }
  });

  it('the guard: published OK, a rename OK (wire-compatible), a renumber and a reserved-tag reuse are BREAKING', () => {
    const baseline: ProtoShape = JSON.parse(fs.readFileSync('proto/baseline.json', 'utf8'));
    const breaking = (dir: string) => compare(baseline, loadShape(ORDERS_PROTO, dir)).filter((f) => f.level === 'breaking').map((f) => f.message);
    expect(breaking('proto')).toEqual([]);
    expect(breaking('labs/ch12/protos/renamed')).toEqual([]);
    expect(breaking('labs/ch12/protos/renumbered')).toHaveLength(2);
    expect(breaking('labs/ch12/protos/reserved-reused')).toEqual(['pulsely.orders.v1.Order.critical_flag uses RESERVED number 12']);
  });

  it('why the guard exists: the runtime loader accepts a field that reuses a reserved number', () => {
    expect(() => loadOrdersProto(ORDERS_PROTO, path.resolve('labs/ch12/protos/reserved-reused'))).not.toThrow();
  });
});
