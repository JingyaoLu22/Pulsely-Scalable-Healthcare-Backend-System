/**
 * Pulsely's contract resources, implemented against api/openapi.yaml (served
 * under /v1 since Ch 11; the Ch 10 unversioned paths are a deprecated alias).
 * The templates below ARE the spec's paths (tests/v1/contract.test.ts proves the
 * two sets are equal):
 *
 *   /patients                                GET              (care team only, paginated)
 *   /patients/{patientId}                    GET
 *   /encounters                              GET  POST        (POST → 201 + Location + ETag)
 *   /encounters/{encounterId}                GET  PUT         (ETag; If-None-Match → 304; PUT needs If-Match → 428/412)
 *   /appointment-slots                       GET              (public, no PHI, briefly cacheable)
 *   /appointment-slots/{slotId}              GET
 *   /appointment-slots/{slotId}/booking      GET  PUT  DELETE (PUT idempotent; 409 slot-unavailable)
 *   /claims                                  GET  POST        (POST needs Idempotency-Key; replay-safe)
 *   /claims/{claimId}                        GET
 *   /orders                                  GET              (Ch 11: clinicians and integration partners)
 *   /orders/{orderId}                        GET
 *   /search/patients                         GET              (Ch 11: the expensive read, cost 5)
 *   /webhooks/claims                         POST             (Ch 12: the clearinghouse calls US; HMAC-signed, replay-safe)
 *   (+ HEAD wherever GET is, from the router)
 *
 * Every route declares a STRICT query schema (parsed before the handler; an
 * unknown parameter is a 400), its rate-limit cost and budget (ADR-011). Every
 * collection is keyset-paginated over an allow-listed sort that ends in the unique
 * id, with signed, scoped cursors. Handlers never write an error themselves:
 * they THROW ProblemError and the chokepoint in app.ts emits problem+json.
 * Policy (ADR-010): a PHI resource you may not see is a 404, exactly like one that does not exist.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { PROBLEM_CONTENT_TYPE, problemDocument, ProblemError } from '../lib/problem.js';
import type { Store } from '../v0/store.js';
import { requireActor, requireClinicianOrPartner, type Actor, type PartnerActor } from './actor.js';
import { parseJsonBody, parseOrThrow, parseQuery, readJson } from './boundary.js';
import type { Clearinghouse } from './clearinghouse.js';
import type { ClinicalStore } from './clinical-store.js';
import { currentContext } from './context.js';
import { CreateClaimRequest, toClaimResponse } from './contracts/claims.js';
import { createEncounterRequest, replaceEncounterRequest, toEncounterResponse, type ReasonGate } from './contracts/encounters.js';
import { toOrderResponse } from './contracts/orders.js';
import { BookSlotRequest, toBookingResponse, toPatientResponse, toSlotResponse } from './contracts/scheduling.js';
import { queryFingerprint, type CursorCodec } from './cursor.js';
import { clientOf, type DeprecationTracker } from './deprecations.js';
import type { Claim } from './domain/claims.js';
import { draftClaim, markSubmitted } from './domain/claims.js';
import { isNoOpReplacement, replaceEncounter, scheduleEncounter, type Encounter } from './domain/encounters.js';
import { ClaimIdSchema, EncounterIdSchema, PatientIdSchema, ProviderIdSchema } from './domain/ids.js';
import { ORDER_KINDS, ORDER_STATUSES, OrderIdSchema, type Order } from './domain/orders.js';
import { SlotIdSchema, type Slot } from './domain/slots.js';
import { etagFor, ifMatchHolds, ifNoneMatchHits, readBody, sendEmpty, sendJson } from './http.js';
import { requestFingerprint, type IdempotencyStore, type StoredResponse } from './idempotency.js';
import { ClaimStatusChanged, SIGNATURE_HEADER, TOLERANCE_SEC, verifySignature, WEBHOOK_CHALLENGE, type ClaimWebhookInbox, type WebhookSecrets } from './webhooks.js';
import { keysetPage, PageQuery, type Page, type SortSpec } from './pagination.js';
import { Router, type RouteContext } from './router.js';
import type { Patient } from '../v0/store.js';

export interface ResourceDeps {
  store: Store;
  clinical: ClinicalStore;
  idempotency: IdempotencyStore;
  clearinghouse: Clearinghouse;
  cursors: CursorCodec;
  deprecations: DeprecationTracker;
  /** Ch 12: the clearinghouse webhook receiver; undefined → 503 (not configured). */
  webhooks: { secrets: WebhookSecrets; inbox: ClaimWebhookInbox; log: (line: string) => void } | undefined;
  maxBodyBytes: number;
  reasonGate: ReasonGate;
}

