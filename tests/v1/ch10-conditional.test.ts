/**
 * Ch 10 Ex 3: conditional requests on encounters. One validator (the ETag, from
 * the encounter's version), two wins:
 *   READ  path: If-None-Match → 304 (no body; bandwidth)
 *   WRITE path: If-Match      → 412 when someone else changed it first (no lost update)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { etagFor, ifMatchHolds, ifNoneMatchHits } from '../../src/v1/http.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

let h: V1Harness;
beforeAll(async () => {
  h = await startV1();
});
afterAll(() => h.close());

const json = { 'content-type': 'application/json' };
async function newEncounter() {
  const res = await fetch(`${h.base}/encounters`, { method: 'POST', headers: { cookie: SESSIONS.reyes, ...json }, body: JSON.stringify(ENCOUNTER) });
  expect(res.status).toBe(201);
  return { id: (await res.json()).id as string, etag: res.headers.get('etag') ?? '' };
}
const get = (id: string, headers: Record<string, string> = {}, cookie: string = SESSIONS.reyes) =>
  fetch(`${h.base}/encounters/${id}`, { headers: { cookie, ...headers } });
const edit = (note: string) => ({ reason: ENCOUNTER.reason, durationMinutes: 20, scheduledFor: ENCOUNTER.scheduledFor, note });
const put = (id: string, body: unknown, ifMatch: string | undefined, cookie: string = SESSIONS.reyes) =>
  fetch(`${h.base}/encounters/${id}`, {
    method: 'PUT',
    headers: { cookie, ...json, ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }) },
    body: JSON.stringify(body),
  });

describe('READ path: ETag + If-None-Match', () => {
  it('GET carries a strong ETag; If-None-Match with it → 304, no body, same ETag', async () => {
    const { id, etag } = await newEncounter();
    expect(etag).toBe('"v1"');
    const full = await get(id);
    expect(full.status).toBe(200);
    expect(full.headers.get('etag')).toBe('"v1"');
    expect(full.headers.get('cache-control')).toBe('no-store'); // PHI: the ETag is for app-level revalidation, not shared caches
    const cached = await get(id, { 'if-none-match': '"v1"' });
    expect(cached.status).toBe(304);
    expect(cached.headers.get('etag')).toBe('"v1"');
    expect(await cached.text()).toBe('');
  });

  it('If-None-Match uses WEAK comparison (W/"v1" matches) and accepts a list', async () => {
    const { id } = await newEncounter();
    expect((await get(id, { 'if-none-match': 'W/"v1"' })).status).toBe(304);
    expect((await get(id, { 'if-none-match': '"v7", "v1"' })).status).toBe(304);
    expect((await get(id, { 'if-none-match': '"v2"' })).status).toBe(200);
  });

  it('HEAD: the GET headers (ETag, Content-Length) without the body; conditional too', async () => {
    const { id } = await newEncounter();
    const head = await fetch(`${h.base}/encounters/${id}`, { method: 'HEAD', headers: { cookie: SESSIONS.reyes } });
    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toBe('"v1"');
    expect(Number(head.headers.get('content-length'))).toBeGreaterThan(0);
    expect(await head.text()).toBe('');
    expect((await fetch(`${h.base}/encounters/${id}`, { method: 'HEAD', headers: { cookie: SESSIONS.reyes, 'if-none-match': '"v1"' } })).status).toBe(304);
  });
});

describe('WRITE path: If-Match (optimistic concurrency, no lost update)', () => {
  it('PUT without If-Match → 428: the contract forbids blind overwrites of a clinical note', async () => {
    const { id } = await newEncounter();
    const res = await put(id, edit('no precondition'), undefined);
    expect(res.status).toBe(428);
    expect((await res.json()).type).toBe('https://errors.pulsely.health/precondition-required');
  });

  it('two clinicians edit the same version: the first wins (200, "v2"); the second gets 412, not a silent clobber', async () => {
    const { id } = await newEncounter();
    // Both read v1.
    expect((await get(id)).headers.get('etag')).toBe('"v1"');
    expect((await get(id, {}, SESSIONS.nakamura)).headers.get('etag')).toBe('"v1"');
    const reyes = await put(id, edit('BP 148/92. Increase lisinopril.'), '"v1"');
    expect(reyes.status).toBe(200);
    expect(reyes.headers.get('etag')).toBe('"v2"');
    const nakamura = await put(id, edit('BP fine, no change.'), '"v1"', SESSIONS.nakamura);
    expect(nakamura.status).toBe(412);
    expect(nakamura.headers.get('etag')).toBe('"v2"'); // tells the loser what to re-read
    expect((await nakamura.json()).type).toBe('https://errors.pulsely.health/precondition-failed');
    // Dr. Reyes's note survived.
    expect((await (await get(id)).json()).note).toBe('BP 148/92. Increase lisinopril.');
    // The loser re-reads, merges, retries with the new validator.
    const merged = await put(id, edit('BP 148/92. Increase lisinopril. Covering: reviewed.'), '"v2"', SESSIONS.nakamura);
    expect(merged.status).toBe(200);
    expect(merged.headers.get('etag')).toBe('"v3"');
  });

  it('after a write, the old copy no longer revalidates: If-None-Match "v1" → 200 + "v2"', async () => {
    const { id } = await newEncounter();
    await put(id, edit('changed'), '"v1"');
    const res = await get(id, { 'if-none-match': '"v1"' });
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"v2"');
  });

  it('If-Match uses STRONG comparison: W/"v1" never matches; * matches any current version', async () => {
    const { id } = await newEncounter();
    expect((await put(id, edit('weak'), 'W/"v1"')).status).toBe(412);
    const star = await put(id, edit('star'), '*');
    expect(star.status).toBe(200);
    expect(star.headers.get('etag')).toBe('"v2"');
  });

  it('PUT is EARNED-idempotent: re-sending the same state changes nothing (same ETag, same updatedAt)', async () => {
    const { id } = await newEncounter();
    const first = await put(id, edit('same note'), '"v1"');
    const firstBody = await first.json();
    const again = await put(id, edit('same note'), '"v2"');
    expect(again.status).toBe(200);
    expect(again.headers.get('etag')).toBe('"v2"'); // not "v3": nothing changed, so no new version
    expect((await again.json()).updatedAt).toBe(firstBody.updatedAt);
  });

  it('the lost-response retry: the same PUT with the OLD ETag gets 200 (already applied, RFC 9110 §13.1.1), not 412', async () => {
    const { id } = await newEncounter();
    expect((await put(id, edit('signed off'), '"v1"')).status).toBe(200); // ← imagine this response was lost
    const retry = await put(id, edit('signed off'), '"v1"');
    expect(retry.status).toBe(200);
    expect(retry.headers.get('etag')).toBe('"v2"');
    // but a DIFFERENT edit with that stale ETag is still a conflict
    expect((await put(id, edit('something else'), '"v1"')).status).toBe(412);
  });

  it('the precondition outranks the content: a stale If-Match with an invalid body is 412, not 422', async () => {
    const { id } = await newEncounter();
    await put(id, edit('v2'), '"v1"');
    expect((await put(id, { note: 42 }, '"v1"')).status).toBe(412);
    expect((await put(id, { note: 42 }, '"v2"')).status).toBe(422);
  });

  it('PUT replaces the EDITABLE representation only: server-owned fields are rejected, not ignored', async () => {
    const { id } = await newEncounter();
    const res = await put(id, { ...edit('x'), status: 'signed' }, '"v1"');
    expect(res.status).toBe(422);
    expect((await res.json()).issues[0]).toMatchObject({ code: 'unrecognized_keys' });
  });

  it('an encounter you may not see is a 404 for every method (never 412/428, which would confirm it exists)', async () => {
    const { id } = await newEncounter();
    expect((await get(id, {}, SESSIONS.okafor)).status).toBe(404);
    expect((await put(id, edit('x'), '"v1"', SESSIONS.okafor)).status).toBe(404);
    expect((await put(id, edit('x'), undefined, SESSIONS.okafor)).status).toBe(404);
  });
});

describe('validator helpers (unit)', () => {
  it('etagFor / ifNoneMatchHits / ifMatchHolds', () => {
    expect(etagFor(3)).toBe('"v3"');
    expect(ifNoneMatchHits(undefined, '"v3"')).toBe(false);
    expect(ifNoneMatchHits('*', '"v3"')).toBe(true);
    expect(ifNoneMatchHits('W/"v3"', '"v3"')).toBe(true);
    expect(ifMatchHolds('W/"v3"', '"v3"')).toBe(false);
    expect(ifMatchHolds('"v1", "v3"', '"v3"')).toBe(true);
    expect(ifMatchHolds('"v1"', '"v3"')).toBe(false);
  });
});
