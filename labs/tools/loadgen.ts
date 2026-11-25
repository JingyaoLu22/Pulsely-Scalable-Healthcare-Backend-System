/**
 * A small raw-socket load generator for the Part I labs (no HTTP library,
 * in keeping with "build it from the socket up"). Responses are framed by
 * Content-Length, the same rule v0 uses.
 *
 * Modes (all print ONE JSON summary line on stdout; progress goes to stderr):
 *
 *   hold    --conns N [--hold S]
 *           Open N keep-alive connections, make one GET / on each, then sit
 *           IDLE for S seconds (default: until SIGINT/SIGTERM).
 *
 *   load    --conns C --duration S [--method GET] [--path /] [--body '...']
 *           [--gap MS] [--close 1] [--timeout MS] [--host H] [--port P]
 *           Closed-loop: each of C virtual users sends a request, waits for the
 *           response, repeats. --gap sends the head, waits MS, then the body,
 *           which simulates a slow upload and keeps requests IN FLIGHT.
 *           --close 1 sends `Connection: close` (one connection per request).
 *           --timeout MS is a client deadline per connect and per request.
 *           Reports latency percentiles and classifies failures:
 *             refused  connect() got ECONNREFUSED (no listener: not a dropped request)
 *             dropped  the connection died while a request was in flight
 *
 *   upload  --conns C --bytes B [--hold-last MS] [--path /patients/p-1001/documents]
 *           C concurrent uploads of B bytes. Everything but the last byte is
 *           sent at once; the last byte is held back MS ms, so the server holds
 *           all C bodies in memory at the same time.
 *
 *   stream  --requests N [--path /]
 *
 *   Any mode: --tls 1 --ca ca.pem [--servername api.pulsely.local] speaks
 *   HTTP/1.1 over TLS (Ch 6: load through the TLS-terminating edge).
 *           One connection, N sequential keep-alive requests (syscall profiling).
 */
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';

// ───────────────────────────── argument parsing ─────────────────────────────
const [mode = 'help', ...rest] = process.argv.slice(2);
const args = new Map<string, string>();
for (let i = 0; i < rest.length; i += 2) args.set(rest[i]!.replace(/^--/, ''), rest[i + 1] ?? '');
const num = (k: string, d: number) => (args.has(k) ? Number(args.get(k)) : d);
const str = (k: string, d: string) => args.get(k) ?? d;

const host = str('host', '127.0.0.1');
const port = num('port', 3000);
const useTls = str('tls', '0') === '1';
const tlsCa = useTls && args.has('ca') ? fs.readFileSync(str('ca', '')) : undefined;
const servername = str('servername', host);
const progress = (msg: string) => process.stderr.write(`[loadgen] ${msg}\n`);

// ───────────────────────────── a tiny HTTP/1.1 client ─────────────────────────────
interface Response {
  status: number;
  close: boolean;
  bytes: number;
}

class Conn {
  private buf: Buffer = Buffer.alloc(0);
  private pending: { resolve: (r: Response) => void; reject: (e: Error) => void } | undefined;
  closed = false;
  /** How many responses this connection has carried (0 = fresh connection). */
  used = 0;

