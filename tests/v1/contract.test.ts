/**
 * Ch 10 §5: "a spec-conformance test runs in your pipeline and FAILS THE BUILD
 * when a change breaks the published contract". api/openapi.yaml is the source
 * of truth (design-first); this test holds the server to it (under /v1, the spec's
 * server URL, since Ch 11):
 *
 *   1. ROUTES: the server's (method, template) set == the spec's operations.
 *   2. RESPONSES: every response the scenario provokes has a status the operation
 *      documents, carries the documented required headers (validated against their
 *      schemas), has the documented media type, and a body that validates (ajv,
 *      JSON Schema 2020-12 = OpenAPI 3.1) against the documented schema.
 *   3. COVERAGE: every documented (operation, status) pair was actually observed,
 *      or is listed below with the reason it is not provoked here.
 *   4. EXAMPLES: request examples in the spec pass the server's own zod gate.
 *
 * An undocumented field, status or header now fails CI: the `author_id` →
 * `provider_id` rename from §1 can no longer ship as a "one-word diff".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import YAML from 'yaml';
import { createClearinghouse } from '../../src/v1/clearinghouse.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { CreateClaimRequest } from '../../src/v1/contracts/claims.js';
import { createEncounterRequest, replaceEncounterRequest } from '../../src/v1/contracts/encounters.js';
import { BookSlotRequest } from '../../src/v1/contracts/scheduling.js';
import { CursorCodec } from '../../src/v1/cursor.js';
import { DeprecationTracker } from '../../src/v1/deprecations.js';
import { IdempotencyStore } from '../../src/v1/idempotency.js';
import { composeServices } from '../../src/modules/compose.js';
import { contractRouter } from '../../src/v1/resources.js';
import { InProcessBuckets, RateLimiter, type BucketStore, type RatePolicy } from '../../src/v1/rate-limit.js';
import { signatureHeader } from '../../src/v1/webhooks.js';
import { randomBytes } from 'node:crypto';
import { createStore } from '../../src/v0/store.js';
import { ENCOUNTER, SESSIONS, startV1, type Transport, type V1Harness } from '../helpers/v1-server.js';

// ── the spec, fully dereferenced (Pulsely's schemas are not recursive) ─────────
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isObj = (v: unknown): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v);
const spec: unknown = YAML.parse(fs.readFileSync('api/openapi.yaml', 'utf8'));
if (!isObj(spec)) throw new Error('api/openapi.yaml is not an object');

function pointer(doc: Json, ref: string): Json {
  let node: Json = doc;
  for (const raw of ref.replace(/^#\//, '').split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(node) || !(key in node)) throw new Error(`dangling $ref ${ref}`);
    node = node[key] ?? null;
  }
  return node;
}
function deref(node: Json, depth = 0): Json {
  if (depth > 50) throw new Error('$ref cycle');
  if (Array.isArray(node)) return node.map((n) => deref(n, depth + 1));
  if (!isObj(node)) return node;
  if (typeof node.$ref === 'string') return deref(pointer(spec as Json, node.$ref), depth + 1);
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(v, depth + 1)]));
}
const api = deref(spec as Json);
const obj = (v: Json | undefined, what: string): Record<string, Json> => {
  if (!isObj(v)) throw new Error(`${what}: expected an object`);
  return v;
};
const paths = obj(obj(api, 'spec').paths, 'paths');
const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;
const operations = Object.entries(paths).flatMap(([template, item]) =>
  METHODS.filter((m) => isObj(item) && m in item).map((m) => ({ method: m.toUpperCase(), template, op: obj(obj(item, template)[m], `${m} ${template}`) })),
);

// ── ajv for OpenAPI 3.1 (JSON Schema 2020-12) ──────────────────────────────────
const addFormats = addFormatsModule as unknown as (a: Ajv2020) => Ajv2020; // boundary-ok: CJS default-export interop in tests
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
const compiled = new WeakMap<object, ValidateFunction>();
function validate(schema: Json, value: unknown, where: string): void {
  const s = obj(schema, `${where} schema`);
  let v = compiled.get(s);
  if (!v) compiled.set(s, (v = ajv.compile(s)));
  if (!v(value)) throw new Error(`${where}: ${ajv.errorsText(v.errors)}\n  value: ${JSON.stringify(value).slice(0, 400)}`);
}

// ── the conformance check every response goes through ──────────────────────────
let observed = new Set<string>(); // per transport (reset in each suite)
const NO_BODY = new Set([204, 304]);
async function conform(res: Response, method: string, template: string): Promise<void> {
  const where = `${method} ${template} → ${res.status}`;
  const op = operations.find((o) => o.method === method && o.template === template);
  if (!op) throw new Error(`${method} ${template} is not an operation in the contract`);
  const responses = obj(op.op.responses, `${where} responses`);
  const documented = responses[String(res.status)];
  if (!isObj(documented)) throw new Error(`${where}: status not documented (documented: ${Object.keys(responses).join(', ')})`);
  observed.add(`${method} ${template} ${res.status}`);

  for (const [name, header] of Object.entries(isObj(documented.headers) ? documented.headers : {})) {
    const h = obj(header, `${where} header ${name}`);
    const value = res.headers.get(name);
    // Idempotent-Replayed is documented on 201 but only present on a replay (required: false)
    if (value === null) {
      if (h.required === true) throw new Error(`${where}: required header ${name} missing`);
      continue;
    }
    validate(h.schema ?? {}, value, `${where} header ${name}`);
  }
  expect(res.headers.get('x-request-id'), `${where}: X-Request-Id`).not.toBeNull();

  const text = await res.text();
  if (!isObj(documented.content)) {
    expect(NO_BODY.has(res.status) || method === 'HEAD', `${where}: documented without content`).toBe(true);
    expect(text, `${where}: body must be empty`).toBe('');
    return;
  }
  const [mediaType, media] = Object.entries(documented.content)[0] ?? [];
  expect(res.headers.get('content-type'), `${where}: media type`).toBe(mediaType);
  validate(obj(media ?? null, `${where} media`).schema ?? {}, JSON.parse(text), `${where} body`);
}

/**
 * Ch 13: the SAME conformance run against both pipelines: the hand-written node:http
 * dispatch (Ch 7-12) and the Express service. Same contract, different machinery.
 */
