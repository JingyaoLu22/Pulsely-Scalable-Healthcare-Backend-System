import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { createApp, DOCUMENT_BYTES, type AppOptions } from '../../src/v0/app.js';
import { createServer, type ServerOptions } from '../../src/v0/server.js';
import { createStore } from '../../src/v0/store.js';
import { RawClient, get } from '../helpers/raw-client.js';

const clients: RawClient[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy());
  await Promise.all(closers.splice(0).map((f) => f()));
});

async function start(opts: { ready?: () => boolean; app?: AppOptions; server?: Partial<ServerOptions> } = {}) {
  const app = createApp(createStore(), { isReady: opts.ready ?? (() => true) }, opts.app ?? {});
  const pulsely = createServer(app, { log: () => {}, ...opts.server });
  await new Promise<void>((r) => pulsely.server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => pulsely.server.close(() => r())));
  return (pulsely.server.address() as AddressInfo).port;
}
async function fetchOnce(port: number, request: string) {
  const c = await RawClient.connect(port);
  clients.push(c);
  await c.write(request);
  return c.readResponse();
}
const withCookie = (p: string, session: string) => get(p, `Cookie: pulsely_session=${session}\r\n`);

describe('liveness vs readiness (Ch 6 §5)', () => {
  it('/healthz stays 200 while /readyz flips to 503 when draining', async () => {
    let ready = true;
    const port = await start({ ready: () => ready });
    expect((await fetchOnce(port, get('/healthz'))).status).toBe(200);
    expect((await fetchOnce(port, get('/readyz'))).status).toBe(200);
    ready = false;
    expect((await fetchOnce(port, get('/healthz'))).status).toBe(200); // the process is still alive
    expect((await fetchOnce(port, get('/readyz'))).status).toBe(503); // but don't send it traffic
  });
});

describe('cache-correctness headers (Ch 6 Ex 4)', () => {
  it('public reference data is explicitly shareable', async () => {
    const port = await start();
    const res = await fetchOnce(port, get('/reference/formulary'));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60, s-maxage=300');
  });

  it('the chart: 401 without a session, 404 off the care team (Ch 10, was 403), 200 + private,no-store + Vary: Cookie', async () => {
    const port = await start();
    expect((await fetchOnce(port, get('/patients/p-1001/chart'))).status).toBe(401);
    // ADR-010: off the care team is answered EXACTLY like "no such patient" (existence is PHI)
    const offTeam = await fetchOnce(port, withCookie('/patients/p-1001/chart', 'sess-okafor'));
    const missing = await fetchOnce(port, withCookie('/patients/p-9999/chart', 'sess-okafor'));
    expect([offTeam.status, missing.status]).toEqual([404, 404]);
    const strip = (t: string) => ({ ...JSON.parse(t), instance: '' }); // instance is the per-request id
    expect(strip(offTeam.text)).toEqual(strip(missing.text));
    const ok = await fetchOnce(port, withCookie('/patients/p-1001/chart', 'sess-reyes'));
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect(ok.headers['vary']).toBe('Cookie');
    expect(JSON.parse(ok.text).patient.name).toBe('José Muñoz');
  });

  it('the lab-only unsafe switch makes the chart publicly cacheable (the bug the drill reproduces)', async () => {
    const port = await start({ app: { unsafeChartCaching: true } });
    const res = await fetchOnce(port, withCookie('/patients/p-1001/chart', 'sess-reyes'));
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.headers['vary']).toBeUndefined();
  });
});

describe('synthetic documents (Ch 6 Ex 3)', () => {
  it('serves 128 KiB deterministic bytes; unknown documents are 404', async () => {
    const port = await start();
    const a = await fetchOnce(port, get('/patients/p-1001/documents/d-3'));
    const b = await fetchOnce(port, get('/patients/p-1001/documents/d-3'));
    expect(a.status).toBe(200);
    expect(a.body.length).toBe(DOCUMENT_BYTES);
    expect(a.body.equals(b.body)).toBe(true);
    expect((await fetchOnce(port, get('/patients/p-1001/documents/d-99'))).status).toBe(404);
  });
});

// ── TLS on the internal hop (ADR-006) ────────────────────────────────────────
let certDir: string | undefined;
beforeAll(() => {
  try {
    // A throwaway self-signed cert generated at test time (never committed).
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsely-tls-'));
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=pulsely-test',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem')],
      { stdio: 'ignore' },
    );
  } catch {
    certDir = undefined; // no openssl: the TLS test is skipped
  }
});
afterAll(() => certDir && fs.rmSync(certDir, { recursive: true, force: true }));

describe('v0 over TLS (the re-encrypted internal hop)', () => {
  it('speaks HTTP/1.1 inside TLS, and X-Forwarded-* from an UNTRUSTED peer are ignored', async (ctx) => {
    if (!certDir) return ctx.skip();
    const key = fs.readFileSync(path.join(certDir, 'key.pem'));
    const cert = fs.readFileSync(path.join(certDir, 'cert.pem'));
    const lines: string[] = [];
    const port = await start({ server: { tls: { key, cert }, log: (l) => lines.push(l) } });
    const socket = tls.connect({ port, host: '127.0.0.1', ca: cert, servername: 'localhost', ALPNProtocols: ['http/1.1'] });
    await new Promise<void>((r, j) => socket.once('secureConnect', r).once('error', j));
    expect(socket.getProtocol()).toMatch(/^TLSv1\.[23]$/);
    expect(socket.alpnProtocol).toBe('http/1.1');
    socket.write(get('/patients/p-1001', 'X-Forwarded-For: 6.6.6.6\r\nX-Forwarded-Proto: http\r\nConnection: close\r\n'));
    const raw = await new Promise<string>((r) => {
      let b = '';
      socket.on('data', (d) => (b += d)).on('end', () => r(b));
    });
    expect(raw.startsWith('HTTP/1.1 200 OK')).toBe(true);
    // the peer (127.0.0.1) is not a trusted proxy, so the spoofed headers were ignored
    expect(lines.find((l) => l.startsWith('[req]'))).toMatch(/client=127\.0\.0\.1 proto=https/);
  });
});
