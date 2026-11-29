/**
 * Ch 14 Ex 3 on the running Nest service: auth is a GUARD reading @Roles; input is
 * validated by PIPES before any handler; the overposting attack is dead. Plus the
 * Ch 13 order invariants, now guaranteed by Nest's fixed slot order rather than by
 * an array someone could reorder, and one property Ch 13's stack did not have: an
 * unauthenticated request's body is never read at all.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { InProcessBuckets, RateLimiter, type RatePolicy } from '../../src/v1/rate-limit.js';
import { SESSIONS, signedEncounter, startV1, type Transport, type V1Harness } from '../helpers/v1-server.js';

let h: V1Harness;
beforeAll(async () => {
  h = await startV1({}, 'nest');
});
afterAll(() => h.close());
const json = { 'content-type': 'application/json' };

describe('Ex 3: AuthGuard + @Roles, before any input is read', () => {
  it('no session → 401; a partner on a clinician-only route → 403; a partner on @Roles(clinician, partner) → 200', async () => {
    expect((await fetch(`${h.base}/v1/patients`)).status).toBe(401);
    expect((await fetch(`${h.base}/v1/patients`, { headers: { cookie: SESSIONS.acme } })).status).toBe(403);
    expect((await fetch(`${h.base}/v1/orders`, { headers: { cookie: SESSIONS.acme } })).status).toBe(200);
  });

  it('guards before pipes: an anonymous caller with a bad query gets 401, never the 400 that would describe the schema', async () => {
    const r = await fetch(`${h.base}/v1/encounters?sort=bogus`);
    expect(r.status).toBe(401);
    expect(await r.text()).not.toMatch(/oldest|scheduled/);
  });
});

describe('Ex 3: the overposting attack, structurally dead', () => {
  it('server-owned fields (status, clearinghouseRef, paidAmountCents, totalCents) → 422 before the handler: nothing transmitted, no claim, the key unused', async () => {
    const encounterId = await signedEncounter(h.base);
    const key = randomUUID();
    const before = h.clearinghouse.submissions().length;
    const attack = { encounterId, cptCode: '99213', units: 1, chargeAmountCents: 1, status: 'paid', clearinghouseRef: 'CH-FORGED', paidAmountCents: 1, totalCents: 1 };
    const r = await fetch(`${h.base}/v1/claims`, { method: 'POST', headers: { ...json, cookie: SESSIONS.reyes, 'idempotency-key': key }, body: JSON.stringify(attack) });
    expect(r.status).toBe(422);
    const issues = ((await r.json()) as { issues: Array<{ path: string; code: string }> }).issues;
    expect(issues.map((i) => i.code)).toContain('unrecognized_keys');
    expect(h.clearinghouse.submissions().length).toBe(before); // the handler never ran
    expect(h.clinical.listClaims().filter((c) => c.encounterId === encounterId)).toHaveLength(0);
    // the pipe rejected it before the idempotency layer: the same key is still free for the honest request
    const honest = await fetch(`${h.base}/v1/claims`, { method: 'POST', headers: { ...json, cookie: SESSIONS.reyes, 'idempotency-key': key }, body: JSON.stringify({ encounterId, cptCode: '99213', units: 1, chargeAmountCents: 15_000 }) });
    expect(honest.status).toBe(201);
    expect(honest.headers.get('idempotent-replayed')).toBeNull();
  });

  it('an unsigned encounter is a 409 encounter-not-signed (the domain error, mapped in one table)', async () => {
    const created = await fetch(`${h.base}/v1/encounters`, { method: 'POST', headers: { ...json, cookie: SESSIONS.reyes }, body: JSON.stringify({ patientId: 'p-1001', reason: 'Follow-up', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00-05:00' }) });
    const { id } = (await created.json()) as { id: string };
    const r = await fetch(`${h.base}/v1/claims`, { method: 'POST', headers: { ...json, cookie: SESSIONS.reyes, 'idempotency-key': randomUUID() }, body: JSON.stringify({ encounterId: id, cptCode: '99213', units: 1, chargeAmountCents: 15_000 }) });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { type: string }).type).toBe('https://errors.pulsely.health/encounter-not-signed');
  });
});

describe('the Ch 13 order invariants, under Nest’s fixed slot order', () => {
  const tiny = { capacity: 3, refillPerSec: 0.001 };
  const TINY: RatePolicy = { anon: { read: tiny, write: tiny }, user: { read: tiny, write: tiny }, partner: { read: tiny, write: tiny } };

  it('every error is problem+json with no stack; CSP and X-Request-Id on all of them; the 401 is rate-limited (limiter before auth)', async () => {
    for (const path of ['/v1/patients', '/v1/nope']) {
      const r = await fetch(`${h.base}${path}`);
      expect(r.headers.get('content-type')).toBe('application/problem+json');
      expect(r.headers.get('content-security-policy')).toBe("default-src 'none';frame-ancestors 'none'");
      expect(r.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(await r.text()).not.toMatch(/at .+:\d+:\d+/);
    }
    const limited = await startV1({ rateLimiter: new RateLimiter(new InProcessBuckets(), TINY) }, 'nest');
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await fetch(`${limited.base}/v1/patients/p-1001`, { headers: { cookie: 'pulsely_session=sess-guessed' } });
        if (r.status === 401) expect(r.headers.get('ratelimit-limit')).not.toBeNull();
        statuses.push(r.status);
      }
      expect(statuses).toContain(429);
    } finally {
      await limited.close();
    }
  });

  it('a pipe’s 413 carries the request id; the access log sees 200, 401 and 404 with their final status', async () => {
    const r = await fetch(`${h.base}/v1/encounters`, { method: 'POST', headers: { ...json, cookie: SESSIONS.reyes }, body: `"${'x'.repeat(70_000)}"` });
    expect(r.status).toBe(413);
    expect(((await r.json()) as { instance: string }).instance).toBe(r.headers.get('x-request-id'));
    await fetch(`${h.base}/v1/appointment-slots`);
    await fetch(`${h.base}/v1/nope`);
    await new Promise((res) => setImmediate(res));
    const lines = h.logs.filter((l) => l.startsWith('[req]'));
    for (const want of ['GET /v1/appointment-slots → 200', 'GET /v1/patients → 401', 'GET /v1/nope → 404']) expect(lines.some((l) => l.includes(want)), want).toBe(true);
  });

  it('CORS preflight is answered by middleware before routing (204, no rate-limit charge); HEAD on a contract GET works; HEAD on an ops GET is 405', async () => {
    const pre = await fetch(`${h.base}/v1/encounters`, { method: 'OPTIONS', headers: { origin: 'https://app.pulsely.example', 'access-control-request-method': 'POST' } });
    expect([pre.status, pre.headers.get('access-control-allow-origin'), pre.headers.get('ratelimit-limit')]).toEqual([204, 'https://app.pulsely.example', null]);
    expect((await fetch(`${h.base}/v1/appointment-slots`, { method: 'HEAD' })).status).toBe(200);
    const ops = await fetch(`${h.base}/exports/encounters`, { method: 'HEAD' });
    expect([ops.status, ops.headers.get('allow')]).toEqual([405, 'GET']);
  });
});

/**
 * Send headers announcing a 60 KB body (under the 64 KiB cap), then only 10 bytes,
 * and wait for the first response byte. A pipeline that reads the body BEFORE
 * authenticating waits for the rest (and the attacker holds a buffer open); one
 * that authenticates first answers 401 at once.
 */
async function firstResponseWithinMs(base: string, ms: number): Promise<string> {
  const { port } = new URL(base);
  return new Promise((resolve) => {
    const s = net.connect(Number(port), '127.0.0.1', () => {
      s.write(`POST /v1/encounters HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 60000\r\n\r\n{"patientI`);
    });
    const timer = setTimeout(() => (s.destroy(), resolve('no response')), ms);
    s.once('data', (d: Buffer) => {
      clearTimeout(timer);
      s.destroy();
      resolve(d.toString('latin1').split('\r\n')[0] ?? '');
    });
  });
}

describe('authenticate BEFORE reading the body (Nest pipes run after guards)', () => {
  for (const [transport, expected] of [
    ['nest', 'HTTP/1.1 401 Unauthorized'],
    ['express', 'no response'], // Ch 13: express.raw reads the (capped) body first, then auth runs
  ] as Array<[Transport, string]>)
    it(`${transport}: an anonymous POST that never finishes its body → ${expected === 'no response' ? 'no answer within 500 ms (the body is being awaited)' : 'an immediate 401'}`, async () => {
      const t = await startV1({}, transport);
      try {
        expect(await firstResponseWithinMs(t.base, 500)).toBe(expected);
      } finally {
        await t.close();
      }
    });
});

