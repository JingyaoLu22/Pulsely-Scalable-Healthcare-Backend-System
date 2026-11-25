import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { createApp } from '../../src/v0/app.js';
import { createServer, type ServerOptions } from '../../src/v0/server.js';
import { createStore } from '../../src/v0/store.js';
import { processStats } from '../../src/v0/stats.js';
import { RawClient, get } from '../helpers/raw-client.js';

const clients: RawClient[] = [];
afterEach(() => clients.splice(0).forEach((c) => c.destroy()));

async function start(overrides: Partial<ServerOptions> = {}) {
  const pulsely = createServer(createApp(createStore()), { log: () => {}, ...overrides });
  await new Promise<void>((resolve) => pulsely.server.listen(0, '127.0.0.1', resolve));
  const { port } = pulsely.server.address() as AddressInfo;
  return { port, pulsely };
}
async function connect(port: number) {
  const c = await RawClient.connect(port);
  clients.push(c);
  return c;
}

describe('graceful drain (Ch 3 Exercise 5)', () => {
  it('closes IDLE keep-alive connections immediately and stops accepting', async () => {
    const { port, pulsely } = await start();
    const idle = await connect(port);
    await idle.write(get('/'));
    await idle.readResponse();
    const drained = pulsely.beginDrain();
    await idle.waitForClose(1000);
    await drained; // resolves once every connection is gone
    await expect(RawClient.connect(port)).rejects.toThrow(/ECONNREFUSED/);
  });

  it('lets an IN-FLIGHT request finish, answered with Connection: close', async () => {
    const { port, pulsely } = await start();
    const c = await connect(port);
    const body = '{"type":"heart_rate","value":71,"unit":"bpm"}';
    // head + half the body: the request is in flight when the drain starts
    await c.write(`POST /patients/p-1001/vitals HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`);
    await new Promise((r) => setTimeout(r, 30));
    const drained = pulsely.beginDrain();
    expect(pulsely.openConnections()).toBe(1); // NOT cut off
    await c.write(body.slice(10));
    const res = await c.readResponse();
    expect(res.status).toBe(201);
    expect(res.headers['connection']).toBe('close');
    await c.waitForClose(1000);
    await drained;
    expect(pulsely.openConnections()).toBe(0);
  });
});

describe('document upload (Ch 3 Exercise 4)', () => {
  it('fingerprints the uploaded bytes without storing them', async () => {
    const { port } = await start();
    const c = await connect(port);
    const doc = Buffer.alloc(200_000, 7);
    await c.write(`POST /patients/p-1002/documents HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${doc.length}\r\n\r\n`);
    await c.write(doc);
    const res = await c.readResponse();
    expect(res.status).toBe(201);
    expect(JSON.parse(res.text)).toEqual({
      patientId: 'p-1002',
      bytes: 200_000,
      sha256: createHash('sha256').update(doc).digest('hex'),
    });
  });

  it('an upload over the body cap is refused (413) before it is buffered', async () => {
    const { port } = await start({ maxBodyBytes: 1024 });
    const c = await connect(port);
    await c.write(`POST /patients/p-1002/documents HTTP/1.1\r\nHost: x\r\nContent-Length: 8388608\r\n\r\n`);
    expect((await c.readResponse()).status).toBe(413);
  });
});

describe('output backpressure (Ch 5 Exercise 4)', () => {
  it('stops reading pipelined requests while the client is not reading responses, then catches up', async () => {
    let handled = 0;
    const big = Buffer.alloc(16 * 1024, 0x61); // 16 KiB response body
    const pulsely = createServer(
      () => {
        handled++;
        return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: big };
      },
      { log: () => {} },
    );
    await new Promise<void>((resolve) => pulsely.server.listen(0, '127.0.0.1', resolve));
    const { port } = pulsely.server.address() as AddressInfo;
    try {
      const c = await connect(port);
      c.socket.pause(); // a slow reader: don't consume responses
      const N = 2000; // 2,000 × 16 KiB ≈ 32 MB of responses, far beyond kernel buffers
      await c.write(Array.from({ length: N }, () => get('/')).join(''));
      await new Promise((r) => setTimeout(r, 400));
      // With backpressure, the server stopped calling handlers once its writes stopped flushing.
      expect(handled).toBeLessThan(N);
      const stalledAt = handled;
      // Start reading: every response arrives, in order, and the handler count catches up.
      c.socket.resume();
      for (let i = 0; i < N; i++) expect((await c.readResponse(5000)).body.length).toBe(big.length);
      expect(handled).toBe(N);
      expect(stalledAt).toBeGreaterThan(0);
    } finally {
      // server.close() waits for open connections, so destroy the client first
      clients.splice(0).forEach((c) => c.destroy());
      await new Promise<void>((r) => pulsely.server.close(() => r()));
    }
  });
});

describe('processStats (the three meters)', () => {
  it('reports memory, fds and CPU from inside the process', () => {
    const s = processStats();
    expect(s.rssKB).toBeGreaterThan(s.heapUsedKB); // RSS = heap resident + off-heap
    expect(s.openFds).toBeGreaterThan(2); // at least stdin/stdout/stderr
    expect(s.fdSoftLimit).toBeGreaterThan(0);
    expect(s.cpuUserMs).toBeGreaterThanOrEqual(0);
  });
});
