/**
 * Ch 10 Ex 4: ONE error chokepoint, RFC 9457 application/problem+json, a stable
 * `type` registry. The book asks to "assert the exact wire shape
 * (type/title/status/detail/instance)" for at least not-found, forbidden,
 * validation and slot-unavailable; the rest pins the status policy table
 * (ADR-010) and the "no internals in a 500" rule.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { PROBLEM_TYPES, ProblemError, problemDocument } from '../../src/lib/problem.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { acceptsJson, writeProblem } from '../../src/v1/http.js';
import { compileTemplate, Router } from '../../src/v1/router.js';
import { createApp } from '../../src/v0/app.js';
import { createServer } from '../../src/v0/server.js';
import { createStore } from '../../src/v0/store.js';
import { RawClient, get } from '../helpers/raw-client.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

const T = (t: keyof typeof PROBLEM_TYPES) => `https://errors.pulsely.health/${t}`;

let h: V1Harness;
let broken: V1Harness; // a v1 whose slot store throws like a broken database driver
beforeAll(async () => {
  h = await startV1();
  broken = await startV1({
    clinical: {
      ...createClinicalStore(),
      listSlots: () => {
        throw new Error('relation "appointment_slots" does not exist (at /srv/pulsely/db/slots.ts:42, host db-primary.internal)');
      },
    },
  });
});
afterAll(async () => {
  await h.close();
  await broken.close();
});

/** The full wire contract of a problem response: status line, content type, request id = instance. */
async function problem(res: Response) {
  expect(res.headers.get('content-type')).toBe('application/problem+json');
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = await res.json();
  expect(body.instance).toBe(res.headers.get('x-request-id')); // the screenshot names the log line
  expect(body.status).toBe(res.status); // the code is echoed into the body
  return body;
}

const send = (path: string, init: RequestInit & { cookie?: string } = {}) =>
  fetch(`${h.base}${path}`, { ...init, headers: { ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.headers ?? {}) } });
const postJson = (path: string, body: unknown, cookie: string = SESSIONS.reyes, method = 'POST', extra: Record<string, string> = {}) =>
  send(path, { method, cookie, headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });

describe('the four domain errors, exact wire shape (Ex 4)', () => {
  it('not-found (404)', async () => {
    const res = await send('/encounters/3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60', { cookie: SESSIONS.reyes });
    expect(res.status).toBe(404);
    const body = await problem(res);
    expect(body).toEqual({ type: T('not-found'), title: 'Resource not found', status: 404, detail: 'no such encounter', instance: body.instance });
  });

  it('forbidden (403): visible, but not an action you may take', async () => {
    const enc = await (await postJson('/encounters', ENCOUNTER)).json();
    const res = await postJson('/claims', { encounterId: enc.id, cptCode: '99213', units: 1, chargeAmountCents: 9_000 }, SESSIONS.nakamura, 'POST', {
      'idempotency-key': 'forbidden-shape-0001',
    });
    expect(res.status).toBe(403);
    const body = await problem(res);
    expect(body).toEqual({ type: T('forbidden'), title: 'Not allowed', status: 403, detail: 'only the rendering provider may bill this encounter', instance: body.instance });
  });

  it('validation (422) with field-level issues', async () => {
    const res = await postJson('/encounters', { ...ENCOUNTER, durationMinutes: '20' });
    expect(res.status).toBe(422);
    const body = await problem(res);
    expect(body).toEqual({
      type: T('validation'),
      title: 'Validation failed',
      status: 422,
      detail: 'the request body failed validation',
      instance: body.instance,
      issues: [{ path: 'durationMinutes', code: 'invalid_type', message: 'Invalid input: expected number, received string' }],
    });
  });

  it('slot-unavailable (409): two front-desk staff, one 9:00 slot', async () => {
    expect((await postJson('/appointment-slots/slot-0001/booking', { patientId: 'p-1001' }, SESSIONS.reyes, 'PUT')).status).toBe(201);
    const res = await postJson('/appointment-slots/slot-0001/booking', { patientId: 'p-1003' }, SESSIONS.nakamura, 'PUT');
    expect(res.status).toBe(409);
    const body = await problem(res);
    expect(body).toEqual({ type: T('slot-unavailable'), title: 'Slot unavailable', status: 409, detail: 'slot-0001 is already booked', instance: body.instance });
  });
});

