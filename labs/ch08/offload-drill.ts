/**
 * Ch 8 Exercise 4: the offload drill.
 *
 * Spawns Pulsely v1 (dist build) and runs four phases of --seconds each:
 *   baseline : no uploads
 *   main     : POST /fhir/bundles/analyze?mode=main      parse + analyze ON the event loop
 *   clone    : …?mode=clone     parse on the loop, then structured-clone the object graph to piscina (the TRAP)
 *   transfer : …?mode=transfer  move the raw ArrayBuffer to piscina (transferList); parse + analyze there
 * In each phase:
 *   - --uploaders concurrent loops upload a synthetic FHIR bundle of --mb MiB
 *     (every answer is checked against the locally computed result);
 *   - an OPEN-LOOP probe sends GET /patient/p-1001 every --probe-ms: a clinician
 *     pulling up a chart, an UNRELATED endpoint (cached, ~zero work);
 *   - /metrics is read at the start (reset) and end: monitorEventLoopDelay over the window.
 *
 *   node dist/labs/ch08/offload-drill.js --mb 32 --seconds 10 --uploaders 2
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeBundle, syntheticBundle } from '../../src/v1/tasks.js';

const argv = process.argv.slice(2);
const opt = (k: string, d: number) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const mbSize = opt('mb', 32);
const seconds = opt('seconds', 10);
const uploaders = opt('uploaders', 2);
const probeMs = opt('probe-ms', 20);
const port = opt('port', 3193);
const threads = opt('threads', 4);

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.resolve(here, '../../src/v1/main.js')], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    PULSELY_QUIET: '1',
    PULSELY_CPU_THREADS: String(threads),
    PULSELY_FHIR_MAX_BODY_BYTES: String(Math.max(64, mbSize * 2) * 1024 * 1024),
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise<void>((resolve) => child.stdout.setEncoding('utf8').on('data', (c: string) => c.includes('listening on') && resolve()));
const base = `http://127.0.0.1:${port}`;

const bundle = Buffer.from(syntheticBundle(mbSize * 1024 * 1024));
const expected = analyzeBundle(bundle);
console.log(
  `offload drill: node ${process.version}, bundle ${(bundle.byteLength / 1048576).toFixed(1)} MiB (${expected.resources} resources, ${expected.criticalPotassium} critical K+), ` +
    `${uploaders} uploader(s), probe every ${probeMs} ms, ${seconds} s per phase, piscina threads=${threads}`,
);

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const r1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '-');

interface PhaseResult {
  phase: string;
  uploads: number;
  uploadP50: number;
  serverMsP50: number;
  lagP99: number;
  lagMax: number;
  probeP50: number;
  probeP99: number;
  probeMax: number;
  probesOver100: number;
  probes: number;
}

async function phase(mode: 'baseline' | 'main' | 'clone' | 'transfer'): Promise<PhaseResult> {
  await (await fetch(`${base}/metrics`)).arrayBuffer(); // reset the loop-lag window
  const end = performance.now() + seconds * 1000;
  const uploadMs: number[] = [];
  const serverMs: number[] = [];
  const uploadLoops =
    mode === 'baseline'
      ? []
      : Array.from({ length: uploaders }, async () => {
          while (performance.now() < end) {
            const t = performance.now();
            const res = await fetch(`${base}/fhir/bundles/analyze?mode=${mode}`, { method: 'POST', body: bundle, headers: { 'content-type': 'application/fhir+json' } });
            const body = (await res.json()) as { ms: number; criticalPotassium: number; resources: number };
            if (res.status !== 200 || body.criticalPotassium !== expected.criticalPotassium || body.resources !== expected.resources)
              throw new Error(`${mode}: wrong answer ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
            uploadMs.push(performance.now() - t);
            serverMs.push(body.ms);
          }
        });
  const probe: number[] = [];
  const inflight: Promise<void>[] = [];
  const timer = setInterval(() => {
    const t = performance.now();
    inflight.push(
      fetch(`${base}/patient/p-1001`)
        .then((r) => r.arrayBuffer())
        .then(() => void probe.push(performance.now() - t)),
    );
  }, probeMs);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  clearInterval(timer);
  await Promise.all([...uploadLoops, ...inflight]);
  const m = (await (await fetch(`${base}/metrics`)).json()) as { loopLag: { p99Ms: number; maxMs: number } };
  return {
    phase: mode,
    uploads: uploadMs.length,
    uploadP50: pct(uploadMs, 50),
    serverMsP50: pct(serverMs, 50),
    lagP99: m.loopLag.p99Ms,
    lagMax: m.loopLag.maxMs,
    probeP50: pct(probe, 50),
    probeP99: pct(probe, 99),
    probeMax: pct(probe, 100),
    probesOver100: probe.filter((x) => x > 100).length,
    probes: probe.length,
  };
}

// What the hand-off ITSELF costs on the sending thread (postMessage uses the same
// structured-clone serializer): the parsed object graph vs the raw bytes vs a transfer.
{
  const time = (fn: () => unknown) => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };
  const parsed: unknown = JSON.parse(bundle.toString('utf8'));
  const median3 = (sample: () => number) => [sample(), sample(), sample()].sort((a, b) => a - b)[1]!;
  const parseMs = median3(() => time(() => JSON.parse(bundle.toString('utf8'))));
  const graphMs = median3(() => time(() => structuredClone(parsed)));
  // a fresh copy of the bytes per sample (outside the timed region), then clone or transfer it
  const bytesMs = median3(() => {
    const ab = bundle.buffer.slice(0);
    return time(() => structuredClone(ab));
  });
  const transferMs = median3(() => {
    const ab = bundle.buffer.slice(0);
    return time(() => structuredClone(ab, { transfer: [ab] }));
  });
  console.log(
    `hand-off cost on the sending thread (median of 3): JSON.parse ${parseMs.toFixed(1)} ms · structuredClone(parsed graph) ${graphMs.toFixed(1)} ms · ` +
      `structuredClone(32 MiB ArrayBuffer, copied) ${bytesMs.toFixed(1)} ms · same ArrayBuffer TRANSFERRED ${transferMs.toFixed(3)} ms`,
  );
}

const results: PhaseResult[] = [];
for (const mode of ['baseline', 'main', 'clone', 'transfer'] as const) {
  const r = await phase(mode);
  results.push(r);
  console.log(`  ${mode.padEnd(8)} done: ${r.uploads} upload(s)`);
}
child.kill('SIGTERM');
await new Promise((r) => child.on('exit', r));

console.log('\n| phase | bundles analyzed | upload p50 (ms) | server analyze p50 (ms) | loop delay p99 / max (ms) | chart read p50 / p99 / max (ms) | chart reads > 100 ms |');
console.log('|---|---:|---:|---:|---:|---:|---:|');
for (const r of results)
  console.log(
    `| ${r.phase} | ${r.uploads} | ${r1(r.uploadP50)} | ${r1(r.serverMsP50)} | ${r1(r.lagP99)} / ${r1(r.lagMax)} | ${r1(r.probeP50)} / ${r1(r.probeP99)} / ${r1(r.probeMax)} | ${r.probesOver100} of ${r.probes} |`,
  );
