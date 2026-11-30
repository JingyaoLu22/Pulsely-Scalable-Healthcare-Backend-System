/**
 * Ch 18 Ex 2: watch selectivity decide. ~5M synthetic vitals in Pulsely's `observations`,
 * then `EXPLAIN (ANALYZE, BUFFERS)` with no index, with `(loinc_code)`, and for
 * equality + range with `(loinc_code)` vs `(loinc_code, observed_at)`, reading the
 * `shared hit` / `read` counters each time.
 *
 *   npx tsx labs/ch18/selectivity.ts            (needs the lab Postgres; ~3 min)
 *   CH18_OBSERVATIONS=500000 npx tsx …          (smaller)
 *
 * Also measured: the buffer pool's protection against one big scan (and what defeats it,
 * §1's billing-report story), and the write tax of extra indexes (§1's eleven indexes).
 * LOINC codes and names are from LOINC (https://loinc.org), used under its license; all
 * values are synthetic.
 */
import type pg from 'pg';
import { z } from 'zod';
import { withLabSchema, CH18_SCHEMA } from '../ch15/fixtures.js';
import { explain, type Explained } from './explain.js';
import { bulkSession } from './prediction-drill.js';

export const CODES: ReadonlyArray<{ code: string; name: string; unit: string; share: number; base: number; spread: number }> = [
  { code: '8867-4', name: 'Heart rate', unit: '/min', share: 0.4, base: 55, spread: 50 },
  { code: '59408-5', name: 'Oxygen saturation in Arterial blood by Pulse oximetry', unit: '%', share: 0.3, base: 90, spread: 10 },
  { code: '8480-6', name: 'Systolic blood pressure', unit: 'mm[Hg]', share: 0.12, base: 100, spread: 60 },
  { code: '8462-4', name: 'Diastolic blood pressure', unit: 'mm[Hg]', share: 0.12, base: 60, spread: 35 },
  { code: '8310-5', name: 'Body temperature', unit: 'Cel', share: 0.059, base: 36, spread: 3 },
  { code: '4548-4', name: 'Hemoglobin A1c/Hemoglobin.total in Blood', unit: '%', share: 0.001, base: 5, spread: 6 },
];
export const COMMON = '8867-4';
export const RARE = '4548-4';
const YEAR_SECONDS = 365 * 86400;

/** CASE expressions that map one uniform draw `r` to a code / unit / value by the shares above. */
function caseBy(field: 'code' | 'unit' | 'value'): string {
  const then = (c: (typeof CODES)[number]) => (field === 'code' ? `'${c.code}'` : field === 'unit' ? `'${c.unit}'` : `round((${c.base} + r2 * ${c.spread})::numeric, 1)`);
  let acc = 0;
  const arms = CODES.slice(0, -1).map((c) => `WHEN r < ${(acc += c.share).toFixed(4)} THEN ${then(c)}`);
  const last = CODES.at(-1);
  return `CASE ${arms.join(' ')} ELSE ${last ? then(last) : 'NULL'} END`;
}

/**
 * Bulk load the way Postgres' "Populating a Database" advice says: drop the secondary index and
 * the FKs, load in one statement, then rebuild and re-validate (one pass each instead of one
 * per row). The denormalized observation_count is recomputed by one set-based UPDATE while its
 * trigger is off, and checked.
 */
