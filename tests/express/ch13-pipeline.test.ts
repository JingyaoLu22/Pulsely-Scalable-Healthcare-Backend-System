/**
 * Ch 13 Ex 2: Pulsely's HTTP surface on Express, with the canonical order
 *   request-id → security headers → cors → rate-limit → logger → body-parse(limit)
 *   → routes (authenticate → negotiate → validate → handle) → 404 → error mapper.
 * These tests pin the BEHAVIOUR each link owns, through `supertest` (no port to
 * manage: supertest binds the app to an ephemeral server per request).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createExpressApp } from '../../src/express/app.js';
import { createClearinghouse } from '../../src/v1/clearinghouse.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { sha256Hex } from '../../src/v1/graphql/persisted.js';
import { createLifecycle } from '../../src/v1/lifecycle.js';
import { createV1Server } from '../../src/v1/server.js';
import { syntheticBundle } from '../../src/v1/tasks.js';
import { signatureHeader } from '../../src/v1/webhooks.js';
import { ENCOUNTER, SESSIONS, signedEncounter, v1Options } from '../helpers/v1-server.js';

const ORIGIN = 'https://app.pulsely.example';
const WEBHOOK_SECRET = randomBytes(32).toString('hex'); // per run, never committed
const f = v1Options({ clinical: createClinicalStore({ worklist: true }), webhooks: { clearinghouse: { current: WEBHOOK_SECRET } }, graphql: { mode: 'production', loaders: 'request' } });
const { app } = createExpressApp(f.options, { corsOrigins: [ORIGIN] });
afterAll(() => f.closePools());

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'none';frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-site',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};

describe('securityHeaders + requestContext: on EVERY response, errors included', () => {
  const cases: Array<[string, () => request.Test, number]> = [
    ['a 200 list', () => request(app).get('/v1/appointment-slots'), 200],
    ['a 401 (no session)', () => request(app).get('/v1/patients'), 401],
    ['a 404 fallthrough', () => request(app).get('/v1/nope'), 404],
    ['a 405', () => request(app).delete('/v1/appointment-slots'), 405],
    ['a 413 from the body parser', () => request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).set('content-type', 'application/json').send('x'.repeat(70_000)), 413],
    ['a v0 route delegated through Express', () => request(app).get('/healthz'), 200],
    ['an ops route', () => request(app).get('/metrics'), 200],
  ];
  for (const [label, send, status] of cases)
    it(`${label} → ${status}, with helmet's headers, an X-Request-Id and no X-Powered-By`, async () => {
      const r = await send();
      expect(r.status).toBe(status);
      expect(r.headers).toMatchObject(SECURITY_HEADERS);
      expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.headers['x-powered-by']).toBeUndefined();
    });

  it('a well-formed inbound X-Request-Id is adopted end to end (the problem `instance` too); a malformed one is replaced', async () => {
    const adopted = await request(app).get('/v1/patients').set('x-request-id', 'edge-7f3a.42');
    expect(adopted.headers['x-request-id']).toBe('edge-7f3a.42');
    expect(adopted.body.instance).toBe('edge-7f3a.42');
    const forged = await request(app).get('/v1/patients').set('x-request-id', '<script>alert(1)</script>');
    expect(forged.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/); // log-injection-safe: never echoed
  });
});

describe('cors: an allow-list, decided before any work', () => {
  it('preflight from the allowed origin: 204 with the methods/headers the API needs, cached 10 min, and NO rate-limit charge', async () => {
    const r = await request(app).options('/v1/encounters').set('origin', ORIGIN).set('access-control-request-method', 'POST').set('access-control-request-headers', 'content-type,idempotency-key');
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(r.headers['access-control-allow-credentials']).toBe('true');
    expect(r.headers['access-control-allow-methods']).toContain('PUT');
    expect(r.headers['access-control-allow-headers']).toMatch(/Idempotency-Key/);
    expect(r.headers['access-control-max-age']).toBe('600');
    expect(r.headers['ratelimit-limit']).toBeUndefined(); // cors answered; the limiter never ran
  });

  it('another origin gets no Access-Control-Allow-Origin (the browser blocks the read; the server still applies auth)', async () => {
    const pre = await request(app).options('/v1/encounters').set('origin', 'https://evil.example').set('access-control-request-method', 'POST');
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
    const r = await request(app).get('/v1/patients').set('origin', 'https://evil.example');
    expect(r.status).toBe(401);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('an ERROR to the allowed origin is still readable by the SPA (ACAO, Vary: Origin and exposed headers survive the problem writer)', async () => {
    const r = await request(app).get('/v1/patients').set('origin', ORIGIN);
    expect(r.status).toBe(401);
    expect(r.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(r.headers.vary).toMatch(/Origin/);
    expect(r.headers['access-control-expose-headers']).toMatch(/X-Request-Id/);
  });
});

describe('bodyParser: bytes read once, capped, only for the routes this app owns', () => {
  it('a contract body over PULSELY_MAX_BODY_BYTES (64 KiB here) is a 413 problem', async () => {
    const r = await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).set('content-type', 'application/json').send(`{"reason":"${'x'.repeat(70_000)}"}`);
    expect(r.status).toBe(413);
    expect(r.headers['content-type']).toBe('application/problem+json');
  });

  it('the handler reads the SAME bytes the parser drained (the request stream is one-shot): a normal POST still works', async () => {
    const r = await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).send(ENCOUNTER);
    expect(r.status).toBe(201);
    expect(r.headers.location).toBe(`/v1/encounters/${r.body.id}`);
  });

  it('ADR-010 media-type rules are unchanged: text/plain is a 415, broken JSON a 400', async () => {
    expect((await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).set('content-type', 'text/plain').send('hi')).status).toBe(415);
    expect((await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).set('content-type', 'application/json').send('{"patientId":')).status).toBe(400);
  });

  it('the FHIR ops route is NOT parsed by Express: it streams its own body under its own 1 MiB cap here (64 MiB in production)', async () => {
    const bundle = syntheticBundle(200_000); // > the 64 KiB JSON limit, < the FHIR limit
    const ok = await request(app).post('/fhir/bundles/analyze?mode=main').set('content-type', 'application/fhir+json').send(bundle);
    expect(ok.status).toBe(200);
    expect(ok.body.bytes).toBe(Buffer.byteLength(bundle));
    // The server rules 413 as soon as the cap is crossed and closes, while the client may
    // still be WRITING: it then sees EPIPE/ECONNRESET instead of the response (a race; found
    // flaking in Ch 14's 3× run). So: the client sees the 413 or a cut connection, and the
    // server's OWN record (the access log) says 413.
    const tooBig = await request(app)
      .post('/fhir/bundles/analyze?mode=main')
      .set('content-type', 'application/fhir+json')
      .send(syntheticBundle(1_200_000))
      .then(
        (r) => r.status,
        (e: unknown) => (e instanceof Error && 'code' in e ? String(e.code) : 'error'),
      );
    expect([413, 'EPIPE', 'ECONNRESET']).toContain(tooBig);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.logs.some((l) => /POST \/fhir\/bundles\/analyze\?mode=main → 413/.test(l))).toBe(true);
  });
});

describe('the Ch 12 surfaces, behind the Express pipeline', () => {
  async function newClaim(): Promise<string> {
    const enc = await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).send(ENCOUNTER);
    await request(app).post(`/v1/encounters/${enc.body.id}/signature`).set('cookie', SESSIONS.reyes).set('if-match', String(enc.headers.etag)); // Ch 14: signed-before-billed
    const claim = await request(app)
      .post('/v1/claims')
      .set('cookie', SESSIONS.reyes)
      .set('idempotency-key', randomUUID())
      .send({ encounterId: enc.body.id, cptCode: '99213', units: 1, chargeAmountCents: 12_500 });
    expect(claim.status).toBe(201);
    return claim.body.id;
  }
  const event = (claimId: string) =>
    Buffer.from(JSON.stringify({ event_id: `evt_${randomUUID()}`, event: 'claim.status_changed', claim_id: claimId, status: 'accepted', occurred_at: new Date().toISOString() }));
  // send the bytes as a STRING: superagent JSON-serializes a Buffer body under application/json
  // ({"type":"Buffer","data":[…]}), which is a different message from the one that was signed
  const deliver = (raw: Buffer, header: string) => request(app).post('/v1/webhooks/claims').set('content-type', 'application/json').set('x-pulsely-signature', header).send(raw.toString('utf8'));

  it('the webhook HMAC still verifies over the RAW bytes (express.raw keeps them; a JSON parser would not), and one flipped byte is a 401', async () => {
    const raw = event(await newClaim());
    const now = Math.floor(Date.now() / 1000);
    expect((await deliver(raw, signatureHeader(WEBHOOK_SECRET, now, raw))).status).toBe(202);
    const tampered = Buffer.from(raw);
    const at = tampered.length - 3;
    tampered.writeUInt8(tampered.readUInt8(at) ^ 0x01, at); // one bit of one byte
    expect((await deliver(tampered, signatureHeader(WEBHOOK_SECRET, now, raw))).status).toBe(401);
  });

  it('GraphQL: a registered operation runs; any other method is a 405', async () => {
    const card = fs.readFileSync('api/graphql/operations/PatientCard.graphql', 'utf8').trim();
    const r = await request(app)
      .post('/graphql')
      .set('cookie', SESSIONS.reyes)
      .send({ extensions: { persistedQuery: { version: 1, sha256Hash: sha256Hex(card) } }, variables: { id: 'p-1001' } });
    expect(r.status).toBe(200);
    expect(r.body.data.patient).toMatchObject({ id: 'p-1001' });
    const get = await request(app).get('/graphql');
    expect([get.status, get.headers.allow]).toEqual([405, 'POST']);
  });
});

describe('routing edges: 404, 405, HEAD', () => {
  it('an unknown path falls through to the notFound link: a 404 problem, never a hang', async () => {
    const r = await request(app).get('/v1/nope/deeper').timeout(1000);
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ status: 404, detail: 'no resource at /v1/nope/deeper' });
  });

  it('a known path with an unsupported method is a 405 with Allow (HEAD included where GET exists)', async () => {
    const r = await request(app).patch('/v1/encounters');
    expect(r.status).toBe(405);
    expect(r.headers.allow).toBe('GET, POST, HEAD');
  });

  it('HEAD on a contract GET is the GET without a body; HEAD on an ops GET is a 405 (it would run a whole export to discard it)', async () => {
    const head = await request(app).head('/v1/appointment-slots');
    expect(head.status).toBe(200);
    expect(head.text).toBeUndefined();
    const ops = await request(app).head('/exports/encounters');
    expect([ops.status, ops.headers.allow]).toEqual([405, 'GET']);
  });

  it('the unversioned alias still answers, flagged deprecated (ADR-011 c)', async () => {
    const r = await request(app).get('/appointment-slots');
    expect(r.status).toBe(200);
    expect(r.headers.deprecation).toBeDefined();
    expect(r.headers.link).toMatch(/successor-version/);
  });

  it('the access log sees every request with its final status, labelled by route template (not by id)', async () => {
    await request(app).get('/v1/encounters/01a1f82f-1e80-7000-8000-000000000000').set('cookie', SESSIONS.reyes);
    const metrics = await request(app).get('/metrics');
    const routes = JSON.stringify(metrics.body);
    expect(routes).toContain('GET /v1/encounters/{encounterId}');
    expect(routes).not.toContain('01a1f82f-1e80-7000');
  });
});

describe('ADR-008 on the Express server: graceful drain', () => {
  it('an in-flight claim (slow clearinghouse) completes with Connection: close; new connections are refused; exit 0', async () => {
    const lines: string[] = [];
    const exits: number[] = [];
    let lc: ReturnType<typeof createLifecycle> | undefined;
    const fx = v1Options({ clearinghouse: createClearinghouse(300), lifecycle: { isReady: () => lc?.isReady() ?? true, track: (w) => lc?.track(w) } });
    const server = createV1Server(fx.options, createExpressApp(fx.options).app);
    lc = createLifecycle({ server, readinessDelayMs: 50, drainDeadlineMs: 5000, closers: [], log: (l) => lines.push(l), exit: (c) => exits.push(c) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; // boundary-ok: TCP listen
    try {
      const enc = { id: await signedEncounter(base) }; // Ch 14: signed-before-billed
      const claim = fetch(`${base}/v1/claims`, {
        method: 'POST',
        headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ encounterId: enc.id, cptCode: '99213', units: 1, chargeAmountCents: 12_500 }),
      });
      const until = Date.now() + 2000;
      while (lc.inFlight() < 1 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
      lc.shutdown('SIGTERM');
      const ready = await fetch(`${base}/readyz`);
      expect(ready.status).toBe(503); // readiness flips first; the LB stops routing here
      const done = await claim;
      expect(done.status).toBe(201); // the accepted request was not dropped
      expect(fx.clearinghouse.submissions()).toHaveLength(1);
      const waitExit = Date.now() + 3000;
      while (exits.length === 0 && Date.now() < waitExit) await new Promise((r) => setTimeout(r, 10));
      expect(exits).toEqual([0]);
      await expect(fetch(`${base}/healthz`, { signal: AbortSignal.timeout(500) })).rejects.toThrow(); // the listener is closed
    } finally {
      server.closeAllConnections();
      server.close();
      await fx.closePools();
    }
  });
});