  constructor(readonly socket: net.Socket) {
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.tryFrame();
    });
    const die = (why: string) => {
      this.closed = true;
      const p = this.pending;
      this.pending = undefined;
      p?.reject(new Error(why));
    };
    socket.on('error', (e: NodeJS.ErrnoException) => die(e.code ?? e.message));
    socket.on('close', () => die('closed'));
  }

  static open(): Promise<Conn> {
    return new Promise((resolve, reject) => {
      if (useTls) {
        const s = tls.connect({ port, host, ca: tlsCa, servername, ALPNProtocols: ['http/1.1'] });
        s.once('secureConnect', () => resolve(new Conn(s)));
        s.once('error', reject);
        return;
      }
      const s = net.connect(port, host);
      s.once('connect', () => resolve(new Conn(s)));
      s.once('error', reject);
    });
  }

  /** Resolve with the next framed response (call before writing the request). */
  awaitResponse(): Promise<Response> {
    if (this.closed) return Promise.reject(new Error('closed'));
    return new Promise<Response>((resolve, reject) => (this.pending = { resolve, reject }));
  }

  /** Send `head`, optionally wait `gapMs`, send `body`, and resolve with the response. */
  request(head: string, body: Buffer, gapMs = 0): Promise<Response> {
    const p = this.awaitResponse();
    this.socket.write(head);
    if (body.length) {
      if (gapMs > 0) {
        setTimeout(() => {
          if (!this.closed) this.socket.write(body);
        }, gapMs);
      } else this.socket.write(body);
    }
    return p;
  }

  private tryFrame() {
    if (!this.pending) return;
    const headEnd = this.buf.indexOf('\r\n\r\n');
    if (headEnd === -1) return;
    const head = this.buf.subarray(0, headEnd).toString('latin1');
    const status = Number(head.slice(9, 12));
    const cl = Number(/\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
    if (this.buf.length < headEnd + 4 + cl) return;
    this.buf = this.buf.subarray(headEnd + 4 + cl);
    this.used++;
    const p = this.pending;
    this.pending = undefined;
    p.resolve({ status, close: /\r\nconnection:\s*close/i.test(head), bytes: headEnd + 4 + cl });
  }

  destroy() {
    this.socket.destroy();
  }
}

function buildRequest(method: string, path: string, body: Buffer, extra = ''): string {
  return (
    `${method} ${path} HTTP/1.1\r\nHost: ${useTls ? servername : host}:${port}\r\n` +
    (body.length ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : '') +
    extra +
    '\r\n'
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const round = (n: number) => Math.round(n * 100) / 100;

// ───────────────────────────── modes ─────────────────────────────
async function hold() {
  const n = num('conns', 100);
  const holdS = num('hold', 0);
  const conns: Conn[] = [];
  const errors: Record<string, number> = {};
  const batch = 50; // don't SYN-flood our own accept queue
  for (let i = 0; i < n; i += batch) {
    await Promise.all(
      Array.from({ length: Math.min(batch, n - i) }, async () => {
        try {
          const c = await Conn.open();
          const r = await withTimeout(c.request(buildRequest('GET', '/', Buffer.alloc(0)), Buffer.alloc(0)), 3000);
          if (r.status !== 200) throw new Error(`status ${r.status}`);
          conns.push(c);
        } catch (e) {
          const k = (e as Error).message;
          errors[k] = (errors[k] ?? 0) + 1;
        }
      }),
    );
  }
  const alive = conns.filter((c) => !c.closed).length;
  progress(`holding ${alive} idle keep-alive connections (requested ${n})`);
  console.log(JSON.stringify({ mode: 'hold', requested: n, holding: alive, errors }));
  const stop = () => {
    conns.forEach((c) => c.destroy());
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (holdS > 0) setTimeout(stop, holdS * 1000);
  else setInterval(() => {}, 1 << 30); // stay alive until signalled
}

async function load() {
  const vus = num('conns', 10);
  const durationMs = num('duration', 10) * 1000;
  const method = str('method', 'GET');
  const path = str('path', '/');
  const body = Buffer.from(str('body', ''), 'utf8');
  const gapMs = num('gap', 0);
  const closeEach = str('close', '0') === '1';
  const timeoutMs = num('timeout', 0);
  const head = buildRequest(method, path, body, closeEach ? 'Connection: close\r\n' : '');
  const deadlined = <T>(p: Promise<T>) => (timeoutMs > 0 ? withTimeout(p, timeoutMs) : p);

  const latencies: number[] = [];
  const statuses: Record<string, number> = {};
  const failures = { refused: 0, dropped: 0, droppedOnReusedConn: 0, otherConnectErrors: 0, connectTimeouts: 0, requestTimeouts: 0 };
  const droppedTimeline: number[] = [];
  const t0 = performance.now();
  const deadline = t0 + durationMs;

  async function vu() {
    let conn: Conn | undefined;
    while (performance.now() < deadline) {
      if (!conn || conn.closed) {
        try {
          conn = await deadlined(Conn.open());
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED') failures.refused++;
          else if ((e as Error).message.startsWith('timeout')) failures.connectTimeouts++;
          else failures.otherConnectErrors++;
          conn = undefined;
          await sleep(20);
          continue;
        }
      }
      const start = performance.now();
      const current: Conn = conn;
      const reused = current.used > 0;
      try {
        const r = await deadlined(current.request(head, body, gapMs));
        latencies.push(performance.now() - start);
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        if (r.close) {
          conn.destroy();
          conn = undefined;
        }
      } catch (e) {
        if ((e as Error).message.startsWith('timeout')) {
          // The server never answered within the client's deadline.
          failures.requestTimeouts++;
          current.destroy();
        } else {
          // The connection died while this request was in flight: a DROPPED request.
          failures.dropped++;
          if (reused) failures.droppedOnReusedConn++;
          droppedTimeline.push(Math.round(performance.now() - t0));
        }
        conn = undefined;
      }
    }
    conn?.destroy();
  }

  await Promise.all(Array.from({ length: vus }, vu));
  const elapsedS = (performance.now() - t0) / 1000;
  const sorted = latencies.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      mode: 'load',
      vus,
      method,
      path,
      gapMs,
      elapsedS: round(elapsedS),
      completed: latencies.length,
      rps: round(latencies.length / elapsedS),
      latencyMs: {
        p50: round(percentile(sorted, 50)),
        p90: round(percentile(sorted, 90)),
        p99: round(percentile(sorted, 99)),
        max: round(sorted[sorted.length - 1] ?? NaN),
      },
      statuses,
      failures,
      droppedAtMs: droppedTimeline.slice(0, 20),
    }),
  );
  process.exit(0);
}