describe('the rest of the status policy (ADR-010)', () => {
  it('401 + WWW-Authenticate without a session', async () => {
    const res = await send('/encounters');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Cookie realm="pulsely"/);
    expect((await problem(res)).type).toBe(T('unauthorized'));
  });

  it('a garbage session cookie is the CALLER’s problem (401), never our 500: prototype names find nothing', async () => {
    // With a plain-object session table, `constructor` found Object.prototype.constructor,
    // and `session.careTeam.includes` threw: a client typo became a 5xx (found in Ch 10).
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect((await send('/encounters', { cookie: `pulsely_session=${name}` })).status, name).toBe(401);
      expect((await send('/patients/p-1001/chart', { cookie: `pulsely_session=${name}` })).status, name).toBe(401); // v0 path too
    }
  });

  it('400 for syntax (broken JSON, bad query param), 422 for semantics', async () => {
    const broken = await send('/encounters', { method: 'POST', cookie: SESSIONS.reyes, headers: { 'content-type': 'application/json' }, body: '{"patientId":' });
    expect(broken.status).toBe(400);
    expect((await problem(broken)).type).toBe(T('bad-request'));
    const badLimit = await send('/encounters?limit=500', { cookie: SESSIONS.reyes });
    expect(badLimit.status).toBe(400);
    expect((await problem(badLimit)).issues[0]).toMatchObject({ path: 'limit', code: 'too_big' });
    const unknownParam = await send('/encounters?sort=name', { cookie: SESSIONS.reyes });
    expect(unknownParam.status).toBe(400); // an unknown query parameter is rejected, not ignored
  });

  it('405 + Allow for a known path with the wrong method (was 404 in Ch 9); HEAD appears wherever GET does', async () => {
    const res = await send('/encounters', { method: 'DELETE', cookie: SESSIONS.reyes });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, POST, HEAD');
    expect((await problem(res)).type).toBe(T('method-not-allowed'));
    expect((await send('/claims/3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60', { method: 'PATCH' })).headers.get('allow')).toBe('GET, HEAD');
    expect((await send('/metrics', { method: 'POST' })).status).toBe(405); // ops routes too
    // …and it is counted as THAT route's 4xx (template label), not as "no route"
    const m = await (await send('/metrics')).json();
    expect(m.responses['DELETE /encounters']).toMatchObject({ '4xx': 1 });
    expect(m.responses['PATCH /claims/{claimId}']).toMatchObject({ '4xx': 1 });
    expect(Object.keys(m.responses).some((k) => /[0-9a-f]{8}-[0-9a-f]{4}/.test(k))).toBe(false); // never a raw id
  });

  it('406 when Accept excludes JSON; q=0 counts as excluded; */* and absent are fine', async () => {
    const html = await send('/appointment-slots', { headers: { accept: 'text/html' } });
    expect(html.status).toBe(406);
    expect((await problem(html)).type).toBe(T('not-acceptable'));
    expect((await send('/appointment-slots', { headers: { accept: 'application/json;q=0, text/html' } })).status).toBe(406);
    expect((await send('/appointment-slots', { headers: { accept: 'text/html;q=0.5, */*;q=0.1' } })).status).toBe(200);
    expect(acceptsJson(undefined)).toBe(true);
    expect(acceptsJson('application/*')).toBe(true);
  });

  it('415 for a non-JSON body, 413 over the body cap', async () => {
    const res = await send('/encounters', { method: 'POST', cookie: SESSIONS.reyes, headers: { 'content-type': 'text/plain' }, body: 'hi' });
    expect(res.status).toBe(415);
    expect((await problem(res)).type).toBe(T('unsupported-media-type'));
    const big = await postJson('/encounters', { ...ENCOUNTER, reason: 'x'.repeat(70 * 1024) });
    expect(big.status).toBe(413);
    expect((await problem(big)).type).toBe(T('payload-too-large'));
  });

  it('a 4xx never comes from our bugs, a 5xx never from the caller: 500 is generic, internals go to the LOG only', async () => {
    const res = await fetch(`${broken.base}/appointment-slots`);
    expect(res.status).toBe(500);
    const body = await problem(res);
    expect(body).toEqual({ type: T('internal'), title: 'Internal error', status: 500, detail: 'An unexpected error occurred.', instance: body.instance });
    const raw = JSON.stringify(body);
    for (const leak of ['relation', 'appointment_slots', '/srv/', 'db-primary', 'slots.ts', 'at ']) expect(raw).not.toContain(leak);
    const logLine = broken.logs.find((l) => l.startsWith('[error]') && l.includes(body.instance));
    expect(logLine).toContain('relation "appointment_slots" does not exist'); // …but the operator has all of it, keyed by the id
  });

  it('X-Request-Id: adopted from upstream when well-formed, minted otherwise, on success responses too', async () => {
    const adopted = await send('/appointment-slots/slot-9999', { headers: { 'x-request-id': 'edge-abc123' } });
    expect(adopted.headers.get('x-request-id')).toBe('edge-abc123');
    expect((await adopted.json()).instance).toBe('edge-abc123');
    const hostile = await send('/appointment-slots', { headers: { 'x-request-id': 'x'.repeat(65) } });
    expect(hostile.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/); // not echoed: too long
    expect(hostile.status).toBe(200);
  });

  it('v0 routes delegated through v1 speak the same problem shape, with the same instance', async () => {
    const res = await send('/patients/p-1001/chart', { cookie: SESSIONS.okafor }); // off the care team
    expect(res.status).toBe(404); // ADR-010: was 403 in Ch 6
    expect((await problem(res)).type).toBe(T('not-found'));
  });

  it('a framing error node:http rejects before any handler is a problem document too', async () => {
    const { port } = h.server.address() as AddressInfo; // boundary-ok: listening on TCP
    const reply = await new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => c.write('GET /x HTTP/1.1\r\nHost: a\r\nBad Header Name: y\r\n\r\n'));
      let out = '';
      c.on('data', (d) => (out += d));
      c.on('close', () => resolve(out));
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(reply).toContain('Content-Type: application/problem+json');
    const doc = JSON.parse(reply.slice(reply.indexOf('\r\n\r\n') + 4));
    expect(doc).toMatchObject({ type: T('bad-request'), status: 400, detail: 'malformed HTTP request' });
  });
});

