/**
 * Ch 11 Ex 1: offset vs keyset, measured on a real B-tree (lab Postgres, Appendix A).
 *
 *   PGPASSWORD=devpassword psql -h 127.0.0.1 -p 5433 -U pulsely -d pulsely -f db/lab/ch11_timeline.sql
 *   npx tsx labs/ch11/pagination-bench.ts [--runs 15] [--out docs/chapters/evidence/chapter-11]
 *
 * The SAME page of p-long's timeline (300,000 entries, 20,000 same-instant ties),
 * fetched two ways at increasing depth:
 *   OFFSET   ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET (page-1)*20
 *   KEYSET   WHERE (created_at, id) < ($cursor) ORDER BY created_at DESC, id DESC LIMIT 20
 * Reported: client round-trip (median, p95 of --runs after a warm-up) and the
 * server's own execution time + buffers touched (EXPLAIN ANALYZE, BUFFERS).
 * Then the two correctness drills (insert / delete between pages; ties) in SQL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';

const { values } = parseArgs({ options: { runs: { type: 'string', default: '15' }, out: { type: 'string', default: 'docs/chapters/evidence/chapter-11' } } });
const RUNS = Number(values.runs);
const OUT = values.out;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:5433/pulsely', max: 1 });
const PATIENT = 'p-long';
const LIMIT = 20;
const PAGES = [1, 10, 100, 500, 1000, 2500, 4200, 5000, 7500, 10000, 12500, 15000];

// The allow-list (book §5): a client-facing sort NAME maps to vetted SQL over INDEXED
// columns. Client text never reaches the ORDER BY. Index: (patient_id, created_at DESC, id DESC).
const SORT = { order: 'created_at DESC, id DESC', after: '(created_at, id) < ($2, $3)' };
const OFFSET_SQL = `SELECT id, created_at, kind, summary FROM lab.chart_timeline WHERE patient_id = $1 ORDER BY ${SORT.order} LIMIT ${LIMIT} OFFSET $2`;
const KEYSET_SQL = `SELECT id, created_at, kind, summary FROM lab.chart_timeline WHERE patient_id = $1 AND ${SORT.after} ORDER BY ${SORT.order} LIMIT ${LIMIT}`;

type Cursor = { ts: Date; id: string };
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN;
};

async function timed(sql: string, params: unknown[]): Promise<{ median: number; p95: number; rows: Array<{ id: string }> }> {
  let rows: Array<{ id: string }> = [];
  await pool.query(sql, params); // warm-up (plan + buffers)
  const t: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const s = performance.now();
    const r = await pool.query<{ id: string }>(sql, params);
    t.push(performance.now() - s);
    rows = r.rows;
  }
  return { median: quantile(t, 0.5), p95: quantile(t, 0.95), rows };
}

async function explain(sql: string, params: unknown[]): Promise<{ execMs: number; buffers: number; text: string }> {
  const r = await pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) ${sql}`, params);
  const text = r.rows.map((x) => x['QUERY PLAN']).join('\n');
  const exec = /Execution Time: ([\d.]+) ms/.exec(text);
  const top = /Buffers: shared hit=(\d+)(?: read=(\d+))?/.exec(text);
  return { execMs: Number(exec?.[1] ?? NaN), buffers: Number(top?.[1] ?? 0) + Number(top?.[2] ?? 0), text };
}

/** The last row of page p-1: what a keyset client would hold as its cursor. (Setup, not timed.) */
async function cursorBefore(page: number): Promise<Cursor> {
  const r = await pool.query<{ created_at: Date; id: string }>(`SELECT created_at, id FROM lab.chart_timeline WHERE patient_id = $1 ORDER BY ${SORT.order} LIMIT 1 OFFSET $2`, [
    PATIENT,
    (page - 1) * LIMIT - 1,
  ]);
  const row = r.rows[0];
  if (!row) throw new Error(`no row before page ${page}`);
  return { ts: row.created_at, id: row.id };
}

