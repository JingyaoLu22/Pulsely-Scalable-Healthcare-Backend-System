/**
 * Ch 18 Ex 1: the Pulsely prediction drill. The predictions were written FIRST
 * (db/schema/pulsely/INDEX_PREDICTIONS.md); this lab loads a synthetic data set into a
 * throwaway schema and reads each hot path's plan BEFORE and AFTER the predicted index.
 *
 *   npx tsx labs/ch18/prediction-drill.ts        (needs the lab Postgres; ~2 min)
 *
 * Each query is run twice and the second (warm) run is recorded, so every row of the
 * table compares like with like; `pages` = shared hit + read = the page touches.
 * All indexes created here live in the lab schema only. Turning the survivors into
 * migrations is Ch 19's job ("Index choices from EXPLAIN").
 */
import type pg from 'pg';
import { ICD10, withLabSchema, CH18_SCHEMA } from '../ch15/fixtures.js';
import type { Queryable } from '../../src/db/pool.js';
import { explain, type Explained } from './explain.js';

export interface DrillSize {
  providers: number;
  patients: number;
  encounters: number;
  claims: number;
  heavyClaims: number;
}
export const FULL: DrillSize = { providers: 400, patients: 200_000, encounters: 1_000_000, claims: 500_000, heavyClaims: 400 };

/** A dedicated session for bulk work: no 30 s statement guard, a fixed random seed. */
export async function bulkSession<T>(db: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("SET statement_timeout = '15min'");
    return await fn(c);
  } finally {
    await c.query('RESET statement_timeout').catch(() => undefined);
    c.release();
  }
}

