/**
 * Ch 8 Exercise 3: reproduce a leak's steady climb and take the THREE heap
 * snapshots (baseline → exercise → exercise) for labs/ch08/heap-diff.ts.
 *
 * Spawns Pulsely v1 (dist build) with PULSELY_LAB_LEAK=<mode>, then:
 *   warm-up   → snapshot 1 (baseline)
 *   exercise  → snapshot 2
 *   exercise  → snapshot 3
 * "exercise" = --requests GET /patient/p-100x?visit=<unique> at concurrency 16.
 * The unique query string is the realistic trigger: a tracking/cache-busting
 * parameter makes every URL distinct, so a cache keyed by req.url never hits
 * and never forgets. Memory is sampled from /metrics during each exercise (the
 * climb), and each SIGUSR2 snapshot logs post-GC numbers (a snapshot forces a
 * full GC first).
 *
 * Heap snapshots photograph EVERYTHING live, PHI included: --heap-dir must be
 * outside the repo (the scratchpad), and the files are never committed.
 *
 *   node dist/labs/ch08/leak-hunt.js --mode unbounded-map --requests 3000 --heap-dir /private/tmp/…/heap
 *   modes: unbounded-map | buffer | none (= the bounded LRU fix only)
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const arg = (k: string, d: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1]! : d;
};
const mode = arg('mode', 'unbounded-map');
const requests = Number(arg('requests', '3000'));
const port = Number(arg('port', '3192'));
const heapDir = arg('heap-dir', '');
if (!heapDir) throw new Error('--heap-dir <dir outside the repo> is required');

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.resolve(here, '../../src/v1/main.js')], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    PULSELY_QUIET: '1',
    PULSELY_HEAP_DIR: heapDir,
    ...(mode === 'none' ? {} : { PULSELY_LAB_LEAK: mode }),
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const lineWaiters: Array<(line: string) => boolean> = [];
child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
  for (const line of chunk.split('\n').filter(Boolean)) {
    if (line.startsWith('[WARNING]')) console.log(`  server: ${line}`);
    const i = lineWaiters.findIndex((w) => w(line));
    if (i >= 0) lineWaiters.splice(i, 1);
  }
});
const waitForLine = (re: RegExp) => new Promise<RegExpExecArray>((resolve) => lineWaiters.push((l) => (re.test(l) ? (resolve(re.exec(l)!), true) : false)));

await waitForLine(/listening on/);
const base = `http://127.0.0.1:${port}`;
const mb = (kb: number) => (kb / 1024).toFixed(1).padStart(7);

async function metrics() {
  const m = (await (await fetch(`${base}/metrics`)).json()) as { memory: { rssKB: number; heapUsedKB: number; externalKB: number; arrayBuffersKB: number } };
  return m.memory;
}

let seq = 0;
async function exercise(n: number, label: string) {
  console.log(`  ${label}: ${n} requests (sampled every ${n / 5}; not post-GC)`);
  let next = 0;
  let failures = 0;
  const step = n / 5;
  const worker = async () => {
    while (next < n) {
      const i = next++;
      const r = await fetch(`${base}/patient/p-100${(i % 3) + 1}?visit=${seq++}`);
      await r.arrayBuffer();
      if (r.status !== 200) failures++;
      if ((i + 1) % step === 0) {
        const m = await metrics();
        console.log(`    after ${String(i + 1).padStart(5)}: heapUsed ${mb(m.heapUsedKB)} MB · external ${mb(m.externalKB)} MB · arrayBuffers ${mb(m.arrayBuffersKB)} MB · rss ${mb(m.rssKB)} MB`);
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  if (failures) throw new Error(`${failures} non-200 responses`);
}

const snaps: string[] = [];
async function snapshot(label: string) {
  const line = waitForLine(/\[heap-snapshot\] (\S+) rssKB=(\d+) heapUsedKB=(\d+) externalKB=(\d+) arrayBuffersKB=(\d+)/);
  child.kill('SIGUSR2');
  const m = await line;
  snaps.push(m[1]!);
  console.log(
    `  SNAPSHOT ${snaps.length} (${label}), post-GC: heapUsed ${mb(Number(m[3]))} MB · external ${mb(Number(m[4]))} MB · arrayBuffers ${mb(Number(m[5]))} MB · rss ${mb(Number(m[2]))} MB`,
  );
}

console.log(`leak-hunt mode=${mode} requests/exercise=${requests} node=${process.version}`);
await exercise(300, 'warm-up');
await snapshot('baseline');
await exercise(requests, 'exercise 1');
await snapshot('after exercise 1');
await exercise(requests, 'exercise 2');
await snapshot('after exercise 2');
child.kill('SIGTERM');
await new Promise((r) => child.on('exit', r));
console.log(`snapshots (kept OUT of the repo): ${snaps.map((s) => path.basename(s)).join(' ')}`);
console.log(`SNAPSHOTS=${snaps.join(' ')}`);
