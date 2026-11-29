/**
 * Ch 13 Ex 1: `tinyexpress`, the engine's invariants as tests (book §3):
 * order is the array order; `next` advances an index; two lanes chosen by ARITY;
 * a sync throw is forwarded, an async rejection is NOT; walking off the end
 * still answers (404 / 500). Plus the ported Pulsely route.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { tinyPulsely } from '../../labs/ch13/tiny-encounters.js';
import { compilePath, createApp, type Next, type Req, type Res } from '../../labs/ch13/tinyexpress.js';

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));

async function serve(app: ReturnType<typeof createApp>): Promise<string> {
  const s = app.listen(0, '127.0.0.1');
  servers.push(s);
  await new Promise((r) => s.once('listening', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; // boundary-ok: TCP listen
}
const get = (url: string, init: RequestInit = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(1000) });

describe('tinyexpress: the engine', () => {
  it('compiles :params to one non-empty segment each (trailing slash tolerated)', () => {
    const m = compilePath('/encounters/:encounterId/notes/:n');
    expect(m('/encounters/e-1/notes/3')).toEqual({ encounterId: 'e-1', n: '3' });
    expect(m('/encounters/e-1/notes/3/')).toEqual({ encounterId: 'e-1', n: '3' });
    expect(m('/encounters//notes/3')).toBeNull();
    expect(m('/encounters/e-1/notes/3/extra')).toBeNull();
  });

  it('runs layers in REGISTRATION order; a layer that does not call next() ends the walk', async () => {
    const seen: string[] = [];
    const app = createApp();
    app.use((_req: Req, _res: Res, next: Next) => (seen.push('a'), next()));
    app.get('/x', (_req, res) => (seen.push('route'), res.end('x')));
    app.use((_req: Req, _res: Res, next: Next) => (seen.push('never'), next()));
    const base = await serve(app);
    expect(await (await get(`${base}/x`)).text()).toBe('x');
    expect(seen).toEqual(['a', 'route']);
  });

  it('routing is conditional middleware: a method/path mismatch is skipped, and the end of the stack is a 404, not a hang', async () => {
    const app = createApp();
    app.post('/x', (_req, res) => res.end('post'));
    const base = await serve(app);
    const r = await get(`${base}/x`);
    expect(r.status).toBe(404);
  });

  it('TWO LANES by arity: next(err) skips 3-arg layers and lands on the first 4-arg one; next() skips 4-arg ones', async () => {
    const seen: string[] = [];
    const app = createApp();
    app.use((_err: unknown, _req: Req, res: Res, _next: Next) => (seen.push('early-error-handler'), res.end('wrong')));
    app.get('/x', (_req, _res, next) => next(new Error('boom')));
    app.use((_req: Req, _res: Res, next: Next) => (seen.push('normal-after'), next()));
    app.use((err: unknown, _req: Req, res: Res, _next: Next) => {
      seen.push('error-handler');
      res.statusCode = 502;
      res.end(err instanceof Error ? err.message : 'x');
    });
    const base = await serve(app);
    const r = await get(`${base}/x`);
    expect([r.status, await r.text()]).toEqual([502, 'boom']);
    expect(seen).toEqual(['error-handler']); // the 4-arg layer BEFORE the route was skipped on the normal lane
  });

  it('drop the 4th parameter "to please the linter" and the error handler silently leaves the error lane (→ engine 500)', async () => {
    const app = createApp();
    app.get('/x', () => {
      throw new Error('boom');
    });
    app.use((_err: unknown, _req: Req, res: Res) => res.end('mapped')); // 3 params: arity says "normal middleware"
    const base = await serve(app);
    expect((await get(`${base}/x`)).status).toBe(500);
  });

  it('a SYNC throw is caught and forwarded to the error lane', async () => {
    const app = createApp();
    app.get('/x', () => {
      throw new Error('sync');
    });
    app.use((err: unknown, _req: Req, res: Res, _next: Next) => res.end(`mapped:${err instanceof Error ? err.message : ''}`));
    const base = await serve(app);
    expect(await (await get(`${base}/x`)).text()).toBe('mapped:sync');
  });

  it('calling next() twice: the second call resumes from the SHARED index, so here it walks off the end and answers 404 before the real route can', async () => {
    let lateWriteRefused = false;
    const app = createApp();
    app.use((_req: Req, _res: Res, next: Next) => {
      next(); // runs the route, which starts async work and returns
      next(); // the pointer is now PAST the route: end of stack → the engine answers 404
    });
    app.get('/x', (_req, res) => {
      setTimeout(() => (res.writableEnded ? (lateWriteRefused = true) : res.end('x')), 20);
    });
    const base = await serve(app);
    expect((await get(`${base}/x`)).status).toBe(404); // the client got the WRONG answer
    await new Promise((r) => setTimeout(r, 50));
    expect(lateWriteRefused).toBe(true); // and the real response had nowhere to go
  });

  it('an ASYNC rejection is NOT forwarded: the handler returned a Promise nobody holds → the request hangs', async () => {
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => void rejections.push(e);
    // swallow the one rejection this test creates (vitest would otherwise fail the run on it)
    const listeners = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', onRejection);
    try {
      const app = createApp();
      app.get('/x', async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error('eligibility 271 timed out (synthetic)');
      });
      app.use((_err: unknown, _req: Req, res: Res, _next: Next) => res.end('mapped'));
      const base = await serve(app);
      const outcome = await get(`${base}/x`, { signal: AbortSignal.timeout(400) }).then(
        (r) => `status ${r.status}`,
        (e: unknown) => (e instanceof Error ? e.name : 'error'),
      );
      expect(outcome).toBe('TimeoutError'); // no status at all: the book's Friday-night hang
      expect(rejections).toHaveLength(1);
    } finally {
      process.removeListener('unhandledRejection', onRejection);
      for (const l of listeners) process.on('unhandledRejection', l);
    }
  });
});

describe('Ex 1: a real Pulsely route on tinyexpress (GET /encounters/:encounterId)', () => {
  it('params, session auth, "not yours ≡ absent" and problem+json, through ~60 lines of engine', async () => {
    const clinical = createClinicalStore({ worklist: true });
    const enc = clinical.listEncounters().find((e) => e.patientId === 'p-1001');
    expect(enc).toBeDefined();
    const base = await serve(tinyPulsely(clinical));
    const at = `${base}/encounters/${enc?.id}`;

    const mine = await get(at, { headers: { cookie: 'pulsely_session=sess-reyes' } });
    expect(mine.status).toBe(200);
    expect(mine.headers.get('etag')).toBe(`"v${enc?.version}"`);
    expect(await mine.json()).toMatchObject({ id: enc?.id, patientId: 'p-1001' });

    const notMine = await get(at, { headers: { cookie: 'pulsely_session=sess-okafor' } });
    expect(notMine.status).toBe(404); // same answer as a nonexistent id: existence is PHI
    expect(notMine.headers.get('content-type')).toBe('application/problem+json');

    expect((await get(at)).status).toBe(401);
    expect((await get(`${base}/encounters/not-a-uuid`, { headers: { cookie: 'pulsely_session=sess-reyes' } })).status).toBe(404);
  });
});