const lines: string[] = [];
const log = (s = '') => {
  lines.push(s);
  console.log(s);
};
const version = (await pool.query<{ v: string }>('SELECT version() AS v')).rows[0]?.v ?? '?';
const count = (await pool.query<{ n: string; ties: string }>(`SELECT count(*) AS n, count(*) - count(DISTINCT created_at) AS ties FROM lab.chart_timeline WHERE patient_id = $1`, [PATIENT])).rows[0];
log(`offset vs keyset · ${PATIENT}: ${count?.n} timeline entries (${count?.ties} same-instant ties) of 1,000,000 · page size ${LIMIT} · ${RUNS} runs after 1 warm-up`);
log(`${version.split(' on ')[0]} (lab container, 127.0.0.1:5433) · node ${process.version} · ${new Date().toISOString()} · warm cache`);
log();
log('  page   offset rows | OFFSET client ms (median / p95)  server exec  buffers | KEYSET client ms (median / p95)  server exec  buffers | same rows?');
const results: Array<{ page: number; offset: number; offsetMs: number; keysetMs: number; offsetExec: number; keysetExec: number; offsetBuf: number; keysetBuf: number }> = [];
let explainAt5000 = '';
for (const page of PAGES) {
  const off = (page - 1) * LIMIT;
  const o = await timed(OFFSET_SQL, [PATIENT, off]);
  const oe = await explain(OFFSET_SQL, [PATIENT, off]);
  let k: { median: number; p95: number; rows: Array<{ id: string }> };
  let ke: { execMs: number; buffers: number; text: string };
  if (page === 1) {
    const first = `SELECT id, created_at, kind, summary FROM lab.chart_timeline WHERE patient_id = $1 ORDER BY ${SORT.order} LIMIT ${LIMIT}`;
    k = await timed(first, [PATIENT]);
    ke = await explain(first, [PATIENT]);
  } else {
    const c = await cursorBefore(page);
    k = await timed(KEYSET_SQL, [PATIENT, c.ts, c.id]);
    ke = await explain(KEYSET_SQL, [PATIENT, c.ts, c.id]);
  }
  const same = o.rows.map((r) => r.id).join() === k.rows.map((r) => r.id).join();
  if (page === 5000) explainAt5000 = `-- OFFSET, page 5000 (OFFSET ${off})\n${oe.text}\n\n-- KEYSET, page 5000\n${ke.text}\n`;
  results.push({ page, offset: off, offsetMs: o.median, keysetMs: k.median, offsetExec: oe.execMs, keysetExec: ke.execMs, offsetBuf: oe.buffers, keysetBuf: ke.buffers });
  log(
    `${String(page).padStart(6)} ${String(off).padStart(13)} | ${o.median.toFixed(2).padStart(13)} / ${o.p95.toFixed(2).padStart(6)}  ${oe.execMs.toFixed(3).padStart(14)}  ${String(oe.buffers).padStart(7)} | ${k.median.toFixed(2).padStart(13)} / ${k.p95.toFixed(2).padStart(6)}  ${ke.execMs.toFixed(3).padStart(14)}  ${String(ke.buffers).padStart(7)} | ${same ? 'yes' : 'NO'}`,
  );
}
const last = results[results.length - 1];
const firstR = results[0];
if (last && firstR) {
  log();
  log(`depth cost, page 1 → page ${last.page}: OFFSET server exec ${firstR.offsetExec.toFixed(3)} → ${last.offsetExec.toFixed(3)} ms (×${(last.offsetExec / firstR.offsetExec).toFixed(0)}), buffers ${firstR.offsetBuf} → ${last.offsetBuf}`);
  log(`                                KEYSET server exec ${firstR.keysetExec.toFixed(3)} → ${last.keysetExec.toFixed(3)} ms, buffers ${firstR.keysetBuf} → ${last.keysetBuf}`);
}

