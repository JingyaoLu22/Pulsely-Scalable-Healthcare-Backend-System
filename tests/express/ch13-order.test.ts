/**
 * Ch 13 Ex 4: the stack's ORDER as executable guardrails (book §3: order is
 * semantics; §8: rate-limit → authenticate → authorize → validate → handle is a
 * security control).
 *
 * Each invariant is a black-box probe returning a violation (or nothing). The
 * canonical stack must satisfy all of them, and every deliberate misordering
 * below must be CAUGHT by the invariant it breaks. If a refactor reorders the
 * array, one of these goes red.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createExpressApp, ROUTE_CHAIN, STACK, type ExpressAppOptions, type RouteLink, type StackLink } from '../../src/express/app.js';
import { InProcessBuckets, RateLimiter, type RatePolicy } from '../../src/v1/rate-limit.js';
import type { V1ServerOptions } from '../../src/v1/server.js';
import { SESSIONS, startV1, v1Options } from '../helpers/v1-server.js';

type Order = Pick<ExpressAppOptions, 'order' | 'routeOrder'>;

function build(o: Order, overrides: Partial<V1ServerOptions> = {}) {
  const f = v1Options(overrides);
  const trace: RouteLink[] = [];
  const { app } = createExpressApp(f.options, { ...o, trace: (link) => trace.push(link) });
  return { app, logs: f.logs, trace };
}
const settle = () => new Promise((r) => setImmediate(r)); // 'finish' listeners (the access log) run after the bytes are handed off

/** A budget a handful of requests exhausts (no meaningful refill during a test). */
const tiny = { capacity: 3, refillPerSec: 0.001 };
const TINY: RatePolicy = { anon: { read: tiny, write: tiny }, user: { read: tiny, write: tiny }, partner: { read: tiny, write: tiny } };

const INVARIANTS: Record<string, (o: Order) => Promise<string | undefined>> = {
  async 'authenticate runs before validate (validation never runs for an anonymous caller)'(o) {
    const { app, trace } = build(o);
    const r = await request(app).get('/v1/encounters?sort=bogus');
    if (r.status !== 401) return `anonymous GET /v1/encounters?sort=bogus → ${r.status}: ${JSON.stringify(r.body).slice(0, 120)}`;
    const post = await request(app).post('/v1/encounters?unexpected=1').set('content-type', 'application/json').send('{"garbage":true}');
    if (post.status !== 401) return `anonymous POST /v1/encounters → ${post.status}`;
    if (trace.includes('validate') || trace.includes('handle')) return `validation ran for an anonymous caller (links: ${trace.join(' → ')})`;
    return undefined;
  },

  async 'the error mapper is the LAST link: every error is problem+json with no stack'(o) {
    const { app } = build(o);
    for (const r of [await request(app).get('/v1/patients'), await request(app).get('/v1/nope')]) {
      const ct = String(r.headers['content-type']);
      if (!ct.startsWith('application/problem+json')) return `${r.status} came back as ${ct}${/at .+:\d+:\d+/.test(r.text) ? ' WITH A STACK TRACE' : ''}`;
    }
    return undefined;
  },

  async 'rate limiting runs before authentication (failed logins are budgeted too)'(o) {
    const { app } = build(o, { rateLimiter: new RateLimiter(new InProcessBuckets(), TINY) });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await request(app).get('/v1/patients/p-1001').set('cookie', 'pulsely_session=sess-guessed');
      statuses.push(r.status);
      if (r.status === 401 && r.headers['ratelimit-limit'] === undefined) return 'a 401 carried no RateLimit-* headers: the limiter never saw it';
    }
    return statuses.includes(429) ? undefined : `4 unauthenticated calls over a 3-token budget were never limited (${statuses.join(', ')})`;
  },

  async 'the request id is assigned FIRST (responses from the early links carry it too)'(o) {
    const { app } = build(o);
    const r = await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).set('content-type', 'application/json').send(`"${'x'.repeat(70_000)}"`);
    const id = r.headers['x-request-id'];
    if (r.status !== 413) return `oversized body → ${r.status}`;
    if (!id || r.body.instance !== id) return `the body parser's 413 has X-Request-Id=${String(id)} and instance=${String(r.body.instance)}: not correlatable`;
    return undefined;
  },

  async 'security headers are set before anything that can answer'(o) {
    const { app } = build(o);
    for (const r of [await request(app).get('/v1/nope'), await request(app).get('/v1/patients'), await request(app).get('/v1/appointment-slots')])
      if (r.headers['content-security-policy'] === undefined || r.headers['x-content-type-options'] !== 'nosniff') return `a ${r.status} went out without CSP/nosniff`;
    return undefined;
  },

  async 'the access log sees every request (success, 401, 404) with its final status'(o) {
    const { app, logs } = build(o);
    await request(app).get('/v1/appointment-slots');
    await request(app).get('/v1/patients');
    await request(app).get('/v1/nope');
    await settle();
    const lines = logs.filter((l) => l.startsWith('[req]'));
    for (const want of ['GET /v1/appointment-slots → 200', 'GET /v1/patients → 401', 'GET /v1/nope → 404'])
      if (!lines.some((l) => l.includes(want))) return `no access-log line for "${want}" (got ${lines.length} line(s))`;
    return undefined;
  },

  async 'the 404 fallthrough comes AFTER the routes'(o) {
    const { app } = build(o);
    const r = await request(app).get('/v1/appointment-slots');
    return r.status === 200 ? undefined : `GET /v1/appointment-slots → ${r.status}`;
  },

  async 'cors answers preflight before routing (a browser preflight is not a 405)'(o) {
    const { app } = build(o);
    const r = await request(app).options('/v1/encounters').set('origin', 'https://app.pulsely.example').set('access-control-request-method', 'POST');
    return r.status === 204 && r.headers['access-control-allow-origin'] ? undefined : `preflight → ${r.status} (ACAO ${String(r.headers['access-control-allow-origin'])})`;
  },
};
type InvariantName = keyof typeof INVARIANTS;

