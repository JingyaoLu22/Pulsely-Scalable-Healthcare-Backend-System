/**
 * Export integration tests against the LAB Postgres (Appendix A, port 5433).
 * Skipped automatically when the lab database isn't running.
 *   docker compose -f infrastructure/lab/compose.yaml up -d && psql … -f db/lab/ch08_schema.sql -f db/lab/ch08_seed.sql
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool } from '../../src/v1/offload.js';
import { rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool } from '../../src/v1/piscina-pool.js';
import { createV1Server } from '../../src/v1/server.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createStore } from '../../src/v0/store.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:5433/pulsely';
let db: pg.Pool | undefined;
let available = false;
let server: http.Server;
let base: string;

beforeAll(async () => {
  db = new pg.Pool({ connectionString: DATABASE_URL, max: 4, connectionTimeoutMillis: 1500 });
  try {
    const { rows } = await db.query("SELECT count(*)::int AS n FROM lab.encounters WHERE provider_id = 'c-okafor'");
    available = rows[0].n === 20_000;
  } catch {
    available = false;
  }
  if (!available) return;
  server = createV1Server({
    store: createStore(),
    lifecycle: { isReady: () => true },
    chartsDir: path.resolve('data/synthetic/charts'),
    lag: createLoopLagMonitor(10),
    panelIterations: 1000,
    defaultPanelMode: 'block',
    pools: { cpu: () => createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: 1, maxQueue: 1 }), process: () => createProcessPool(rankPanelSync, 1) },
    maxBodyBytes: 1024 * 1024,
    db,
    exportMaxRows: 15_000, // c-okafor has 20,000 rows → one test exceeds this on purpose
    exportTimeCapMs: 10_000,
    exportMaxConcurrent: 1,
    fhirMaxBodyBytes: 1024 * 1024,
    chartCacheEntries: 10,
    trustedProxies: [],
    labRoutes: false,
    pbkdf2Iterations: 1000,
    headersTimeoutMs: 10_000,
    requestTimeoutMs: 30_000,
    keepAliveTimeoutMs: 5_000,
    maxHeaderBytes: 16 * 1024,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await db?.end();
});

const okafor = { cookie: 'pulsely_session=sess-okafor' };
// the audit table is APPEND-ONLY (as it must be), so every run needs fresh request ids
const runId = Date.now().toString(36);
const auditFor = async (requestId: string) =>
  (await db!.query('SELECT actor_id, action, detail FROM lab.audit_events WHERE request_id = $1', [requestId])).rows;
/** The audit row is written as the export's LAST step, so it also signals "slot released". */
const waitForAudit = async (requestId: string) => {
  for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const rows = await auditFor(requestId);
    if (rows.length) return rows;
  }
  throw new Error(`no audit row for ${requestId}`);
};

describe('GET /exports/encounters (lab Postgres)', () => {
  it('401 without a session', async (ctx) => {
    if (!available) return ctx.skip();
    expect((await fetch(`${base}/exports/encounters`)).status).toBe(401);
  });

  it('streams gzip NDJSON scoped to the SESSION’s provider, and audits the bulk read', async (ctx) => {
    if (!available) return ctx.skip();
    const res = await fetch(`${base}/exports/encounters?provider_id=c-reyes`, {
      headers: { ...okafor, 'accept-encoding': 'gzip', 'x-request-id': `test-export-cap-${runId}` },
    });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    // The row cap fires after the 200 + headers went out, so the server DESTROYS the
    // stream mid-body (the partial-response trade-off, Ch 8 §7) and gzip decoding
    // fails at the end. Keep what arrived before the error.
    let text = '';
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += value;
      }
    } catch {
      /* truncated on purpose */
    }
    const lines = text.split('\n').filter((l) => l.endsWith('}'));
    // the provider comes from the SESSION (c-okafor), never ?provider_id=c-reyes
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => JSON.parse(l).id > 5_000_000)).toBe(true); // c-okafor's ids
    await new Promise((r) => setTimeout(r, 200));
    const audit = await auditFor(`test-export-cap-${runId}`);
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe('c-okafor');
    expect(audit[0].detail.outcome).toBe('row-cap'); // 20,000 rows > cap of 15,000
  });

  it('caps CONCURRENT exports: the second one gets 429 + Retry-After while the first is streaming', async (ctx) => {
    if (!available) return ctx.skip();
    const ac = new AbortController();
    const first = await fetch(`${base}/exports/encounters`, { headers: { ...okafor, 'x-request-id': `test-export-conc-${runId}` }, signal: ac.signal });
    await first.body!.getReader().read(); // the first export is now in flight
    const second = await fetch(`${base}/exports/encounters`, { headers: okafor });
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBe('5');
    ac.abort();
    await waitForAudit(`test-export-conc-${runId}`); // the slot is released when the first export ends
    const third = await fetch(`${base}/exports/encounters`, { headers: { ...okafor, 'x-request-id': `test-export-conc2-${runId}` } });
    expect(third.status).toBe(200);
    await third.body!.cancel();
    await waitForAudit(`test-export-conc2-${runId}`); // leave the single slot free for the next test
  });

  it('a client abort destroys the cursor and DISCARDS the connection (no leak)', async (ctx) => {
    if (!available) return ctx.skip();
    const before = db!.totalCount;
    const ac = new AbortController();
    const res = await fetch(`${base}/exports/encounters`, { headers: { ...okafor, 'x-request-id': `test-export-abort-${runId}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    await reader.read(); // receive the first chunk, then hang up
    ac.abort();
    await new Promise((r) => setTimeout(r, 300));
    const audit = await auditFor(`test-export-abort-${runId}`);
    expect(audit[0]?.detail.outcome).toBe('client-aborted');
    const active = await db!.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'SELECT id, patient_id%' AND state = 'active'");
    expect(active.rows[0].n).toBe(0); // the server-side query is gone too
    expect(db!.totalCount).toBeLessThanOrEqual(before + 1);
  });
});
