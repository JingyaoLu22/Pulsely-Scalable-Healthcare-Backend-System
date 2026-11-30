/**
 * Pulsely's contract resources, implemented against api/openapi.yaml (served
 * under /v1 since Ch 11; the Ch 10 unversioned paths are a deprecated alias).
 * The templates below ARE the spec's paths (tests/v1/contract.test.ts proves the
 * two sets are equal):
 *
 *   /patients                                GET              (care team only, paginated)
 *   /patients/{patientId}                    GET
 *   /encounters                              GET  POST        (POST → 201 + Location + ETag)
 *   /encounters/{encounterId}                GET  PUT         (ETag; If-None-Match → 304; PUT needs If-Match → 428/412; signed → 409)
 *   /encounters/{encounterId}/signature      POST             (Ch 14: sign the version you read; If-Match → 428/412)
 *   /appointment-slots                       GET              (public, no PHI, briefly cacheable)
 *   /appointment-slots/{slotId}              GET
 *   /appointment-slots/{slotId}/booking      GET  PUT  DELETE (PUT idempotent; 409 slot-unavailable)
 *   /claims                                  GET  POST        (POST needs Idempotency-Key; replay-safe; signed-before-billed → 409)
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
 *
 * Ch 14: this file is now an INBOUND ADAPTER only. The use cases live in
 * src/modules/* (shared with the Nest service); here: HTTP in (query schemas,
 * headers, preconditions), a service call, HTTP out (status, ETag, Location, cache).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { ProblemError } from '../lib/problem.js';
import type { Store } from '../v0/store.js';
import type { AppServices } from '../modules/compose.js';
import { submitIdempotently } from '../modules/claims/http/submit.js';
import { receiveClaimWebhook, type WebhookReceiver } from '../modules/claims/http/webhook-intake.js';
import { idOr404 } from '../modules/shared/errors.js';
import { BY_ID, byCreated, pageOf, pageVia } from '../modules/shared/paging.js';
import { ENCOUNTER_ORDERS } from '../modules/encounters/encounter-store.js';
import { BY_NAME } from '../modules/search/search.service.js';
import { requireActor, requireClinicianOrPartner } from './actor.js';
import { parseJsonBody, parseOrThrow, readJson } from './boundary.js';
import type { ClinicalStore } from './clinical-store.js';
import { CreateClaimRequest, toClaimResponse } from './contracts/claims.js';
import { createEncounterRequest, replaceEncounterRequest, toEncounterResponse, type ReasonGate } from './contracts/encounters.js';
import { toOrderResponse } from './contracts/orders.js';
import { BookSlotRequest, toBookingResponse, toPatientResponse, toSlotResponse } from './contracts/scheduling.js';
import type { CursorCodec } from './cursor.js';
import { clientOf, type DeprecationTracker } from './deprecations.js';
import { subjectOf, type Actor } from './domain/actors.js';
import type { Claim } from './domain/claims.js';
import { isLocked, isNoOpReplacement, type Encounter } from './domain/encounters.js';
import { ClaimIdSchema, EncounterIdSchema, PatientIdSchema, ProviderIdSchema } from './domain/ids.js';
import { ORDER_KINDS, ORDER_STATUSES, type Order } from './domain/orders.js';
import { etagFor, ifMatchHolds, ifNoneMatchHits, readBody, sendEmpty, sendJson } from './http.js';
import type { IdempotencyStore, StoredResponse } from './idempotency.js';
import { SIGNATURE_HEADER } from './webhooks.js';
import { PageQuery, type SortSpec } from './pagination.js';
import { Router, type RouteContext } from './router.js';

export interface ResourceDeps {
  store: Store;
  clinical: ClinicalStore;
  idempotency: IdempotencyStore;
  cursors: CursorCodec;
  deprecations: DeprecationTracker;
  /** Ch 14: the use cases (src/modules), shared with the Nest service. */
  services: AppServices;
  /** Ch 12: the clearinghouse webhook receiver; undefined → 503 (not configured). */
  webhooks: WebhookReceiver | undefined;
  maxBodyBytes: number;
  reasonGate: ReasonGate;
}

