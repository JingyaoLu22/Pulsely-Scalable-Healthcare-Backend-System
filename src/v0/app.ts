/**
 * Pulsely v0 routes: `path → handler → state → ruling`, with no framework.
 *
 *   GET  /                                → {"service":"pulsely","version":0}
 *   GET  /healthz                         → liveness: is this PROCESS alive? (shallow, Ch 6)
 *   GET  /readyz                          → readiness: should the LB send traffic here? (503 while draining)
 *   GET  /reference/formulary             → public, cacheable reference data (Ch 6 cache drill)
 *   GET  /patients/:id                    → one synthetic patient
 *   GET  /patients/:id/chart              → the chart, for a lab-session clinician on the care team (Ch 6)
 *   GET  /patients/:id/vitals             → that patient's vitals
 *   POST /patients/:id/vitals             → record a vital (JSON body, parse-gated since Ch 9: src/v0/vitals.ts)
 *   POST /patients/:id/documents          → accept a scanned document (binary body; Ch 3)
 *   GET  /patients/:id/documents/:docId   → a synthetic scanned document, 128 KiB (Ch 6 HOL demo)
 *
 * Handlers are SYNCHRONOUS on purpose. Responses on one HTTP/1.1 connection must
 * go out in request order (the pipelining invariant). With synchronous handlers
 * that order holds trivially. Once handlers await a database, the server must
 * queue responses per connection. Ch 7's `http` module does that for us.
 *
 * Errors are RFC 9457 problem documents (Ch 10): every error below is a
 * `problemResponse(type, detail)` from the shared registry; there are no ad-hoc
 * `{ error }` bodies left (tests/labs/no-adhoc-errors.test.ts keeps it that way).
 */
import { createHash } from 'node:crypto';
import { json, problemResponse, type HttpResponse, type ParsedRequest } from './http1.js';
import { LAB_CHALLENGE, sessionFromCookie } from './lab-sessions.js';
import type { Store } from './store.js';
import { VitalReading } from './vitals.js';
import { group } from '../lib/regex.js';

/** What the server knows about a request beyond its bytes (Ch 6: behind a proxy). */
export interface RequestContext {
  clientIp: string;
  protocol: 'http' | 'https';
  /** Correlation id (Ch 10): echoed as X-Request-Id and used as a problem's `instance`. */
  requestId?: string;
}

export type Handler = (req: ParsedRequest, ctx: RequestContext) => HttpResponse;

export interface AppLifecycle {
  /** False once the process has started draining. /readyz then returns 503. */
  isReady(): boolean;
  /** v1 (Ch 8): register a request handler's whole promise so the drain waits for it. */
  track?(work: Promise<unknown>): void;
}

export interface AppOptions {
  /**
   * DANGER, lab-only (Ch 6 Ex 4 "break it on purpose"): mark the chart as a
   * PUBLIC cacheable response, so a shared cache that also ignores the cookie
   * serves one clinician's chart to another. Never enable outside the drill.
   */
  unsafeChartCaching?: boolean;
}

const PATIENT = /^\/patients\/([A-Za-z0-9-]+)$/;
const CHART = /^\/patients\/([A-Za-z0-9-]+)\/chart$/;
const VITALS = /^\/patients\/([A-Za-z0-9-]+)\/vitals$/;
const DOCUMENTS = /^\/patients\/([A-Za-z0-9-]+)\/documents$/;
const DOCUMENT = /^\/patients\/([A-Za-z0-9-]+)\/documents\/(d-(\d{1,2}))$/;

const ALWAYS_READY: AppLifecycle = { isReady: () => true };

