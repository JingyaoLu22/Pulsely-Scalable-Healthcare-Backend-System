/**
 * Ch 13 Ex 3: make the async-error bug VISIBLE, then fix it twice.
 *
 *   npx tsx labs/ch13/async-gotcha.ts            # all scenarios (and a crash child)
 *
 * An async order handler whose eligibility check rejects (synthetic), mounted on:
 *   tinyexpress, Express 4 (naked), Express 4 + asyncHandler, Express 5 (naked).
 * Each request gets 1.5 s; "HUNG" means no response arrived at all.
 *
 * The book's incident is a HANG. That is what you get when the process has an
 * `unhandledRejection` listener (the common "just log it" setup). With NO listener,
 * Node ≥ 15 does something worse: it CRASHES the process, and every in-flight
 * request on it dies. The crash is shown in a child process.
 */
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createServer, type RequestListener, type Server } from 'node:http';
import express4 from 'express4';
import express5, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { createApp } from './tinyexpress.js';

const checkEligibility = async (): Promise<never> => {
  await new Promise((r) => setTimeout(r, 5));
  throw new Error('eligibility 271 timed out (synthetic)');
};
/** The Express-4 fix: hand the Promise's rejection to next(), the .catch Express forgot. */
const asyncHandler =
  (fn: RequestHandler): RequestHandler =>
  (req, res, next) =>
    void Promise.resolve(fn(req, res, next)).catch(next);
const createOrder: RequestHandler = async (_req, res) => {
  await checkEligibility(); // rejects
  res.status(201).json({ ok: true });
};
const errorMapper: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  res.status(502).json({ type: 'https://errors.pulsely.health/upstream-unavailable', detail: err instanceof Error ? err.message : 'error' });
};

async function probe(server: Server): Promise<string> {
  const { port } = server.address() as AddressInfo; // boundary-ok: TCP listen
  try {
    const res = await fetch(`http://127.0.0.1:${port}/orders`, { method: 'POST', signal: AbortSignal.timeout(1500) });
    return `${res.status} ${(await res.text()).slice(0, 70)}`;
  } catch (err) {
    return err instanceof Error && err.name === 'TimeoutError' ? 'HUNG: no response after 1.5 s' : `connection failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
const listen = (handler: RequestListener): Promise<Server> =>
  new Promise((r) => {
    const s = createServer(handler).listen(0, '127.0.0.1', () => r(s));
  });

if (process.argv[2] === '--crash-child') {
  // NO unhandledRejection listener: the Node default (throw → exit)
  const app = express4();
  app.post('/orders', createOrder);
  app.use(errorMapper);
  const s = app.listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo; // boundary-ok: TCP listen
    console.log(`PORT ${port}`);
  });
} else {
  let unhandled = 0;
  process.on('unhandledRejection', () => void unhandled++); // the common "log it" setup
  const scenarios: Array<[string, () => Promise<Server>]> = [
    [
      'tinyexpress, naked async',
      () => {
        const app = createApp();
        app.post('/orders', async (_req, res) => {
          await checkEligibility();
          res.end('created');
        });
        app.use((_err: unknown, _req: unknown, res: { statusCode: number; end: (s: string) => void }, _next: unknown) => {
          res.statusCode = 502;
          res.end('mapped');
        });
        return listen(app.handler);
      },
    ],
    ['Express 4, naked async', () => listen(express4().post('/orders', createOrder).use(errorMapper))],
    ['Express 4 + asyncHandler', () => listen(express4().post('/orders', asyncHandler(createOrder)).use(errorMapper))],
    ['Express 5, naked async', () => listen(express5().post('/orders', createOrder).use(errorMapper))],
  ];
  console.log(`async-error gotcha · node ${process.version} · express4 ${'4.22.3'} / express5 ${'5.3.0'}\n`);
  for (const [label, make] of scenarios) {
    const before = unhandled;
    const outcome = await probe(await make());
    console.log(`  ${label.padEnd(26)} → ${outcome}${unhandled > before ? `   [unhandledRejection ×${unhandled - before}]` : ''}`);
  }

  // the same Express 4 bug with NO listener, in a child process
  const child = spawn(process.execPath, ['--import', 'tsx', 'labs/ch13/async-gotcha.ts', '--crash-child'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c))); // attach NOW: it may die before we look
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  const port = await new Promise<number>((resolve) => child.stdout.on('data', (d: Buffer) => resolve(Number(/PORT (\d+)/.exec(d.toString())?.[1]))));
  const result = await fetch(`http://127.0.0.1:${port}/orders`, { method: 'POST', signal: AbortSignal.timeout(1500) }).then(
    (r) => `${r.status}`,
    (e: unknown) => (e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e)),
  );
  const code = await exited;
  console.log(`  ${'Express 4, naked, NO listener'.padEnd(26)} → ${result}; the process EXITED with code ${code} (${/eligibility 271 timed out/.test(stderr) ? 'unhandled rejection' : 'see stderr'}): every request on it is gone`);
}