export const NO_STORE = { 'Cache-Control': 'no-store' }; // PHI: never cached anywhere, so every read reaches us (and the audit, Ch 34)
export const PUBLIC_SHORT = { 'Cache-Control': 'public, max-age=5' }; // availability: no PHI, a CDN may absorb read spikes
export const NO_QUERY = z.strictObject({}); // a point read takes no parameters: anything sent is a client bug, said loudly

// ── the sort allow-lists (ADR-011 a): client-facing name → a total order ending in the unique id.
// In Part IV each one maps to a composite index in the same order, e.g. (created_at DESC, id DESC).
// Encounters' allow-list lives with their store port since Ch 19 (the Postgres adapter mirrors it in SQL).
export const ENCOUNTER_SORTS = ENCOUNTER_ORDERS;
export const CLAIM_SORTS = { oldest: byCreated<Claim>('asc'), new: byCreated<Claim>('desc') } as const;
export const ORDER_SORTS = { new: byCreated<Order>('desc'), oldest: byCreated<Order>('asc') } as const;

export const sortParam = <S extends Record<string, unknown>>(sorts: S, def: keyof S & string) => {
  const names = Object.keys(sorts);
  return z
    .string()
    .refine((s): s is keyof S & string => names.includes(s), { message: `sort must be one of: ${names.join(', ')}` })
    .default(def);
};

// ── the query schemas (one per collection route; shared with the Nest controllers) ──
export const EncounterList = z.strictObject({ ...PageQuery, patientId: PatientIdSchema.optional(), sort: sortParam(ENCOUNTER_SORTS, 'oldest'), q: z.string().trim().min(2).max(200).optional() });
export const SlotList = z.strictObject({ ...PageQuery, providerId: ProviderIdSchema.optional(), available: z.enum(['true', 'false']).optional() });
export const ClaimList = z.strictObject({ ...PageQuery, encounterId: EncounterIdSchema, sort: sortParam(CLAIM_SORTS, 'oldest') });
export const OrderList = z.strictObject({
  ...PageQuery,
  patientId: PatientIdSchema.optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  kind: z.enum(ORDER_KINDS).optional(),
  sort: sortParam(ORDER_SORTS, 'new'),
});
export const SearchQuery = z.strictObject({ ...PageQuery, q: z.string().trim().min(2).max(64) });
export const PatientList = z.strictObject(PageQuery);

/**
 * The version prefix the request came in on. The Ch 10 unversioned paths are a
 * deprecated ALIAS of /v1: their responses must stay what Ch 10 published,
 * including the Location they point to.
 */
export const versionPrefix = (req: IncomingMessage) => (fullUrl(req).startsWith('/v1/') ? '/v1' : '');

/**
 * The URL as the client sent it. A framework that MOUNTS a router at a prefix
 * (Express, Ch 13) strips it from `req.url` and keeps the original elsewhere.
 */
export function fullUrl(req: IncomingMessage): string {
  return 'originalUrl' in req && typeof req.originalUrl === 'string' ? req.originalUrl : (req.url ?? '/');
}

/** Every response carrying the deprecated `note` is counted for clients not known to read `noteContent` (Ch 11 Ex 4). */
export const encounterOut = (deprecations: DeprecationTracker, req: IncomingMessage, e: Encounter) => {
  deprecations.served('Encounter.note', clientOf(req.headers));
  return toEncounterResponse(e);
};

/**
 * RFC 9110 §13.1.1: a state-changing request that "appears to have already been
 * applied" MAY get a 2xx instead of 412: the lost-response retry. For a signature:
 * the note is signed and the caller is its rendering provider (the only one who can sign it).
 */
export const signatureAlreadyApplied = (actor: Actor, e: Encounter) => isLocked(e) && e.providerId === actor.providerId;