/** Load the drill's synthetic data (shapes documented in INDEX_PREDICTIONS.md). Returns the query parameters. */
export async function loadDrill(db: pg.Pool, n: DrillSize = FULL) {
  return bulkSession(db, async (c) => {
    await c.query('SELECT setseed(0.18)');
    await c.query('INSERT INTO icd10_codes (code, description) SELECT * FROM unnest($1::text[], $2::text[])', [ICD10.map((x) => x[0]), ICD10.map((x) => x[1])]);
    await c.query("INSERT INTO providers (handle, npi, full_name) SELECT 'c-synth-' || lpad(g::text, 4, '0'), (1000000000 + g)::text, 'Dr. Synthetic ' || g FROM generate_series(1, $1) g", [n.providers]);
    await c.query(
      `INSERT INTO patients (mrn, full_name, date_of_birth, status)
       SELECT 'MRN-' || lpad(g::text, 6, '0'), 'Synthetic Patient ' || g, DATE '1940-01-01' + (r2 * 25000)::int,
              CASE WHEN r < 0.95 THEN 'active' WHEN r < 0.98 THEN 'inactive' ELSE 'deceased' END
         FROM (SELECT g, random() AS r, random() AS r2 FROM generate_series(1, $1) g) s`,
      [n.patients],
    );
    const base = (await c.query<{ p: string; v: string }>('SELECT (SELECT min(id) FROM patients) AS p, (SELECT min(id) FROM providers) AS v')).rows[0];
    const p0 = Number(base?.p);
    const v0 = Number(base?.v);
    // in scheduled_for order (encounters arrive in time), so one provider's rows are spread over the heap
    await c.query(
      `INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for, status, signed_at, signed_by)
       SELECT pt, pv, 'Synthetic follow-up visit', 15, t,
              CASE WHEN s < 0.75 THEN 'signed' ELSE 'scheduled' END,
              CASE WHEN s < 0.75 THEN t + make_interval(mins => 30 + (s * 1000)::int) END,
              CASE WHEN s < 0.75 THEN pv END
         FROM (SELECT g, TIMESTAMPTZ '2024-01-01 00:00Z' + make_interval(secs => g::float8 / $1 * 94608000) AS t,
                      $2::bigint + floor(random() * $3)::bigint AS pt, $4::bigint + floor(random() * $5)::bigint AS pv, random() AS s
                 FROM generate_series(1, $1) g) x
        ORDER BY g`,
      [n.encounters, p0, n.patients, v0, n.providers],
    );
    // 1–3 codes per encounter. The primary: I10 45%, … N18.30 2%; secondaries rotate over the 7
    // common codes (never N18.30), so I10 ≈ 30% of all rows and N18.30 ≈ 1%.
    await c.query(
      `WITH e AS (SELECT id, random() AS r1, floor(random() * 7)::int AS b, 1 + floor(random() * 3)::int AS k FROM encounters),
            common(i, code) AS (VALUES (0, 'I10'), (1, 'E11.9'), (2, 'E78.5'), (3, 'Z00.00'), (4, 'J45.909'), (5, 'R51.9'), (6, 'Z79.4')),
            prim AS (SELECT id, b, k, CASE WHEN r1 < 0.02 THEN 'N18.30' WHEN r1 < 0.47 THEN 'I10' WHEN r1 < 0.62 THEN 'E11.9' WHEN r1 < 0.74 THEN 'E78.5'
                                          WHEN r1 < 0.84 THEN 'Z00.00' WHEN r1 < 0.91 THEN 'J45.909' WHEN r1 < 0.96 THEN 'R51.9' ELSE 'Z79.4' END AS code FROM e)
       INSERT INTO encounter_diagnoses (encounter_id, icd10_code, is_primary)
       SELECT id, code, is_primary FROM (
         SELECT id, code, true AS is_primary, 0 AS j FROM prim
         UNION ALL
         SELECT p.id, c.code, false, j FROM prim p CROSS JOIN generate_series(1, 2) j JOIN common c ON c.i = (p.b + j) % 7 WHERE j < p.k
       ) x ORDER BY id, j
       ON CONFLICT DO NOTHING`,
    );
    const heavy = p0; // one dialysis-like patient with many claims, interleaved over time
    await c.query(
      `INSERT INTO claims (patient_id, status, submitted_at)
       SELECT CASE WHEN g % $3 = 0 THEN $4::bigint ELSE $2::bigint + floor(random() * $5)::bigint END,
              CASE WHEN s < 0.15 THEN 'draft' WHEN s < 0.40 THEN 'submitted' WHEN s < 0.60 THEN 'accepted' WHEN s < 0.90 THEN 'paid' ELSE 'denied' END,
              CASE WHEN s < 0.15 THEN NULL ELSE TIMESTAMPTZ '2024-01-01 00:00Z' + make_interval(secs => g::float8 / $1 * 94608000) END
         FROM (SELECT g, random() AS s FROM generate_series(1, $1) g) x ORDER BY g`,
      [n.claims, p0, Math.floor(n.claims / n.heavyClaims), heavy, n.patients],
    );
    for (const t of ['patients', 'providers', 'encounters', 'encounter_diagnoses', 'claims']) await c.query(`VACUUM ANALYZE ${t}`);
    const pick = async (sql: string) => String(Object.values((await c.query(sql)).rows[0] ?? {})[0] ?? '');
    return {
      mrn: await pick("SELECT mrn FROM patients WHERE id = (SELECT min(id) + 4242 FROM patients)"),
      provider: await pick(`SELECT min(id) + ${Math.floor(n.providers / 2)} FROM providers`), // the middle provider
      heavyPatient: String(heavy),
      typicalPatient: await pick('SELECT patient_id FROM claims GROUP BY patient_id HAVING count(*) = 3 ORDER BY patient_id LIMIT 1'),
    };
  });
}

/** Warm the pages, then record the second run. */
async function warm(db: Queryable, sql: string, params: unknown[] = []): Promise<Explained> {
  await explain(db, sql, params);
  return explain(db, sql, params);
}

/** Run with planner switches set for one transaction only (forcing a plan the planner rejected). */
async function forced(db: pg.Pool, settings: string[], sql: string, params: unknown[] = []): Promise<Explained> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    for (const s of settings) await c.query(`SET LOCAL ${s} = off`);
    return await warm(c, sql, params);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** Indexes whose key columns are a leading prefix of another btree index on the same table (hygiene, §5). */