export async function loadObservations(db: pg.Pool, n: number, encounters = 100_000): Promise<{ loadMs: number; rebuildMs: number; drift: number }> {
  return bulkSession(db, async (c) => {
    await c.query('SELECT setseed(0.18)');
    await c.query('INSERT INTO loinc_codes (code, description) SELECT * FROM unnest($1::text[], $2::text[])', [CODES.map((x) => x.code), CODES.map((x) => x.name)]);
    await c.query("INSERT INTO providers (handle, npi, full_name) VALUES ('c-synth-rpm', '1000000099', 'Dr. Synthetic Remote Monitoring')");
    await c.query("INSERT INTO patients (mrn, full_name, date_of_birth) SELECT 'MRN-' || lpad(g::text, 6, '0'), 'Synthetic Patient ' || g, DATE '1950-01-01' + g FROM generate_series(1, $1) g", [Math.ceil(encounters / 5)]);
    await c.query(
      `INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for)
       SELECT (SELECT min(id) FROM patients) + (g % $2), (SELECT id FROM providers), 'Remote monitoring period', 15, TIMESTAMPTZ '2026-01-01 00:00Z' + make_interval(secs => g::float8 / $1 * ${YEAR_SECONDS})
         FROM generate_series(1, $1) g`,
      [encounters, Math.ceil(encounters / 5)],
    );
    const e0 = Number((await c.query<{ id: string }>('SELECT min(id) AS id FROM encounters')).rows[0]?.id);
    await c.query('ALTER TABLE observations DISABLE TRIGGER observations_count_trg');
    await c.query('ALTER TABLE observations DROP CONSTRAINT observations_encounter_id_fkey, DROP CONSTRAINT observations_loinc_code_fkey');
    await c.query('DROP INDEX observations_encounter_id_idx');
    const t0 = performance.now();
    // in observed_at order: a vitals stream arrives in time, so the heap is correlated with time
    await c.query(
      `INSERT INTO observations (encounter_id, loinc_code, value_num, unit, observed_at)
       SELECT $2::bigint + floor(random() * $3)::bigint, ${caseBy('code')}, ${caseBy('value')}, ${caseBy('unit')},
              TIMESTAMPTZ '2026-01-01 00:00Z' + make_interval(secs => g::float8 / $1 * ${YEAR_SECONDS})
         FROM (SELECT g, random() AS r, random() AS r2 FROM generate_series(1, $1) g) s ORDER BY g`,
      [n, e0, encounters],
    );
    const loadMs = performance.now() - t0;
    const t1 = performance.now();
    await c.query('CREATE INDEX observations_encounter_id_idx ON observations (encounter_id)');
    await c.query(
      `ALTER TABLE observations
         ADD CONSTRAINT observations_encounter_id_fkey FOREIGN KEY (encounter_id) REFERENCES encounters (id) ON DELETE RESTRICT,
         ADD CONSTRAINT observations_loinc_code_fkey FOREIGN KEY (loinc_code) REFERENCES loinc_codes (code) ON DELETE RESTRICT`,
    );
    await c.query('UPDATE encounters e SET observation_count = x.n FROM (SELECT encounter_id, count(*)::int AS n FROM observations GROUP BY 1) x WHERE e.id = x.encounter_id');
    await c.query('ALTER TABLE observations ENABLE TRIGGER observations_count_trg');
    await c.query('VACUUM ANALYZE observations');
    await c.query('VACUUM ANALYZE encounters');
    const rebuildMs = performance.now() - t1;
    const drift = Number(
      (await c.query<{ n: string }>('SELECT count(*) AS n FROM encounters e LEFT JOIN (SELECT encounter_id, count(*) AS n FROM observations GROUP BY 1) x ON x.encounter_id = e.id WHERE e.observation_count <> coalesce(x.n, 0)')).rows[0]?.n,
    );
    return { loadMs, rebuildMs, drift };
  });
}

export interface Row {
  step: string;
  query: string;
  run: string;
  x: Explained;
}

const ddl = (db: pg.Pool, ...sql: string[]) =>
  bulkSession(db, async (c) => {
    for (const s of sql) await c.query(s);
  });

async function forced(db: pg.Pool, settings: string[], sql: string, params: unknown[]): Promise<Explained> {
  return bulkSession(db, async (c) => {
    await c.query('BEGIN');
    try {
      for (const s of settings) await c.query(`SET LOCAL ${s} = off`);
      return await explain(c, sql, params);
    } finally {
      await c.query('ROLLBACK');
    }
  });
}

export const Q = {
  byCode: 'SELECT * FROM observations WHERE loinc_code = $1',
  codeRecent: 'SELECT * FROM observations WHERE loinc_code = $1 AND observed_at >= $2',
  recentOnly: 'SELECT * FROM observations WHERE observed_at >= $1',
  castDay: 'SELECT * FROM observations WHERE loinc_code = $1 AND observed_at::date = $2::date',
  rangeDay: 'SELECT * FROM observations WHERE loinc_code = $1 AND observed_at >= $2::date AND observed_at < $2::date + 1',
} as const;
export const LAST_WEEK = '2026-12-25T00:00:00Z';
export const LAST_DAY = '2026-12-31';