// Synthetic reference data: real generic drug names (public knowledge, not
// PHI) with made-up codes. In a real system it comes from a formulary feed.
const FORMULARY = [
  { code: 'FX-0001', generic: 'metformin', form: 'tablet', strengths: ['500 mg', '850 mg', '1000 mg'] },
  { code: 'FX-0002', generic: 'lisinopril', form: 'tablet', strengths: ['5 mg', '10 mg', '20 mg'] },
  { code: 'FX-0003', generic: 'atorvastatin', form: 'tablet', strengths: ['10 mg', '20 mg', '40 mg'] },
  { code: 'FX-0004', generic: 'amoxicillin', form: 'capsule', strengths: ['250 mg', '500 mg'] },
  { code: 'FX-0005', generic: 'potassium chloride', form: 'tablet (ER)', strengths: ['10 mEq', '20 mEq'] },
];

export function createApp(store: Store, lifecycle: AppLifecycle = ALWAYS_READY, options: AppOptions = {}): Handler {
  return (req, ctx) => {
    const { method, path } = req;
    let m: RegExpExecArray | null;
    const instance = ctx.requestId;
    const notFound = (detail: string) => problemResponse('not-found', detail, { instance });
    const methodNotAllowed = (allow: string) =>
      problemResponse('method-not-allowed', `${method} is not supported here; use ${allow}`, { instance, headers: { Allow: allow } });

    if (path === '/') {
      if (method !== 'GET') return methodNotAllowed('GET');
      return json(200, { service: 'pulsely', version: 0 });
    }

    // Liveness must be SHALLOW: it checks this process only, never a dependency.
    // If it hit a shared database, one DB blip would fail every instance at once
    // and the orchestrator would restart the whole fleet (Ch 6 §5).
    if (path === '/healthz') return json(200, { status: 'ok' }, { 'Cache-Control': 'no-store' });

    // Readiness gates TRAFFIC (the load balancer's question), not restarts. It
    // flips to 503 the moment we start draining, so the LB stops routing new
    // requests here BEFORE we stop accepting connections.
    // ADR-010 exception: a probe's 503 is a HEALTH DOCUMENT for the LB's status
    // check, not an API error, so it is not a problem document.
    if (path === '/readyz') {
      return lifecycle.isReady()
        ? json(200, { status: 'ready' }, { 'Cache-Control': 'no-store' })
        : json(503, { status: 'draining' }, { 'Cache-Control': 'no-store' }); // problem-exempt: readiness probe document (ADR-010)
    }

    if (path === '/reference/formulary') {
      if (method !== 'GET') return methodNotAllowed('GET');
      // Public, identical for every user: SAFE to cache in shared caches.
      // `generatedAt` makes a cache hit visible (same timestamp = served from cache).
      return json(
        200,
        { items: FORMULARY, generatedAt: new Date().toISOString() },
        { 'Cache-Control': 'public, max-age=60, s-maxage=300' },
      );
    }

    if ((m = CHART.exec(path))) {
      if (method !== 'GET') return methodNotAllowed('GET');
      return chart(store, group(m, 1), req, options, instance);
    }

    if ((m = PATIENT.exec(path))) {
      if (method !== 'GET') return methodNotAllowed('GET');
      const patient = store.getPatient(group(m, 1));
      return patient ? json(200, patient) : notFound('no such patient');
    }

    if ((m = VITALS.exec(path))) {
      const patientId = group(m, 1);
      if (!store.getPatient(patientId)) return notFound('no such patient');

      if (method === 'GET') return json(200, { items: store.listVitals(patientId) });
      if (method === 'POST') return recordVital(store, patientId, req.body, instance);
      return methodNotAllowed('GET, POST');
    }

    if ((m = DOCUMENT.exec(path))) {
      if (method !== 'GET') return methodNotAllowed('GET');
      if (!store.getPatient(group(m, 1))) return notFound('no such patient');
      const n = Number(m[3]);
      if (n < 1 || n > DOCUMENT_COUNT) return notFound('no such document');
      return {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' },
        body: syntheticDocument(`${m[1]}/${m[2]}`),
      };
    }

    if ((m = DOCUMENTS.exec(path))) {
      const patientId = group(m, 1);
      if (method !== 'POST') return methodNotAllowed('POST');
      if (!store.getPatient(patientId)) return notFound('no such patient');
      // v0 receives the WHOLE body into memory before this handler runs: the
      // framer buffers Content-Length bytes. That is exactly the off-heap
      // pressure Ch 3 Exercise 4 measures. The document is fingerprinted and
      // acknowledged, NOT stored. Object storage arrives in Ch 29, and
      // streaming bodies (instead of buffering them) in Ch 8.
      return json(201, {
        patientId,
        bytes: req.body.length,
        sha256: createHash('sha256').update(req.body).digest('hex'),
      });
    }

    return notFound(`no resource at ${path}`);
  };
}