function suite(transport: Transport): void {
  beforeAll(() => {
    observed = new Set<string>();
  });
  // ── the scenario ─────────────────────────────────────────────────────────────
  let h: V1Harness;
  let throttled: V1Harness; // every budget is empty: each operation's 429
  let limiterDown: V1Harness; // the limiter's store throws: fail-open reads, fail-closed claims (503)
  const nothing = { capacity: 0, refillPerSec: 1 };
  const EMPTY: RatePolicy = { anon: { read: nothing, write: nothing }, user: { read: nothing, write: nothing }, partner: { read: nothing, write: nothing } };
  const broken: BucketStore = {
    take: () => {
      throw new Error('limiter store unreachable (synthetic)');
    },
  };
  const WEBHOOK_SECRET = randomBytes(32).toString('hex'); // per run, never committed
  beforeAll(async () => {
    h = await startV1({
      clinical: createClinicalStore(),
      idempotency: new IdempotencyStore({ maxKeysPerPrincipal: 4 }),
      clearinghouse: createClearinghouse(80), // slow enough for a concurrent retry to land in flight
      maxBodyBytes: 16 * 1024,
      webhooks: { clearinghouse: { current: WEBHOOK_SECRET } },
    }, transport);
    throttled = await startV1({ rateLimiter: new RateLimiter(new InProcessBuckets(), EMPTY) }, transport);
    limiterDown = await startV1({ rateLimiter: new RateLimiter(broken) }, transport);
  });
  afterAll(async () => {
    await h.close();
    await throttled.close();
    await limiterDown.close();
  });

  type Init = { method?: string; cookie?: string | undefined; body?: unknown; headers?: Record<string, string>; rawBody?: string; on?: V1Harness };
  async function call(method: string, template: string, path: string, init: Init = {}): Promise<Response> {
    const headers: Record<string, string> = { ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.headers ?? {}) };
    const hasBody = init.body !== undefined || init.rawBody !== undefined;
    if (hasBody && !('content-type' in headers)) headers['content-type'] = 'application/json';
    const res = await fetch(`${(init.on ?? h).base}/v1${path}`, {
      method,
      headers,
      ...(hasBody ? { body: init.rawBody ?? JSON.stringify(init.body) } : {}),
    });
    const copy = res.clone();
    await conform(res, method, template);
    return copy;
  }
  const R = SESSIONS.reyes;
  const big = 'x'.repeat(20 * 1024);
  const html = { accept: 'text/html' };

  describe(`${transport}: api/openapi.yaml ⇄ the running server`, () => {
    it('1. the server routes exactly the operations the contract publishes', () => {
      const router = contractRouter({
        store: createStore(),
        clinical: createClinicalStore(),
        idempotency: new IdempotencyStore(),
        services: composeServices({ store: createStore(), clinical: createClinicalStore(), clearinghouse: createClearinghouse(0) }),
        cursors: CursorCodec.ephemeral(),
        deprecations: new DeprecationTracker(),
        webhooks: undefined,
        maxBodyBytes: 1024,
        reasonGate: 'safe',
      });
      const server = router.routes().map((r) => `${r.method} ${r.template}`).sort();
      const published = operations.map((o) => `${o.method} ${o.template}`).sort();
      expect(server).toEqual(published);
    });

    it('2. every response in a full scenario conforms (status, headers, media type, body schema)', async () => {
      // patients
      await call('GET', '/patients', '/patients?limit=1', { cookie: R });
      const page2 = await (await fetch(`${h.base}/v1/patients?limit=1`, { headers: { cookie: R } })).json();
      await call('GET', '/patients', `/patients?limit=1&cursor=${page2.nextCursor}`, { cookie: R });
      await call('GET', '/patients', '/patients?cursor=not-a-cursor', { cookie: R }); // 400
      await call('GET', '/patients', '/patients'); // 401
      await call('GET', '/patients', '/patients', { cookie: R, headers: html }); // 406
      await call('GET', '/patients/{patientId}', '/patients/p-1001', { cookie: R });
      await call('GET', '/patients/{patientId}', '/patients/p-1001'); // 401
      await call('GET', '/patients/{patientId}', '/patients/p-1002', { cookie: R }); // 404 (not on the care team)
      await call('GET', '/patients/{patientId}', '/patients/p-1001', { cookie: R, headers: html }); // 406

      // encounters
      const created = await call('POST', '/encounters', '/encounters', { cookie: R, body: ENCOUNTER });
      const enc = (await created.json()).id as string;
      await call('POST', '/encounters', '/encounters', { cookie: R, rawBody: '{"patientId":' }); // 400
      await call('POST', '/encounters', '/encounters', { body: ENCOUNTER }); // 401
      await call('POST', '/encounters', '/encounters', { cookie: R, body: ENCOUNTER, headers: html }); // 406
      await call('POST', '/encounters', '/encounters', { cookie: R, body: { ...ENCOUNTER, reason: big } }); // 413
      await call('POST', '/encounters', '/encounters', { cookie: R, rawBody: 'hi', headers: { 'content-type': 'text/plain' } }); // 415
      await call('POST', '/encounters', '/encounters', { cookie: R, body: { ...ENCOUNTER, patientId: 'p-1002' } }); // 422
      await call('GET', '/encounters', '/encounters?patientId=p-1001', { cookie: R });
      await call('GET', '/encounters', '/encounters?sort=new&limit=1', { cookie: R, headers: { 'pulsely-client': 'portal-ios/4.2.0' } });
      await call('GET', '/encounters', '/encounters?sort=ssn', { cookie: R }); // 400: not in the sort allow-list
      await call('GET', '/encounters', '/encounters?patientId=nobody', { cookie: R }); // 400
      await call('GET', '/encounters', '/encounters'); // 401
      await call('GET', '/encounters', '/encounters', { cookie: R, headers: html }); // 406

      const one = `/encounters/${enc}`;
      await call('GET', '/encounters/{encounterId}', one, { cookie: R });
      await call('GET', '/encounters/{encounterId}', one, { cookie: R, headers: { 'if-none-match': '"v1"' } }); // 304
      await call('GET', '/encounters/{encounterId}', one); // 401
      await call('GET', '/encounters/{encounterId}', one, { cookie: SESSIONS.okafor }); // 404
      await call('GET', '/encounters/{encounterId}', one, { cookie: R, headers: html }); // 406
      const edit = { reason: ENCOUNTER.reason, durationMinutes: 30, scheduledFor: ENCOUNTER.scheduledFor, noteContent: 'BP 148/92.' };
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: edit, headers: { 'if-match': '"v1"' } }); // 200
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, rawBody: '{', headers: { 'if-match': '"v2"' } }); // 400
      await call('PUT', '/encounters/{encounterId}', one, { body: edit, headers: { 'if-match': '"v2"' } }); // 401
      await call('PUT', '/encounters/{encounterId}', one, { cookie: SESSIONS.okafor, body: edit, headers: { 'if-match': '"v2"' } }); // 404
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: edit, headers: { 'if-match': '"v2"', ...html } }); // 406
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: { ...edit, noteContent: 'other' }, headers: { 'if-match': '"v1"' } }); // 412
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: { ...edit, noteContent: big }, headers: { 'if-match': '"v2"' } }); // 413
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, rawBody: 'x', headers: { 'if-match': '"v2"', 'content-type': 'text/plain' } }); // 415
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: { ...edit, status: 'signed' }, headers: { 'if-match': '"v2"' } }); // 422
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: edit }); // 428

      // signing (1.3.0): you sign the version you read; signed-before-billed; a signed note is locked
      const S = '/encounters/{encounterId}/signature';
      const sig = `/encounters/${enc}/signature`;
      await call('POST', '/claims', '/claims', { cookie: R, body: { encounterId: enc, cptCode: '99213', units: 1, chargeAmountCents: 9_000 }, headers: { 'idempotency-key': randomUUID() } }); // 409 not signed
      await call('POST', S, sig, { headers: { 'if-match': '"v2"' } }); // 401
      await call('POST', S, sig, { cookie: SESSIONS.okafor, headers: { 'if-match': '"v2"' } }); // 404
      await call('POST', S, sig, { cookie: R, headers: { 'if-match': '"v2"', ...html } }); // 406
      await call('POST', S, sig, { cookie: R }); // 428
      await call('POST', S, sig, { cookie: R, headers: { 'if-match': '"v1"' } }); // 412
      await call('POST', S, sig, { cookie: SESSIONS.nakamura, headers: { 'if-match': '"v2"' } }); // 403: covering, not the rendering provider
      await call('POST', S, sig, { cookie: R, headers: { 'if-match': '"v2"' } }); // 200 → v3
      await call('POST', S, sig, { cookie: R, headers: { 'if-match': '"v2"' } }); // 200: the lost-response retry (already applied)
      await call('POST', S, sig, { cookie: R, headers: { 'if-match': '"v3"' } }); // 409: already signed
      await call('PUT', '/encounters/{encounterId}', one, { cookie: R, body: { ...edit, noteContent: 'edited after signing' }, headers: { 'if-match': '"v3"' } }); // 409 locked

      // appointment slots
      await call('GET', '/appointment-slots', '/appointment-slots?providerId=c-reyes&available=true&limit=3');
      await call('GET', '/appointment-slots', '/appointment-slots?available=maybe'); // 400
      await call('GET', '/appointment-slots', '/appointment-slots', { headers: html }); // 406
      await call('GET', '/appointment-slots/{slotId}', '/appointment-slots/slot-0002');
      await call('GET', '/appointment-slots/{slotId}', '/appointment-slots/slot-9999'); // 404
      await call('GET', '/appointment-slots/{slotId}', '/appointment-slots/slot-0002', { headers: html }); // 406
      const booking = '/appointment-slots/slot-0002/booking';
      const T = '/appointment-slots/{slotId}/booking';
      await call('PUT', T, booking, { cookie: R, body: { patientId: 'p-1001' } }); // 201
      await call('PUT', T, booking, { cookie: R, body: { patientId: 'p-1001' } }); // 200 (idempotent)
      await call('PUT', T, booking, { cookie: R, body: { patientId: 'p-1003' } }); // 409
      await call('PUT', T, booking, { cookie: R, rawBody: '[' }); // 400
      await call('PUT', T, booking, { body: { patientId: 'p-1001' } }); // 401
      await call('PUT', T, '/appointment-slots/slot-9999/booking', { cookie: R, body: { patientId: 'p-1001' } }); // 404
      await call('PUT', T, booking, { cookie: R, body: { patientId: 'p-1001' }, headers: html }); // 406
      await call('PUT', T, booking, { cookie: R, body: { patientId: big } }); // 413
      await call('PUT', T, booking, { cookie: R, rawBody: 'p-1001', headers: { 'content-type': 'text/plain' } }); // 415
      await call('PUT', T, booking, { cookie: R, body: { patientId: 'p-1001', note: 'x' } }); // 422
      await call('GET', T, booking, { cookie: R });
      await call('GET', T, booking); // 401
      await call('GET', T, booking, { cookie: SESSIONS.okafor }); // 404
      await call('GET', T, booking, { cookie: R, headers: html }); // 406
      await call('DELETE', T, booking); // 401
      await call('DELETE', T, booking, { cookie: R }); // 204
      await call('DELETE', T, booking, { cookie: R }); // 404 (already free: same state, idempotent)

      // claims
      const claim = { encounterId: enc, cptCode: '99213', units: 1, chargeAmountCents: 9_000 };
      const key = () => ({ 'idempotency-key': randomUUID() });
      const k1 = key();
      const first = call('POST', '/claims', '/claims', { cookie: R, body: claim, headers: k1 });
      await new Promise((r) => setTimeout(r, 20));
      await call('POST', '/claims', '/claims', { cookie: R, body: claim, headers: k1 }); // 409 in flight
      const clm = (await (await first).json()).id as string; // 201
      await call('POST', '/claims', '/claims', { cookie: R, body: claim, headers: k1 }); // 201 replay (Idempotent-Replayed)
      await call('POST', '/claims', '/claims', { cookie: R, body: claim }); // 400 (no key)
      await call('POST', '/claims', '/claims', { body: claim, headers: key() }); // 401
      await call('POST', '/claims', '/claims', { cookie: R, body: claim, headers: { ...key(), ...html } }); // 406
      await call('POST', '/claims', '/claims', { cookie: R, body: { ...claim, cptCode: big }, headers: key() }); // 413
      await call('POST', '/claims', '/claims', { cookie: R, rawBody: 'x', headers: { ...key(), 'content-type': 'text/plain' } }); // 415
      await call('POST', '/claims', '/claims', { cookie: R, body: { ...claim, units: 2 }, headers: k1 }); // 422 key reused
      for (let i = 0; i < 4; i++) await call('POST', '/claims', '/claims', { cookie: SESSIONS.nakamura, body: claim, headers: key() }); // 403 ×4 (stored)
      await call('POST', '/claims', '/claims', { cookie: SESSIONS.nakamura, body: claim, headers: key() }); // 429 key quota

      await call('GET', '/claims', `/claims?encounterId=${enc}`, { cookie: R });
      await call('GET', '/claims', '/claims', { cookie: R }); // 400 (encounterId required)
      await call('GET', '/claims', `/claims?encounterId=${enc}`); // 401
      await call('GET', '/claims', `/claims?encounterId=${enc}`, { cookie: SESSIONS.okafor }); // 404
      await call('GET', '/claims', `/claims?encounterId=${enc}`, { cookie: R, headers: html }); // 406
      await call('GET', '/claims/{claimId}', `/claims/${clm}`, { cookie: R });
      await call('GET', '/claims/{claimId}', `/claims/${clm}`); // 401
      await call('GET', '/claims/{claimId}', `/claims/${clm}`, { cookie: SESSIONS.okafor }); // 404
      await call('GET', '/claims/{claimId}', `/claims/${clm}`, { cookie: R, headers: html }); // 406

      // orders (Ch 11)
      const orders = await call('GET', '/orders', '/orders?limit=5&kind=lab', { cookie: R });
      const firstOrder = (await orders.json()).items[0].id as string;
      await call('GET', '/orders', '/orders?status=completed&sort=oldest', { cookie: SESSIONS.acme }); // a partner: its routed orders
      await call('GET', '/orders', '/orders?status=lost', { cookie: R }); // 400
      await call('GET', '/orders', '/orders'); // 401
      await call('GET', '/orders', '/orders', { cookie: R, headers: html }); // 406
      await call('GET', '/orders/{orderId}', `/orders/${firstOrder}`, { cookie: R });
      await call('GET', '/orders/{orderId}', `/orders/${firstOrder}`); // 401
      await call('GET', '/orders/{orderId}', `/orders/${firstOrder}`, { cookie: SESSIONS.okafor }); // 404 (not on the care team)
      await call('GET', '/orders/{orderId}', `/orders/${firstOrder}`, { cookie: R, headers: html }); // 406

      // search (Ch 11)
      await call('GET', '/search/patients', '/search/patients?q=jose', { cookie: R });
      await call('GET', '/search/patients', '/search/patients?q=j', { cookie: R }); // 400 (too short)
      await call('GET', '/search/patients', '/search/patients?q=jose'); // 401
      await call('GET', '/search/patients', '/search/patients?q=jose', { cookie: SESSIONS.acme }); // 403 (partners: no clinical access)
      await call('GET', '/search/patients', '/search/patients?q=jose', { cookie: R, headers: html }); // 406

      // the clearinghouse webhook (Ch 12): signed over the raw bytes
      const W = '/webhooks/claims';
      const signed = (body: unknown, t = Math.floor(Date.now() / 1000)) => {
        const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
        return { rawBody, headers: { 'x-pulsely-signature': signatureHeader(WEBHOOK_SECRET, t, Buffer.from(rawBody)) } };
      };
      const paid = { event_id: `evt_${randomUUID()}`, event: 'claim.status_changed', claim_id: clm, status: 'paid', paid_amount_cents: 8000, occurred_at: new Date().toISOString() };
      await call('POST', W, W, signed(paid)); // 202
      await call('POST', W, W, signed(paid)); // 200 duplicate
      await call('POST', W, W, signed(paid, Math.floor(Date.now() / 1000) - 600)); // 400 stale
      await call('POST', W, W, { rawBody: JSON.stringify(paid), headers: { 'x-pulsely-signature': 't=1,v1=00' } }); // 401
      await call('POST', W, W, { ...signed(paid), headers: { ...signed(paid).headers, accept: 'text/html' } }); // 406
      await call('POST', W, W, signed({ ...paid, padding: big })); // 413
      const text = signed('status=paid');
      await call('POST', W, W, { rawBody: text.rawBody, headers: { ...text.headers, 'content-type': 'text/plain' } }); // 415
      await call('POST', W, W, signed({ ...paid, event_id: 'evt_unknown_claim', claim_id: '3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60' })); // 422
    });

    it('2b. 429 on EVERY operation when the budget is empty; 503 (fail closed) on claim submission when the limiter is down', async () => {
      const ID = '3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60';
      const t = throttled;
      for (const [method, template, path] of [
        ['GET', '/patients', '/patients'],
        ['GET', '/patients/{patientId}', '/patients/p-1001'],
        ['GET', '/encounters', '/encounters'],
        ['POST', '/encounters', '/encounters'],
        ['GET', '/encounters/{encounterId}', `/encounters/${ID}`],
        ['PUT', '/encounters/{encounterId}', `/encounters/${ID}`],
        ['POST', '/encounters/{encounterId}/signature', `/encounters/${ID}/signature`],
        ['GET', '/appointment-slots', '/appointment-slots'],
        ['GET', '/appointment-slots/{slotId}', '/appointment-slots/slot-0001'],
        ['GET', '/appointment-slots/{slotId}/booking', '/appointment-slots/slot-0001/booking'],
        ['PUT', '/appointment-slots/{slotId}/booking', '/appointment-slots/slot-0001/booking'],
        ['DELETE', '/appointment-slots/{slotId}/booking', '/appointment-slots/slot-0001/booking'],
        ['GET', '/claims', `/claims?encounterId=${ID}`],
        ['POST', '/claims', '/claims'],
        ['GET', '/claims/{claimId}', `/claims/${ID}`],
        ['GET', '/orders', '/orders'],
        ['GET', '/orders/{orderId}', `/orders/${ID}`],
        ['GET', '/search/patients', '/search/patients?q=jose'],
        ['POST', '/webhooks/claims', '/webhooks/claims'],
      ] as const) {
        const res = await call(method, template, path, { cookie: R, on: t });
        expect(res.status, `${method} ${path}`).toBe(429);
      }
      // the limiter itself is down: reads fail OPEN (served), the money write fails CLOSED
      const read = await fetch(`${limiterDown.base}/v1/appointment-slots`);
      expect(read.status).toBe(200);
      expect(read.headers.get('ratelimit-limit')).toBeNull(); // no budget to report
      const write = await call('POST', '/claims', '/claims', { cookie: R, on: limiterDown, body: {}, headers: { 'idempotency-key': 'limiter-down-0001' } });
      expect(write.status).toBe(503);
      expect((await call('POST', '/webhooks/claims', '/webhooks/claims', { on: limiterDown, body: {} })).status).toBe(503); // money ingress fails closed too
    });

    it('3. every documented (operation, status) was observed', () => {
      const documented = operations.flatMap((o) => Object.keys(obj(o.op.responses, 'responses')).map((s) => `${o.method} ${o.template} ${s}`));
      const missing = documented.filter((d) => !observed.has(d));
      expect(missing).toEqual([]);
    });

    it('4. request examples in the contract pass the server’s own gate (spec and code agree on the input)', () => {
      const example = (method: string, template: string) => {
        const op = operations.find((o) => o.method === method && o.template === template);
        const media = obj(obj(obj(op?.op.requestBody ?? null, 'requestBody').content, 'content')['application/json'], 'media');
        validate(media.schema ?? {}, media.example, `${method} ${template} example`); // the example matches its own schema…
        return media.example;
      };
      // …and the zod gate accepts it
      expect(createEncounterRequest().safeParse(example('POST', '/encounters')).success).toBe(true);
      expect(replaceEncounterRequest().safeParse(example('PUT', '/encounters/{encounterId}')).success).toBe(true);
      expect(BookSlotRequest.safeParse(example('PUT', '/appointment-slots/{slotId}/booking')).success).toBe(true);
      expect(CreateClaimRequest.safeParse(example('POST', '/claims')).success).toBe(true);
    });
  });
}

for (const transport of ['node', 'express', 'nest'] as const) describe(transport, () => suite(transport));
