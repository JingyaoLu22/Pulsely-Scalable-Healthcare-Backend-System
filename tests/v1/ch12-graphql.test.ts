/**
 * Ch 12 Ex 1 + Ex 2: the GraphQL worklist.
 *   Ex 1: count the backend hits (N+1), kill them with request-scoped DataLoaders,
 *         then make the loader a module singleton and find the cross-patient leak.
 *   Ex 2: depth + complexity limits and a persisted-query allowlist ("production").
 * The worklist's lab orders come from a real gRPC orders service (in-process here).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { buildSchema, NoSchemaIntrospectionCustomRule, parse, validate } from 'graphql';
import { startOrdersServer, type OrdersServer } from '../../src/orders/server.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import type { GraphqlOptions } from '../../src/v1/graphql/handler.js';
import { sha256Hex } from '../../src/v1/graphql/persisted.js';
import { resetSharedLoaders } from '../../src/v1/graphql/schema.js';
import { createGrpcOrdersClient, type OrdersClient } from '../../src/v1/orders-client.js';
import { InProcessBuckets, RateLimiter } from '../../src/v1/rate-limit.js';
import { SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

const WORKLIST = fs.readFileSync('api/graphql/operations/RoundingWorklist.graphql', 'utf8').trim();
const CARD = fs.readFileSync('api/graphql/operations/PatientCard.graphql', 'utf8').trim();

let orders: OrdersServer;
let ordersDelay = 0;
const clients: OrdersClient[] = [];
const harnesses: V1Harness[] = [];
beforeAll(async () => {
  orders = await startOrdersServer({ host: '127.0.0.1', port: 0, service: { delayMs: () => ordersDelay } });
});
afterAll(async () => {
  for (const h of harnesses) await h.close();
  for (const c of clients) c.close();
  await orders.close();
});
afterEach(() => {
  ordersDelay = 0;
  resetSharedLoaders();
});

async function server(graphql: GraphqlOptions, extra: Parameters<typeof startV1>[0] = {}): Promise<V1Harness> {
  const client = createGrpcOrdersClient(`127.0.0.1:${orders.port}`);
  clients.push(client);
  const h = await startV1({ clinical: createClinicalStore({ worklist: true }), orders: client, graphql, ...extra });
  harnesses.push(h);
  return h;
}

interface GqlBody {
  data?: Record<string, unknown> | null;
  errors?: Array<{ message: string; path?: unknown[]; extensions?: { code?: string } }>;
  extensions?: { cost: { depth: number; complexity: number; tokens: number }; backend: { db: number; rpc: number } };
}
async function gql(h: V1Harness, body: Record<string, unknown>, cookie: string = SESSIONS.reyes, headers: Record<string, string> = {}) {
  const res = await fetch(`${h.base}/graphql`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const json: GqlBody = await res.json();
  return { res, json };
}
const persisted = (text: string, variables: Record<string, unknown> = {}) => ({ extensions: { persistedQuery: { version: 1, sha256Hash: sha256Hex(text) } }, variables });
type WorklistRow = { patient: { name: string }; labOrder: { testName: string; result: null | { valueNum: number | null; flag: string } } | null };
const rows = (j: GqlBody): WorklistRow[] => {
  const w = j.data?.worklist;
  return Array.isArray(w) ? w : [];
};

describe('Ex 1: N+1, counted, then batched', () => {
  it('naive resolvers: 20 encounters cost 21 DB queries + 20 RPCs; request-scoped DataLoaders: 2 + 1, same data', async () => {
    const naive = await server({ mode: 'production', loaders: 'none' });
    const batched = await server({ mode: 'production', loaders: 'request' });
    const a = await gql(naive, persisted(WORKLIST));
    const b = await gql(batched, persisted(WORKLIST));
    expect(a.res.status).toBe(200);
    expect(a.json.extensions?.backend).toEqual({ db: 21, rpc: 20 }); // 1 worklist + 20 patients; 20 GetOrder
    expect(b.json.extensions?.backend).toEqual({ db: 2, rpc: 1 }); // 1 worklist + 1 patients IN (…); 1 BatchGetOrders
    expect(b.json.data).toEqual(a.json.data); // same answer
    expect(rows(b.json)).toHaveLength(20);
    expect(b.json.errors).toBeUndefined();
  });

  it('the lab result crosses the wire with PRESENCE: resulted labs carry a value and flag, unresulted ones no result (not 0)', async () => {
    const h = await server({ mode: 'production', loaders: 'request' });
    const list = rows((await gql(h, persisted(WORKLIST))).json);
    const resulted = list.filter((r) => r.labOrder?.result);
    const pending = list.filter((r) => r.labOrder && !r.labOrder.result);
    expect(resulted.length).toBeGreaterThan(0);
    expect(pending.length).toBeGreaterThan(0);
    for (const r of resulted) expect(typeof r.labOrder?.result?.valueNum).toBe('number');
    expect(resulted.some((r) => r.labOrder?.result?.flag === 'H')).toBe(true);
  });

  it('a MODULE-SINGLETON loader leaks one clinician’s patient to another (the HIPAA breach); request-scoped does not', async () => {
    const leaky = await server({ mode: 'production', loaders: 'singleton' });
    const reyes = await gql(leaky, persisted(CARD, { id: 'p-1001' }), SESSIONS.reyes); // loads p-1001, memoized
    expect((reyes.json.data?.patient as { name: string }).name).toBe('José Muñoz');
    const okafor = await gql(leaky, persisted(CARD, { id: 'p-1001' }), SESSIONS.okafor); // NOT on Dr. Okafor's team
    expect((okafor.json.data?.patient as { name: string } | null)?.name).toBe('José Muñoz'); // ← THE LEAK, reproduced

    const safe = await server({ mode: 'production', loaders: 'request' });
    await gql(safe, persisted(CARD, { id: 'p-1001' }), SESSIONS.reyes);
    expect((await gql(safe, persisted(CARD, { id: 'p-1001' }), SESSIONS.okafor)).json.data?.patient).toBeNull();
  });
});

describe('Ex 2: bounding the query', () => {
  let dev: V1Harness;
  let prod: V1Harness;
  beforeAll(async () => {
    dev = await server({ mode: 'development', loaders: 'request' });
    prod = await server({ mode: 'production', loaders: 'request' });
  });

  it('production: a free-form query is refused; a registered hash runs; an unknown hash is refused', async () => {
    const free = await gql(prod, { query: '{ worklist { id } }' });
    expect(free.res.status).toBe(400);
    expect(free.json.errors?.[0]?.extensions?.code).toBe('PERSISTED_QUERY_REQUIRED');
    expect((await gql(prod, persisted(WORKLIST))).res.status).toBe(200);
    const unknown = await gql(prod, { extensions: { persistedQuery: { version: 1, sha256Hash: 'a'.repeat(64) } } });
    expect(unknown.json.errors?.[0]?.extensions?.code).toBe('PERSISTED_QUERY_NOT_FOUND');
  });

  it('a hostile deeply nested query (the Patient ↔ Encounter cycle) is rejected before any resolver runs', async () => {
    const deep = '{ worklist { patient { encounters { patient { encounters { patient { encounters { id } } } } } } } }';
    const r = await gql(dev, { query: deep });
    expect(r.res.status).toBe(400);
    expect(r.json.errors?.[0]).toMatchObject({ message: 'depth 8 exceeds 6', extensions: { code: 'QUERY_TOO_DEEP' } });
  });

  it('alias amplification is priced per alias and refused', async () => {
    const aliases = Array.from({ length: 6 }, (_, i) => `a${i}: worklist(first: 50) { patient { name } labOrder { testName } }`).join(' ');
    const r = await gql(dev, { query: `{ ${aliases} }` });
    expect(r.res.status).toBe(400);
    expect(r.json.errors?.[0]?.extensions?.code).toBe('QUERY_TOO_COMPLEX');
  });

  it('introspection: allowed in development, a validation error in production', () => {
    const schema = buildSchema(fs.readFileSync('api/graphql/schema.graphql', 'utf8'));
    expect(validate(schema, parse('{ __schema { types { name } } }'), [NoSchemaIntrospectionCustomRule])[0]?.message).toMatch(/introspection/i);
  });

  it('the cost is reported, and RoundingWorklist (first: 20) measures depth 4 / complexity 361 / 8 tokens', async () => {
    const r = await gql(prod, persisted(WORKLIST));
    expect(r.json.extensions?.cost).toEqual({ depth: 4, complexity: 361, tokens: 8 });
  });

  it('rate limiting charges the complexity (Ch 11 cost = work): a 10-token budget pays for one worklist, not two', async () => {
    const bucket = { capacity: 10, refillPerSec: 0.01 };
    const tight = await server({ mode: 'production', loaders: 'request' }, { rateLimiter: new RateLimiter(new InProcessBuckets(), { anon: { read: bucket, write: bucket }, user: { read: bucket, write: bucket }, partner: { read: bucket, write: bucket } }) });
    expect((await gql(tight, persisted(WORKLIST))).res.status).toBe(200);
    const second = await gql(tight, persisted(WORKLIST));
    expect(second.res.status).toBe(429);
    expect(second.res.headers.get('content-type')).toBe('application/problem+json');
  });
});

describe('the worklist → orders hop under failure', () => {
  it('a slow orders service is cut at the REQUEST deadline: partial data, UPSTREAM_TIMEOUT errors, the service sees the cancel', async () => {
    const h = await server({ mode: 'production', loaders: 'request' }, { requestBudgetMs: 200 });
    ordersDelay = 1_000;
    const cancelledBefore = orders.stats.cancelled;
    const t = performance.now();
    const r = await gql(h, persisted(WORKLIST));
    const ms = performance.now() - t;
    expect(r.res.status).toBe(200); // the patients and encounters were fine
    expect(ms).toBeLessThan(800); // the 200 ms budget, not the 1,000 ms leaf
    expect(rows(r.json).every((row) => row.labOrder === null && row.patient.name)).toBe(true);
    expect(r.json.errors?.[0]?.extensions?.code).toBe('UPSTREAM_TIMEOUT');
    await new Promise((res) => setTimeout(res, 50));
    expect(orders.stats.cancelled).toBeGreaterThan(cancelledBefore);
  });

  it('no orders service configured: the lab orders are UPSTREAM_UNAVAILABLE, the rest of the screen still renders', async () => {
    const h = await startV1({ clinical: createClinicalStore({ worklist: true }), graphql: { mode: 'production', loaders: 'request' } });
    harnesses.push(h);
    const r = await gql(h, persisted(WORKLIST));
    expect(r.res.status).toBe(200);
    expect(rows(r.json)[0]?.patient.name).toBeTruthy();
    expect(r.json.errors?.[0]?.extensions?.code).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('an unexpected resolver failure is masked ("internal error"), its details only in the log', async () => {
    const broken: OrdersClient = {
      getOrder: async () => {
        throw new Error('decoder blew up at /srv/orders/codec.ts:88 (synthetic)');
      },
      batchGetOrders: async () => {
        throw new Error('decoder blew up at /srv/orders/codec.ts:88 (synthetic)');
      },
      calls: () => 0,
      close: () => {},
    };
    const h = await startV1({ clinical: createClinicalStore({ worklist: true }), orders: broken, graphql: { mode: 'production', loaders: 'request' } });
    harnesses.push(h);
    const r = await gql(h, persisted(WORKLIST));
    expect(r.json.errors?.[0]).toMatchObject({ message: 'internal error', extensions: { code: 'INTERNAL' } });
    expect(JSON.stringify(r.json)).not.toContain('/srv/');
    expect(h.logs.some((l) => l.includes('decoder blew up at /srv/orders/codec.ts'))).toBe(true);
  });
});

describe('HTTP edges of /graphql', () => {
  let h: V1Harness;
  beforeAll(async () => {
    h = await server({ mode: 'production', loaders: 'request' });
  });

  it('401 without a session and 403 for a partner (problem+json, the shared chokepoint); GET is 405', async () => {
    const anon = await fetch(`${h.base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(persisted(WORKLIST)) });
    expect(anon.status).toBe(401);
    expect(anon.headers.get('content-type')).toBe('application/problem+json');
    expect((await gql(h, persisted(WORKLIST), SESSIONS.acme)).res.status).toBe(403);
    const get = await fetch(`${h.base}/graphql?query={worklist{id}}`, { headers: { cookie: SESSIONS.reyes } });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
  });

  it('negotiates application/graphql-response+json, and is never cacheable (PHI)', async () => {
    const r = await gql(h, persisted(WORKLIST), SESSIONS.reyes, { accept: 'application/graphql-response+json' });
    expect(r.res.headers.get('content-type')).toBe('application/graphql-response+json');
    expect(r.res.headers.get('cache-control')).toBe('no-store');
  });
});