// ── correctness drills, in SQL (book §1: the duplicate and the silently skipped entry) ──
log();
log('correctness under mutation (lab.chart_demo, 10 entries, pages of 5, newest first):');
await pool.query('DROP TABLE IF EXISTS lab.chart_demo');
await pool.query('CREATE TABLE lab.chart_demo (id bigint PRIMARY KEY, created_at timestamptz NOT NULL)');
const reset = async () => {
  await pool.query('TRUNCATE lab.chart_demo');
  await pool.query(`INSERT INTO lab.chart_demo SELECT g, timestamptz '2026-11-29 09:00:00+00' + make_interval(mins => g) FROM generate_series(1, 10) g`);
};
const ids = (r: { rows: Array<{ id: string }> }) => r.rows.map((x) => Number(x.id));
const offPage = async (p: number) => ids(await pool.query(`SELECT id FROM lab.chart_demo ORDER BY created_at DESC, id DESC LIMIT 5 OFFSET ${(p - 1) * 5}`));
const keyPage = async (after?: { ts: Date; id: number }, tieBreak = true) =>
  pool.query<{ id: string; created_at: Date }>(
    after
      ? tieBreak
        ? 'SELECT id, created_at FROM lab.chart_demo WHERE (created_at, id) < ($1, $2) ORDER BY created_at DESC, id DESC LIMIT 5'
        : 'SELECT id, created_at FROM lab.chart_demo WHERE created_at < $1 ORDER BY created_at DESC LIMIT 5'
      : 'SELECT id, created_at FROM lab.chart_demo ORDER BY created_at DESC, id DESC LIMIT 5',
    after ? (tieBreak ? [after.ts, after.id] : [after.ts]) : [],
  );
const lastOf = (r: { rows: Array<{ id: string; created_at: Date }> }) => {
  const row = r.rows[r.rows.length - 1];
  if (!row) throw new Error('empty page');
  return { ts: row.created_at, id: Number(row.id) };
};
const dupes = (xs: number[]) => xs.filter((x, i) => xs.indexOf(x) !== i);

// Page 1, then the mutation, then page on to the END: duplicates and skips are
// counted over the whole walk, against the entries that existed before AND after it.
for (const [label, mutate] of [
  ['INSERT a newer entry between page 1 and page 2', `INSERT INTO lab.chart_demo VALUES (99, timestamptz '2026-11-29 10:00:00+00')`],
  ['DELETE (retract) entry 9 between page 1 and page 2', 'DELETE FROM lab.chart_demo WHERE id = 9'],
] as const) {
  await reset();
  const offPages: number[][] = [await offPage(1)];
  await pool.query(mutate);
  for (let p = 2; ; p++) {
    const page = await offPage(p);
    if (page.length === 0) break;
    offPages.push(page);
  }
  await reset();
  const first = await keyPage();
  const keyPages: number[][] = [ids(first)];
  await pool.query(mutate);
  for (let cur = lastOf(first); ; ) {
    const page = await keyPage(cur);
    if (page.rows.length === 0) break;
    keyPages.push(ids(page));
    cur = lastOf(page);
  }
  const offSeen = offPages.flat();
  const keySeen = keyPages.flat();
  const survivors = Array.from({ length: 10 }, (_, i) => 10 - i).filter((x) => !(mutate.startsWith('DELETE') && x === 9));
  const show = (pages: number[][]) => pages.map((p) => `[${p}]`).join(' ');
  log(`  ${label}`);
  log(`    OFFSET: ${show(offPages)}  duplicates=${JSON.stringify(dupes(offSeen))} skipped=${JSON.stringify(survivors.filter((x) => !offSeen.includes(x)))}`);
  log(`    KEYSET: ${show(keyPages)}  duplicates=${JSON.stringify(dupes(keySeen))} skipped=${JSON.stringify(survivors.filter((x) => !keySeen.includes(x)))}`);
}

