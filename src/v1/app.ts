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
 * Added in Ch 9: the parse gate (bodies, query params, env).
 * Added in Ch 10 (APIs as contracts, api/openapi.yaml):
 *   the CONTRACT resources (src/v1/resources.ts): patients, encounters (ETag,
 *   If-None-Match → 304, If-Match → 412/428), appointment slots + booking,
 *   claims (Idempotency-Key, replay-safe), keyset pagination on every collection;
 *   ONE error chokepoint: every error leaves as application/problem+json;
 *   X-Request-Id on every response (= the problem's `instance`, = the log key);
 *   405 + Allow for a known path with the wrong method; 406 when Accept excludes JSON;
 *   /metrics counts responses by ROUTE TEMPLATE × status family, plus idempotency outcomes;
 *   POST /lab/claims/naive (lab-only): the unprotected claim POST for the lost-response drill.
 * Added in Ch 11 (API evolution at scale, ADR-011):
 *   the contract is served under /v1; the Ch 10 unversioned paths are a DEPRECATED
 *   ALIAS (Deprecation + Sunset + Link headers, counted on /metrics.apiVersions);
 *   GET /v1/orders[/{id}] (clinicians and integration partners), GET /v1/search/patients;
 *   keyset pagination with HMAC-signed, scoped cursors and allow-listed sorts;
 *   declared query schemas on every route, parsed before the handler;
 *   per-principal token-bucket rate limiting (tiers, read/write budgets, cost
 *   weights, 429 + Retry-After, RateLimit-* on every contract response);
 *   the note → noteContent expand phase with a deprecated-field usage metric.
 * Added in Ch 12 (beyond REST, ADR-012a/b):
 *   POST /graphql: the client-shaped worklist (request-scoped DataLoaders, depth and
 *   complexity limits, persisted-query allowlist, cost-based rate limiting);
 *   the worklist's lab orders come from the ORDERS SERVICE over gRPC, with the
 *   request's absolute deadline (set here, at the edge) propagated to every call;
 *   POST /v1/webhooks/claims: the signed, replay-safe claim-status webhook.
 * Everything else (/healthz, /readyz, vitals, chart, documents, formulary) is
 * DELEGATED to v0's createApp. node:http owns framing, keep-alive, pipelining
 * order, chunked bodies, timeouts and output backpressure.
 */
import { pbkdf2, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp as createV0App, type AppLifecycle, type AppOptions } from '../v0/app.js';
import { resolveClient } from '../v0/forwarded.js';
import type { HttpResponse, ParsedRequest } from '../v0/http1.js';
import type { Store } from '../v0/store.js';
import type pg from 'pg';
import { z } from 'zod';
import { errnoCode, errorMessage, errorStack, toError } from '../lib/errors.js';
import { ProblemError } from '../lib/problem.js';
import { principalFromCookie } from '../v0/lab-sessions.js';
import { requireActor } from './actor.js';
import { createClearinghouse, type Clearinghouse } from './clearinghouse.js';
import { createClinicalStore, type ClinicalStore } from './clinical-store.js';
import { contextLine, runWithContext } from './context.js';
import type { ReasonGate } from './contracts/encounters.js';
import { CursorCodec } from './cursor.js';
import { DeprecationTracker } from './deprecations.js';
import { PatientIdSchema } from './domain/ids.js';
import { PANEL_MODES, type LeakMode, type PanelMode } from './env.js';
import { naiveEncounterExport, streamEncounterExport } from './exports.js';
import { analyzeFhirBundle, FHIR_MODES, type FhirMode } from './fhir.js';
import { readBody, requireJsonAcceptable, writeProblem } from './http.js';
import { IdempotencyStore } from './idempotency.js';
import type { LoopLagMonitor } from './loop-lag.js';
import { LruCache } from './lru.js';
import type { OffloadPool } from './offload.js';
import { rankPanelChunked, rankPanelSync } from './panel.js';
import type { CpuPool } from './piscina-pool.js';
import { createGraphqlHandler, type GraphqlOptions } from './graphql/handler.js';
import type { OrdersClient } from './orders-client.js';
import { ClaimWebhookInbox, type WebhookSecrets } from './webhooks.js';
import { InProcessBuckets, RateLimiter, rateLimitHeaders, type Tier } from './rate-limit.js';
import { contractRouter, naiveSubmitClaim, type ResourceDeps } from './resources.js';
import { composeServices, type AppServices } from '../modules/compose.js';
import type { SlotStore } from '../modules/scheduling/slot-store.js';
import { InMemoryEncounterStore, type EncounterStore } from '../modules/encounters/encounter-store.js';
import { InMemoryPatientDirectory, type PatientDirectory } from '../modules/patients/patient-directory.js';
import { claimsProblem } from '../modules/claims/http/problems.js';
import { Router, type RouteMatch, type RouteMeta } from './router.js';

export { PANEL_MODES, type PanelMode } from './env.js';

export interface V1Options {
  /** Ch 17: where slots and bookings live (the scheduling port). Absent: this process's memory. */
  slotStore?: SlotStore;
  /** Ch 19: where encounters live (the encounter port). Absent: `clinical`, this process's memory. */
  encounterStore?: EncounterStore;
  /** Ch 19: where v1 reads patients (the directory port). Absent: `store`, v0's in-memory directory. */
  patientDirectory?: PatientDirectory;
  /** Ch 14: the deprecated-field usage tracker, shared with the Nest controllers. Absent: a new one. */
  deprecations?: DeprecationTracker;
  /** Ch 14: the use cases, built elsewhere (the Nest container). Absent: hand-wired here (composeServices). */
  services?: AppServices;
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
  leak?: LeakMode;
  /** LAB ONLY (Ch 9 Ex 4): which `reason` check POST /encounters uses (default: safe). */
  reasonGate?: ReasonGate;
  /** Encounters, claims and slots (Ch 9-10); a fresh in-memory store by default. */
  clinical?: ClinicalStore;
  /** Idempotency keys for POST /claims (Ch 10); a fresh in-memory store (24 h TTL) by default. */
  idempotency?: IdempotencyStore;
  /** The claims clearinghouse (Ch 10 stub, 50 ms per submission by default). */
  clearinghouse?: Clearinghouse;
  /**
   * Signs keyset cursors (Ch 11). Every instance behind one load balancer must share
   * the secret (PULSELY_CURSOR_SECRET), or a cursor from one is refused by the other.
   * Default: a random per-process secret.
   */
  cursors?: CursorCodec;
  /** Per-principal token buckets (Ch 11). Default: in-process store, DEFAULT_RATE_POLICY. */
  rateLimiter?: RateLimiter;
  /** Ch 12: every request's ABSOLUTE deadline is arrival + this (default 2000 ms); gRPC calls inherit what is left. */
  requestBudgetMs?: number;
  /** Ch 12: the orders service (gRPC client). Absent: the worklist's lab orders are reported unavailable. */
  orders?: OrdersClient;
  /** Ch 12: POST /graphql. Default: production mode (registered operations only), request-scoped loaders. */
  graphql?: GraphqlOptions;
  /**
   * Ch 12: the clearinghouse's signed claim-status webhook. Without secrets the
   * route answers 503 (a receiver that can't verify must not accept). `inbox` may be
   * injected (tests); by default one is created over the clinical store.
   */
  webhooks?: { clearinghouse: WebhookSecrets; inbox?: ClaimWebhookInbox; postingLatencyMs?: number };
  trustedProxies: readonly string[];
  labRoutes: boolean;
  pbkdf2Iterations: number;
  log: (line: string) => void;
}

const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The deprecation lifecycle of the Ch 10 UNVERSIONED paths (ADR-011 c):
 * announced 2026-11-29 (RFC 9745 `Deprecation: @<epoch>`), sunset 2027-05-31
 * (RFC 8594) at the earliest, and only once /metrics.apiVersions.unversioned is ~0.
 */
const DEPRECATED_SINCE = `@${Date.parse('2026-11-29T00:00:00Z') / 1000}`;
const SUNSET = new Date('2027-05-31T23:59:59Z').toUTCString();
const VERSIONING_DOCS = 'https://pulsely.example/docs/api/versioning';
const STATUS_FAMILIES = ['2xx', '3xx', '4xx', '5xx'] as const;
type Family = (typeof STATUS_FAMILIES)[number];

// ── LAB-ONLY planted leaks (Ch 8 Ex 3). Module-level, on purpose: that is the bug. ──
/** "Cache" keyed by the FULL URL: every distinct query string adds a forever-entry. */
const leakyChartCache = new Map<string, unknown>();
/** "Keep a copy of each response for debugging": Buffers live OUTSIDE the V8 heap. */
const leakyResponseCopies: Buffer[] = [];

/**
 * What a second transport needs to serve the same Pulsely (Ch 13: the Express
 * service mounts these as its own middleware links instead of this file's dispatcher).
 */
export interface V1Services {
  deps: ResourceDeps;
  contract: Router;
  ops: Router;
  graphql: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** The Ch 11 token bucket as a pipeline link (throws 429 / 503). */
  rateLimit: (req: IncomingMessage, res: ServerResponse, route: RouteMeta) => void;
  /** Response counters by route template × status family (served on /metrics). */
  count: (label: string, status: number) => void;
  apiVersions: { v1: number; unversioned: number };
  /** ADR-011 c: the deprecated unversioned alias's headers. */
  markDeprecated: (res: ServerResponse, pathname: string) => void;
  /** The v0 domain routes (health, readiness, vitals, chart, documents, formulary), adapted. */
  delegateToV0: (req: IncomingMessage, res: ServerResponse, url: URL, requestId: string) => Promise<void>;
  /** The problem+json chokepoint (Ch 10). */
  fail: (res: ServerResponse, err: unknown, requestId: string, route: string) => void;
}

export function createV1Handler(o: V1Options): (req: IncomingMessage, res: ServerResponse) => void {
  return createV1(o).handler;
}

export function createV1(o: V1Options): { handler: (req: IncomingMessage, res: ServerResponse) => void; services: V1Services } {
  const v0 = createV0App(o.store, o.lifecycle, o.appOptions);
  const chartCache = new LruCache<string, Buffer>(o.chartCacheEntries); // the bounded fix
  const exportMaxConcurrent = o.exportMaxConcurrent ?? 4;
  let activeExports = 0;
  const clinical = o.clinical ?? createClinicalStore();
  const encounterStore = o.encounterStore ?? new InMemoryEncounterStore(clinical);
  const patientDirectory = o.patientDirectory ?? new InMemoryPatientDirectory(o.store);
  const deps: ResourceDeps = {
    store: o.store,
    clinical,
    idempotency: o.idempotency ?? new IdempotencyStore(),
    // Ch 14: the use cases, hand-wired (the Nest service builds the same graph with a container)
    services:
      o.services ??
      composeServices({
        store: o.store,
        clinical,
        clearinghouse: o.clearinghouse ?? createClearinghouse(),
        log: o.log,
        ...(o.slotStore ? { slots: o.slotStore } : {}),
        encounterStore: encounterStore,
        patientDirectory: patientDirectory,
      }),
    cursors: o.cursors ?? CursorCodec.ephemeral(),
    deprecations: o.deprecations ?? new DeprecationTracker(),
    webhooks: undefined,
    maxBodyBytes: o.maxBodyBytes,
    reasonGate: o.reasonGate ?? 'safe',
  };
  if (o.webhooks)
    deps.webhooks = {
      secrets: o.webhooks.clearinghouse,
      inbox: o.webhooks.inbox ?? new ClaimWebhookInbox(deps.clinical, { postingLatencyMs: o.webhooks.postingLatencyMs ?? 0, log: o.log }),
      log: o.log,
    };
  const limiter = o.rateLimiter ?? new RateLimiter(new InProcessBuckets());
  const apiVersions = { v1: 0, unversioned: 0 }; // the dashboard that gates the sunset

  // §5: label by route TEMPLATE + status family, never by raw path (one series per
  // route, not one per encounter id). Cumulative counters since start.
  const responses = new Map<string, Record<Family, number>>();
  const count = (label: string, status: number) => {
    let row = responses.get(label);
    if (!row) responses.set(label, (row = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }));
    const family = STATUS_FAMILIES[Math.floor(status / 100) - 2];
    if (family) row[family]++;
  };

  const contract = contractRouter(deps);
  const ops = opsRouter(); // no autoHead: a HEAD on /exports would run a whole DB cursor for nothing
  const graphql = createGraphqlHandler(
    {
      patients: patientDirectory,
      encounters: encounterStore,
      orders: o.orders,
      maxBodyBytes: o.maxBodyBytes,
      // cost is work (ADR-011 b): GraphQL charges by measured complexity, from the read budget
      charge: (req, res, tokens) => rateLimit(req, res, { template: '/graphql', cost: tokens, budget: 'read', onLimiterFailure: 'open' }),
      log: o.log,
    },
    o.graphql ?? { mode: 'production', loaders: 'request' },
  );

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://pulsely.invalid');
    const route = `${req.method} ${url.pathname}`;
    const inbound = String(req.headers['x-request-id'] ?? '');
    // Adopt a well-formed id from upstream (the edge sets one), else mint one. It goes
    // on EVERY response, so a screenshot of any error names the exact log lines.
    const requestId = REQUEST_ID.test(inbound) ? inbound : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const meta = { label: `${req.method} (no route)`, requestId };
    const work = runWithContext(
      () =>
        handle(req, res, url, meta)
          .catch((err: unknown) => fail(res, err, requestId, route))
          .finally(() => {
            count(meta.label, res.statusCode);
            o.log(contextLine(`[req] ${route} → ${res.statusCode}`));
          }),
      { requestId, deadline: Date.now() + (o.requestBudgetMs ?? 2_000) }, // ONE countdown for the whole call tree
    );
    o.lifecycle.track?.(work); // the drain waits for the handler (audit included), not just the response
  };

  return {
    handler,
    services: { deps, contract, ops, graphql, rateLimit, count, apiVersions, markDeprecated, delegateToV0, fail },
  };

  /** ADR-011 c: same contract, but on its way out. Tell the caller, machine-readably. */
  function markDeprecated(res: ServerResponse, pathname: string): void {
    res.setHeader('Deprecation', DEPRECATED_SINCE);
    res.setHeader('Sunset', SUNSET);
    res.setHeader('Link', `</v1${pathname}>; rel="successor-version", <${VERSIONING_DOCS}>; rel="deprecation"`);
  }

  /** v0's domain handlers, adapted to node:http (the Part I code, kept). */
  async function delegateToV0(req: IncomingMessage, res: ServerResponse, url: URL, requestId: string): Promise<void> {
    const body = await readBody(req, o.maxBodyBytes); // 413 → the chokepoint
    const parsed = toParsedRequest(req, url, body);
    const client = resolveClient(req.socket.remoteAddress, parsed.headers, 'encrypted' in req.socket, o.trustedProxies);
    sendV0(res, v0(parsed, { clientIp: client.clientIp, protocol: client.protocol, requestId }));
  }

  /**
   * THE error chokepoint (Ch 10 §4, Ex 4). Every error any v1 route raises ends
   * here, and leaves as application/problem+json:
   *   ProblemError → its registered type/status (a known, mapped outcome, usually 4xx)
   *   anything else → a generic 500. The stack goes to the LOG under the request
   *   id; the client gets the id and nothing about our internals.
   */
  function fail(res: ServerResponse, thrown: unknown, requestId: string, route: string): void {
    const err = claimsProblem(thrown) ?? thrown; // Ch 14: a Claims domain error is a known outcome, mapped in ONE table
    const known = err instanceof ProblemError;
    if (!known || err.status >= 500) o.log(contextLine(`[error] ${route} ${errorStack(err)}`));
    if (!res.headersSent) return writeProblem(res, known ? err : new ProblemError('internal', 'An unexpected error occurred.'), requestId);
    // Mid-stream (an export): the status line is already gone. The only honest
    // signal left is an abrupt close, which the client sees as a truncated body.
    res.destroy(toError(err));
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, meta: { label: string; requestId: string }): Promise<void> {
    const method = req.method ?? 'GET';
    const run = (r: RouteMatch) => r.run({ req, res, url, params: r.params });

    // ── the contract: /v1/…, or the deprecated unversioned alias of it ──────
    const versioned = url.pathname.startsWith('/v1/');
    const contractPath = versioned ? url.pathname.slice('/v1'.length) : url.pathname;
    const template = contract.templateFor(contractPath);
    if (template) {
      // Label BEFORE matching: a 405 or 406 on a known route is that route's 4xx, not "no route".
      meta.label = `${method} ${versioned ? '/v1' : ''}${template}`;
      apiVersions[versioned ? 'v1' : 'unversioned']++;
      if (!versioned) markDeprecated(res, url.pathname);
      const resource = contract.match(method, contractPath); // throws 405 + Allow
      if (resource) {
        rateLimit(req, res, resource.meta); // 429 + Retry-After; RateLimit-* on every response
        Router.authenticate(req, resource.meta); // Ch 13: identity BEFORE validation (401/403 before any 400)
        // The server never guesses: Accept without JSON → 406. Not for DELETE: its
        // success is a 204 with NO representation, so there is nothing to negotiate.
        if (method !== 'DELETE') requireJsonAcceptable(req);
        return run(resource); // query schema (400) → handler
      }
    }
    if (versioned) throw new ProblemError('not-found', `no resource at ${url.pathname}`);

    // ── GraphQL (Ch 12): its own contract (api/graphql/schema.graphql), one endpoint ──
    if (url.pathname === '/graphql') {
      meta.label = `${method} /graphql`;
      if (method !== 'POST') throw new ProblemError('method-not-allowed', 'GraphQL is served over POST', {}, { Allow: 'POST' });
      return graphql(req, res);
    }

    // ── operational routes (unversioned, not part of the public contract) ────
    const opsTemplate = ops.templateFor(url.pathname);
    if (opsTemplate) meta.label = `${method} ${opsTemplate}`;
    const op = ops.match(method, url.pathname);
    if (op) return run(op);

    // ── everything else: v0's domain handlers, adapted ─────────────────────
    meta.label = `${method} (delegated to v0)`;
    return delegateToV0(req, res, url, meta.requestId);
  }

  /**
   * Token bucket per principal (ADR-011 b). Identity is read cheaply from the
   * session cookie BEFORE authentication runs, so unauthenticated and invalid
   * callers spend the anonymous per-IP budget: probing for valid sessions or ids
   * costs the prober, not everyone else.
   */
  function rateLimit(req: IncomingMessage, res: ServerResponse, route: RouteMeta): void {
    const p = principalFromCookie(req.headers.cookie);
    const who: { tier: Tier; key: string } =
      p?.kind === 'clinician'
        ? { tier: 'user', key: `user:${p.clinicianId}` }
        : p?.kind === 'partner'
          ? { tier: 'partner', key: `partner:${p.partnerId}` }
          : { tier: route.anonTier ?? 'anon', key: `ip:${resolveClient(req.socket.remoteAddress, flatHeaders(req), 'encrypted' in req.socket, o.trustedProxies).clientIp}` };
    let decision;
    try {
      decision = limiter.check({ ...who, budget: route.budget, cost: route.cost });
    } catch (err) {
      // The limiter's STORE failed (in-process it can't; the Redis store of Ch 21 can).
      o.log(contextLine(`[rate-limit] store unavailable (${errorMessage(err)}); ${route.template} fails ${route.onLimiterFailure}`));
      if (route.onLimiterFailure === 'closed')
        throw new ProblemError('service-unavailable', 'rate limiting is unavailable and this operation fails closed; retry shortly', {}, { 'Retry-After': '5' });
      return; // fail OPEN: serve without a budget rather than turn a limiter blip into an outage
    }
    for (const [k, v] of Object.entries(rateLimitHeaders(decision))) res.setHeader(k, v);
    if (!decision.allowed)
      throw new ProblemError('too-many-requests', `rate limit exceeded for ${route.budget} requests; retry after ${decision.retryAfterSec} s`, {}, {
        'Retry-After': String(decision.retryAfterSec),
      });
  }

  /**
   * The Ch 7-9 operational routes, in a route table too (so a wrong method is a 405,
   * not a 404). Their query schemas are TOLERANT (unknown parameters ignored): they
   * are not the public contract, and the Ch 8 leak lab varies query strings on purpose.
   */
  function opsRouter(): Router {
    const r = new Router();
    const tolerant = z.looseObject({});

    r.on('GET', '/panel', { query: z.looseObject({ mode: z.enum(PANEL_MODES).optional() }) }, async ({ res, query }) => {
      const mode = query.mode ?? o.defaultPanelMode;
      const started = performance.now();
      const score = await rankPanel(mode);
      send(res, 200, { score, mode, computeMs: Math.round(performance.now() - started) });
    });

    r.on('GET', '/patient/{patientId}', { query: tolerant }, async ({ res, req, params }) => {
      // strict allow-list: user input becomes a FILE PATH here
      const parsedId = PatientIdSchema.safeParse(params[0]);
      if (!parsedId.success) throw new ProblemError('not-found', 'no such chart');
      const id = parsedId.data;
      try {
        // Bounded LRU keyed by patient id (cardinality ≤ patients, size ≤ maxEntries).
        let data = chartCache.get(id);
        if (!data) {
          data = await fs.readFile(path.join(o.chartsDir, `${id}.json`)); // libuv POOL thread; this thread stays free
          chartCache.set(id, data);
        }
        if (o.leak === 'unbounded-map') leakyChartCache.set(req.url ?? '', JSON.parse(data.toString('utf8'))); // ← THE LEAK
        if (o.leak === 'buffer') leakyResponseCopies.push(Buffer.from(data)); // ← THE BUFFER LEAK
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(data);
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') throw new ProblemError('not-found', 'no such chart');
        throw err;
      }
    });

    r.on('GET', '/metrics', { query: tolerant }, async ({ res }) => {
      const mem = process.memoryUsage();
      send(
        res,
        200,
        {
          loopLag: o.lag.snapshot({ reset: true }), // since the previous scrape
          // arrayBuffers ⊂ external: Buffer/ArrayBuffer backing stores live OUTSIDE the V8 heap (Ch 8 Ex 3)
          memory: { rssKB: kb(mem.rss), heapUsedKB: kb(mem.heapUsed), externalKB: kb(mem.external), arrayBuffersKB: kb(mem.arrayBuffers) },
          uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE ?? 4),
          responses: Object.fromEntries(responses), // route template × status family, since start
          idempotency: deps.idempotency.stats(), // replay / inFlight rising = clients retrying
          // Ch 11 (book §5: "the metric IS how you operate the thing")
          apiVersions, // unversioned → 0 is the sunset gate
          rateLimit: limiter.stats(), // 429s per key: a rising line on a quiet key is abuse starting
          cursors: { decodeFailures: deps.cursors.failures }, // a spike: client bug or tampering probe
          orders: { rpcCalls: o.orders?.calls() ?? 0, configured: o.orders !== undefined }, // Ch 12: the east-west hop
          webhooks: deps.webhooks?.inbox.stats ?? null, // signatureFailures spiking = a probe or a botched rotation
          deprecations: deps.deprecations.stats(), // reads of deprecated fields: the contract-phase gate
        },
        { 'Cache-Control': 'no-store' },
      );
    });

    r.on('GET', '/exports/encounters', { query: tolerant }, async ({ req, res }) => {
      if (!o.db) throw new ProblemError('service-unavailable', 'exports need a database (DATABASE_URL) on this instance');
      const actor = requireActor(req);
      if (activeExports >= exportMaxConcurrent)
        throw new ProblemError('too-many-requests', `at most ${exportMaxConcurrent} concurrent exports; retry later`, {}, { 'Retry-After': '5' });
      activeExports++;
      try {
        // provider_id is DERIVED from the authenticated identity, never read from the query string
        await streamEncounterExport(req, res, actor.providerId, { pool: o.db, maxRows: o.exportMaxRows, timeCapMs: o.exportTimeCapMs, log: o.log });
      } finally {
        activeExports--;
      }
    });

    r.on('POST', '/fhir/bundles/analyze', { query: z.looseObject({ mode: z.enum(FHIR_MODES).optional() }) }, async ({ req, res, query }) => {
      const mode: FhirMode = query.mode ?? 'transfer';
      const body = await readBody(req, o.fhirMaxBodyBytes);
      const started = performance.now();
      const result = await analyzeFhirBundle(body, mode, o.pools.cpu());
      send(res, 200, { mode, bytes: body.byteLength, ms: Math.round(performance.now() - started), ...result });
    });

    if (o.labRoutes) {
      r.on('GET', '/lab/exports/encounters/naive', { query: tolerant }, async ({ req, res }) => {
        if (!o.db) throw new ProblemError('service-unavailable', 'needs a database');
        await naiveEncounterExport(res, requireActor(req).providerId, { pool: o.db, maxRows: 0, timeCapMs: 0, log: o.log });
      });
      r.on('GET', '/lab/pbkdf2', { query: tolerant }, async ({ res }) => {
        // Async API, but it runs on one of the libuv pool's threads (default 4).
        const started = performance.now();
        await new Promise<void>((resolve, reject) =>
          pbkdf2('synthetic-password', 'synthetic-salt', o.pbkdf2Iterations, 32, 'sha256', (e) => (e ? reject(e) : resolve())),
        );
        send(res, 200, { ms: Math.round(performance.now() - started) });
      });
      r.on('POST', '/lab/claims/naive', { query: tolerant }, async ({ req, res }) => naiveSubmitClaim(req, res, deps));
    }
    return r;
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
}

function flatHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

function toParsedRequest(req: IncomingMessage, url: URL, body: Buffer): ParsedRequest {
  const headers = flatHeaders(req);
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

/** A SUCCESS response. Errors never come through here: they are thrown to the chokepoint. */
function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

const kb = (b: number) => Math.round(b / 1024);