const NO_STORE = { 'Cache-Control': 'no-store' }; // PHI: never cached anywhere, so every read reaches us (and the audit, Ch 34)
const PUBLIC_SHORT = { 'Cache-Control': 'public, max-age=5' }; // availability: no PHI, a CDN may absorb read spikes
const IdempotencyKey = z.string().min(8).max(255).regex(/^[\x21-\x7E]+$/, 'visible ASCII only');
const NO_QUERY = z.strictObject({}); // a point read takes no parameters: anything sent is a client bug, said loudly

// ── the sort allow-lists (ADR-011 a): client-facing name → a total order ending in the unique id.
// In Part IV each one maps to a composite index in the same order, e.g. (created_at DESC, id DESC).
const byCreated = <T extends { createdAt: Date; id: string }>(dir: 'asc' | 'desc'): SortSpec<T> => ({ dir, key: (t) => [t.createdAt.getTime(), t.id] });
const ENCOUNTER_SORTS = {
  oldest: byCreated<Encounter>('asc'), // the Ch 10 default ("oldest first"): changing a default IS a breaking change
  new: byCreated<Encounter>('desc'),
  scheduled: { dir: 'asc', key: (e) => [e.scheduledFor.getTime(), e.id] },
} as const satisfies Record<string, SortSpec<Encounter>>;
const CLAIM_SORTS = { oldest: byCreated<Claim>('asc'), new: byCreated<Claim>('desc') } as const;
const ORDER_SORTS = { new: byCreated<Order>('desc'), oldest: byCreated<Order>('asc') } as const;
const BY_ID: SortSpec<{ id: string }> = { dir: 'asc', key: (t) => [t.id] };

const sortParam = <S extends Record<string, unknown>>(sorts: S, def: keyof S & string) => {
  const names = Object.keys(sorts);
  return z
    .string()
    .refine((s): s is keyof S & string => names.includes(s), { message: `sort must be one of: ${names.join(', ')}` })
    .default(def);
};

const notFound = (what: string) => new ProblemError('not-found', `no such ${what}`);
/** A well-formed body field that names something you cannot use: semantic, so 422 (never a 404: the URI exists). */
const unknownRef = (path: string, code: string, message: string) =>
  new ProblemError('validation', `${path} does not refer to anything you can use`, { issues: [{ path, code, message }] });

/** A route parameter that fails its schema can't name anything: 404, not 400. */
function idOr404<S extends z.ZodType>(schema: S, raw: string, what: string): z.output<S> {
  const r = schema.safeParse(raw);
  if (!r.success) throw notFound(what);
  return r.data;
}

/**
 * The version prefix the request came in on. The Ch 10 unversioned paths are a
 * deprecated ALIAS of /v1: their responses must stay what Ch 10 published,
 * including the Location they point to.
 */
const versionPrefix = (req: IncomingMessage) => (fullUrl(req).startsWith('/v1/') ? '/v1' : '');

/**
 * The URL as the client sent it. A framework that MOUNTS a router at a prefix
 * (Express, Ch 13) strips it from `req.url` and keeps the original elsewhere.
 */
export function fullUrl(req: IncomingMessage): string {
  return 'originalUrl' in req && typeof req.originalUrl === 'string' ? req.originalUrl : (req.url ?? '/');
}

