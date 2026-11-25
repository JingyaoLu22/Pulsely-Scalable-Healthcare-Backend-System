// Summarizes ex3-hol.sh output: per-trial wall time + per-document completion spread.
const label = process.argv[2];
const lines = (await new Promise((r) => { let b = ''; process.stdin.on('data', (d) => (b += d)).on('end', () => r(b)); })).trim().split('\n');
const walls = [], docs = {}, conns = {};
let ver = '?', bad = 0;
for (const l of lines) {
  const f = l.trim().split(/\s+/);
  if (f[0] === 'WALL') { walls.push(Number(f[2])); continue; }
  const [t, v, c, total, code] = f;
  ver = v; if (code !== '200') bad++;
  (docs[t] ??= []).push(Number(total) * 1000);
  conns[t] = (conns[t] ?? 0) + Number(c);
}
const sorted = (a) => [...a].sort((x, y) => x - y);
const med = (a) => sorted(a)[Math.floor((a.length - 1) / 2)];
const w = sorted(walls);
const spreads = Object.values(docs).map(sorted);
const avg = (k) => Math.round(spreads.reduce((s, d) => s + k(d), 0) / spreads.length);
console.log(
  `  ${label.padEnd(7)} HTTP/${ver.padEnd(3)} conns/trial=${String(med(Object.values(conns))).padEnd(2)} ` +
  `load time median ${String(med(w)).padStart(6)} ms (min ${w[0]}, max ${w[w.length - 1]})  |  ` +
  `per-doc completion, mean over trials: first ${avg((d) => d[0])} / median ${avg((d) => d[Math.floor(d.length / 2)])} / last ${avg((d) => d[d.length - 1])} ms` +
  (bad ? `  NON-200 or timed out: ${bad}` : ''),
);
