import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { currentContext, runWithContext } from '../../src/v1/context.js';
import { createLifecycle, wasForceKilled } from '../../src/v1/lifecycle.js';
import { LruCache } from '../../src/v1/lru.js';
import { createCpuPool } from '../../src/v1/piscina-pool.js';
import { analyzeBundle, syntheticBundle } from '../../src/v1/tasks.js';
import { analyzeFhirBundle } from '../../src/v1/fhir.js';

describe('LruCache (the bounded fix for the Ex 3 leak)', () => {
  it('never exceeds maxEntries and evicts the least recently used key', () => {
    const lru = new LruCache<string, number>(3);
    for (const k of ['a', 'b', 'c']) lru.set(k, 1);
    lru.get('a'); // a is now most recent: b is the oldest
    lru.set('d', 1);
    expect(lru.size).toBe(3);
    expect(lru.get('b')).toBeUndefined();
    expect(lru.get('a')).toBe(1);
    for (let i = 0; i < 10_000; i++) lru.set(`k${i}`, i); // unbounded key cardinality
    expect(lru.size).toBe(3);
  });
});

describe('AsyncLocalStorage request context', () => {
  it('keeps each async chain’s own store across interleaved awaits (a global would cross wires)', async () => {
    const seen: string[] = [];
    const work = (id: string, delay: number) =>
      runWithContext(
        async () => {
          await new Promise((r) => setTimeout(r, delay));
          seen.push(`${id}:${currentContext()?.requestId}`);
          await new Promise((r) => setTimeout(r, delay));
          seen.push(`${id}:${currentContext()?.requestId}`);
        },
        { requestId: `req-${id}` },
      );
    await Promise.all([work('A', 15), work('B', 5), work('C', 10)]);
    expect(seen.every((s) => s.split(':')[1] === `req-${s.split(':')[0]}`)).toBe(true);
  });
});

