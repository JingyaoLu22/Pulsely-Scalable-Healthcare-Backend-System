/**
 * Ch 9 Ex 3: the "1 / 100 / 10,000 concurrent in-flight requests" table, MEASURED.
 * Run INSIDE the Linux lab container (needs /proc and JDK 25 + Node 26):
 *
 *   docker run --rm --sysctl net.core.somaxconn=16384 --ulimit nofile=65536:65536 \
 *     -v "$PWD":/pulsely:ro -w /pulsely pulsely-lab-ch04 node dist/labs/ch09/inflight-bench.js
 *
 * For each server (Java fixed pool of 200, Java unbounded platform threads, Java
 * virtual threads, Node event loop), all running the same POST /encounters with
 * a 50 ms database wait (blocking on the JVM, awaited on Node):
 *   warm-up burst, then bursts of N = 1, 100, 10,000 requests sent AT ONCE.
 * Reported per burst: completed/failed, wall time for the whole burst, latency
 * p50/p99/max, and the server's PEAK thread count and RSS (sampled from
 * /proc/<pid>/status every 10 ms while the burst runs).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const SIZES = (process.env.SIZES ?? '1,100,10000').split(',').map(Number);
// DB_MS=5000 holds every request in flight long enough that ALL of a 10,000 burst
// is inside the server at once (the platform-thread memory ceiling, measured).
const DB_MS = Number(process.env.DB_MS ?? 50);
const ONLY = process.env.SERVERS?.split(',');
const body = JSON.stringify({ patientId: 'p-1001', reason: 'Follow-up: BP check', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00Z' });

const java = (p: number, mode: string) => spawn('java', [`-DdbMs=${DB_MS}`, path.join(root, 'labs/ch09/EncounterServer.java'), String(p), mode]);
const allServers: Array<{ key: string; name: string; start: (port: number) => ChildProcess }> = [
  { key: 'pool200', name: 'java · fixed pool 200 (Tomcat default)', start: (p) => java(p, 'pool200') },
  { key: 'unbounded', name: 'java · unbounded platform threads', start: (p) => java(p, 'unbounded') },
  { key: 'virtual', name: 'java · virtual threads (Loom)', start: (p) => java(p, 'virtual') },
  { key: 'node', name: 'node · event loop', start: (p) => spawn(process.execPath, [path.join(here, 'node-encounter-server.js'), String(p), String(DB_MS)]) },
];
const servers = allServers.filter((s) => !ONLY || ONLY.includes(s.key));

const status = (pid: number) => {
  const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const num = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(s)?.[1] ?? NaN);
  return { threads: num('Threads'), rssKB: num('VmRSS') };
};
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? NaN) : NaN;
};

async function burst(port: number, pid: number, n: number) {
  let peakThreads = 0;
  let peakRss = 0;
  const sampler = setInterval(() => {
    try {
      const s = status(pid);
      peakThreads = Math.max(peakThreads, s.threads);
      peakRss = Math.max(peakRss, s.rssKB);
    } catch {
      /* process gone */
    }
  }, 10);
  const lat: number[] = [];
  let failed = 0;
  const errors = new Map<string, number>();
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: n }, async () => {
      const t = performance.now();
      try {
        const r = await fetch(`http://127.0.0.1:${port}/encounters`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        await r.arrayBuffer();
        if (r.status === 201) lat.push(performance.now() - t);
        else failed++;
      } catch (e) {
        failed++;
        const code = String((e as { cause?: { code?: string } }).cause?.code ?? e);
        errors.set(code, (errors.get(code) ?? 0) + 1);
      }
    }),
  );
  const wall = performance.now() - t0;
  clearInterval(sampler);
  return { n, ok: lat.length, failed, errors: [...errors].map(([k, v]) => `${k}×${v}`).join(' '), wall, p50: pct(lat, 50), p99: pct(lat, 99), max: pct(lat, 100), peakThreads, peakRssMB: peakRss / 1024 };
}

console.log(`inflight bench: node ${process.version}, ${DB_MS} ms DB wait per request, sizes ${SIZES.join('/')}, cores=${(await import('node:os')).availableParallelism()}`);
const rows: string[] = [];
let port = 4100;
for (const s of servers) {
  port++;
  const child = s.start(port);
  await new Promise<void>((resolve, reject) => {
    child.stdout?.setEncoding('utf8').on('data', (c: string) => {
      if (c.includes('listening')) {
        console.log(`  ${c.trim()}`);
        resolve();
      }
    });
    child.stderr?.setEncoding('utf8').on('data', (c: string) => process.stderr.write(c));
    child.on('exit', (code) => reject(new Error(`${s.name} exited ${code}`)));
  });
  const pid = child.pid ?? 0;
  const idle = status(pid);
  await burst(port, pid, 400); // warm-up: JIT, connection setup paths, pools
  await new Promise((r) => setTimeout(r, 500));
  for (const n of SIZES) {
    const r = await burst(port, pid, n);
    rows.push(
      `| ${s.name} | ${n} | ${r.ok}${r.failed ? ` (+${r.failed} failed${r.errors ? ': ' + r.errors : ''})` : ''} | ${Math.round(r.wall)} | ${r.p50.toFixed(1)} / ${r.p99.toFixed(1)} / ${r.max.toFixed(1)} | ${idle.threads} → ${r.peakThreads} | ${(idle.rssKB / 1024).toFixed(0)} → ${r.peakRssMB.toFixed(0)} |`,
    );
    await new Promise((r) => setTimeout(r, 1000));
  }
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
}
console.log('\n| server | in flight | completed | wall for the burst (ms) | latency p50 / p99 / max (ms) | threads idle → peak | RSS MB idle → peak |');
console.log('|---|---:|---:|---:|---:|---:|---:|');
for (const r of rows) console.log(r);