export function contractRouter(d: ResourceDeps): Router {
  const s = d.services;
  const createEncounter = createEncounterRequest(d.reasonGate);
  const replaceRequest = replaceEncounterRequest(d.reasonGate);
  const param = (c: { params: readonly string[] }, i: number) => c.params[i] ?? '';
  const page = (c: RouteContext<{ limit: number; cursor?: string | undefined }>) => ({ path: c.url.pathname, limit: c.query.limit, cursor: c.query.cursor });
  const out = (req: IncomingMessage, e: Encounter) => encounterOut(d.deprecations, req, e);

  const r = new Router({ autoHead: true });

  // ── patients ─────────────────────────────────────────────────────────────
  r.on('GET', '/patients', { query: PatientList, cost: 2, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    sendJson(c.res, 200, pageOf(d.cursors, page(c), await s.patients.visible(actor), { name: 'id', spec: BY_ID }, {}, subjectOf(actor), toPatientResponse), NO_STORE);
  });
  r.on('GET', '/patients/{patientId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    sendJson(c.res, 200, toPatientResponse(await s.patients.get(requireActor(c.req), param(c, 0))), NO_STORE);
  });
  r.on('GET', '/search/patients', { query: SearchQuery, cost: 5, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const { needle, hits } = await s.search.patientsMatching(actor, c.query.q);
    sendJson(c.res, 200, pageOf(d.cursors, page(c), hits, { name: 'name', spec: BY_NAME }, { q: needle }, subjectOf(actor), toPatientResponse), NO_STORE);
  });

  // ── encounters ───────────────────────────────────────────────────────────
  r.on('GET', '/encounters', { query: EncounterList, cost: 2, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const { patientId, sort, q } = c.query;
    const body = await pageVia(
      d.cursors,
      page(c),
      { name: sort, key: ENCOUNTER_SORTS[sort].key },
      { patientId, q },
      subjectOf(actor),
      (after, limit) => s.encounters.page(actor, { patientId, text: q, order: sort, after, limit }), // the seek happens in the store (Ch 19)
      (e) => out(c.req, e),
    );
    sendJson(c.res, 200, body, NO_STORE);
  });
  r.on('POST', '/encounters', { query: NO_QUERY, auth: 'clinician' }, async ({ req, res }) => {
    const actor = requireActor(req);
    const encounter = await s.encounters.schedule(actor, parseJsonBody(req.headers, await readBody(req, d.maxBodyBytes), createEncounter));
    sendJson(res, 201, out(req, encounter), { ...NO_STORE, Location: `${versionPrefix(req)}/encounters/${encounter.id}`, ETag: etagFor(encounter.version) });
  });
  r.on('GET', '/encounters/{encounterId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const e = await s.encounters.visible(requireActor(c.req), param(c, 0));
    const etag = etagFor(e.version);
    // READ path: the caller's copy is current → 304, no body (bandwidth saver)
    if (ifNoneMatchHits(c.req.headers['if-none-match'], etag)) return sendEmpty(c.res, 304, { ETag: etag, ...NO_STORE });
    sendJson(c.res, 200, out(c.req, e), { ETag: etag, ...NO_STORE });
  });
  r.on('PUT', '/encounters/{encounterId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const body = await readBody(c.req, d.maxBodyBytes);
    // Ch 19: there ARE awaits between this read and the save (and other instances), so the If-Match
    // check below only answers the client early; the store's compare-and-swap is what enforces it.
    const e = await s.encounters.visible(actor, param(c, 0));
    const ifMatch = c.req.headers['if-match'];
    if (ifMatch === undefined) throw new ProblemError('precondition-required', 'PUT /encounters/{encounterId} requires If-Match with the ETag you read');
    const current = etagFor(e.version);
    // Preconditions are evaluated BEFORE the content is processed (RFC 9110 §13.2.2).
    if (!ifMatchHolds(ifMatch, current)) {
      // the lost-response retry: the first PUT succeeded, the retry still carries the OLD ETag
      const retry = tryParseReplacement(c.req, body, replaceRequest);
      if (retry && isNoOpReplacement(e, retry)) return sendJson(c.res, 200, out(c.req, e), { ETag: current, ...NO_STORE });
      // WRITE path: someone changed it since you read it → 412, not a silent clobber
      throw new ProblemError('precondition-failed', `the encounter changed since you read it (now ${current}); re-read, merge, retry`, {}, { ETag: current });
    }
    const raw = readJson(c.req.headers, body);
    const input = parseOrThrow(replaceRequest, raw);
    // an old writer still SENDS the deprecated name: an exact use of ReplaceEncounter.note
    if (typeof raw === 'object' && raw !== null && 'note' in raw) d.deprecations.received('ReplaceEncounter.note', clientOf(c.req.headers));
    const updated = await s.encounters.replace(e, input); // 409 if signed (unless nothing changes); 412 if it lost a race
    sendJson(c.res, 200, out(c.req, updated), { ETag: etagFor(updated.version), ...NO_STORE });
  });
  // Ch 14: SIGN the note. You sign exactly the version you reviewed: If-Match is required.
  r.on('POST', '/encounters/{encounterId}/signature', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const e = await s.encounters.visible(actor, param(c, 0));
    const ifMatch = c.req.headers['if-match'];
    if (ifMatch === undefined) throw new ProblemError('precondition-required', 'signing requires If-Match with the ETag of the version you reviewed');
    const current = etagFor(e.version);
    if (!ifMatchHolds(ifMatch, current)) {
      if (signatureAlreadyApplied(actor, e)) return sendJson(c.res, 200, out(c.req, e), { ETag: current, ...NO_STORE });
      throw new ProblemError('precondition-failed', `the encounter changed since you read it (now ${current}); review it again before signing`, {}, { ETag: current });
    }
    const signed = await s.encounters.sign(actor, e); // 403 not the rendering provider; 409 already signed; 412 lost a race
    sendJson(c.res, 200, out(c.req, signed), { ETag: etagFor(signed.version), ...NO_STORE });
  });

  // ── appointment slots ───────────────────────────────────────────────────
  r.on('GET', '/appointment-slots', { query: SlotList, cost: 2 }, async (c) => {
    const { providerId, available } = c.query;
    // public data: the cursor is scoped to the query, not to a principal
    sendJson(c.res, 200, pageOf(d.cursors, page(c), await s.scheduling.list({ providerId, available }), { name: 'id', spec: BY_ID }, { providerId, available }, 'public', toSlotResponse), PUBLIC_SHORT);
  });
  r.on('GET', '/appointment-slots/{slotId}', { query: NO_QUERY }, async (c) => {
    sendJson(c.res, 200, toSlotResponse(await s.scheduling.get(param(c, 0))), PUBLIC_SHORT);
  });
  r.on('GET', '/appointment-slots/{slotId}/booking', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    sendJson(c.res, 200, toBookingResponse(await s.scheduling.bookingOf(requireActor(c.req), param(c, 0))), NO_STORE);
  });
  r.on('PUT', '/appointment-slots/{slotId}/booking', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const body = await readBody(c.req, d.maxBodyBytes);
    await s.scheduling.get(param(c, 0)); // 404 for an unknown slot outranks a body problem
    const { created, slot } = await s.scheduling.book(actor, param(c, 0), parseJsonBody(c.req.headers, body, BookSlotRequest));
    if (!created) return sendJson(c.res, 200, toBookingResponse(slot), NO_STORE);
    sendJson(c.res, 201, toBookingResponse(slot), { ...NO_STORE, Location: `${versionPrefix(c.req)}/appointment-slots/${slot.id}/booking` });
  });
  r.on('DELETE', '/appointment-slots/{slotId}/booking', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    await s.scheduling.cancel(requireActor(c.req), param(c, 0));
    sendEmpty(c.res, 204);
  });

  // ── claims (Ch 14: the hexagonal module's use cases) ─────────────────────
  r.on('GET', '/claims', { query: ClaimList, cost: 2, auth: 'clinician' }, async (c) => {
    const actor = requireActor(c.req);
    const encounter = await s.encounters.visible(actor, c.query.encounterId);
    const sort = c.query.sort;
    const claims = await s.claims.forEncounter(encounter.id);
    sendJson(c.res, 200, pageOf(d.cursors, page(c), claims, { name: sort, spec: CLAIM_SORTS[sort] }, { encounterId: encounter.id }, subjectOf(actor), toClaimResponse), NO_STORE);
  });
  r.on('GET', '/claims/{claimId}', { query: NO_QUERY, auth: 'clinician' }, async (c) => {
    const claim = await s.claims.visible(requireActor(c.req), idOr404(ClaimIdSchema, param(c, 0), 'claim'));
    sendJson(c.res, 200, toClaimResponse(claim), NO_STORE);
  });
  // Money write: if the limiter can't be consulted, REFUSE (fail closed, ADR-011 b)
  r.on('POST', '/claims', { query: NO_QUERY, onLimiterFailure: 'closed', auth: 'clinician' }, async ({ req, res }) => {
    const actor = requireActor(req);
    const raw = readJson(req.headers, await readBody(req, d.maxBodyBytes)); // 413/415/400 are not stored: nothing ran
    const { stored, replayed } = await submitIdempotently({
      idempotency: d.idempotency,
      principal: actor.providerId,
      keyHeader: req.headers['idempotency-key'],
      raw,
      run: () => processClaim(raw, actor, d, versionPrefix(req)),
    });
    writeStored(res, stored, replayed);
  });

  // ── orders (Ch 11) ───────────────────────────────────────────────────────
  r.on('GET', '/orders', { query: OrderList, cost: 2, auth: 'principal' }, async (c) => {
    const who = requireClinicianOrPartner(c.req);
    const { patientId, status, kind, sort } = c.query;
    sendJson(c.res, 200, pageOf(d.cursors, page(c), s.orders.list(who, { patientId, status, kind }), { name: sort, spec: ORDER_SORTS[sort] }, { patientId, status, kind }, subjectOf(who), toOrderResponse), NO_STORE);
  });
  r.on('GET', '/orders/{orderId}', { query: NO_QUERY, auth: 'principal' }, async (c) => {
    sendJson(c.res, 200, toOrderResponse(s.orders.get(requireClinicianOrPartner(c.req), param(c, 0))), NO_STORE);
  });

  // ── the clearinghouse webhook (Ch 12 increment B, ADR-012b) ──────────────
  // Partner machines have no session: they get a partner-sized bucket, per IP. Money ingress
  // fails CLOSED if the limiter is down: the sender retries, so refusing costs latency, not data.
  r.on('POST', '/webhooks/claims', { query: NO_QUERY, budget: 'write', onLimiterFailure: 'closed', anonTier: 'partner' }, async ({ req, res }) => {
    if (!d.webhooks) throw new ProblemError('service-unavailable', 'the claim webhook receiver is not configured', {}, { 'Retry-After': '300' });
    const raw = await readBody(req, d.maxBodyBytes); // the RAW bytes: nothing is parsed before the signature is checked
    const header = req.headers[SIGNATURE_HEADER];
    const { status, body } = receiveClaimWebhook(d.webhooks, raw, req.headers, typeof header === 'string' ? header : undefined, req.socket.remoteAddress ?? '?', (id) => Boolean(d.clinical.getClaim(id)));
    sendJson(res, status, body, NO_STORE);
  });

  return r;
}

/** Parse a PUT body for the already-applied check without letting its errors outrank the 412. */
export function tryParseReplacement(req: IncomingMessage, body: Buffer, schema: ReturnType<typeof replaceEncounterRequest>) {
  try {
    return parseJsonBody(req.headers, body, schema);
  } catch {
    return undefined;
  }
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
  const submitted = await d.services.claims.submit(actor, claim); // domain errors → problems at the chokepoint
  return { status: 201, headers: { Location: `${prefix}/claims/${submitted.id}`, ...NO_STORE }, body: toClaimResponse(submitted) };
}

export function writeStored(res: ServerResponse, s: StoredResponse, replayed: boolean): void {
  res.statusCode = s.status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(s.headers)) res.setHeader(k, v);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.end(JSON.stringify(s.body));
}