/**
 * The chart: the same URL gives a DIFFERENT answer per viewer (401 / 404 /
 * 200 with that clinician's view). Hence the cache-correctness invariant:
 * `Cache-Control: private, no-store` keeps it out of every shared cache, and
 * `Vary: Cookie` says the response depends on who asked.
 */
function chart(store: Store, patientId: string, req: ParsedRequest, options: AppOptions, instance: string | undefined): HttpResponse {
  const cacheHeaders: Record<string, string> = options.unsafeChartCaching
    ? { 'Cache-Control': 'public, max-age=60' } // ← the bug the drill reproduces
    : { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };

  const session = sessionFromCookie(req.headers['cookie']);
  const noStore = { 'Cache-Control': 'no-store' };
  if (!session) return problemResponse('unauthorized', 'sign in required', { instance, headers: { ...noStore, 'WWW-Authenticate': LAB_CHALLENGE } });
  const patient = store.getPatient(patientId);
  // ADR-010's 404-vs-403 policy: off the care team is answered EXACTLY like "no such
  // patient". A 403 would confirm the patient exists, and for a patient that is PHI.
  // (Ch 6 answered 403 here; changed deliberately in Ch 10.)
  if (!patient || !session.careTeam.includes(patientId)) return problemResponse('not-found', 'no such patient', { instance, headers: noStore });
  return json(
    200,
    {
      patient,
      vitals: store.listVitals(patientId),
      notes: [{ id: 'n-1', kind: 'progress', text: `Synthetic note for ${patient.name}. Not real clinical data.` }],
      viewer: session.displayName,
      generatedAt: new Date().toISOString(),
    },
    cacheHeaders,
  );
}

// ── synthetic scanned documents (Ch 6 HOL demo) ───────────────────────────────
export const DOCUMENT_COUNT = 24;
export const DOCUMENT_BYTES = 128 * 1024;
const documentCache = new Map<string, Buffer>();

/** Deterministic pseudo-random bytes standing in for a scanned PDF (synthetic). */
function syntheticDocument(key: string): Buffer {
  const hit = documentCache.get(key);
  if (hit) return hit;
  const buf = Buffer.allocUnsafe(DOCUMENT_BYTES);
  let x = createHash('sha256').update(key).digest().readUInt32BE(0) | 1;
  for (let i = 0; i < buf.length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    buf.writeInt32BE(x | 0, i);
  }
  documentCache.set(key, buf);
  return buf;
}

function recordVital(store: Store, patientId: string, body: Buffer, instance: string | undefined): HttpResponse {
  let parsed: unknown;
  try {
    // fatal: true makes invalid UTF-8 an error, not U+FFFD garbage in a chart.
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return problemResponse('bad-request', 'body must be valid UTF-8 JSON', { instance }); // 400: could not even parse it
  }
  // The parse gate (Ch 9): `unknown` in, a typed VitalReading out, or a 400 that
  // says exactly which field is wrong. Until Ch 9 this handler copied
  // {"value":"72"} into the store as-is. The patient id comes from the URL, and
  // the id and timestamp from the server: the strict schema REJECTS a body
  // that tries to supply them, instead of silently dropping them.
  const r = VitalReading.safeParse(parsed);
  if (!r.success) {
    // 422 (Ch 10 policy): well-formed JSON that fails the schema
    return problemResponse('validation', 'invalid vital', {
      instance,
      extensions: { issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.') || '(body)', code: i.code, message: i.message })) },
    });
  }
  const vital = store.addVital(patientId, r.data);
  return json(201, vital);
}

