/**
 * Ch 11 Ex 3: token-bucket rate limiting, IN-PROCESS, proven correct on one
 * instance. (The 2x leak across two instances is a lab: labs/ch11/limiter-leak.ts.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_RATE_POLICY, InProcessBuckets, RateLimiter, type RatePolicy } from '../../src/v1/rate-limit.js';
import { SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

const clock = () => {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};
const policy = (read: [number, number], write: [number, number] = [5, 1]): RatePolicy => {
  const b = (c: [number, number]) => ({ capacity: c[0], refillPerSec: c[1] });
  return { anon: { read: b(read), write: b(write) }, user: { read: b(read), write: b(write) }, partner: { read: b([read[0] * 5, read[1] * 5]), write: b(write) } };
};

describe('token bucket (unit, fake monotonic clock)', () => {
  it('a burst up to capacity, then 429; tokens come back at the refill rate', () => {
    const c = clock();
    const rl = new RateLimiter(new InProcessBuckets(), policy([10, 2]), c.now);
    const take = () => rl.check({ tier: 'user', key: 'user:c-reyes', budget: 'read', cost: 1 });
    for (let i = 0; i < 10; i++) expect(take().allowed).toBe(true); // the burst is a feature
    const denied = take();
    expect(denied).toMatchObject({ allowed: false, limit: 10, remaining: 0, retryAfterSec: 1 });
    c.advance(500); // 0.5 s × 2/s = 1 token
    expect(take().allowed).toBe(true);
    expect(take().allowed).toBe(false);
    c.advance(10_000); // refills to capacity, never beyond
    expect(take()).toMatchObject({ allowed: true, remaining: 9 });
  });

  it('cost weighting: a search (5) drains the bucket 5x faster than a point read (1)', () => {
    const rl = new RateLimiter(new InProcessBuckets(), policy([10, 1]), clock().now);
    const search = () => rl.check({ tier: 'user', key: 'user:c-reyes', budget: 'read', cost: 5 });
    expect(search().allowed).toBe(true);
    expect(search().allowed).toBe(true);
    const third = search();
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSec).toBe(5); // 5 tokens at 1/s
    expect(rl.check({ tier: 'user', key: 'user:c-reyes', budget: 'read', cost: 1 }).allowed).toBe(false);
  });

  it('reads and writes are separate budgets; keys are independent; tiers differ', () => {
    const rl = new RateLimiter(new InProcessBuckets(), policy([2, 1], [1, 1]), clock().now);
    const r = (key: string, tier: 'user' | 'partner' = 'user') => rl.check({ tier, key, budget: 'read', cost: 1 }).allowed;
    expect([r('user:a'), r('user:a'), r('user:a')]).toEqual([true, true, false]); // reads exhausted
    expect(rl.check({ tier: 'user', key: 'user:a', budget: 'write', cost: 1 }).allowed).toBe(true); // …writes untouched
    expect(r('user:b')).toBe(true); // another key, its own bucket
    expect(Array.from({ length: 10 }, () => r('partner:acme', 'partner')).filter(Boolean)).toHaveLength(10); // 5x capacity
    expect(rl.stats().topLimitedKeys).toEqual([{ key: 'user:a', limited: 1 }]);
  });

  it('RateLimit-Reset is the seconds until full; a backwards clock mints nothing', () => {
    const c = clock();
    const rl = new RateLimiter(new InProcessBuckets(), policy([10, 2]), c.now);
    for (let i = 0; i < 4; i++) rl.check({ tier: 'user', key: 'k', budget: 'read', cost: 1 });
    expect(rl.check({ tier: 'user', key: 'k', budget: 'read', cost: 1 })).toMatchObject({ remaining: 5, resetSec: 3 }); // 5 missing / 2 per s
    c.advance(-60_000);
    expect(rl.check({ tier: 'user', key: 'k', budget: 'read', cost: 1 }).remaining).toBe(4);
  });

  it('the bucket map is bounded (LRU): a flood of distinct IPs cannot grow it without limit', () => {
    const store = new InProcessBuckets(100);
    const rl = new RateLimiter(store, DEFAULT_RATE_POLICY, clock().now);
    for (let i = 0; i < 1000; i++) rl.check({ tier: 'anon', key: `ip:10.0.${i >> 8}.${i & 255}`, budget: 'read', cost: 1 });
    expect(store.size()).toBe(100);
  });

  it('the default tiers are ordered anon < user < partner, and every route cost fits every bucket', () => {
    const { anon, user, partner } = DEFAULT_RATE_POLICY;
    for (const budget of ['read', 'write'] as const) {
      expect(anon[budget].capacity).toBeLessThan(user[budget].capacity);
      expect(user[budget].capacity).toBeLessThan(partner[budget].capacity);
      expect(anon[budget].capacity).toBeGreaterThanOrEqual(5); // the costliest call (search, 5) fits every bucket, or it could never succeed
    }
  });
});

describe('over HTTP', () => {
  let h: V1Harness;
  beforeAll(async () => {
    h = await startV1({ rateLimiter: new RateLimiter(new InProcessBuckets(), policy([10, 0.5], [2, 0.5])) });
  });
  afterAll(() => h.close());
  const get = (path: string, cookie?: string) => fetch(`${h.base}/v1${path}`, { headers: cookie ? { cookie } : {} });

  it('RateLimit-* on every contract response, errors included; 429 + Retry-After as a problem document', async () => {
    const ok = await get('/patients/p-1001', SESSIONS.okafor); // 404 (not on the care team): still costs, still reported
    expect(ok.status).toBe(404);
    expect(ok.headers.get('ratelimit-limit')).toBe('10');
    expect(ok.headers.get('ratelimit-remaining')).toBe('9');
    for (let i = 0; i < 4; i++) await get('/patients', SESSIONS.okafor); // lists cost 2: 8 more tokens
    const last = await get('/patients/p-1002', SESSIONS.okafor);
    expect(last.headers.get('ratelimit-remaining')).toBe('0');
    const limited = await get('/patients/p-1002', SESSIONS.okafor);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('content-type')).toBe('application/problem+json');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limited.headers.get('ratelimit-remaining')).toBe('0');
    expect((await limited.json()).type).toBe('https://errors.pulsely.health/too-many-requests');
    // another clinician is untouched: per-principal buckets
    expect((await get('/patients/p-1001', SESSIONS.reyes)).status).toBe(200);
  });

  it('a search costs 5: two searches empty a 10-token bucket', async () => {
    expect((await get('/search/patients?q=jose', SESSIONS.nakamura)).headers.get('ratelimit-remaining')).toBe('5');
    expect((await get('/search/patients?q=wei', SESSIONS.nakamura)).headers.get('ratelimit-remaining')).toBe('0');
    expect((await get('/patients/p-1001', SESSIONS.nakamura)).status).toBe(429);
  });

  it('anonymous callers (and invalid sessions) share a per-IP bucket; unauthenticated probing costs the prober', async () => {
    for (let i = 0; i < 10; i++) await get('/encounters', 'pulsely_session=sess-guessed'); // 401s, from 127.0.0.1
    const res = await get('/appointment-slots/slot-0001'); // public, same IP, same anon bucket
    expect(res.status).toBe(429);
    const m = await (await fetch(`${h.base}/metrics`)).json();
    expect(m.rateLimit.topLimitedKeys.map((k: { key: string }) => k.key)).toContain('ip:127.0.0.1');
  });

  it('ops routes and v0 routes are not rate limited (they are not the public contract)', async () => {
    const health = await fetch(`${h.base}/healthz`);
    expect(health.status).toBe(200);
    expect(health.headers.get('ratelimit-limit')).toBeNull();
  });
});

describe('fail open vs fail closed when the limiter store is down (ADR-011 b)', () => {
  let h: V1Harness;
  beforeAll(async () => {
    h = await startV1({
      rateLimiter: new RateLimiter({
        take: () => {
          throw new Error('ECONNREFUSED 10.0.0.9:6379 (synthetic: the shared store of Ch 21)');
        },
      }),
    });
  });
  afterAll(() => h.close());

  it('reads and clinical writes fail OPEN (served, no budget headers); claim submission fails CLOSED (503)', async () => {
    const read = await fetch(`${h.base}/v1/encounters`, { headers: { cookie: SESSIONS.reyes } });
    expect(read.status).toBe(200);
    expect(read.headers.get('ratelimit-limit')).toBeNull();
    const claim = await fetch(`${h.base}/v1/claims`, {
      method: 'POST',
      headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json', 'idempotency-key': 'limiter-down-claim' },
      body: '{}',
    });
    expect(claim.status).toBe(503);
    expect(claim.headers.get('retry-after')).toBe('5');
    expect(h.clearinghouse.submissions()).toHaveLength(0);
    expect(h.logs.some((l) => l.includes('[rate-limit] store unavailable') && l.includes('fails closed'))).toBe(true);
    const m = await (await fetch(`${h.base}/metrics`)).json();
    expect(m.rateLimit.storeErrors).toBe(2);
  });
});
