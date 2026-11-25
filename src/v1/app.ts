/**
 * Pulsely v1 on Node's `http` module (Ch 7). No framework yet: Express is
 * Ch 13, and frameworks hide exactly the mechanics this chapter studies.
 *
 * New in v1 (the Ch 7 increment):
 *   GET /panel[?mode=block|chunk|worker|process]  risk-stratified panel (CPU-bound stub)
 *   GET /patient/:id                              chart read from disk (async fs → libuv pool)
 *   GET /metrics                                  loop lag p50/p99/max since the last scrape, + process meters
 *   GET /lab/pbkdf2                               lab-only (PULSELY_LAB_ROUTES=1): async crypto on the libuv pool
 * Added in Ch 8:
 *   GET  /exports/encounters                      streamed NDJSON(+gzip) from a pg cursor (needs a DB + lab session)
 *   GET  /lab/exports/encounters/naive            lab-only: the buffer-everything version (OOM demo)
 *   POST /fhir/bundles/analyze?mode=main|clone|transfer   offload drill (piscina, transferList)
 *   every request runs inside an AsyncLocalStorage context (request id, actor)
 *   /panel?mode=worker now uses the bounded piscina pool
 * Everything else (/healthz, /readyz, /patients/..., vitals, chart, documents,
 * formulary) is DELEGATED to v0's createApp. Same domain logic, new transport.
 * node:http now owns framing, keep-alive, pipelining order, chunked bodies
 * (v0 answered 501), timeouts and output backpressure.
 */
import { pbkdf2 } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp as createV0App, type AppLifecycle, type AppOptions } from '../v0/app.js';
import { resolveClient } from '../v0/forwarded.js';
import type { HttpResponse, ParsedRequest } from '../v0/http1.js';
import type { Store } from '../v0/store.js';
import type pg from 'pg';
import { sessionFromCookie } from '../v0/lab-sessions.js';
import { contextLine, currentContext, runWithContext } from './context.js';
import { naiveEncounterExport, streamEncounterExport } from './exports.js';
import { analyzeFhirBundle, FHIR_MODES, type FhirMode } from './fhir.js';
import type { LoopLagMonitor } from './loop-lag.js';
import { LruCache } from './lru.js';
import type { OffloadPool } from './offload.js';
import { rankPanelChunked, rankPanelSync } from './panel.js';
import type { CpuPool } from './piscina-pool.js';

export const PANEL_MODES = ['block', 'chunk', 'worker', 'process'] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

export interface V1Options {
  store: Store;
  lifecycle: AppLifecycle;
  appOptions?: AppOptions;
  /** Directory of synthetic chart files `<patientId>.json`. */
  chartsDir: string;
  lag: LoopLagMonitor;
  panelIterations: number;
  /** What /panel does without ?mode= (the strategy we ship, Ch 7 Ex 4). */
  defaultPanelMode: PanelMode;
  /** Lazily created off-loop pools: piscina threads (Ch 8) and Ch 7's child processes. */
  pools: { cpu: () => CpuPool; process: () => OffloadPool };
  maxBodyBytes: number;
  /** Optional Postgres (Ch 8, borrowed on credit): enables /exports/encounters. */
  db?: pg.Pool;
  exportMaxRows: number;
  exportTimeCapMs: number;
  /**
   * Concurrent exports per process (default 4). Each one pins a cursor and a pg
   * connection for up to the time cap; without a cap a handful of slow readers
   * (book §8: "slowloris on the read side") take the whole DB pool.
   */
  exportMaxConcurrent?: number;
  /** Larger cap for the FHIR bundle route only. */
  fhirMaxBodyBytes: number;
  /** Bounded chart cache size (Ch 8 Ex 3's fix). */
  chartCacheEntries: number;
  /** LAB ONLY (Ch 8 Ex 3): plant a leak on /patient/:id. */
  leak?: 'none' | 'unbounded-map' | 'buffer';
  trustedProxies: readonly string[];
  labRoutes: boolean;
  pbkdf2Iterations: number;
  log: (line: string) => void;
}

const PATIENT_FILE = /^\/patient\/(p-\d{4})$/; // strict allow-list: user input becomes a FILE PATH here
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

// ── LAB-ONLY planted leaks (Ch 8 Ex 3). Module-level, on purpose: that is the bug. ──
/** "Cache" keyed by the FULL URL: every distinct query string adds a forever-entry. */
const leakyChartCache = new Map<string, unknown>();
/** "Keep a copy of each response for debugging": Buffers live OUTSIDE the V8 heap. */
const leakyResponseCopies: Buffer[] = [];