/** Diacritics- and case-insensitive form for patient lookup ("jose" finds "José"). */
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export function contractRouter(d: ResourceDeps): Router {
  const createEncounter = createEncounterRequest(d.reasonGate);
  const replaceRequest = replaceEncounterRequest(d.reasonGate);
  const param = (c: { params: readonly string[] }, i: number) => c.params[i] ?? '';
  const subOf = (a: Actor | PartnerActor) => ('partnerId' in a ? `partner:${a.partnerId}` : `user:${a.providerId}`);

  /**
   * One page of a collection: decode the caller's cursor (signed, and scoped to
   * this resource + filters + sort + principal), take `limit` rows strictly after
   * it in the sort's total order, and sign a cursor for the last row served.
   */
  function pageOf<T, R>(
    c: RouteContext<{ limit: number; cursor?: string | undefined }>,
    items: readonly T[],
    sort: { name: string; spec: SortSpec<T> },
    filters: Record<string, unknown>,
    sub: string,
    map: (t: T) => R,
  ): Page<R> {
    const scope = { s: sort.name, q: queryFingerprint(c.url.pathname.replace(/^\/v1/, ''), filters), u: sub };
    const after = c.query.cursor === undefined ? undefined : d.cursors.decode(c.query.cursor, scope);
    const p = keysetPage(items, sort.spec, c.query.limit, after);
    return { items: p.items.map(map), nextCursor: p.hasMore && p.last ? d.cursors.encode({ v: 1, ...scope, k: [...p.last] }) : null };
  }

  /** Every response carrying the deprecated `note` is counted for clients not known to read `noteContent` (Ex 4). */
  const encounterOut = (req: IncomingMessage, e: Encounter) => {
    d.deprecations.served('Encounter.note', clientOf(req.headers));
    return toEncounterResponse(e);
  };

  const visibleEncounter = (actor: Actor, raw: string): Encounter => {
    const e = d.clinical.getEncounter(idOr404(EncounterIdSchema, raw, 'encounter'));
    if (!e || !actor.careTeam.has(e.patientId)) throw notFound('encounter'); // not yours ≡ absent (existence is PHI)
    return e;
  };
  const slotOr404 = (raw: string): Slot => {
    const s = d.clinical.getSlot(idOr404(SlotIdSchema, raw, 'slot'));
    if (!s) throw notFound('slot');
    return s;
  };
  const orderVisible = (who: Actor | PartnerActor, o: Order) => ('partnerId' in who ? o.performer === who.partnerId : who.careTeam.has(o.patientId));

  const r = new Router({ autoHead: true });

  // ── patients ─────────────────────────────────────────────────────────────
  r.on('GET', '/patients', { query: z.strictObject(PageQuery), cost: 2, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const mine = d.store.listPatients().filter((p) => actor.careTeam.has(p.id));
    sendJson(c.res, 200, pageOf(c, mine, { name: 'id', spec: BY_ID }, {}, subOf(actor), toPatientResponse), NO_STORE);
  });
  r.on('GET', '/patients/{patientId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const id = idOr404(PatientIdSchema, param(c, 0), 'patient');
    const patient = d.store.getPatient(id);
    if (!patient || !actor.careTeam.has(id)) throw notFound('patient');
    sendJson(c.res, 200, toPatientResponse(patient), NO_STORE);
  });
  const SearchQuery = z.strictObject({ ...PageQuery, q: z.string().trim().min(2).max(64) });
  r.on('GET', '/search/patients', { query: SearchQuery, cost: 5, auth: 'clinician' }, async (c) => {
    // The expensive read (cost 5, ADR-011): a scan over the panel today, an index in Ch 22.
    const actor = requireActor(c.req);
    const needle = fold(c.query.q);
    const hits = d.store.listPatients().filter((p) => actor.careTeam.has(p.id) && (fold(p.name).includes(needle) || p.mrn === c.query.q.toUpperCase()));
    const byName: SortSpec<Patient> = { dir: 'asc', key: (p) => [fold(p.name), p.id] };
    sendJson(c.res, 200, pageOf(c, hits, { name: 'name', spec: byName }, { q: needle }, subOf(actor), toPatientResponse), NO_STORE);
  });

  // ── encounters ───────────────────────────────────────────────────────────
  const EncounterList = z.strictObject({ ...PageQuery, patientId: PatientIdSchema.optional(), sort: sortParam(ENCOUNTER_SORTS, 'oldest') });
  r.on('GET', '/encounters', { query: EncounterList, cost: 2, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const { patientId, sort } = c.query;
    const visible = d.clinical.listEncounters().filter((e) => actor.careTeam.has(e.patientId) && (patientId === undefined || e.patientId === patientId));
    const page = pageOf(c, visible, { name: sort, spec: ENCOUNTER_SORTS[sort] }, { patientId }, subOf(actor), (e) => encounterOut(c.req, e));
    sendJson(c.res, 200, page, NO_STORE);
  });
  r.on('POST', '/encounters', { query: NO_QUERY, auth: 'clinician' }, async ({ req, res }) => {
    const actor = requireActor(req);
    const input = parseJsonBody(req.headers, await readBody(req, d.maxBodyBytes), createEncounter);
    if (!d.store.getPatient(input.patientId) || !actor.careTeam.has(input.patientId))
      throw unknownRef('patientId', 'unknown_patient', 'no such patient'); // off-team reads exactly like nonexistent
    const encounter = scheduleEncounter(input, actor.providerId, new Date());
    d.clinical.addEncounter(encounter);
    sendJson(res, 201, encounterOut(req, encounter), { ...NO_STORE, Location: `${versionPrefix(req)}/encounters/${encounter.id}`, ETag: etagFor(encounter.version) });
  });
  r.on('GET', '/encounters/{encounterId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const e = visibleEncounter(actor, param(c, 0));
    const etag = etagFor(e.version);
    // READ path: the caller's copy is current → 304, no body (bandwidth saver)
    if (ifNoneMatchHits(c.req.headers['if-none-match'], etag)) return sendEmpty(c.res, 304, { ETag: etag, ...NO_STORE });
    sendJson(c.res, 200, encounterOut(c.req, e), { ETag: etag, ...NO_STORE });
  });
  r.on('PUT', '/encounters/{encounterId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const body = await readBody(c.req, d.maxBodyBytes);
    // From here to the save there is no await: in one process the
    // compare-and-swap below is atomic (run-to-completion, Ch 9).
    const e = visibleEncounter(actor, param(c, 0));
    const ifMatch = c.req.headers['if-match'];
    if (ifMatch === undefined) throw new ProblemError('precondition-required', 'PUT /encounters/{encounterId} requires If-Match with the ETag you read');
    const current = etagFor(e.version);
    // Preconditions are evaluated BEFORE the content is processed (RFC 9110 §13.2.2).
    if (!ifMatchHolds(ifMatch, current)) {
      // RFC 9110 §13.1.1: a state-changing request that "appears to have already been
      // applied" MAY get a 2xx instead of 412. That is the lost-response retry: the
      // clinician's first PUT succeeded, the response vanished, the retry still carries
      // the OLD ETag. Telling them "someone else changed it" would be a lie.
      const retry = tryParseReplacement(c.req, body, replaceRequest);
      if (retry && isNoOpReplacement(e, retry)) return sendJson(c.res, 200, encounterOut(c.req, e), { ETag: current, ...NO_STORE });
      // WRITE path: someone changed it since you read it → 412, not a silent clobber
      throw new ProblemError('precondition-failed', `the encounter changed since you read it (now ${current}); re-read, merge, retry`, {}, { ETag: current });
    }
    const raw = readJson(c.req.headers, body);
    const input = parseOrThrow(replaceRequest, raw);
    // an old writer still SENDS the deprecated name: an exact use of ReplaceEncounter.note
    if (typeof raw === 'object' && raw !== null && 'note' in raw) d.deprecations.received('ReplaceEncounter.note', clientOf(c.req.headers));
    const updated = replaceEncounter(e, input, new Date());
    if (updated !== e) d.clinical.saveEncounter(updated);
    sendJson(c.res, 200, encounterOut(c.req, updated), { ETag: etagFor(updated.version), ...NO_STORE });
  });

  // ── appointment slots ───────────────────────────────────────────────────
  const SlotList = z.strictObject({ ...PageQuery, providerId: ProviderIdSchema.optional(), available: z.enum(['true', 'false']).optional() });
  r.on('GET', '/appointment-slots', { query: SlotList, cost: 2 }, async (c) => {
    const { providerId, available } = c.query;
    const slots = d.clinical
      .listSlots()
      .filter((s) => (providerId === undefined || s.providerId === providerId) && (available === undefined || (s.booking === null) === (available === 'true')));
    // public data: the cursor is scoped to the query, not to a principal
    sendJson(c.res, 200, pageOf(c, slots, { name: 'id', spec: BY_ID }, { providerId, available }, 'public', toSlotResponse), PUBLIC_SHORT);
  });
  r.on('GET', '/appointment-slots/{slotId}', { query: NO_QUERY }, async (c) => {
    sendJson(c.res, 200, toSlotResponse(slotOr404(param(c, 0))), PUBLIC_SHORT);
  });
  r.on('GET', '/appointment-slots/{slotId}/booking', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const slot = slotOr404(param(c, 0));
    if (!slot.booking || !actor.careTeam.has(slot.booking.patientId)) throw notFound('booking');
    sendJson(c.res, 200, toBookingResponse({ ...slot, booking: slot.booking }), NO_STORE);
  });
  r.on('PUT', '/appointment-slots/{slotId}/booking', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const body = await readBody(c.req, d.maxBodyBytes);
    // no await from here to saveSlot(): check-then-set cannot interleave in one process
    const slot = slotOr404(param(c, 0));
    const input = parseJsonBody(c.req.headers, body, BookSlotRequest);
    if (!d.store.getPatient(input.patientId) || !actor.careTeam.has(input.patientId)) throw unknownRef('patientId', 'unknown_patient', 'no such patient');
    if (slot.booking) {
      // PUT is IDEMPOTENT: the same booking again changes nothing and says so (200)
      if (slot.booking.patientId === input.patientId) return sendJson(c.res, 200, toBookingResponse({ ...slot, booking: slot.booking }), NO_STORE);
      throw new ProblemError('slot-unavailable', `${slot.id} is already booked`); // 409: conflicts with current state
    }
    const booked = { ...slot, booking: { patientId: input.patientId, bookedBy: actor.providerId, bookedAt: new Date() } };
    d.clinical.saveSlot(booked);
    sendJson(c.res, 201, toBookingResponse(booked), { ...NO_STORE, Location: `${versionPrefix(c.req)}/appointment-slots/${slot.id}/booking` });
  });
  r.on('DELETE', '/appointment-slots/{slotId}/booking', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const slot = slotOr404(param(c, 0));
    if (!slot.booking || !actor.careTeam.has(slot.booking.patientId)) throw notFound('booking'); // second DELETE: 404, same state
    d.clinical.saveSlot({ ...slot, booking: null });
    sendEmpty(c.res, 204);
  });

  // ── claims ───────────────────────────────────────────────────────────────
  const ClaimList = z.strictObject({ ...PageQuery, encounterId: EncounterIdSchema, sort: sortParam(CLAIM_SORTS, 'oldest') });
  r.on('GET', '/claims', { query: ClaimList, cost: 2, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const encounter = visibleEncounter(actor, c.query.encounterId);
    const claims = d.clinical.listClaims().filter((cl) => cl.encounterId === encounter.id);
    const sort = c.query.sort;
    sendJson(c.res, 200, pageOf(c, claims, { name: sort, spec: CLAIM_SORTS[sort] }, { encounterId: encounter.id }, subOf(actor), toClaimResponse), NO_STORE);
  });
  r.on('GET', '/claims/{claimId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const claim = d.clinical.getClaim(idOr404(ClaimIdSchema, param(c, 0), 'claim'));
    if (!claim || !actor.careTeam.has(claim.patientId)) throw notFound('claim');
    sendJson(c.res, 200, toClaimResponse(claim), NO_STORE);
  });
  // Money write: if the limiter can't be consulted, REFUSE (fail closed, ADR-011 b)
  r.on('POST', '/claims', { query: NO_QUERY, onLimiterFailure: 'closed', auth: 'clinician' }, async ({ req, res }) => submitClaim(req, res, d));

  // ── orders (Ch 11) ───────────────────────────────────────────────────────
  const OrderList = z.strictObject({
    ...PageQuery,
    patientId: PatientIdSchema.optional(),
    status: z.enum(ORDER_STATUSES).optional(),
    kind: z.enum(ORDER_KINDS).optional(),
    sort: sortParam(ORDER_SORTS, 'new'),
  });
  r.on('GET', '/orders', { query: OrderList, cost: 2, auth: 'principal' }, async (c) => {
    const who = requireClinicianOrPartner(c.req);
    const { patientId, status, kind, sort } = c.query;
    const rows = d.clinical
      .listOrders()
      .filter((o) => orderVisible(who, o) && (patientId === undefined || o.patientId === patientId) && (status === undefined || o.status === status) && (kind === undefined || o.kind === kind));
    sendJson(c.res, 200, pageOf(c, rows, { name: sort, spec: ORDER_SORTS[sort] }, { patientId, status, kind }, subOf(who), toOrderResponse), NO_STORE);
  });
  r.on('GET', '/orders/{orderId}', { query: NO_QUERY, auth: 'principal' }, async (c) => {
    const who = requireClinicianOrPartner(c.req);
    const order = d.clinical.getOrder(idOr404(OrderIdSchema, param(c, 0), 'order'));
    if (!order || !orderVisible(who, order)) throw notFound('order');
    sendJson(c.res, 200, toOrderResponse(order), NO_STORE);
  });

  // ── the clearinghouse webhook (Ch 12 increment B, ADR-012b) ──────────────
  // Partner machines have no session: they get a partner-sized bucket, per IP. Money ingress
  // fails CLOSED if the limiter is down: the sender retries, so refusing costs latency, not data.
  r.on('POST', '/webhooks/claims', { query: NO_QUERY, budget: 'write', onLimiterFailure: 'closed', anonTier: 'partner' }, async ({ req, res }) => {
    const w = d.webhooks;
    if (!w) throw new ProblemError('service-unavailable', 'the claim webhook receiver is not configured', {}, { 'Retry-After': '300' });
    const raw = await readBody(req, d.maxBodyBytes); // the RAW bytes: nothing is parsed before the signature is checked
    const stats = w.inbox.stats;
    stats.received++;
    const header = req.headers[SIGNATURE_HEADER];
    const verdict = verifySignature(typeof header === 'string' ? header : undefined, raw, w.secrets, Math.floor(Date.now() / 1000));
    if (!verdict.ok) {
      // the audit line names the outcome and the source, never the secret or the signature
      w.log(`[webhook] verify=${verdict.reason} from=${req.socket.remoteAddress ?? '?'} bytes=${raw.length}`);
      if (verdict.reason === 'stale') {
        stats.stale++;
        throw new ProblemError('bad-request', `signature timestamp outside the ${TOLERANCE_SEC} s tolerance window`);
      }
      if (verdict.reason === 'malformed') stats.malformed++;
      stats.signatureFailures++;
      throw new ProblemError('unauthorized', 'missing or invalid webhook signature', {}, { 'WWW-Authenticate': WEBHOOK_CHALLENGE });
    }
    stats.verified++;
    if (verdict.key === 'previous') stats.rotationPreviousKeyUsed++;
    const event = parseOrThrow(ClaimStatusChanged, readJson(req.headers, raw), 'the event failed validation'); // trusted bytes, now parsed
    if (!d.clinical.getClaim(event.claim_id)) throw unknownRef('claim_id', 'unknown_claim', 'no such claim'); // 422: retrying can't fix it
    const outcome = w.inbox.accept(event);
    w.log(`[webhook] event=${event.event_id} claim=${event.claim_id} status=${event.status} verify=ok(${verdict.key}) dedup=${outcome === 'queued' ? 'new' : 'hit'}`);
    // ACK FAST: 202 for a new event (the remittance is posted by the worker, after this response), 200 for a duplicate
    sendJson(res, outcome === 'queued' ? 202 : 200, { eventId: event.event_id, status: outcome }, NO_STORE);
  });

  return r;
}