/** The chapter's sequence. Every query is EXPLAINed (it runs; nothing is returned to us). */
export async function selectivity(db: pg.Pool, dropped: Array<{ name: string; pages: string; mb: string }> = []): Promise<Row[]> {
  const rows: Row[] = [];
  const run = async (step: string, query: string, label: string, sql: string, params: unknown[]) => {
    for (const r of ['1st', '2nd']) rows.push({ step, query, run: `${label}${label ? ' ' : ''}${r}`, x: await explain(db, sql, params) });
  };
  await run('A. no index', `code = ${COMMON} (40%)`, '', Q.byCode, [COMMON]);
  await run('A. no index', `code = ${RARE} (0.1%)`, '', Q.byCode, [RARE]);

  await ddl(db, 'CREATE INDEX observations_code_idx ON observations (loinc_code)', 'ANALYZE observations');
  await run('B. + (loinc_code)', `code = ${RARE} (0.1%)`, '', Q.byCode, [RARE]);
  await run('B. + (loinc_code)', `code = ${COMMON} (40%)`, '', Q.byCode, [COMMON]);
  rows.push({ step: 'B. + (loinc_code)', query: `code = ${COMMON} (40%)`, run: 'forced, bitmap off', x: await forced(db, ['enable_bitmapscan'], Q.byCode, [COMMON]) });
  rows.push({ step: 'B. + (loinc_code)', query: `code = ${COMMON} (40%)`, run: 'forced, bitmap+seq off', x: await forced(db, ['enable_bitmapscan', 'enable_seqscan'], Q.byCode, [COMMON]) });

  await run('C. equality + range, (loinc_code) only', `code = ${COMMON} AND observed_at ≥ last 7 days`, '', Q.codeRecent, [COMMON, LAST_WEEK]);
  rows.push({ step: 'C. equality + range, (loinc_code) only', query: `code = ${COMMON} AND observed_at ≥ last 7 days`, run: 'forced, seqscan off', x: await forced(db, ['enable_seqscan'], Q.codeRecent, [COMMON, LAST_WEEK]) });
  await ddl(db, 'CREATE INDEX observations_code_time_idx ON observations (loinc_code, observed_at)', 'ANALYZE observations');
  await run('D. + (loinc_code, observed_at)', `code = ${COMMON} AND observed_at ≥ last 7 days`, '', Q.codeRecent, [COMMON, LAST_WEEK]);
  await run('D. + (loinc_code, observed_at)', 'observed_at ≥ last 7 days ONLY (not the leading column)', '', Q.recentOnly, [LAST_WEEK]);
  await run('D. + (loinc_code, observed_at)', `code = ${COMMON} AND observed_at::date = ${LAST_DAY} (non-sargable)`, '', Q.castDay, [COMMON, LAST_DAY]);
  await run('D. + (loinc_code, observed_at)', `code = ${COMMON} AND observed_at in [${LAST_DAY}, +1 day) (sargable)`, '', Q.rangeDay, [COMMON, LAST_DAY]);
  // hygiene: (loinc_code) is now a prefix of the composite; drop it and the rare lookup still seeks
  dropped.push(...(await sizes(db)).filter((x) => x.name === 'observations_code_idx'));
  await ddl(db, 'DROP INDEX observations_code_idx', 'ANALYZE observations');
  await run('E. (loinc_code) dropped, composite only', `code = ${RARE} (0.1%)`, '', Q.byCode, [RARE]);
  return rows;
}

/**
 * §1's billing report: does one big read evict the charting working set? The working set is the
 * HbA1c lookup's pages. Measured after (a) a full-table aggregate (a sequential scan) and
 * (b) a report that walks half a year of heart rate through the index.
 */
export async function blastRadius(db: pg.Pool) {
  const ws = () => explain(db, Q.byCode, [RARE]);
  await ws();
  const before = await ws();
  const seqReport = await explain(db, 'SELECT loinc_code, count(*), avg(value_num) FROM observations GROUP BY 1', []);
  const afterSeq = await ws();
  const indexReport = await forced(db, ['enable_seqscan', 'enable_bitmapscan'], 'SELECT avg(value_num) FROM observations WHERE loinc_code = $1 AND observed_at >= $2', [COMMON, '2026-07-01T00:00:00Z']);
  const afterIndex = await ws();
  return { before, seqReport, afterSeq, indexReport, afterIndex };
}

