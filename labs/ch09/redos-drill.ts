/**
 * Ch 9 Exercise 4: block the loop through the TYPE boundary (a ReDoS payload in
 * a request field), watch the correlated spike, then fix it at the gate.
 *
 * For each reason gate (PULSELY_LAB_REASON_GATE = naive | bounded | safe) a fresh
 * Pulsely v1 (dist) is spawned and driven for --seconds:
 *   - ATTACKER : one POST /encounters every --attack-every ms whose `reason` is
 *                "a"×--attack-len + "!" (29 bytes by default: a tiny, legal-looking body)
 *   - CLINICIANS: legitimate POST /encounters at --legit-rps
 *   - UNRELATED : an open-loop probe every --probe-ms, alternating GET /healthz and
 *                GET /patient/p-1001 (a chart read): endpoints that never touch the regex
 *   - LOOP      : /metrics (monitorEventLoopDelay) reset at start, read at end
 * Prints a per-gate summary table and, per gate, a 500 ms timeline of the worst
 * unrelated latency, so the lockstep is visible.
 *
 *   node dist/labs/ch09/redos-drill.js --seconds 12 --attack-len 28
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (k: string, d: number) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const seconds = opt('seconds', 12);
const attackLen = opt('attack-len', 28);
const attackEvery = opt('attack-every', 2000);
const legitRps = opt('legit-rps', 10);
const probeMs = opt('probe-ms', 20);
const port = opt('port', 3194);
const here = path.dirname(fileURLToPath(import.meta.url));

const encounter = (reason: string) =>
  JSON.stringify({ patientId: 'p-1001', reason, durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00Z' });
const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? NaN;
};
const r1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '-');

interface Sample {
  t: number;
  ms: number;
  status: number;
}

async function run(gate: 'naive' | 'bounded' | 'safe') {
  const child = spawn(process.execPath, [path.resolve(here, '../../src/v1/main.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PULSELY_QUIET: '1', PULSELY_LAB_REASON_GATE: gate },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve) => child.stdout.setEncoding('utf8').on('data', (c: string) => c.includes('listening on') && resolve()));
  const base = `http://127.0.0.1:${port}`;
  const t0 = performance.now();
  const end = t0 + seconds * 1000;
  const timed = (kind: Sample[], p: Promise<Response>) => {
    const sent = performance.now();
    return p
      .then(async (r) => {
        await r.arrayBuffer();
        kind.push({ t: sent - t0, ms: performance.now() - sent, status: r.status });
      })
      .catch(() => kind.push({ t: sent - t0, ms: performance.now() - sent, status: 0 }));
  };
  const postEnc = (reason: string) =>
    fetch(`${base}/encounters`, { method: 'POST', headers: { cookie: 'pulsely_session=sess-reyes', 'content-type': 'application/json' }, body: encounter(reason) });

  await (await fetch(`${base}/metrics`)).arrayBuffer(); // reset the loop-lag window
  const attacks: Sample[] = [];
  const legit: Sample[] = [];
  const unrelated: Sample[] = [];
  const pending: Promise<unknown>[] = [];
  let flip = false;
  const timers = [
    setInterval(() => pending.push(timed(attacks, postEnc('a'.repeat(attackLen) + '!'))), attackEvery),
    setInterval(() => pending.push(timed(legit, postEnc('Follow-up: BP check, home readings high'))), 1000 / legitRps),
    setInterval(() => {
      flip = !flip;
      pending.push(timed(unrelated, fetch(`${base}${flip ? '/healthz' : '/patient/p-1001'}`)));
    }, probeMs),
  ];
  await new Promise((r) => setTimeout(r, end - performance.now()));
  timers.forEach(clearInterval);
  await Promise.all(pending);
  const m = (await (await fetch(`${base}/metrics`)).json()) as { loopLag: { p99Ms: number; maxMs: number } };
  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));

  // timeline: worst unrelated latency per 500 ms bucket (by SEND time), and whether an attack was sent in it
  const buckets = Math.ceil((seconds * 1000) / 500);
  const timeline = Array.from({ length: buckets }, (_, i) => {
    const inBucket = unrelated.filter((s) => s.t >= i * 500 && s.t < (i + 1) * 500);
    const attacked = attacks.some((a) => a.t >= i * 500 && a.t < (i + 1) * 500);
    return { worst: Math.max(0, ...inBucket.map((s) => s.ms)), attacked };
  });
  const statuses = (xs: Sample[]) => [...new Set(xs.map((s) => s.status))].join('/');
  return {
    gate,
    attacks: attacks.length,
    attackStatus: statuses(attacks),
    attackP50: pct(attacks.map((s) => s.ms), 50),
    legitStatus: statuses(legit),
    legitP99: pct(legit.map((s) => s.ms), 99),
    lagP99: m.loopLag.p99Ms,
    lagMax: m.loopLag.maxMs,
    unrelatedP50: pct(unrelated.map((s) => s.ms), 50),
    unrelatedP99: pct(unrelated.map((s) => s.ms), 99),
    unrelatedMax: pct(unrelated.map((s) => s.ms), 100),
    over100: unrelated.filter((s) => s.ms > 100).length,
    probes: unrelated.length,
    timeline,
  };
}

console.log(
  `ReDoS drill: node ${process.version}, payload "a"×${attackLen}+"!" (${attackLen + 1} bytes) every ${attackEvery} ms, ` +
    `${legitRps} legit encounters/s, unrelated probe every ${probeMs} ms, ${seconds} s per gate`,
);
const results = [];
for (const gate of ['naive', 'bounded', 'safe'] as const) results.push(await run(gate));

console.log('\n| gate | attacks → status | attack latency p50 (ms) | legit POST status · p99 (ms) | loop delay p99 / max (ms) | /healthz + chart p50 / p99 / max (ms) | unrelated > 100 ms |');
console.log('|---|---|---:|---|---:|---:|---:|');
for (const r of results)
  console.log(
    `| ${r.gate} | ${r.attacks} → ${r.attackStatus} | ${r1(r.attackP50)} | ${r.legitStatus} · ${r1(r.legitP99)} | ${r1(r.lagP99)} / ${r1(r.lagMax)} | ${r1(r.unrelatedP50)} / ${r1(r.unrelatedP99)} / ${r1(r.unrelatedMax)} | ${r.over100} of ${r.probes} |`,
  );
for (const r of results) {
  console.log(`\ntimeline (${r.gate}): worst unrelated latency per 500 ms, ▲ = an attack was sent in that slot`);
  console.log(r.timeline.map((b, i) => `  ${String(i * 0.5).padStart(4)}s ${b.attacked ? '▲' : ' '} ${'█'.repeat(Math.min(60, Math.round(b.worst / 50)))} ${Math.round(b.worst)} ms`).join('\n'));
}