/** Parse a PUT body for the already-applied check without letting its errors outrank the 412. */
function tryParseReplacement(req: IncomingMessage, body: Buffer, schema: ReturnType<typeof replaceEncounterRequest>) {
  try {
    return parseJsonBody(req.headers, body, schema);
  } catch {
    return undefined;
  }
}

/**
 * POST /claims, made replay-safe (Ch 10 Ex 2):
 *   key present? → body → JSON → fingerprint → begin(key) → new | replay | in-flight | mismatch | quota
 * Only a 'new' request reaches the clearinghouse. Its final response (any status
 * < 500) is stored under the key, so a retry after a lost response gets the SAME
 * response and causes NO second submission.
 */
async function submitClaim(req: IncomingMessage, res: ServerResponse, d: ResourceDeps): Promise<void> {
  const actor = requireActor(req);
  const keyHeader = req.headers['idempotency-key'];
  if (keyHeader === undefined) throw new ProblemError('bad-request', 'POST /claims requires an Idempotency-Key header (a UUID per logical submission)');
  const key = parseQuery(IdempotencyKey, keyHeader, 'invalid Idempotency-Key header');
  const raw = readJson(req.headers, await readBody(req, d.maxBodyBytes)); // 413/415/400 are not stored: nothing ran
  const principal = actor.providerId; // keys are scoped per caller
  const begin = d.idempotency.begin(principal, key, requestFingerprint('POST', '/claims', raw));
  switch (begin.kind) {
    case 'replay':
      return writeStored(res, begin.response, true);
    case 'in-flight':
      throw new ProblemError('idempotency-in-flight', 'a request with this Idempotency-Key is still being processed; retry shortly', {}, { 'Retry-After': '1' });
    case 'mismatch':
      throw new ProblemError('idempotency-key-reused', 'this Idempotency-Key was already used for a different request', {
        issues: [{ path: 'Idempotency-Key', code: 'reused_with_different_body', message: 'use a new key for a new submission' }],
      });
    case 'quota':
      throw new ProblemError('too-many-requests', 'too many outstanding idempotency keys for this caller', {}, { 'Retry-After': '60' });
    case 'new':
      break;
  }
  let stored: StoredResponse;
  try {
    stored = await processClaim(raw, actor, d, versionPrefix(req));
  } catch (err) {
    if (err instanceof ProblemError && err.status < 500) {
      // deterministic outcome: a retry of the same request deserves the same answer
      d.idempotency.complete(principal, key, {
        status: err.status,
        headers: { 'Content-Type': PROBLEM_CONTENT_TYPE, 'Cache-Control': 'no-store', ...err.headers },
        body: problemDocument(err.type, err.message, currentContext()?.requestId, err.extensions),
      });
    } else {
      d.idempotency.release(principal, key); // our failure: let the retry run for real
    }
    throw err;
  }
  d.idempotency.complete(principal, key, stored);
  writeStored(res, stored, false);
}