const WalPlan = z.object({ 'QUERY PLAN': z.array(z.object({ Plan: z.looseObject({ 'WAL Bytes': z.number() }) })).length(1) });

/**
 * §1's eleven indexes: the same 500k-row insert into a scratch copy of the table with 0, 1, 3 and
 * 6 secondary indexes. Time is the median of `repeats` runs (one early run measured 3.5 s for a
 * configuration whose repeats take 1.2–1.3 s); WAL and sizes are deterministic.
 */
export async function writeTax(db: pg.Pool, rows = 500_000, repeats = 3) {
  const extra = [
    'CREATE INDEX ON obs_tax (encounter_id)',
    'CREATE INDEX ON obs_tax (loinc_code, observed_at)',
    'CREATE INDEX ON obs_tax (observed_at)',
    'CREATE INDEX ON obs_tax (value_num)',
    'CREATE INDEX ON obs_tax (unit, value_num)',
    'CREATE INDEX ON obs_tax (encounter_id, loinc_code, observed_at)',
  ];
  const out: Array<{ secondary: number; ms: number; msRange: [number, number]; rowsPerSec: number; walMb: number; indexMb: number; tableMb: number }> = [];
  for (const k of [0, 1, 3, 6]) {
    const runs: Array<{ ms: number; walMb: number; indexMb: number; tableMb: number }> = [];
    for (let i = 0; i < repeats; i++) runs.push(await bulkSession(db, async (c) => {
      await c.query('DROP TABLE IF EXISTS obs_tax');
      await c.query('CREATE TABLE obs_tax (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, encounter_id BIGINT NOT NULL, loinc_code TEXT NOT NULL, value_num NUMERIC(12,4) NOT NULL, unit TEXT NOT NULL, observed_at TIMESTAMPTZ NOT NULL)');
      for (const s of extra.slice(0, k)) await c.query(s);
      await c.query('CHECKPOINT');
      // WAL is measured for THIS statement (EXPLAIN's WAL counters), not as a cluster-wide LSN
      // difference that any concurrent writer (a parallel test file) would inflate.
      // TIMING OFF keeps per-row instrumentation out of the wall-clock measurement.
      const t0 = performance.now();
      const plan = await c.query(
        `EXPLAIN (ANALYZE, WAL, TIMING OFF, FORMAT JSON)
         INSERT INTO obs_tax (encounter_id, loinc_code, value_num, unit, observed_at)
         SELECT 1 + floor(random() * 100000)::bigint, ${caseBy('code')}, ${caseBy('value')}, ${caseBy('unit')}, TIMESTAMPTZ '2026-01-01 00:00Z' + make_interval(secs => g::float8 / $1 * ${YEAR_SECONDS})
           FROM (SELECT g, random() AS r, random() AS r2 FROM generate_series(1, $1) g) s`,
        [rows],
      );
      const ms = performance.now() - t0;
      const walBytes = WalPlan.parse(plan.rows[0])['QUERY PLAN'][0]?.Plan['WAL Bytes'] ?? 0;
      const m = (await c.query<{ idx: string; tbl: string }>("SELECT pg_indexes_size('obs_tax') AS idx, pg_relation_size('obs_tax') AS tbl")).rows[0];
      return { ms: Math.round(ms), walMb: Math.round(walBytes / 1048576), indexMb: Math.round(Number(m?.idx) / 1048576), tableMb: Math.round(Number(m?.tbl) / 1048576) };
    }));
    const sorted = runs.map((r) => r.ms).sort((a, b) => a - b);
    const ms = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const last = runs.at(-1);
    out.push({ secondary: k, ms, msRange: [sorted[0] ?? 0, sorted.at(-1) ?? 0], rowsPerSec: Math.round(rows / (ms / 1000)), walMb: last?.walMb ?? 0, indexMb: last?.indexMb ?? 0, tableMb: last?.tableMb ?? 0 });
  }
  await db.query('DROP TABLE IF EXISTS obs_tax');
  return out;
}

