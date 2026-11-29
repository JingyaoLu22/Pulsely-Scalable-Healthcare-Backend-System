/**
 * Pulsely's contract resources (Ch 10), implemented against api/openapi.yaml.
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
 *   (+ HEAD wherever GET is, from the router)
 *
 * Handlers never write an error themselves: they THROW ProblemError and the one
 * chokepoint in app.ts emits application/problem+json. Policy (ADR-010): a PHI
 * resource you may not see is a 404, exactly like one that does not exist.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { PROBLEM_CONTENT_TYPE, problemDocument, ProblemError } from '../lib/problem.js';
import type { Store } from '../v0/store.js';
import { requireActor, type Actor } from './actor.js';
import { parseJsonBody, parseOrThrow, parseQuery, readJson } from './boundary.js';
import type { Clearinghouse } from './clearinghouse.js';
import type { ClinicalStore } from './clinical-store.js';
import { currentContext } from './context.js';
import { CreateClaimRequest, toClaimResponse } from './contracts/claims.js';
import { createEncounterRequest, replaceEncounterRequest, toEncounterResponse, type ReasonGate } from './contracts/encounters.js';
import { BookSlotRequest, toBookingResponse, toPatientResponse, toSlotResponse } from './contracts/scheduling.js';
import { draftClaim, markSubmitted } from './domain/claims.js';
import { isNoOpReplacement, replaceEncounter, scheduleEncounter, type Encounter } from './domain/encounters.js';
import { ClaimIdSchema, EncounterIdSchema, PatientIdSchema, ProviderIdSchema } from './domain/ids.js';
import { SlotIdSchema, type Slot } from './domain/slots.js';
import { etagFor, ifMatchHolds, ifNoneMatchHits, readBody, sendEmpty, sendJson } from './http.js';
import { requestFingerprint, type IdempotencyStore, type StoredResponse } from './idempotency.js';
import { PageQuery, paginate } from './pagination.js';
import { Router, type RouteContext } from './router.js';

export interface ResourceDeps {
  store: Store;
  clinical: ClinicalStore;
  idempotency: IdempotencyStore;
  clearinghouse: Clearinghouse;
  maxBodyBytes: number;
  reasonGate: ReasonGate;
}

const NO_STORE = { 'Cache-Control': 'no-store' }; // PHI: never cached anywhere, so every read reaches us (and the audit, Ch 34)
const PUBLIC_SHORT = { 'Cache-Control': 'public, max-age=5' }; // availability: no PHI, a CDN may absorb read spikes
const IdempotencyKey = z.string().min(8).max(255).regex(/^[\x21-\x7E]+$/, 'visible ASCII only');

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

export function contractRouter(d: ResourceDeps): Router {
  const createEncounter = createEncounterRequest(d.reasonGate);
  const replaceRequest = replaceEncounterRequest(d.reasonGate);
  const query = (url: URL) => Object.fromEntries(url.searchParams);
  const param = (c: RouteContext, i: number) => c.params[i] ?? '';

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

  const r = new Router({ autoHead: true });

  // ── patients ─────────────────────────────────────────────────────────────
  r.on('GET', '/patients', async ({ req, res, url }) => {
    const actor = requireActor(req);
    const q = parseQuery(z.strictObject(PageQuery), query(url));
    const mine = d.store.listPatients().filter((p) => actor.careTeam.has(p.id));
    const page = paginate(mine, (p) => p.id, q.limit, q.cursor);
    sendJson(res, 200, { items: page.items.map(toPatientResponse), nextCursor: page.nextCursor }, NO_STORE);
  });
  r.on('GET', '/patients/{patientId}', async (c) => {
    const actor = requireActor(c.req);
    const id = idOr404(PatientIdSchema, param(c, 0), 'patient');
    const patient = d.store.getPatient(id);
    if (!patient || !actor.careTeam.has(id)) throw notFound('patient');
    sendJson(c.res, 200, toPatientResponse(patient), NO_STORE);
  });

  // ── encounters ───────────────────────────────────────────────────────────
  r.on('GET', '/encounters', async ({ req, res, url }) => {
    const actor = requireActor(req);
    const q = parseQuery(z.strictObject({ ...PageQuery, patientId: PatientIdSchema.optional() }), query(url));
    const visible = d.clinical.listEncounters().filter((e) => actor.careTeam.has(e.patientId) && (q.patientId === undefined || e.patientId === q.patientId));
    const page = paginate(visible, (e) => e.id, q.limit, q.cursor);
    sendJson(res, 200, { items: page.items.map(toEncounterResponse), nextCursor: page.nextCursor }, NO_STORE);
  });
  r.on('POST', '/encounters', async ({ req, res }) => {
    const actor = requireActor(req);
    const input = parseJsonBody(req.headers, await readBody(req, d.maxBodyBytes), createEncounter);
    if (!d.store.getPatient(input.patientId) || !actor.careTeam.has(input.patientId))
      throw unknownRef('patientId', 'unknown_patient', 'no such patient'); // off-team reads exactly like nonexistent
    const encounter = scheduleEncounter(input, actor.providerId, new Date());
    d.clinical.addEncounter(encounter);
    sendJson(res, 201, toEncounterResponse(encounter), { ...NO_STORE, Location: `/encounters/${encounter.id}`, ETag: etagFor(encounter.version) });
  });
  r.on('GET', '/encounters/{encounterId}', async (c) => {
    const actor = requireActor(c.req);
    const e = visibleEncounter(actor, param(c, 0));
    const etag = etagFor(e.version);
    // READ path: the caller's copy is current → 304, no body (bandwidth saver)
    if (ifNoneMatchHits(c.req.headers['if-none-match'], etag)) return sendEmpty(c.res, 304, { ETag: etag, ...NO_STORE });
    sendJson(c.res, 200, toEncounterResponse(e), { ETag: etag, ...NO_STORE });
  });
  r.on('PUT', '/encounters/{encounterId}', async (c) => {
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
      if (retry && isNoOpReplacement(e, retry)) return sendJson(c.res, 200, toEncounterResponse(e), { ETag: current, ...NO_STORE });
      // WRITE path: someone changed it since you read it → 412, not a silent clobber
      throw new ProblemError('precondition-failed', `the encounter changed since you read it (now ${current}); re-read, merge, retry`, {}, { ETag: current });
    }
    const input = parseJsonBody(c.req.headers, body, replaceRequest);
    const updated = replaceEncounter(e, input, new Date());
    if (updated !== e) d.clinical.saveEncounter(updated);
    sendJson(c.res, 200, toEncounterResponse(updated), { ETag: etagFor(updated.version), ...NO_STORE });
  });

  // ── appointment slots ───────────────────────────────────────────────────
  r.on('GET', '/appointment-slots', async ({ res, url }) => {
    const q = parseQuery(
      z.strictObject({ ...PageQuery, providerId: ProviderIdSchema.optional(), available: z.enum(['true', 'false']).optional() }),
      query(url),
    );
    const slots = d.clinical
      .listSlots()
      .filter((s) => (q.providerId === undefined || s.providerId === q.providerId) && (q.available === undefined || (s.booking === null) === (q.available === 'true')));
    const page = paginate(slots, (s) => s.id, q.limit, q.cursor);
    sendJson(res, 200, { items: page.items.map(toSlotResponse), nextCursor: page.nextCursor }, PUBLIC_SHORT);
  });
  r.on('GET', '/appointment-slots/{slotId}', async (c) => {
    sendJson(c.res, 200, toSlotResponse(slotOr404(param(c, 0))), PUBLIC_SHORT);
  });
  r.on('GET', '/appointment-slots/{slotId}/booking', async (c) => {
    const actor = requireActor(c.req);
    const slot = slotOr404(param(c, 0));
    if (!slot.booking || !actor.careTeam.has(slot.booking.patientId)) throw notFound('booking');
    sendJson(c.res, 200, toBookingResponse({ ...slot, booking: slot.booking }), NO_STORE);
  });
  r.on('PUT', '/appointment-slots/{slotId}/booking', async (c) => {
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
    sendJson(c.res, 201, toBookingResponse(booked), { ...NO_STORE, Location: `/appointment-slots/${slot.id}/booking` });
  });
  r.on('DELETE', '/appointment-slots/{slotId}/booking', async (c) => {
    const actor = requireActor(c.req);
    const slot = slotOr404(param(c, 0));
    if (!slot.booking || !actor.careTeam.has(slot.booking.patientId)) throw notFound('booking'); // second DELETE: 404, same state
    d.clinical.saveSlot({ ...slot, booking: null });
    sendEmpty(c.res, 204);
  });

  // ── claims ───────────────────────────────────────────────────────────────
  r.on('GET', '/claims', async ({ req, res, url }) => {
    const actor = requireActor(req);
    const q = parseQuery(z.strictObject({ ...PageQuery, encounterId: EncounterIdSchema }), query(url));
    const encounter = visibleEncounter(actor, q.encounterId);
    const claims = d.clinical.listClaims().filter((cl) => cl.encounterId === encounter.id);
    const page = paginate(claims, (cl) => cl.id, q.limit, q.cursor);
    sendJson(res, 200, { items: page.items.map(toClaimResponse), nextCursor: page.nextCursor }, NO_STORE);
  });
  r.on('GET', '/claims/{claimId}', async (c) => {
    const actor = requireActor(c.req);
    const claim = d.clinical.getClaim(idOr404(ClaimIdSchema, param(c, 0), 'claim'));
    if (!claim || !actor.careTeam.has(claim.patientId)) throw notFound('claim');
    sendJson(c.res, 200, toClaimResponse(claim), NO_STORE);
  });
  r.on('POST', '/claims', async ({ req, res }) => submitClaim(req, res, d));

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
    stored = await processClaim(raw, actor, d);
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
  writeStored(res, await processClaim(raw, actor, d), false);
}

async function processClaim(raw: unknown, actor: Actor, d: ResourceDeps): Promise<StoredResponse> {
  const claim = parseOrThrow(CreateClaimRequest, raw); // → ValidatedClaim (422 otherwise)
  const encounter = d.clinical.getEncounter(claim.encounterId);
  if (!encounter || !actor.careTeam.has(encounter.patientId)) throw unknownRef('encounterId', 'unknown_encounter', 'no such encounter');
  // Visible but not yours to bill: the one place 403 is honest (the caller already knows it exists).
  if (encounter.providerId !== actor.providerId) throw new ProblemError('forbidden', 'only the rendering provider may bill this encounter');
  const draft = draftClaim(claim, encounter, actor.providerId, new Date());
  const { ref } = await d.clearinghouse.submit(draft.id); // ← the await a retry can arrive during
  const submitted = markSubmitted(draft, ref);
  d.clinical.addClaim(submitted);
  return { status: 201, headers: { Location: `/claims/${submitted.id}`, ...NO_STORE }, body: toClaimResponse(submitted) };
}

function writeStored(res: ServerResponse, s: StoredResponse, replayed: boolean): void {
  res.statusCode = s.status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(s.headers)) res.setHeader(k, v);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.end(JSON.stringify(s.body));
}