/**
 * LAB ONLY (Ch 10 Ex 2's "before"): the Ch 9 shape of POST /claims, with no
 * Idempotency-Key. Mounted at /lab/claims/naive when PULSELY_LAB_ROUTES=1 so the
 * lost-response drill (labs/ch10/lost-response.ts) can show the double submission.
 */
export async function naiveSubmitClaim(req: IncomingMessage, res: ServerResponse, d: ResourceDeps): Promise<void> {
  const actor = requireActor(req);
  const raw = readJson(req.headers, await readBody(req, d.maxBodyBytes));
  writeStored(res, await processClaim(raw, actor, d, '/v1'), false);
}

async function processClaim(raw: unknown, actor: Actor, d: ResourceDeps, prefix: string): Promise<StoredResponse> {
  const claim = parseOrThrow(CreateClaimRequest, raw); // → ValidatedClaim (422 otherwise)
  const encounter = d.clinical.getEncounter(claim.encounterId);
  if (!encounter || !actor.careTeam.has(encounter.patientId)) throw unknownRef('encounterId', 'unknown_encounter', 'no such encounter');
  // Visible but not yours to bill: the one place 403 is honest (the caller already knows it exists).
  if (encounter.providerId !== actor.providerId) throw new ProblemError('forbidden', 'only the rendering provider may bill this encounter');
  const draft = draftClaim(claim, encounter, actor.providerId, new Date());
  const { ref } = await d.clearinghouse.submit(draft.id); // ← the await a retry can arrive during
  const submitted = markSubmitted(draft, ref);
  d.clinical.addClaim(submitted);
  return { status: 201, headers: { Location: `${prefix}/claims/${submitted.id}`, ...NO_STORE }, body: toClaimResponse(submitted) };
}

function writeStored(res: ServerResponse, s: StoredResponse, replayed: boolean): void {
  res.statusCode = s.status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(s.headers)) res.setHeader(k, v);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.end(JSON.stringify(s.body));
}