export async function sizes(db: pg.Pool) {
  return (
    await db.query<{ name: string; kind: string; pages: string; mb: string }>(
      `SELECT c.relname AS name, c.relkind::text AS kind, pg_relation_size(c.oid) / 8192 AS pages, round(pg_relation_size(c.oid) / 1048576.0, 1) AS mb
         FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND (c.relname = 'observations' OR c.relname LIKE 'observations\\_%idx' OR c.relname = 'observations_pkey') ORDER BY c.relkind DESC, 1`,
    )
  ).rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const n = Number(process.env.CH18_OBSERVATIONS ?? 5_000_000);
  await withLabSchema(
    'ch18_selectivity',
    async (db) => {
      const load = await loadObservations(db, n);
      const sb = (await db.query<{ s: string; pages: string }>("SELECT current_setting('shared_buffers') AS s, (SELECT setting FROM pg_settings WHERE name = 'shared_buffers') AS pages")).rows[0];
      console.log(`Ch 18 Ex 2: watch selectivity decide (${n.toLocaleString('en-US')} synthetic observations; shared_buffers = ${sb?.s} = ${sb?.pages} pages)\n`);
      console.log(`  bulk load: ${Math.round(load.loadMs / 1000)} s for the rows; ${Math.round(load.rebuildMs / 1000)} s to rebuild the index, re-validate both FKs, recompute observation_count; count drift after: ${load.drift}`);
      const mix = (await db.query<{ code: string; n: string; pct: string }>('SELECT loinc_code AS code, count(*) AS n, round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS pct FROM observations GROUP BY 1 ORDER BY 2 DESC')).rows;
      console.log(`  codes: ${mix.map((m) => `${m.code} ${m.pct}% (${Number(m.n).toLocaleString('en-US')})`).join(', ')}`);
      for (const s of await sizes(db)) console.log(`  ${s.kind === 'r' ? 'table' : 'index'} ${s.name.padEnd(28)} ${String(s.pages).padStart(7)} pages  ${s.mb} MB`);
      const dropped: Array<{ name: string; pages: string; mb: string }> = [];
      const rows = await selectivity(db, dropped);
      let last = '';
      for (const r of rows) {
        if (r.step !== last) console.log(`\n  ${r.step}`);
        last = r.step;
        console.log(`    ${r.query.padEnd(70)} ${r.run.padEnd(20)} pages ${String(r.x.pages).padStart(7)} (hit ${String(r.x.hit).padStart(6)}, read ${String(r.x.read).padStart(6)})  rows ${String(r.x.rows).padStart(8)}  ${String(r.x.ms).padStart(8)} ms`);
        if (r.run.endsWith('2nd') || r.run.startsWith('forced')) for (const l of r.x.text) console.log(`        ${l}`);
      }
      console.log('\n  index sizes after the sequence:');
      for (const s of dropped) console.log(`    ${s.name.padEnd(28)} ${String(s.pages).padStart(7)} pages  ${s.mb} MB  (dropped in E: a prefix of the composite)`);
      for (const s of await sizes(db)) console.log(`    ${s.name.padEnd(28)} ${String(s.pages).padStart(7)} pages  ${s.mb} MB`);
      const b = await blastRadius(db);
      const fmt = (x: Explained) => `pages ${x.pages} (hit ${x.hit}, read ${x.read}) ${x.ms} ms`;
      console.log(`\n  F. the billing report vs the charting working set (the HbA1c lookup)`);
      console.log(`    working set, warm:                                   ${fmt(b.before)}`);
      console.log(`    report 1: full-table GROUP BY (Seq Scan):            ${fmt(b.seqReport)}`);
      console.log(`    working set after report 1:                          ${fmt(b.afterSeq)}`);
      console.log(`    report 2: 6 months of heart rate via the index:      ${fmt(b.indexReport)}`);
      console.log(`    working set after report 2:                          ${fmt(b.afterIndex)}`);
      const tax = await writeTax(db);
      console.log(`\n  G. write tax: the same 500,000-row INSERT, by number of secondary indexes (+ the PK); median of 3 runs [min–max]; WAL from EXPLAIN (WAL) for the statement`);
      for (const t of tax) console.log(`    ${String(t.secondary).padStart(2)} secondary   ${String(t.ms).padStart(6)} ms [${t.msRange.join('–')}]   ${String(t.rowsPerSec).padStart(7)} rows/s   WAL ${String(t.walMb).padStart(4)} MB   indexes ${String(t.indexMb).padStart(4)} MB   table ${t.tableMb} MB`);
    },
    { max: 4 , upTo: CH18_SCHEMA },
  );
}