async function upload() {
  const conns = num('conns', 10);
  const bytes = num('bytes', 8 * 1024 * 1024);
  const holdLastMs = num('hold-last', 0);
  const path = str('path', '/patients/p-1001/documents');
  const payload = Buffer.alloc(bytes, 0x41); // synthetic "scanned form": just bytes
  const statuses: Record<string, number> = {};
  const errors: Record<string, number> = {};
  const t0 = performance.now();

  await Promise.all(
    Array.from({ length: conns }, async () => {
      try {
        const c = await Conn.open();
        const head = `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${bytes}\r\nConnection: close\r\n\r\n`;
        const p = c.awaitResponse();
        c.socket.write(head);
        c.socket.write(payload.subarray(0, bytes - 1));
        if (holdLastMs > 0) await sleep(holdLastMs);
        if (!c.closed) c.socket.write(payload.subarray(bytes - 1));
        const r = await withTimeout(p, 30_000);
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        c.destroy();
      } catch (e) {
        const k = (e as Error).message;
        errors[k] = (errors[k] ?? 0) + 1;
      }
    }),
  );
  console.log(JSON.stringify({ mode: 'upload', conns, bytes, holdLastMs, elapsedMs: Math.round(performance.now() - t0), statuses, errors }));
  process.exit(0);
}

async function stream() {
  const n = num('requests', 10000);
  const path = str('path', '/');
  const c = await Conn.open();
  const head = buildRequest('GET', path, Buffer.alloc(0));
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await c.request(head, Buffer.alloc(0));
  const ms = performance.now() - t0;
  c.destroy();
  console.log(JSON.stringify({ mode: 'stream', requests: n, elapsedMs: Math.round(ms), rps: round(n / (ms / 1000)) }));
  process.exit(0);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms))]);
}

const modes: Record<string, () => Promise<void>> = { hold, load, upload, stream };
const run = modes[mode];
if (!run) {
  console.error('usage: loadgen <hold|load|upload|stream> [--flag value ...]  (see header comment)');
  process.exit(2);
}
void run();