describe('graceful-shutdown state machine (ADR-008)', () => {
  const servers: http.Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.closeAllConnections()));

  async function setup(handlerDelayMs: number, drainDeadlineMs: number) {
    const lines: string[] = [];
    const exits: number[] = [];
    const server = http.createServer((_req, res) => setTimeout(() => res.end('ok'), handlerDelayMs));
    servers.push(server);
    let closed = 0;
    const lc = createLifecycle({
      server,
      readinessDelayMs: 50,
      drainDeadlineMs,
      closers: [{ name: 'db', close: async () => void closed++ }],
      log: (l) => lines.push(l),
      exit: (c) => exits.push(c),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return { lc, port, lines, exits, closedCount: () => closed };
  }
  const waitFor = async (pred: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it('in-flight requests finish, new connections are refused, resources close, exit 0', async () => {
    const { lc, port, lines, exits, closedCount } = await setup(300, 5000);
    const inFlight = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await waitFor(() => lc.inFlight() === 1);
    lc.shutdown('SIGTERM');
    lc.shutdown('SIGTERM'); // idempotent
    expect(lc.isReady()).toBe(false);
    expect(await inFlight).toBe('ok'); // not dropped
    await waitFor(() => exits.length === 1);
    expect(exits).toEqual([0]);
    expect(closedCount()).toBe(1);
    expect(lines.some((l) => /drained 1 request\(s\) in \d+ ms \(1 in flight at the signal/.test(l))).toBe(true);
    await expect(
      new Promise((resolve, reject) => net.connect(port, '127.0.0.1').on('connect', resolve).on('error', reject)),
    ).rejects.toThrow(/ECONNREFUSED/);
  });

  it('a handler that answers SYNCHRONOUSLY during the drain does not crash it (Connection: close still set)', async () => {
    const lines: string[] = [];
    const exits: number[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/readyz') return res.end('sync'); // headers go out before any later 'request' listener runs
      setTimeout(() => res.end('ok'), 300);
    });
    servers.push(server);
    const lc = createLifecycle({ server, readinessDelayMs: 200, drainDeadlineMs: 5000, closers: [], log: (l) => lines.push(l), exit: (c) => exits.push(c) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const slow = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.text());
    await waitFor(() => lc.inFlight() === 1);
    lc.shutdown('SIGTERM');
    const probe = await fetch(`http://127.0.0.1:${port}/readyz`); // during the readiness window
    expect(await probe.text()).toBe('sync');
    expect(probe.headers.get('connection')).toBe('close');
    expect(await slow).toBe('ok');
    await waitFor(() => exits.length === 1);
    expect(exits).toEqual([0]);
  });

  it('the drain waits for TRACKED work that outlives its response (the audit write) before closing the pool', async () => {
    const order: string[] = [];
    const exits: number[] = [];
    let lc!: ReturnType<typeof createLifecycle>;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const server = http.createServer((_req, res) => {
      // like the export: finish the response, THEN write the audit row
      lc.track(
        (async () => {
          await sleep(100);
          res.end('ok'); // the response closes here…
          await sleep(150); // …while "INSERT INTO audit_events …" is still running
          order.push('audit');
        })(),
      );
    });
    servers.push(server);
    lc = createLifecycle({
      server,
      readinessDelayMs: 0,
      drainDeadlineMs: 5000,
      closers: [{ name: 'db', close: async () => void order.push('db-closed') }],
      log: () => {},
      exit: (c) => exits.push(c),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const body = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await waitFor(() => lc.inFlight() === 1);
    lc.shutdown('SIGTERM');
    expect(await body).toBe('ok');
    await waitFor(() => exits.length === 1);
    expect(order).toEqual(['audit', 'db-closed']);
    expect(exits).toEqual([0]);
  });

  it('after a FORCED kill, tracked cleanup gets the kill grace before the pool closes', async () => {
    const order: string[] = [];
    const exits: number[] = [];
    const lines: string[] = [];
    let lc!: ReturnType<typeof createLifecycle>;
    const server = http.createServer((_req, res) => {
      lc.track(
        new Promise<void>((resolve) => {
          res.on('close', () => setTimeout(() => (order.push(wasForceKilled(res) ? 'audit:shutdown-killed' : 'audit:other'), resolve()), 50));
        }),
      ); // never responds on its own
    });
    servers.push(server);
    lc = createLifecycle({
      server,
      readinessDelayMs: 0,
      drainDeadlineMs: 200,
      killGraceMs: 1000,
      closers: [{ name: 'db', close: async () => void order.push('db-closed') }],
      log: (l) => lines.push(l),
      exit: (c) => exits.push(c),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const stuck = fetch(`http://127.0.0.1:${port}/`).catch((e: Error) => e);
    await waitFor(() => lc.inFlight() === 1);
    lc.shutdown('SIGTERM');
    await waitFor(() => exits.length === 1);
    expect(await stuck).toBeInstanceOf(Error);
    expect(order).toEqual(['audit:shutdown-killed', 'db-closed']);
    expect(exits).toEqual([1]);
    expect(lines.some((l) => /their cleanup\/audit finished; exit 1/.test(l))).toBe(true);
  });

  it('the deadline force-kills stragglers and exits NON-zero', async () => {
    const { lc, port, lines, exits } = await setup(60_000, 200);
    const stuck = fetch(`http://127.0.0.1:${port}/`).catch((e: Error) => e);
    await waitFor(() => lc.inFlight() === 1);
    lc.shutdown('SIGTERM');
    await waitFor(() => exits.length === 1);
    expect(exits).toEqual([1]);
    expect(lines.some((l) => /force-killed 1 in-flight/.test(l))).toBe(true);
    expect(await stuck).toBeInstanceOf(Error); // the client saw the connection die
  });
});

describe('FHIR offload modes (Ch 8 Ex 4)', () => {
  it('main, clone and transfer give the same answer; transfer MOVES the buffer', async () => {
    const pool = createCpuPool({ analyzeBundle }, { maxThreads: 2, maxQueue: 8 });
    try {
      const text = syntheticBundle(200_000);
      const expected = analyzeBundle(text);
      expect(expected.criticalPotassium).toBeGreaterThan(0);
      for (const mode of ['main', 'clone', 'transfer'] as const) {
        expect(await analyzeFhirBundle(Buffer.from(text), mode, pool)).toEqual(expected);
      }
      const body = Buffer.from(text);
      const backing = body.buffer;
      await analyzeFhirBundle(body, 'transfer', pool);
      if (body.byteOffset === 0 && body.byteLength === backing.byteLength) expect(backing.byteLength).toBe(0); // detached: zero-copy move
    } finally {
      await pool.close();
    }
  });
});