/** STACK with `link` moved to just after `after` (or to the front when `after` is null). */
function move(link: StackLink, after: StackLink | null): StackLink[] {
  const rest = STACK.filter((l) => l !== link);
  const at = after === null ? 0 : rest.indexOf(after) + 1;
  return [...rest.slice(0, at), link, ...rest.slice(at)];
}

describe('Ex 4: the canonical order satisfies every invariant', () => {
  it('STACK and ROUTE_CHAIN are the book §5 order', () => {
    expect(STACK).toEqual(['requestContext', 'securityHeaders', 'cors', 'rateLimit', 'accessLog', 'bodyParser', 'routes', 'notFound', 'errorMapper']);
    expect(ROUTE_CHAIN).toEqual(['authenticate', 'negotiate', 'validate', 'handle']);
  });
  for (const [name, check] of Object.entries(INVARIANTS))
    it(name, async () => {
      expect(await check({})).toBeUndefined();
    });
});

describe('Ex 4: every deliberate misordering is caught by the invariant it breaks', () => {
  const MISORDERS: Array<[string, Order, InvariantName]> = [
    ['auth AFTER validation', { routeOrder: ['validate', 'authenticate', 'negotiate', 'handle'] }, 'authenticate runs before validate (validation never runs for an anonymous caller)'],
    ['error mapper BEFORE the routes', { order: move('errorMapper', 'bodyParser') }, 'the error mapper is the LAST link: every error is problem+json with no stack'],
    ['rate limit AFTER the routes', { order: move('rateLimit', 'routes') }, 'rate limiting runs before authentication (failed logins are budgeted too)'],
    ['request id AFTER the body parser', { order: move('requestContext', 'bodyParser') }, 'the request id is assigned FIRST (responses from the early links carry it too)'],
    ['security headers AFTER the routes', { order: move('securityHeaders', 'routes') }, 'security headers are set before anything that can answer'],
    ['access log AFTER the routes', { order: move('accessLog', 'routes') }, 'the access log sees every request (success, 401, 404) with its final status'],
    ['404 fallthrough BEFORE the routes', { order: move('notFound', 'bodyParser') }, 'the 404 fallthrough comes AFTER the routes'],
    ['cors AFTER the routes', { order: move('cors', 'routes') }, 'cors answers preflight before routing (a browser preflight is not a 405)'],
  ];
  for (const [label, order, invariant] of MISORDERS)
    it(`${label} → caught by "${invariant}"`, async () => {
      const violation = await INVARIANTS[invariant]?.(order);
      expect(violation).toBeTypeOf('string');
      console.log(`  [${label}] ${violation}`); // the evidence: WHAT the misordering ships
    });
});

describe('the node:http dispatcher keeps the same order (fixed in Ch 13: Ch 11 validated the query before authenticating)', () => {
  it('anonymous GET /v1/encounters?sort=bogus is a 401, not a 400 that lists the sort allow-list', async () => {
    const h = await startV1();
    try {
      const r = await fetch(`${h.base}/v1/encounters?sort=bogus`);
      expect(r.status).toBe(401);
      expect(await r.text()).not.toMatch(/oldest|scheduled/); // the allow-list a misordered stack leaks (see ch13 evidence)
    } finally {
      await h.close();
    }
  });
});