export function createV1Handler(o: V1Options): (req: IncomingMessage, res: ServerResponse) => void {
  const v0 = createV0App(o.store, o.lifecycle, o.appOptions);
  const chartCache = new LruCache<string, Buffer>(o.chartCacheEntries); // the bounded fix
  const exportMaxConcurrent = o.exportMaxConcurrent ?? 4;
  let activeExports = 0;

  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://pulsely.invalid');
    const route = `${req.method} ${url.pathname}`;
    const incomingId = String(req.headers['x-request-id'] ?? '');
    const work = runWithContext(
      () =>
        handle(req, res, url)
          .catch((err: Error) => {
            o.log(contextLine(`[error] ${route} ${err.stack ?? err}`));
            if (!res.headersSent) send(res, { status: 500, body: { error: 'internal error' } });
            else res.destroy(err);
          })
          .finally(() => o.log(contextLine(`[req] ${route} → ${res.statusCode}`))),
      REQUEST_ID.test(incomingId) ? { requestId: incomingId } : {},
    );
    o.lifecycle.track?.(work); // the drain waits for the handler (audit included), not just the response
  };

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { pathname } = url;
    let m: RegExpExecArray | null;

    if (pathname === '/panel' && req.method === 'GET') {
      const mode = (url.searchParams.get('mode') ?? o.defaultPanelMode) as PanelMode;
      if (!PANEL_MODES.includes(mode)) return send(res, { status: 400, body: { error: `mode must be one of ${PANEL_MODES.join(', ')}` } });
      const started = performance.now();
      const score = await rankPanel(mode);
      return send(res, { status: 200, body: { score, mode, computeMs: Math.round(performance.now() - started) } });
    }

    if ((m = PATIENT_FILE.exec(pathname)) && req.method === 'GET') {
      const id = m[1]!;
      try {
        // Bounded LRU keyed by patient id (cardinality ≤ patients, size ≤ maxEntries).
        let data = chartCache.get(id);
        if (!data) {
          data = await fs.readFile(path.join(o.chartsDir, `${id}.json`)); // libuv POOL thread; this thread stays free
          chartCache.set(id, data);
        }
        if (o.leak === 'unbounded-map') leakyChartCache.set(req.url ?? '', JSON.parse(data.toString('utf8'))); // ← THE LEAK
        if (o.leak === 'buffer') leakyResponseCopies.push(Buffer.from(data)); // ← THE BUFFER LEAK
        return send(res, { status: 200, raw: data, contentType: 'application/json' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return send(res, { status: 404, body: { error: 'chart not found' } });
        throw err;
      }
    }

    if (pathname === '/metrics' && req.method === 'GET') {
      const mem = process.memoryUsage();
      return send(res, {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          loopLag: o.lag.snapshot({ reset: true }), // since the previous scrape
          // arrayBuffers ⊂ external: Buffer/ArrayBuffer backing stores live OUTSIDE the V8 heap (Ch 8 Ex 3)
          memory: { rssKB: kb(mem.rss), heapUsedKB: kb(mem.heapUsed), externalKB: kb(mem.external), arrayBuffersKB: kb(mem.arrayBuffers) },
          uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE ?? 4),
        },
      });
    }

    if (pathname === '/exports/encounters' && req.method === 'GET') {
      if (!o.db) return send(res, { status: 503, body: { error: 'exports need a database (DATABASE_URL)' } });
      const session = sessionFromCookie(req.headers.cookie);
      if (!session) return send(res, { status: 401, body: { error: 'sign in required' } });
      const ctx = currentContext();
      if (ctx) ctx.actorId = session.clinicianId; // every log line and audit row from here on names the actor
      if (activeExports >= exportMaxConcurrent) {
        return send(res, { status: 429, headers: { 'Retry-After': '5' }, body: { error: `at most ${exportMaxConcurrent} concurrent exports; retry later` } });
      }
      activeExports++;
      try {
        // provider_id is DERIVED from the authenticated identity, never read from the query string
        return await streamEncounterExport(req, res, session.clinicianId, { pool: o.db, maxRows: o.exportMaxRows, timeCapMs: o.exportTimeCapMs, log: o.log });
      } finally {
        activeExports--;
      }
    }

    if (o.labRoutes && pathname === '/lab/exports/encounters/naive' && req.method === 'GET') {
      if (!o.db) return send(res, { status: 503, body: { error: 'needs a database' } });
      const session = sessionFromCookie(req.headers.cookie);
      if (!session) return send(res, { status: 401, body: { error: 'sign in required' } });
      return naiveEncounterExport(res, session.clinicianId, { pool: o.db, maxRows: 0, timeCapMs: 0, log: o.log });
    }

    if (pathname === '/fhir/bundles/analyze' && req.method === 'POST') {
      const mode = (url.searchParams.get('mode') ?? 'transfer') as FhirMode;
      if (!FHIR_MODES.includes(mode)) return send(res, { status: 400, body: { error: `mode must be one of ${FHIR_MODES.join(', ')}` } });
      const body = await readBody(req, res, o.fhirMaxBodyBytes);
      if (body === null) return;
      const started = performance.now();
      const result = await analyzeFhirBundle(body, mode, o.pools.cpu());
      return send(res, { status: 200, body: { mode, bytes: body.byteLength, ms: Math.round(performance.now() - started), ...result } });
    }

    if (o.labRoutes && pathname === '/lab/pbkdf2' && req.method === 'GET') {
      // Async API, but it runs on one of the libuv pool's threads (default 4).
      const started = performance.now();
      await new Promise<void>((resolve, reject) =>
        pbkdf2('synthetic-password', 'synthetic-salt', o.pbkdf2Iterations, 32, 'sha256', (e) => (e ? reject(e) : resolve())),
      );
      return send(res, { status: 200, body: { ms: Math.round(performance.now() - started) } });
    }

    // ── everything else: v0's domain handlers, adapted ─────────────────────
    const body = await readBody(req, res, o.maxBodyBytes);
    if (body === null) return; // already answered (413)
    const parsed = toParsedRequest(req, url, body);
    const client = resolveClient(req.socket.remoteAddress, parsed.headers, 'encrypted' in req.socket, o.trustedProxies);
    return sendV0(res, v0(parsed, { clientIp: client.clientIp, protocol: client.protocol }));
  }

  async function rankPanel(mode: PanelMode): Promise<number> {
    switch (mode) {
      case 'block':
        return rankPanelSync(o.panelIterations); // the Ch 7 §1 incident: blocks the loop
      case 'chunk':
        return rankPanelChunked(o.panelIterations); // fix (a)
      case 'worker':
        return o.pools.cpu().run<number>('rankPanelSync', o.panelIterations); // fix (b): bounded piscina pool
      case 'process':
        return o.pools.process().run(o.panelIterations); // fix (c)
    }
  }

  /**
   * Read the request body with a hard cap (Ch 2 §8). An oversized body gets 413
   * WITHOUT closing the connection: we keep reading and DISCARDING the rest, so
   * the client finishes its upload and actually reads the 413. Closing a socket
   * with unread data makes the kernel send RST, and the client sees EPIPE/
   * ECONNRESET instead of our answer (the lingering-close lesson, Ch 3). The
   * discard is bounded: past 4× the cap we destroy the socket.
   */
  function readBody(req: IncomingMessage, res: ServerResponse, cap: number): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      const tooBig = () => send(res, { status: 413, body: { error: `body exceeds ${cap} bytes` } });
      const discardBudget = 4 * cap;
      let discarded = 0;
      const discard = (chunk: Buffer) => {
        discarded += chunk.length;
        if (discarded > discardBudget) req.destroy(); // an abusive uploader: stop paying for it
      };
      if (Number(req.headers['content-length'] ?? 0) > cap) {
        tooBig(); // refuse BEFORE buffering anything
        req.on('data', discard);
        return resolve(null);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return discard(chunk);
        size += chunk.length;
        if (size > cap) {
          // chunked bodies have no declared length: enforce while reading
          rejected = true;
          chunks.length = 0;
          tooBig();
          return resolve(null);
        }
        chunks.push(chunk);
      });
      req.on('end', () => !rejected && resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
}

function toParsedRequest(req: IncomingMessage, url: URL, body: Buffer): ParsedRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return {
    method: req.method ?? 'GET',
    target: req.url ?? '/',
    path: url.pathname,
    query: url.search.slice(1),
    version: req.httpVersion === '1.0' ? 'HTTP/1.0' : 'HTTP/1.1',
    headers,
    body,
    keepAlive: true, // node:http manages persistence itself
  };
}

function sendV0(res: ServerResponse, r: HttpResponse): void {
  res.statusCode = r.status;
  for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
  res.end(r.body ?? ''); // node:http sets a BYTE-accurate Content-Length for a Buffer
}

function send(
  res: ServerResponse,
  r: { status: number; body?: unknown; raw?: Buffer; contentType?: string; headers?: Record<string, string>; close?: boolean },
): void {
  res.statusCode = r.status;
  res.setHeader('Content-Type', r.contentType ?? 'application/json');
  for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
  if (r.close) res.setHeader('Connection', 'close');
  res.end(r.raw ?? JSON.stringify(r.body));
}

const kb = (b: number) => Math.round(b / 1024);
