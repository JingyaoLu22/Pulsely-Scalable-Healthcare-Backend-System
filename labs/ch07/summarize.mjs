// Summarize probe JSON lines per phase: healthz latency and loop-lag p99.
//   node labs/ch07/summarize.mjs probe.jsonl "<label>" loadStart loadEnd
import fs from 'node:fs';
const [file, label = '', a = '5', b = '15'] = process.argv.slice(2);
const all = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const pct = (v, p) => (v.length ? v.sort((x, y) => x - y)[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)] : NaN);
const phases = [['idle', 0, +a], ['under load', +a + 0.5, +b], ['after', +b + 1, 1e9]];
for (const [name, from, to] of phases) {
  const hz = all.filter((r) => r.kind === 'healthz' && r.t >= from && r.t < to);
  const ms = hz.map((r) => r.ms ?? Infinity);
  const lag = all.filter((r) => r.kind === 'lag' && r.samples > 0 && r.t >= from && r.t < to).map((r) => r.p99Ms);
  console.log(
    `${label.padEnd(8)} ${name.padEnd(10)} healthz n=${String(hz.length).padStart(3)} p50=${String(pct([...ms], 50)).padStart(7)} p99=${String(pct([...ms], 99)).padStart(7)} max=${String(Math.max(...ms)).padStart(7)} ms | 1s-probe failures=${hz.filter((r) => r.wouldFail).length} | loop-lag p99 per window: median=${pct([...lag], 50)} max=${Math.max(...lag)} ms`,
  );
}
