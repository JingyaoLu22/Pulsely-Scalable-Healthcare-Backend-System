import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/v0/app.js';
import { createServer, type ServerOptions } from '../../src/v0/server.js';
import { createStore } from '../../src/v0/store.js';
import { RawClient, get, post } from '../helpers/raw-client.js';

const servers: Array<{ close: () => Promise<void> }> = [];
const clients: RawClient[] = [];

async function start(overrides: Partial<ServerOptions> = {}) {
  const pulsely = createServer(createApp(createStore()), { log: () => {}, ...overrides });
  await new Promise<void>((resolve) => pulsely.server.listen(0, '127.0.0.1', resolve));
  const { port } = pulsely.server.address() as AddressInfo;
  servers.push({
    close: () =>
      new Promise((resolve) => {
        pulsely.server.close(() => resolve());
      }),
  });
  return { port, pulsely };
}

async function connect(port: number) {
  const c = await RawClient.connect(port);
  clients.push(c);
  return c;
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy());
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe('Pulsely v0 over a real socket', () => {
  it('GET / answers {"service":"pulsely","version":0} with correct framing', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write(get('/'));
    const res = await c.readResponse();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.headers['connection']).toBe('keep-alive');
    expect(Number(res.headers['content-length'])).toBe(res.body.length);
    expect(JSON.parse(res.text)).toEqual({ service: 'pulsely', version: 0 });
  });

  it('keep-alive: a SECOND request on the same socket is served correctly', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write(get('/'));
    expect((await c.readResponse()).status).toBe(200);
    await c.write(get('/patients/p-1002'));
    const second = await c.readResponse();
    expect(JSON.parse(second.text).name).toBe('Zoë Okafor');
    expect(c.closed).toBe(false);
  });

  it('pipelining: two requests in ONE write get correct, in-order answers', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write(get('/patients/p-1003') + get('/'));
    const first = await c.readResponse();
    const second = await c.readResponse();
    expect(JSON.parse(first.text).name).toBe('Wei Chen');
    expect(JSON.parse(second.text)).toEqual({ service: 'pulsely', version: 0 });
  });

  it('a request delivered one byte per write is still framed correctly', async () => {
    const { port } = await start();
    const c = await connect(port);
    const wire = Buffer.from(post('/patients/p-1001/vitals', '{"type":"heart_rate","value":72,"unit":"bpm"}'), 'utf8');
    for (const byte of wire) await c.write(Buffer.from([byte]));
    const res = await c.readResponse();
    expect(res.status).toBe(201);
    expect(JSON.parse(res.text)).toMatchObject({ patientId: 'p-1001', type: 'heart_rate', value: 72, unit: 'bpm' });
  });

  it('Content-Length counts UTF-8 bytes: José Muñoz arrives intact', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write(get('/patients/p-1001'));
    const res = await c.readResponse();
    expect(Number(res.headers['content-length'])).toBe(Buffer.byteLength(res.text, 'utf8'));
    expect(Number(res.headers['content-length'])).toBeGreaterThan(res.text.length); // bytes > code units here
    expect(JSON.parse(res.text).name).toBe('José Muñoz');
  });

  it('POST a vital then GET it back (server owns id and timestamp)', async () => {
    const { port } = await start();
    const c = await connect(port);
    // Ch 9: a body that tries to supply server-owned fields is REJECTED by the strict
    // gate (until Ch 9 they were silently dropped), and the rejection names them.
    await c.write(post('/patients/p-1002/vitals', '{"type":"spo2","value":97,"unit":"%","recordedAt":"1999-01-01","id":"evil"}'));
    const rejected = await c.readResponse();
    expect(rejected.status).toBe(422); // Ch 10: well-formed JSON that fails the schema (was 400)
    const issue = JSON.parse(rejected.text).issues[0];
    expect(issue.code).toBe('unrecognized_keys');
    expect(issue.message).toMatch(/recordedAt/);
    expect(issue.message).toMatch(/"id"/);
    await c.write(post('/patients/p-1002/vitals', '{"type":"spo2","value":97,"unit":"%"}'));
    const created = JSON.parse((await c.readResponse()).text);
    expect(created.id).toMatch(/^v-\d+$/);
    expect(Date.parse(created.recordedAt)).toBeGreaterThan(Date.now() - 60_000);
    await c.write(get('/patients/p-1002/vitals'));
    const list = JSON.parse((await c.readResponse()).text);
    expect(list.items).toHaveLength(1);
  });

  it('404 for unknown routes/patients, 405 with Allow for wrong methods, 400 for bad JSON', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write(get('/nope') + get('/patients/p-9999') + post('/', '{}') + post('/patients/p-1001/vitals', '{not json'));
    expect((await c.readResponse()).status).toBe(404);
    expect((await c.readResponse()).status).toBe(404);
    const notAllowed = await c.readResponse();
    expect(notAllowed.status).toBe(405);
    expect(notAllowed.headers['allow']).toBe('GET');
    expect((await c.readResponse()).status).toBe(400);
  });

  it('Connection: close is honored: respond, then the server hangs up', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write(get('/', 'Connection: close\r\n'));
    const res = await c.readResponse();
    expect(res.headers['connection']).toBe('close');
    await c.waitForClose(1000);
  });

  it('ambiguous framing (TE + CL) is rejected with 400 and the connection is closed', async () => {
    const { port } = await start();
    const c = await connect(port);
    await c.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n');
    const res = await c.readResponse();
    expect(res.status).toBe(400);
    expect(res.text).toContain('ambiguous framing');
    await c.waitForClose(1000);
  });

  it('body cap: an oversized Content-Length gets 413 immediately, without sending the body', async () => {
    const { port } = await start({ maxBodyBytes: 1024 });
    const c = await connect(port);
    const started = Date.now();
    await c.write('POST /patients/p-1001/vitals HTTP/1.1\r\nHost: x\r\nContent-Length: 5000000000\r\n\r\n');
    const res = await c.readResponse();
    expect(res.status).toBe(413);
    expect(Date.now() - started).toBeLessThan(500);
    await c.waitForClose(1000);
  });

  it('after a rejection, a client that keeps streaming is disconnected within lingerMs (no pinned fd)', async () => {
    const { port, pulsely } = await start({ maxBodyBytes: 1024, lingerMs: 300 });
    const c = await connect(port);
    // a client that IGNORES our 413 and FIN and keeps uploading, never closing its side
    c.socket.allowHalfOpen = true;
    await c.write('POST /patients/p-1001/documents HTTP/1.1\r\nHost: x\r\nContent-Length: 999999\r\n\r\n');
    expect((await c.readResponse()).status).toBe(413);
    const stream = setInterval(() => c.socket.write(Buffer.alloc(16 * 1024)), 20);
    try {
      await c.waitForClose(1500);
      // the CLIENT can see the close a tick before the server's 'close' handler
      // runs (same process, two sockets), so wait for the server-side count
      for (let i = 0; i < 50 && pulsely.openConnections() > 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(pulsely.openConnections()).toBe(0);
    } finally {
      clearInterval(stream);
    }
  });

  it('header-read timeout: a slowloris trickle is cut off with 408, measured from the FIRST byte', async () => {
    const { port } = await start({ headersTimeoutMs: 300, requestTimeoutMs: 0 });
    const c = await connect(port);
    const started = Date.now();
    await c.write('GET / HTTP/1.1\r\n');
    // keep trickling bytes; a per-byte-reset timer would never fire
    const trickle = setInterval(() => void c.write('X').catch(() => {}), 50);
    try {
      const res = await c.readResponse(2000);
      expect(res.status).toBe(408);
      await c.waitForClose(1000);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(280);
      expect(elapsed).toBeLessThan(1500);
    } finally {
      clearInterval(trickle);
    }
  });

  it('request timeout: Content-Length larger than the body no longer hangs forever', async () => {
    const { port } = await start({ requestTimeoutMs: 300 });
    const c = await connect(port);
    await c.write('POST /patients/p-1001/vitals HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\n{"short":1}');
    const res = await c.readResponse(2000);
    expect(res.status).toBe(408);
    await c.waitForClose(1000);
  });

  it('WITHOUT timeouts (the pre-fix behaviour) the short-body request just hangs', async () => {
    const { port } = await start({ requestTimeoutMs: 0, headersTimeoutMs: 0, keepAliveTimeoutMs: 0 });
    const c = await connect(port);
    await c.write('POST /patients/p-1001/vitals HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\n{"short":1}');
    await expect(c.readResponse(600)).rejects.toThrow(/timed out/);
    expect(c.closed).toBe(false); // the server is still holding the connection, waiting for 39 more bytes
  });

  it('idle keep-alive connections are reclaimed after keepAliveTimeoutMs', async () => {
    const { port, pulsely } = await start({ keepAliveTimeoutMs: 200 });
    const c = await connect(port);
    await c.write(get('/'));
    await c.readResponse();
    expect(pulsely.openConnections()).toBe(1);
    await c.waitForClose(1500);
  });

  it('a BUSY keep-alive connection is not reaped by the idle timer (regression, found in Ch 3)', async () => {
    const { port } = await start({ keepAliveTimeoutMs: 200 });
    const c = await connect(port);
    const started = Date.now();
    // one request every 50 ms for 700 ms: never idle for 200 ms, so it must survive
    while (Date.now() - started < 700) {
      await c.write(get('/'));
      expect((await c.readResponse()).status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(c.closed).toBe(false);
    await c.waitForClose(1000); // ...and once it really is idle, it IS reaped
  });

  it('a client RST (ECONNRESET) does not crash the process; the next client is served', async () => {
    const { port } = await start();
    const rude = await connect(port);
    await rude.write('GET / HTTP/1.1\r\nHo');
    rude.socket.resetAndDestroy(); // send RST instead of FIN
    await new Promise((r) => setTimeout(r, 50));
    const polite = await connect(port);
    await polite.write(get('/'));
    expect((await polite.readResponse()).status).toBe(200);
  });
});
