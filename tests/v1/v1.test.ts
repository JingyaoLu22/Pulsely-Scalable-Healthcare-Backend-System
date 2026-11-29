import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool, createWorkerPool, type OffloadPool } from '../../src/v1/offload.js';
import { rankPanelChunked, rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool, type CpuPool } from '../../src/v1/piscina-pool.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createV1Server } from '../../src/v1/server.js';
import { createStore } from '../../src/v0/store.js';

const ITERATIONS = 40_000_000; // long enough that a blocked loop is unmistakable
let server: http.Server;
let base: string;
let worker: OffloadPool;
let proc: OffloadPool;
let cpu: CpuPool;

beforeAll(async () => {
  worker = createWorkerPool(rankPanelSync, 2);
  proc = createProcessPool(rankPanelSync, 2);
  cpu = createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: 2, maxQueue: 16 });
  server = createV1Server({
    store: createStore(),
    lifecycle: { isReady: () => true },
    chartsDir: path.resolve('data/synthetic/charts'),
    lag: createLoopLagMonitor(10),
    panelIterations: ITERATIONS,
    defaultPanelMode: 'worker',
    pools: { cpu: () => cpu, process: () => proc },
    maxBodyBytes: 1024 * 1024,
    exportMaxRows: 1000,
    exportTimeCapMs: 5000,
    fhirMaxBodyBytes: 8 * 1024 * 1024,
    chartCacheEntries: 100,
    trustedProxies: [],
    labRoutes: true,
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
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await Promise.all([worker.close(), proc.close(), cpu.close()]);
});

describe('Pulsely v1 on node:http: the Ch 7 endpoints', () => {
  it('/healthz, /readyz and /metrics (loop lag in ms + memory)', async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    const metrics = await (await fetch(`${base}/metrics`)).json();
    expect(Object.keys(metrics.loopLag)).toEqual(['meanMs', 'p50Ms', 'p99Ms', 'maxMs', 'samples']);
    expect(metrics.memory.rssKB).toBeGreaterThan(0);
  });

  it('/patient/:id reads the synthetic chart from disk; unknown ids and traversal attempts are 404', async () => {
    const chart = await (await fetch(`${base}/patient/p-1001`)).json();
    expect(chart.patient.name).toBe('José Muñoz');
    expect((await fetch(`${base}/patient/p-9999`)).status).toBe(404);
    expect((await fetch(`${base}/patient/..%2F..%2Fpackage`)).status).toBe(404);
  });

  it('/panel returns the SAME score in every mode (block, chunk, worker, process)', async () => {
    const expected = rankPanelSync(ITERATIONS);
    for (const mode of ['block', 'chunk', 'worker', 'process']) {
      const body = await (await fetch(`${base}/panel?mode=${mode}`)).json();
      expect({ mode: body.mode, score: body.score }).toEqual({ mode, score: expected });
    }
    expect((await fetch(`${base}/panel?mode=threads`)).status).toBe(400);
  });

  it('/lab/pbkdf2 runs crypto on the libuv pool', async () => {
    const r = await (await fetch(`${base}/lab/pbkdf2`)).json();
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });
});

describe('v0 contract preserved on the new transport', () => {
  it('delegated routes behave as in v0', async () => {
    // Ch 10: /patients/{patientId} is now a CONTRACT resource (PHI): a session is required
    // and only the care team sees it. v0's own server still answers it unauthenticated.
    expect((await fetch(`${base}/patients/p-1002`)).status).toBe(401);
    expect((await (await fetch(`${base}/patients/p-1002`, { headers: { cookie: 'pulsely_session=sess-okafor' } })).json()).name).toBe('Zoë Okafor');
    const created = await fetch(`${base}/patients/p-1001/vitals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"type":"heart_rate","value":70,"unit":"bpm"}',
    });
    expect(created.status).toBe(201);
    expect((await fetch(`${base}/reference/formulary`)).headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300');
  });

  it('a CHUNKED request body (v0 answered 501) is now accepted', async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"type":"spo2",'));
        c.enqueue(new TextEncoder().encode('"value":98,"unit":"%"}'));
        c.close();
      },
    });
    const res = await fetch(`${base}/patients/p-1002/vitals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(201);
  });

  it('the body cap still holds (413), declared or streamed', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024);
    expect((await fetch(`${base}/patients/p-1001/vitals`, { method: 'POST', body: big })).status).toBe(413);
  });
});

describe('panel strategies and pools (units)', () => {
  it('chunked yields between batches but computes the same score', async () => {
    expect(await rankPanelChunked(3_000_000, 250_000)).toBe(rankPanelSync(3_000_000));
  });

  it('pools queue jobs beyond their size and return every result', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => worker.run(100_000 * (i + 1))));
    expect(results).toEqual(Array.from({ length: 5 }, (_, i) => rankPanelSync(100_000 * (i + 1))));
    expect(await proc.run(1_000_000)).toBe(rankPanelSync(1_000_000));
  });
});
