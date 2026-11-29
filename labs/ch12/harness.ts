/** Start an in-process Pulsely v1 for the Ch 12 labs (roomy rate limits unless one is passed). */
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool } from '../../src/v1/offload.js';
import { rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool } from '../../src/v1/piscina-pool.js';
import { InProcessBuckets, RateLimiter } from '../../src/v1/rate-limit.js';
import { createV1Server, type V1ServerOptions } from '../../src/v1/server.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createStore } from '../../src/v0/store.js';

const roomy = { capacity: 1e9, refillPerSec: 1e9 };

export async function startLabV1(extra: Partial<V1ServerOptions> = {}): Promise<{ base: string; server: http.Server; logs: string[]; close(): Promise<void> }> {
  const logs: string[] = [];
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
    log: (l) => logs.push(l),
    rateLimiter: new RateLimiter(new InProcessBuckets(), { anon: { read: roomy, write: roomy }, user: { read: roomy, write: roomy }, partner: { read: roomy, write: roomy } }),
    ...extra,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, // boundary-ok: TCP listen
    server,
    logs,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
}