// ties straddling the page boundary: rows 4,5,6 share one instant (positions 5-7)
await pool.query('TRUNCATE lab.chart_demo');
await pool.query(`INSERT INTO lab.chart_demo SELECT g, timestamptz '2026-11-29 09:00:00+00' + make_interval(mins => CASE WHEN g IN (4, 5, 6) THEN 5 ELSE g END) FROM generate_series(1, 10) g`);
const t1 = await keyPage();
const tBad = await keyPage(lastOf(t1), false);
const tGood = await keyPage(lastOf(t1), true);
const all = Array.from({ length: 10 }, (_, i) => 10 - i);
log('  TIES: entries 4, 5, 6 share one created_at and straddle the page boundary');
log(`    keyset on created_at ALONE: [${ids(t1)}] then [${ids(tBad)}]  skipped=${JSON.stringify(all.filter((x) => ![...ids(t1), ...ids(tBad)].includes(x)))}`);
log(`    keyset on (created_at, id): [${ids(t1)}] then [${ids(tGood)}]  skipped=${JSON.stringify(all.filter((x) => ![...ids(t1), ...ids(tGood)].includes(x)))}`);
await pool.query('DROP TABLE lab.chart_demo');

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'pagination-bench.txt'), `${lines.join('\n')}\n`);
fs.writeFileSync(path.join(OUT, 'pagination-explain-page5000.txt'), explainAt5000);
fs.writeFileSync(path.join(OUT, 'pagination-bench.json'), `${JSON.stringify(results, null, 2)}\n`);
fs.writeFileSync(path.join(OUT, 'pagination-bench.svg'), svg(results));
await pool.end();

/** The chart the book asks for: latency vs page depth, two curves. Plain SVG, no dependency. */
function svg(rs: typeof results): string {
  const W = 720;
  const H = 400;
  const m = { l: 64, r: 24, t: 48, b: 56 };
  const maxX = Math.max(...rs.map((r) => r.page));
  const peak = Math.max(...rs.map((r) => r.offsetExec));
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => peak / s <= 5) ?? 1000; // a "nice" tick step
  const maxY = Math.ceil((peak * 1.05) / step) * step;
  const x = (v: number) => m.l + (v / maxX) * (W - m.l - m.r);
  const y = (v: number) => H - m.b - (v / maxY) * (H - m.t - m.b);
  const line = (key: 'offsetExec' | 'keysetExec') => rs.map((r, i) => `${i ? 'L' : 'M'}${x(r.page).toFixed(1)},${y(r[key]).toFixed(1)}`).join(' ');
  const dots = (key: 'offsetExec' | 'keysetExec', color: string) => rs.map((r) => `<circle cx="${x(r.page).toFixed(1)}" cy="${y(r[key]).toFixed(1)}" r="3" fill="${color}"/>`).join('');
  const yTicks = Array.from({ length: Math.round(maxY / step) + 1 }, (_, i) => i * step);
  const xTicks = [0, 2500, 5000, 7500, 10000, 12500, 15000].filter((v) => v <= maxX);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui, sans-serif" font-size="12">
<rect width="${W}" height="${H}" fill="#fff"/>
<text x="${m.l}" y="22" font-size="15" font-weight="600" fill="#111">Page latency vs depth: OFFSET climbs, KEYSET stays flat</text>
<text x="${m.l}" y="38" fill="#555">Postgres server execution time (EXPLAIN ANALYZE), 300,000-entry chart timeline, 20 rows per page</text>
${yTicks.map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#e5e5e5"/><text x="${m.l - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" fill="#555">${v.toFixed(0)} ms</text>`).join('\n')}
${xTicks.map((v) => `<text x="${x(v).toFixed(1)}" y="${H - m.b + 18}" text-anchor="middle" fill="#555">${v.toLocaleString('en-US')}</text>`).join('\n')}
<text x="${(m.l + W - m.r) / 2}" y="${H - 14}" text-anchor="middle" fill="#333">page number (OFFSET = (page − 1) × 20)</text>
<path d="${line('offsetExec')}" fill="none" stroke="#c2410c" stroke-width="2"/>${dots('offsetExec', '#c2410c')}
<path d="${line('keysetExec')}" fill="none" stroke="#1d4ed8" stroke-width="2"/>${dots('keysetExec', '#1d4ed8')}
<text x="${(x(maxX) - 6).toFixed(1)}" y="${(y(rs[rs.length - 1]?.offsetExec ?? 0) - 10).toFixed(1)}" text-anchor="end" fill="#c2410c" font-weight="600">OFFSET</text>
<text x="${(x(maxX) - 6).toFixed(1)}" y="${(y(rs[rs.length - 1]?.keysetExec ?? 0) - 10).toFixed(1)}" text-anchor="end" fill="#1d4ed8" font-weight="600">KEYSET</text>
</svg>
`;
}
