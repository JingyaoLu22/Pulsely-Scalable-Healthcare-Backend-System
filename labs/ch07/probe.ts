/**
 * Ch 7 Exercises 3–4: an OPEN-LOOP health-check probe, standing in for an
 * orchestrator. It runs in its OWN process, so a blocked server loop cannot
 * freeze the probe's clock.
 *   - every --interval ms it SENDS GET /healthz, whether or not earlier probes
 *     have answered (a real liveness probe fires on a fixed period), and logs
 *     the latency when the answer arrives;
 *   - every 1000 ms it scrapes /metrics (loop lag since the previous scrape).
 * JSON lines:
 *   {"kind":"healthz","t":5.25,"ms":812.4,"wouldFail":false}   t = SEND time (s)
 *   {"kind":"lag","t":6.0,"p99Ms":410.1,"maxMs":422.3,"samples":12}
 * `wouldFail` = slower than a typical 1 s liveness-probe timeout.
 *
 *   node dist/labs/ch07/probe.js --port 3100 --interval 250 --duration 20
 */
const argv = process.argv.slice(2);
const opt = (k: string, d: number) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const port = opt('port', 3100);
const intervalMs = opt('interval', 250);
const durationMs = opt('duration', 20) * 1000;
const PROBE_TIMEOUT_MS = 1000;
const base = `http://127.0.0.1:${port}`;
const t0 = performance.now();
const now = () => Math.round((performance.now() - t0) / 10) / 100;
const pending: Promise<void>[] = [];

const healthz = setInterval(() => {
  const sent = performance.now();
  const t = now();
  pending.push(
    fetch(`${base}/healthz`)
      .then((r) => r.arrayBuffer())
      .then(() => {
        const ms = Math.round((performance.now() - sent) * 10) / 10;
        console.log(JSON.stringify({ kind: 'healthz', t, ms, wouldFail: ms >= PROBE_TIMEOUT_MS }));
      })
      .catch(() => console.log(JSON.stringify({ kind: 'healthz', t, ms: null, wouldFail: true }))),
  );
}, intervalMs);

const lag = setInterval(async () => {
  const t = now();
  try {
    const m = (await (await fetch(`${base}/metrics`)).json()) as { loopLag: { p99Ms: number; maxMs: number; samples: number } };
    // samples=0: scrapes that queued behind a blocked loop ran back-to-back, so
    // this window observed nothing. That is "no data", NOT "no lag".
    console.log(JSON.stringify({ kind: 'lag', t, p99Ms: m.loopLag.p99Ms, maxMs: m.loopLag.maxMs, samples: m.loopLag.samples }));
  } catch {
    /* server gone */
  }
}, 1000);

setTimeout(async () => {
  clearInterval(healthz);
  clearInterval(lag);
  await Promise.allSettled(pending);
}, durationMs);