export async function redundantIndexes(db: Queryable): Promise<Array<{ redundant: string; coveredBy: string }>> {
  const r = await db.query<{ redundant: string; covered_by: string }>(
    `WITH ix AS (
       SELECT i.indexrelid, i.indrelid, i.indisunique, i.indnkeyatts, (string_to_array(i.indkey::text, ' '))[1:i.indnkeyatts] AS keys, c.relname
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
        WHERE c.relnamespace = current_schema()::regnamespace AND am.amname = 'btree' AND i.indpred IS NULL AND i.indexprs IS NULL)
     SELECT a.relname AS redundant, b.relname AS covered_by
       FROM ix a JOIN ix b ON a.indrelid = b.indrelid AND a.indexrelid <> b.indexrelid
      WHERE NOT a.indisunique AND a.indnkeyatts <= b.indnkeyatts AND a.keys = b.keys[1:a.indnkeyatts]
      ORDER BY 1, 2`,
  );
  return r.rows.map((x) => ({ redundant: x.redundant, coveredBy: x.covered_by }));
}

export interface Step {
  path: string;
  variant: string;
  x: Explained;
}

export async function runDrill(db: pg.Pool, p: Awaited<ReturnType<typeof loadDrill>>): Promise<{ steps: Step[]; hygiene: Record<string, Array<{ redundant: string; coveredBy: string }>>; patientsIndexes: string[]; nullsFirst: { withoutPredicate: number; withPredicate: number } }> {
  const steps: Step[] = [];
  const rec = (path: string, variant: string, x: Explained) => void steps.push({ path, variant, x });
  const ddl = async (sql: string, analyze: string) => {
    await bulkSession(db, async (c) => {
      await c.query(sql);
      await c.query(`ANALYZE ${analyze}`);
    });
  };
  const hygiene: Record<string, Array<{ redundant: string; coveredBy: string }>> = { 'migrated schema (0001–0008)': await redundantIndexes(db) };

  // P1: identity lookup. Confirm the UNIQUE constraint's index serves it; don't duplicate it.
  const patientsIndexes = (await db.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'patients' ORDER BY indexname")).rows.map((r) => r.indexdef);
  rec('P1 patient by MRN', "mrn = $1 (UNIQUE's index)", await warm(db, 'SELECT id, full_name FROM patients WHERE mrn = $1', [p.mrn]));
  rec('P1 patient by MRN', 'lower(mrn) = lower($1) (non-sargable)', await warm(db, 'SELECT id, full_name FROM patients WHERE lower(mrn) = lower($1)', [p.mrn]));

  // P2: chart notes by provider, newest first
  const notes = 'SELECT id, signed_at, reason FROM encounters WHERE provider_id = $1 AND signed_at IS NOT NULL ORDER BY signed_at DESC LIMIT 20';
  rec('P2 notes by provider', 'existing (provider_id, scheduled_for)', await warm(db, notes, [p.provider]));
  await ddl('CREATE INDEX encounters_provider_signed_idx ON encounters (provider_id, signed_at DESC)', 'encounters');
  rec('P2 notes by provider', '+ (provider_id, signed_at DESC)', await warm(db, notes, [p.provider]));
  const unsignedFirst = 'SELECT count(*) FILTER (WHERE signed_at IS NULL)::int AS n FROM (SELECT signed_at FROM encounters WHERE provider_id = $1 ORDER BY signed_at DESC LIMIT 20) t';
  const nullsFirst = {
    withoutPredicate: Number((await db.query<{ n: number }>(unsignedFirst, [p.provider])).rows[0]?.n),
    withPredicate: Number((await db.query<{ n: number }>(`SELECT count(*) FILTER (WHERE signed_at IS NULL)::int AS n FROM (${notes}) t`, [p.provider])).rows[0]?.n),
  };

  // P3: diagnosis + date window (the code and the date live in two tables)
  const window = ['2025-06-01T00:00:00Z', '2025-07-01T00:00:00Z'];
  const byDx = 'SELECT e.id FROM encounter_diagnoses d JOIN encounters e ON e.id = d.encounter_id WHERE d.icd10_code = $1 AND e.scheduled_for >= $2 AND e.scheduled_for < $3';
  for (const code of ['N18.30', 'I10']) rec(`P3 dx ${code} + month`, 'existing junction (icd10_code)', await warm(db, byDx, [code, ...window]));
  await ddl('CREATE INDEX encounters_scheduled_for_idx ON encounters (scheduled_for)', 'encounters');
  for (const code of ['N18.30', 'I10']) rec(`P3 dx ${code} + month`, '+ encounters (scheduled_for)', await warm(db, byDx, [code, ...window]));
  await bulkSession(db, async (c) => {
    await c.query('ALTER TABLE encounter_diagnoses ADD COLUMN encounter_at TIMESTAMPTZ');
    await c.query('UPDATE encounter_diagnoses d SET encounter_at = e.scheduled_for FROM encounters e WHERE e.id = d.encounter_id');
    await c.query('CREATE INDEX encounter_diagnoses_code_at_idx ON encounter_diagnoses (icd10_code, encounter_at)');
    await c.query('VACUUM ANALYZE encounter_diagnoses');
  });
  const denorm = 'SELECT d.encounter_id FROM encounter_diagnoses d WHERE d.icd10_code = $1 AND d.encounter_at >= $2 AND d.encounter_at < $3';
  for (const code of ['N18.30', 'I10']) rec(`P3 dx ${code} + month`, 'denormalized date + (icd10_code, encounter_at)', await warm(db, denorm, [code, ...window]));

  // P4: claims by patient, newest first
  const claims = 'SELECT id, status, submitted_at FROM claims WHERE patient_id = $1 ORDER BY submitted_at DESC LIMIT 20';
  rec('P4 claims, typical patient', 'existing (patient_id)', await warm(db, claims, [p.typicalPatient]));
  rec('P4 claims, heavy patient', 'existing (patient_id)', await warm(db, claims, [p.heavyPatient]));
  await ddl('CREATE INDEX claims_patient_submitted_idx ON claims (patient_id, submitted_at DESC)', 'claims');
  rec('P4 claims, typical patient', '+ (patient_id, submitted_at DESC)', await warm(db, claims, [p.typicalPatient]));
  rec('P4 claims, heavy patient', '+ (patient_id, submitted_at DESC)', await warm(db, claims, [p.heavyPatient]));
  hygiene['after the drill’s indexes'] = await redundantIndexes(db);

  // P5: the deliberate non-index
  const active = "SELECT id, mrn FROM patients WHERE status = 'active'";
  rec("P5 status = 'active' (95%)", 'no index', await warm(db, active));
  await ddl('CREATE INDEX patients_status_idx ON patients (status)', 'patients');
  rec("P5 status = 'active' (95%)", '+ (status): planner’s choice', await warm(db, active));
  rec("P5 status = 'active' (95%)", 'forced: enable_seqscan off', await forced(db, ['enable_seqscan'], active));
  rec("P5 status = 'active' (95%)", 'forced: seqscan + bitmapscan off', await forced(db, ['enable_seqscan', 'enable_bitmapscan'], active));
  rec("P5 status = 'deceased' (2%)", '+ (status): planner’s choice', await warm(db, "SELECT id, mrn FROM patients WHERE status = 'deceased'"));
  // P5b: the book's "bookmark lookups one row at a time in RANDOM order". An equality on a
  // low-cardinality column doesn't show it in Postgres ≥ 12 (duplicates are kept in heap TID
  // order), so here is a low-selectivity RANGE on a column uncorrelated with the heap order.
  const born = "SELECT id, mrn FROM patients WHERE date_of_birth >= DATE '1941-01-01'";
  await ddl('CREATE INDEX patients_dob_idx ON patients (date_of_birth)', 'patients');
  rec('P5b date_of_birth range (~98%)', '+ (date_of_birth): planner’s choice', await warm(db, born));
  rec('P5b date_of_birth range (~98%)', 'forced: enable_seqscan off', await forced(db, ['enable_seqscan'], born));
  rec('P5b date_of_birth range (~98%)', 'forced: seqscan + bitmapscan off', await forced(db, ['enable_seqscan', 'enable_bitmapscan'], born));
  return { steps, hygiene, patientsIndexes, nullsFirst };
}

/**
 * Pulsely's own keys after the load (ADR-018): every table has a monotonic BIGINT identity PK
 * and, where an id leaves the database, a random UUIDv4 `public_id` under a UNIQUE index.
 * Same rows, two key orders: pgstatindex shows what each order did to its B-tree.
 */
export async function keyIndexes(db: pg.Pool) {
  await db.query('CREATE EXTENSION IF NOT EXISTS pgstattuple SCHEMA public');
  const out = [];
  for (const ix of ['patients_pkey', 'patients_public_id_key', 'encounters_pkey', 'encounters_public_id_key', 'claims_pkey', 'claims_public_id_key']) {
    const r = (
      await db.query<{ mb: string; leaf_pages: string; avg_leaf_density: number; leaf_fragmentation: number }>(
        'SELECT round(index_size / 1048576.0, 1) AS mb, leaf_pages, avg_leaf_density, leaf_fragmentation FROM public.pgstatindex($1::regclass)',
        [ix],
      )
    ).rows[0];
    out.push({ index: ix, mb: Number(r?.mb), leafPages: Number(r?.leaf_pages), density: r?.avg_leaf_density ?? 0, fragmentation: r?.leaf_fragmentation ?? 0 });
  }
  return out;
}

export async function tableSizes(db: pg.Pool) {
  const r = await db.query<{ t: string; n: string; pages: string; mb: string }>(
    `SELECT c.relname AS t, c.reltuples::bigint AS n, c.relpages AS pages, round(pg_relation_size(c.oid) / 1048576.0, 1) AS mb
       FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
        AND c.relname IN ('patients', 'providers', 'encounters', 'encounter_diagnoses', 'claims') ORDER BY 1`,
  );
  return r.rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const t0 = performance.now();
  await withLabSchema(
    'ch18_drill',
    async (db) => {
      const p = await loadDrill(db);
      console.log(`Ch 18 Ex 1: the prediction drill (synthetic load in ${((performance.now() - t0) / 1000).toFixed(1)} s)\n`);
      for (const s of await tableSizes(db)) console.log(`  ${s.t.padEnd(20)} ${String(s.n).padStart(9)} rows  ${String(s.pages).padStart(6)} pages  ${s.mb} MB`);
      const dx = (await db.query<{ code: string; n: string; pct: string }>("SELECT icd10_code AS code, count(*) AS n, round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS pct FROM encounter_diagnoses GROUP BY 1 ORDER BY 2 DESC")).rows;
      console.log(`\n  diagnoses: ${dx.map((d) => `${d.code} ${d.pct}%`).join(', ')}`);
      console.log(`  parameters: mrn ${p.mrn}, provider ${p.provider}, typical patient ${p.typicalPatient} (3 claims), heavy patient ${p.heavyPatient}`);
      console.log('\n  Pulsely\'s own keys after the load (monotonic BIGINT PK vs random UUIDv4 public_id):');
      for (const k of await keyIndexes(db))
        console.log(`    ${k.index.padEnd(26)} ${String(k.mb).padStart(6)} MB  ${String(k.leafPages).padStart(6)} leaf pages  leaf density ${k.density.toFixed(1)}%  fragmentation ${k.fragmentation.toFixed(1)}%`);
      const r = await runDrill(db, p);
      console.log('\n  patients indexes (from the migrations):');
      for (const d of r.patientsIndexes) console.log(`    ${d}`);
      let last = '';
      console.log('\n  hot path / variant → scans, rows, pages (warm second run)\n');
      for (const s of r.steps) {
        if (s.path !== last) console.log(`  ${s.path}`);
        last = s.path;
        console.log(`    ${s.variant.padEnd(48)} pages ${String(s.x.pages).padStart(7)} (hit ${s.x.hit}, read ${s.x.read})  rows ${String(s.x.rows).padStart(6)}  ${String(s.x.ms).padStart(8)} ms`);
        for (const l of s.x.text) console.log(`        ${l}`);
      }
      console.log(`\n  P2 correctness: "newest 20" WITHOUT signed_at IS NOT NULL returns ${r.nullsFirst.withoutPredicate} unsigned encounters (DESC = NULLS FIRST); with it: ${r.nullsFirst.withPredicate}`);
      for (const [when, list] of Object.entries(r.hygiene)) console.log(`  redundant-index check, ${when}: ${list.length ? list.map((x) => `${x.redundant} ⊂ ${x.coveredBy}`).join(', ') : 'none'}`);
    },
    { max: 4 , upTo: CH18_SCHEMA },
  );
}
