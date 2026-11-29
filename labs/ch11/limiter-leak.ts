/**
 * Ch 11 Ex 3: "the rate limiter works locally, leaks in prod".
 *
 * Pulsely v1 (`npm run start:v1`, the real entry point, real default policy)
 * started as 1, then 2, separate PROCESSES behind a round-robin L7 proxy. One
 * clinician hammers GET /v1/patients/p-1001 at a fixed arrival rate (open loop:
 * arrivals don't wait for responses, like a buggy sync loop). Each instance keeps
 * its OWN buckets, so the limit the clinician actually gets scales with the
 * instance count. The fix (one shared atomic store: Redis + Lua) is Ch 21.
 *
 *   npx tsx labs/ch11/limiter-leak.ts [--rps 100] [--seconds 10]
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { AddressInfo } from 'node:net';
import { DEFAULT_RATE_POLICY } from '../../src/v1/rate-limit.js';

const { values } = parseArgs({ options: { rps: { type: 'string', default: '100' }, seconds: { type: 'string', default: '10' } } });
const RPS = Number(values.rps);
const SECONDS = Number(values.seconds);
const COOKIE = 'pulsely_session=sess-reyes';
const SECRET = randomBytes(32).toString('hex'); // generated per run, never written anywhere: instances must SHARE it

async function startInstance(port: number): Promise<ChildProcess> {
  const child = spawn(path.resolve('node_modules/.bin/tsx'), ['src/v1/main.ts'], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PULSELY_QUIET: '1', PULSELY_CURSOR_SECRET: SECRET },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return child;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`instance on ${port} did not start`);
}

/** A minimal round-robin L7 load balancer (the Ch 6 edge does the same with Envoy). */
function roundRobin(upstreams: number[]): Promise<http.Server> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  let next = 0;
  const server = http.createServer((req, res) => {
    const port = upstreams[next++ % upstreams.length] ?? 0;
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers, agent }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end());
    req.pipe(up);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

async function drive(base: string) {
  const outcomes: Array<{ at: number; status: number }> = [];
  const pending: Array<Promise<void>> = [];
  const start = performance.now();
  for (let i = 0; i < RPS * SECONDS; i++) {
    const due = start + (i * 1000) / RPS;
    const wait = due - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const at = performance.now() - start;
    pending.push(
      fetch(`${base}/v1/patients/p-1001`, { headers: { cookie: COOKIE } }).then(
        async (r) => {
          await r.arrayBuffer();
          outcomes.push({ at, status: r.status });
        },
        () => void outcomes.push({ at, status: 0 }),
      ),
    );
  }
  await Promise.all(pending);
  return outcomes;
}

const user = DEFAULT_RATE_POLICY.user.read;
const configured = user.capacity + user.refillPerSec * SECONDS;
console.log(`limiter leak drill · v1 processes (npm run start:v1, default policy) behind a round-robin proxy · node ${process.version}`);
console.log(`one clinician, GET /v1/patients/p-1001 (cost 1, read budget), ${RPS} req/s open-loop for ${SECONDS} s = ${RPS * SECONDS} requests`);
console.log(`configured user read budget: burst ${user.capacity} + ${user.refillPerSec}/s → at most ${configured} allowed in ${SECONDS} s, ${user.refillPerSec}/s sustained\n`);

const ports = [3201, 3202];
const instances = await Promise.all(ports.map(startInstance));
try {
  for (const n of [1, 2]) {
    // fresh buckets for each run: restart nothing, just wait for them to refill to capacity
    await new Promise((r) => setTimeout(r, Math.ceil((user.capacity / user.refillPerSec) * 1000) + 500));
    const proxy = await roundRobin(ports.slice(0, n));
    const outcomes = await drive(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`); // boundary-ok: TCP listen
    proxy.close();
    const ok = outcomes.filter((o) => o.status === 200);
    const limited = outcomes.filter((o) => o.status === 429).length;
    const tail = ok.filter((o) => o.at >= (SECONDS / 2) * 1000).length / (SECONDS / 2); // after the burst: the sustained rate
    console.log(`${n} instance${n > 1 ? 's' : ' '}: allowed ${String(ok.length).padStart(4)} (${(ok.length / configured).toFixed(2)}x the configured ${configured}), 429 ${limited}, other ${outcomes.length - ok.length - limited}`);
    console.log(`             sustained in the 2nd half: ${tail.toFixed(1)} req/s allowed (configured ${user.refillPerSec}/s)`);
  }
  console.log('\nper-instance view (/metrics.rateLimit): each instance believes it enforced the limit');
  for (const p of ports) {
    const m = await (await fetch(`http://127.0.0.1:${p}/metrics`)).json();
    console.log(`  :${p}  allowed ${m.rateLimit.allowed}  limited ${m.rateLimit.limited}  top ${JSON.stringify(m.rateLimit.topLimitedKeys)}`);
  }
} finally {
  for (const c of instances) c.kill('SIGTERM');
}
