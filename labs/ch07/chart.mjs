// Ch 7 Exercise 3: chart /healthz latency and loop-lag p99 on the SAME time axis.
//   node labs/ch07/chart.mjs probe.jsonl out.svg "<title>" <loadStartS> <loadEndS>
// Writes a standalone SVG (no dependencies), readable in light and dark viewers.
import fs from 'node:fs';

const [file, out, title = 'Pulsely v1', loadStart = '5', loadEnd = '15'] = process.argv.slice(2);
const all = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const hz = all.filter((r) => r.kind === 'healthz' && r.ms !== null).sort((a, b) => a.t - b.t);
const lg = all.filter((r) => r.kind === 'lag' && r.samples > 0);
const W = 860, H = 380, L = 70, R = 30, T = 50, B = 55;
const tMax = Math.max(...all.map((r) => r.t)) || 1;
const yMax = Math.max(1100, ...hz.map((r) => r.ms), ...lg.map((r) => r.p99Ms)) * 1.05;
const x = (t) => L + (t / tMax) * (W - L - R);
const y = (v) => H - B - (v / yMax) * (H - T - B);
const line = (rs, key) => rs.map((r, i) => `${i ? 'L' : 'M'}${x(r.t).toFixed(1)},${y(r[key] || 0).toFixed(1)}`).join(' ');
const ticks = Array.from({ length: 6 }, (_, i) => Math.round((yMax / 5) * i));
const tTicks = Array.from({ length: Math.floor(tMax / 2) + 1 }, (_, i) => i * 2);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui, sans-serif" font-size="12">
<rect width="${W}" height="${H}" fill="#ffffff"/>
<text x="${L}" y="24" font-size="15" font-weight="600" fill="#1f2937">${title}</text>
<rect x="${x(+loadStart)}" y="${T}" width="${x(+loadEnd) - x(+loadStart)}" height="${H - T - B}" fill="#fde68a" opacity="0.45"/>
<text x="${x(+loadStart) + 6}" y="${T + 16}" fill="#92400e">/panel load (mode=block)</text>
<line x1="${L}" x2="${W - R}" y1="${y(1000)}" y2="${y(1000)}" stroke="#b91c1c" stroke-dasharray="5 4"/>
<text x="${W - R - 4}" y="${y(1000) - 6}" text-anchor="end" fill="#b91c1c">1 s liveness-probe timeout</text>
${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e7eb"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" fill="#4b5563">${v}</text>`).join('\n')}
${tTicks.map((t) => `<text x="${x(t)}" y="${H - B + 18}" text-anchor="middle" fill="#4b5563">${t}s</text>`).join('\n')}
<text x="18" y="${(H - B + T) / 2}" transform="rotate(-90 18 ${(H - B + T) / 2})" text-anchor="middle" fill="#4b5563">milliseconds</text>
<path d="${line(lg, 'p99Ms')}" fill="none" stroke="#7c3aed" stroke-width="2" stroke-dasharray="2 3"/>
${lg.map((r) => `<rect x="${(x(r.t) - 3.5).toFixed(1)}" y="${(y(r.p99Ms) - 3.5).toFixed(1)}" width="7" height="7" fill="#7c3aed"/>`).join('')}
<path d="${line(hz, 'ms')}" fill="none" stroke="#0369a1" stroke-width="1.5"/>
${hz.map((r) => `<circle cx="${x(r.t).toFixed(1)}" cy="${y(r.ms).toFixed(1)}" r="2.2" fill="#0369a1"/>`).join('')}
<rect x="${L + 10}" y="${H - 22}" width="14" height="4" fill="#0369a1"/><text x="${L + 30}" y="${H - 16}" fill="#1f2937">GET /healthz latency, by send time (probe every 250 ms)</text>
<rect x="${L + 380}" y="${H - 22}" width="14" height="4" fill="#7c3aed"/><text x="${L + 400}" y="${H - 16}" fill="#1f2937">loop-lag p99 per scrape window (squares = observed; dotted = interpolation)</text>
</svg>`;
fs.writeFileSync(out, svg);
console.log(`wrote ${out} (${hz.length} healthz samples, ${lg.length} lag windows)`);
