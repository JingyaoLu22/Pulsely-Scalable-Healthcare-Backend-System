/**
 * Ch 13 Ex 3: make the async-error bug VISIBLE (a red build), then fix it twice.
 *
 * The handler: POST /orders whose eligibility check REJECTS after an await (synthetic).
 *   Express 4, naked            → no status at all (the hang), with a listener; a CRASH without one
 *   Express 4 + asyncHandler    → a status: the wrapper attaches the `.catch(next)` Express 4 never did
 *   Express 5, naked            → a status: the router awaits a returned Promise and forwards its rejection
 * And the tripwire on Pulsely itself: an async rejection deep in a real route is a 5xx, never a timeout.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import express4 from 'express4';
import express5, { type ErrorRequestHandler, type RequestHandler } from 'express';
import request from 'supertest';
import { asyncHandler, createExpressApp } from '../../src/express/app.js';
import type { Clearinghouse } from '../../src/v1/clearinghouse.js';
import { ENCOUNTER, SESSIONS, v1Options } from '../helpers/v1-server.js';

const checkEligibility = async (): Promise<never> => {
  await new Promise((r) => setTimeout(r, 5));
  throw new Error('eligibility 271 timed out (synthetic)');
};
const createOrder: RequestHandler = async (_req, res) => {
  await checkEligibility();
  res.status(201).json({ ok: true });
};
const errorMapper: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  res.status(502).type('application/problem+json').json({ type: 'https://errors.pulsely.health/upstream-unavailable', detail: err instanceof Error ? err.message : 'error' });
};

/** Swallow the rejections a deliberately broken app produces (vitest fails the run on any unhandled one). */
async function withRejectionsCaptured<T>(fn: (rejections: unknown[]) => Promise<T>): Promise<T> {
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => void rejections.push(e);
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onRejection);
  try {
    return await fn(rejections);
  } finally {
    process.removeListener('unhandledRejection', onRejection);
    for (const l of saved) process.on('unhandledRejection', l);
  }
}

describe('Ex 3: the async-error gotcha, red then green twice', () => {
  it('RED: Express 4 with a naked async handler never answers (the error mapper is never reached)', async () => {
    await withRejectionsCaptured(async (rejections) => {
      const app = express4().post('/orders', createOrder).use(errorMapper);
      const outcome = await request(app)
        .post('/orders')
        .timeout(500)
        .then(
          (r) => `status ${r.status}`,
          (e: unknown) => (e instanceof Error && 'timeout' in e ? 'timed out' : String(e)),
        );
      expect(outcome).toBe('timed out');
      expect(rejections).toHaveLength(1); // the error went to the process, not to the mapper
    });
  });

  it('GREEN #1: Express 4 + asyncHandler: the rejection reaches the 4-arg mapper', async () => {
    const wrap = (fn: RequestHandler): RequestHandler => (req, res, next) => void Promise.resolve(fn(req, res, next)).catch(next);
    const r = await request(express4().post('/orders', wrap(createOrder)).use(errorMapper)).post('/orders').timeout(1000);
    expect(r.status).toBe(502);
    expect(r.body.detail).toBe('eligibility 271 timed out (synthetic)');
  });

  it('GREEN #2: Express 5, the same naked handler: native forwarding', async () => {
    const r = await request(express5().post('/orders', createOrder).use(errorMapper)).post('/orders').timeout(1000);
    expect(r.status).toBe(502);
  });

  it("Pulsely's asyncHandler is the same wrapper (kept on Express 5 so the code does not depend on the major version)", async () => {
    const r = await request(express4().post('/orders', asyncHandler(createOrder)).use(errorMapper)).post('/orders').timeout(1000);
    expect(r.status).toBe(502);
  });

  it('WORSE than a hang: with NO unhandledRejection listener (Node ≥ 15) the process exits and every in-flight request dies', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'labs/ch13/async-gotcha.ts', '--crash-child'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const port = await new Promise<number>((resolve) => child.stdout.on('data', (d: Buffer) => resolve(Number(/PORT (\d+)/.exec(d.toString())?.[1]))));
    const outcome = await fetch(`http://127.0.0.1:${port}/orders`, { method: 'POST', signal: AbortSignal.timeout(3000) }).then(
      (r) => `status ${r.status}`,
      () => 'connection lost',
    );
    expect(outcome).toBe('connection lost');
    expect(await exited).toBe(1);
    expect(stderr).toMatch(/eligibility 271 timed out/);
  }, 15_000);
});

describe('the tripwire on Pulsely itself (book §5: "a STATUS, not a timeout")', () => {
  const failing: Clearinghouse = {
    async submit() {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error('clearinghouse connection reset (synthetic)');
    },
    submissions: () => [],
  };
  const f = v1Options({ clearinghouse: failing });
  const { app } = createExpressApp(f.options);
  afterAll(() => f.closePools());

  it('a rejection after an await inside POST /v1/claims becomes a 500 problem+json, with no stack in the body', async () => {
    const enc = await request(app).post('/v1/encounters').set('cookie', SESSIONS.reyes).send(ENCOUNTER).timeout(2000);
    expect(enc.status).toBe(201);
    const signed = await request(app).post(`/v1/encounters/${enc.body.id}/signature`).set('cookie', SESSIONS.reyes).set('if-match', String(enc.headers.etag));
    expect(signed.status).toBe(200); // Ch 14: signed-before-billed, so the claim reaches the (failing) clearinghouse
    const r = await request(app)
      .post('/v1/claims')
      .set('cookie', SESSIONS.reyes)
      .set('idempotency-key', randomUUID())
      .send({ encounterId: enc.body.id, cptCode: '99213', units: 1, chargeAmountCents: 12_500 })
      .timeout(2000);
    expect(r.status).toBe(500);
    expect(r.headers['content-type']).toBe('application/problem+json');
    expect(JSON.stringify(r.body)).not.toMatch(/clearinghouse connection reset|at .*\.ts/); // the cause goes to the log, not the caller
    expect(r.body.instance).toBe(r.headers['x-request-id']);
    expect(f.logs.join('\n')).toMatch(/clearinghouse connection reset/);
  });
});