describe('the chokepoint itself (unit)', () => {
  it('headers a handler staged before throwing do not leak into the problem (only X-Request-Id survives)', async () => {
    const server = http.createServer((_req, res) => {
      res.setHeader('X-Request-Id', 'abc');
      res.setHeader('ETag', '"v9"');
      res.setHeader('Location', '/encounters/never-created');
      writeProblem(res, new ProblemError('precondition-failed', 'stale', {}, { ETag: '"v10"' }), 'abc');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`); // boundary-ok: TCP listen
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('etag')).toBe('"v10"'); // the problem's OWN header wins
    expect(res.headers.get('x-request-id')).toBe('abc');
    server.close();
  });

  it('extensions can never overwrite the five standard members', () => {
    const doc = problemDocument('not-found', 'x', 'id-1', { type: 'evil', status: 200, detail: 'nope', instance: 'other', extra: 1 });
    expect(doc).toEqual({ type: T('not-found'), title: 'Resource not found', status: 404, detail: 'x', instance: 'id-1', extra: 1 });
  });

  it('every registry type is a stable URI under the Pulsely namespace and its status is 4xx/5xx', () => {
    for (const [type, { status }] of Object.entries(PROBLEM_TYPES)) {
      expect(type).toMatch(/^[a-z-]+$/);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });

  it('router: templates compile to one-segment params; HEAD falls back to GET only with autoHead', () => {
    expect(compileTemplate('/appointment-slots/{slotId}/booking').test('/appointment-slots/slot-0001/booking')).toBe(true);
    expect(compileTemplate('/encounters/{encounterId}').test('/encounters/a/b')).toBe(false);
    expect(compileTemplate('/encounters/{encounterId}').test('/encounters/')).toBe(false);
    const noop = async () => {};
    const spec = { query: z.strictObject({}) };
    expect(new Router({ autoHead: true }).on('GET', '/x', spec, noop).match('HEAD', '/x')?.meta.template).toBe('/x');
    expect(() => new Router().on('GET', '/x', spec, noop).match('HEAD', '/x')).toThrow(ProblemError);
  });
});

describe('v0 over a raw socket speaks problem+json too', () => {
  let port: number;
  let close: () => Promise<void>;
  beforeAll(async () => {
    const pulsely = createServer(createApp(createStore()), { log: () => {} });
    await new Promise<void>((r) => pulsely.server.listen(0, '127.0.0.1', r));
    port = (pulsely.server.address() as AddressInfo).port; // boundary-ok: TCP listen
    close = () => new Promise((r) => pulsely.server.close(() => r()));
  });
  afterAll(() => close());

  it('404 / 405 from the handler: problem documents with instance = X-Request-Id', async () => {
    const c = await RawClient.connect(port);
    await c.write(get('/nope'));
    const notFound = await c.readResponse();
    expect(notFound.status).toBe(404);
    expect(notFound.headers['content-type']).toBe('application/problem+json');
    expect(JSON.parse(notFound.text)).toEqual({ type: T('not-found'), title: 'Resource not found', status: 404, detail: 'no resource at /nope', instance: notFound.headers['x-request-id'] });
    await c.write('DELETE /patients/p-1001 HTTP/1.1\r\nHost: x\r\n\r\n');
    const wrong = await c.readResponse();
    expect(wrong.status).toBe(405);
    expect(wrong.headers['allow']).toBe('GET');
    c.destroy();
  });

  it('a framer error (431) is a problem document', async () => {
    const c = await RawClient.connect(port);
    await c.write(`GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`);
    const res = await c.readResponse();
    expect(res.status).toBe(431);
    expect(JSON.parse(res.text)).toMatchObject({ type: T('header-fields-too-large'), status: 431 });
    c.destroy();
  });
});
