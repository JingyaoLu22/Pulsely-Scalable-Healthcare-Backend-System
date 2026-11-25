/**
 * Ch 4 Exercise 4: saturate the libuv thread pool on purpose.
 *
 *   UV_THREADPOOL_SIZE=4 node dist/labs/ch04/ex4-libuv-pool.js
 *
 * 1. crypto.pbkdf2 (async API, but executed on libuv's worker pool): fire
 *    c = 1..16 calls at once and record when each completes. With a pool of P
 *    threads the completions arrive in WAVES of P: the "step shape".
 * 2. Network async is REAL: 16 concurrent TCP request/responses against a
 *    server that answers after 300 ms all finish in ~300 ms, at any pool size.
 * 3. The "mysterious slow database": a 1 KB fs.readFile issued while 8 pbkdf2
 *    calls occupy the pool waits behind them (fs is ALSO on the pool).
 * Prints one JSON line.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const pool = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
const SALT = Buffer.from('synthetic-salt'); // lab data, not a real credential

// Calibrate iterations so ONE call takes ~100 ms on this machine (sync, on the main thread).
function calibrate(): number {
  let iters = 20_000;
  for (;;) {
    const t = performance.now();
    crypto.pbkdf2Sync('pw', SALT, iters, 32, 'sha256');
    const ms = performance.now() - t;
    if (ms >= 25) return Math.round((iters * 100) / ms);
    iters *= 2;
  }
}

const pbkdf2 = (iters: number) =>
  new Promise<void>((resolve, reject) => crypto.pbkdf2('pw', SALT, iters, 32, 'sha256', (e) => (e ? reject(e) : resolve())));

async function wave(c: number, iters: number): Promise<number[]> {
  const t0 = performance.now();
  const done: number[] = [];
  await Promise.all(Array.from({ length: c }, () => pbkdf2(iters).then(() => done.push(Math.round(performance.now() - t0)))));
  return done.sort((a, b) => a - b);
}

async function networkFanout(n: number): Promise<number[]> {
  const server = net.createServer((s) => s.on('data', () => setTimeout(() => s.end('ok'), 300)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  const t0 = performance.now();
  const times = await Promise.all(
    Array.from(
      { length: n },
      () =>
        new Promise<number>((resolve) => {
          const c = net.connect(port, '127.0.0.1', () => c.write('ping'));
          c.on('data', () => resolve(Math.round(performance.now() - t0)));
          c.on('end', () => c.destroy());
        }),
    ),
  );
  server.close();
  return times.sort((a, b) => a - b);
}

async function fsBehindCrypto(iters: number): Promise<{ aloneMs: number; behind8Pbkdf2Ms: number }> {
  const file = path.join(os.tmpdir(), 'pulsely-ch04-1k.txt');
  fs.writeFileSync(file, 'x'.repeat(1024));
  const read = () =>
    new Promise<number>((resolve) => {
      const t = performance.now();
      fs.readFile(file, () => resolve(+(performance.now() - t).toFixed(2)));
    });
  const aloneMs = await read();
  const hashing = Array.from({ length: 8 }, () => pbkdf2(iters));
  const behind8Pbkdf2Ms = await read(); // queued behind whatever occupies the pool
  await Promise.all(hashing);
  return { aloneMs, behind8Pbkdf2Ms };
}

async function main() {
  const iters = calibrate();
  const waves: Record<string, number[]> = {};
  for (const c of [1, 2, 4, 5, 8, 9, 12, 16]) waves[c] = await wave(c, iters);
  const network = await networkFanout(16);
  const fsResult = await fsBehindCrypto(iters);
  console.log(JSON.stringify({ UV_THREADPOOL_SIZE: pool, cores: os.availableParallelism(), pbkdf2Iterations: iters, completionMsByConcurrency: waves, network16x300ms: network, fsReadFile1KB: fsResult }));
}

void main();
