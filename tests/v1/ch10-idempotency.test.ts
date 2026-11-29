/**
 * Ch 10 Ex 2: claim submission made replay-safe with Idempotency-Key.
 *
 * The book's acceptance test is "two identical requests with the same key →
 * exactly ONE claim exists". We check it at both layers the §1 incident hurt:
 * Pulsely's claim records AND the clearinghouse's submission log (the payer
 * must not see two claims either).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createClearinghouse, type Clearinghouse } from '../../src/v1/clearinghouse.js';
import type { ClaimId } from '../../src/v1/domain/ids.js';
import { canonicalJson, IdempotencyStore, requestFingerprint } from '../../src/v1/idempotency.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

let h: V1Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setup(clearinghouse?: Clearinghouse) {
  const harness = await startV1(clearinghouse ? { clearinghouse } : {});
  h = harness;
  const res = await fetch(`${harness.base}/encounters`, {
    method: 'POST',
    headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json' },
    body: JSON.stringify(ENCOUNTER),
  });
  const encounterId = (await res.json()).id as string;
  const claim = { encounterId, cptCode: '99213', units: 2, chargeAmountCents: 15_000 };
  const submit = (key: string | undefined, body: unknown = claim, cookie: string = SESSIONS.reyes) =>
    fetch(`${harness.base}/claims`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...(key === undefined ? {} : { 'idempotency-key': key }) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { h: harness, encounterId, claim, submit };
}

describe('POST /claims with Idempotency-Key (Ex 2)', () => {
  it('two identical requests, same key → exactly ONE claim and ONE clearinghouse submission; the 2nd is a replay', async () => {
    const { h, encounterId, submit } = await setup();
    const key = randomUUID();
    const first = await submit(key);
    const second = await submit(key); // the client's retry after a lost response
    expect([first.status, second.status]).toEqual([201, 201]);
    const [a, b] = [await first.json(), await second.json()];
    expect(b).toEqual(a); // the STORED response, byte for byte the same representation
    expect(second.headers.get('location')).toBe(first.headers.get('location'));
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(h.clinical.listClaims().filter((c) => c.encounterId === encounterId)).toHaveLength(1);
    expect(h.clearinghouse.submissions()).toHaveLength(1);
  });

  it('key order and whitespace do not make a "different" request (canonical fingerprint)', async () => {
    const { h, claim, submit } = await setup();
    const key = randomUUID();
    await submit(key, claim);
    const reordered = `{ "chargeAmountCents": 15000, "units": 2,\n "cptCode": "99213", "encounterId": "${claim.encounterId}" }`;
    const replay = await submit(key, reordered);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(h.clearinghouse.submissions()).toHaveLength(1);
  });

  it('a retry that arrives WHILE the first is in flight gets 409 + Retry-After, then the replay', async () => {
    const { h, submit } = await setup(createClearinghouse(150)); // a slow clearinghouse: the retry lands mid-flight
    const key = randomUUID();
    const first = submit(key);
    await new Promise((r) => setTimeout(r, 30));
    const early = await submit(key);
    expect(early.status).toBe(409);
    expect(early.headers.get('retry-after')).toBe('1');
    expect((await early.json()).type).toBe('https://errors.pulsely.health/idempotency-in-flight');
    expect((await first).status).toBe(201);
    const later = await submit(key);
    expect(later.status).toBe(201);
    expect(later.headers.get('idempotent-replayed')).toBe('true');
    expect(h.clearinghouse.submissions()).toHaveLength(1);
  });

  it('50 concurrent requests with ONE key → exactly one claim; every 201 is the same claim', async () => {
    const { h, encounterId, submit } = await setup(createClearinghouse(50));
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 50 }, () => submit(key)));
    // Timing decides HOW each loser is told (409 while the winner is in flight, a replayed
    // 201 after it finished); it must never decide WHETHER a second claim is made.
    const outcomes = await Promise.all(all.map(async (r) => ({ status: r.status, replayed: r.headers.get('idempotent-replayed') === 'true', body: await r.json() })));
    expect(outcomes.every((o) => o.status === 201 || o.status === 409)).toBe(true);
    expect(outcomes.filter((o) => o.status === 201 && !o.replayed)).toHaveLength(1); // exactly one request RAN
    expect(new Set(outcomes.filter((o) => o.status === 201).map((o) => o.body.id)).size).toBe(1);
    expect(h.clinical.listClaims().filter((c) => c.encounterId === encounterId)).toHaveLength(1);
    expect(h.clearinghouse.submissions()).toHaveLength(1);
    const m = await (await fetch(`${h.base}/metrics`)).json();
    expect(m.idempotency.new).toBe(1);
    expect(m.idempotency.inFlight + m.idempotency.replay).toBe(49);
  });

  it('same key, DIFFERENT body → 422 idempotency-key-reused, nothing submitted', async () => {
    const { h, claim, submit } = await setup();
    const key = randomUUID();
    expect((await submit(key)).status).toBe(201);
    const res = await submit(key, { ...claim, units: 3 });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.type).toBe('https://errors.pulsely.health/idempotency-key-reused');
    expect(body.issues).toEqual([{ path: 'Idempotency-Key', code: 'reused_with_different_body', message: 'use a new key for a new submission' }]);
    expect(h.clearinghouse.submissions()).toHaveLength(1);
  });

  it('no key → 400 (policy: claim writes REQUIRE one); a malformed key → 400 naming the header', async () => {
    const { h, submit } = await setup();
    const missing = await submit(undefined);
    expect(missing.status).toBe(400);
    expect((await missing.json()).detail).toMatch(/Idempotency-Key/);
    const short = await submit('abc');
    expect(short.status).toBe(400);
    expect((await short.json()).detail).toBe('invalid Idempotency-Key header');
    expect(h.clearinghouse.submissions()).toHaveLength(0);
  });

  it('keys are scoped per principal: the same key from two callers never collides or replays across', async () => {
    const { h, encounterId, claim, submit } = await setup();
    const key = 'shared-key-0001';
    const reyes = await submit(key);
    expect(reyes.status).toBe(201);
    // Nakamura (covering) sends the SAME key and SAME body: not a replay of Reyes's 201. It runs, as
    // Nakamura, and is refused on its own merits (403: not the rendering provider).
    const nakamura = await submit(key, claim, SESSIONS.nakamura);
    expect(nakamura.status).toBe(403);
    expect(nakamura.headers.get('idempotent-replayed')).toBeNull();
    expect(h.clinical.listClaims().filter((c) => c.encounterId === encounterId)).toHaveLength(1);
  });

  it('a deterministic 4xx is stored and replayed too (a retry gets the same answer)', async () => {
    const { h, claim, submit } = await setup();
    const key = randomUUID();
    const first = await submit(key, claim, SESSIONS.nakamura); // 403: not the rendering provider
    const again = await submit(key, claim, SESSIONS.nakamura);
    expect([first.status, again.status]).toEqual([403, 403]);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.headers.get('content-type')).toBe('application/problem+json');
    const [a, b] = [await first.json(), await again.json()];
    expect(b).toEqual(a); // including the ORIGINAL instance: it is a replay of that occurrence
    expect(h.clearinghouse.submissions()).toHaveLength(0);
  });

  it('a 5xx releases the key: the retry runs for real and succeeds once', async () => {
    let failNext = true;
    const flaky = createClearinghouse(5);
    const clearinghouse: Clearinghouse = {
      submit: async (id: ClaimId) => {
        if (failNext) {
          failNext = false;
          throw new Error('clearinghouse connection reset (synthetic)');
        }
        return flaky.submit(id);
      },
      submissions: () => flaky.submissions(),
    };
    const { h, encounterId, submit } = await setup(clearinghouse);
    const key = randomUUID();
    const first = await submit(key);
    expect(first.status).toBe(500);
    const retry = await submit(key);
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBeNull(); // it RAN; nothing was stored for the 500
    expect(h.clinical.listClaims().filter((c) => c.encounterId === encounterId)).toHaveLength(1);
    expect(h.clearinghouse.submissions()).toHaveLength(1);
  });

  it('the duplicate-key hit rate is on /metrics (§5 dashboard)', async () => {
    const { h, submit } = await setup();
    const key = randomUUID();
    await submit(key);
    await submit(key);
    await submit(key);
    const m = await (await fetch(`${h.base}/metrics`)).json();
    expect(m.idempotency).toMatchObject({ new: 1, replay: 2, inFlight: 0, mismatch: 0, quota: 0, keys: 1 });
  });
});

describe('IdempotencyStore (unit)', () => {
  it('TTL: an expired key may be reused for a new request', () => {
    let now = 0;
    const s = new IdempotencyStore({ ttlMs: 1000, now: () => now });
    expect(s.begin('c-reyes', 'k1', 'h1').kind).toBe('new');
    s.complete('c-reyes', 'k1', { status: 201, headers: {}, body: {} });
    expect(s.begin('c-reyes', 'k1', 'h2').kind).toBe('mismatch');
    now = 1000;
    expect(s.begin('c-reyes', 'k1', 'h2').kind).toBe('new');
  });

  it('per-principal quota: the store cannot be flooded into a memory DoS', () => {
    let now = 0;
    const s = new IdempotencyStore({ ttlMs: 1000, maxKeysPerPrincipal: 3, now: () => now });
    for (const k of ['a', 'b', 'c']) expect(s.begin('c-reyes', k, 'h').kind).toBe('new');
    expect(s.begin('c-reyes', 'd', 'h').kind).toBe('quota');
    expect(s.begin('c-okafor', 'd', 'h').kind).toBe('new'); // another caller is unaffected
    now = 1000; // the old keys expired: the in-line sweep frees room
    expect(s.begin('c-reyes', 'd', 'h').kind).toBe('new');
    expect(s.size('c-reyes')).toBe(1);
  });

  it('sweepExpired() is the cleanup job: it frees keys of callers who never come back', () => {
    let now = 0;
    const s = new IdempotencyStore({ ttlMs: 1000, now: () => now });
    s.begin('c-reyes', 'a', 'h');
    s.begin('c-okafor', 'b', 'h');
    now = 500;
    s.begin('c-okafor', 'c', 'h');
    now = 1200;
    expect(s.sweepExpired()).toBe(2);
    expect(s.stats().keys).toBe(1);
  });

  it('canonical fingerprint: key order is irrelevant, values and path are not', () => {
    expect(canonicalJson({ b: [1, { y: 2, x: 1 }], a: null })).toBe('{"a":null,"b":[1,{"x":1,"y":2}]}');
    expect(requestFingerprint('POST', '/claims', { a: 1, b: 2 })).toBe(requestFingerprint('POST', '/claims', { b: 2, a: 1 }));
    expect(requestFingerprint('POST', '/claims', { a: 1 })).not.toBe(requestFingerprint('POST', '/claims', { a: '1' }));
    expect(requestFingerprint('POST', '/claims', { a: 1 })).not.toBe(requestFingerprint('POST', '/encounters', { a: 1 }));
  });
});
