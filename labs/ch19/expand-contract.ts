/**
 * Ch 19 Ex 3: retype a legacy TEXT reading to numeric with zero downtime, on a COPY first.
 *
 *   npx tsx labs/ch19/expand-contract.ts          (needs the lab Postgres; ~2 min)
 *
 * The copy is the device feed's legacy shape: `value TEXT`, as v0 stored readings before Ch 9
 * gated them ({"value":"72"}), including what a text column collects over the years ('72 bpm',
 * 'n/a', ' 98.6 ', ''). Pulsely's own `observations` was designed numeric in Ch 16; this is the
 * drill the book asks for, run where the legacy shape exists.
 *
 * Throughout, a READER (the chart's "latest vitals" query) and a WRITER (the device ingest) run
 * concurrently; their latency during each step is the measure of "zero downtime".
 *
 * 1. the naive single step (§1's page 5): ALTER COLUMN … TYPE numeric on a copy, under traffic
 * 2. a migration without lock_timeout behind a long report (§6 "migration hung the whole app")
 * 3. expand → dual-write → batched backfill → verify → switch reads → contract, each step's
 *    rollback exercised before moving on
 */
import type pg from 'pg';
import { withLabSchema } from '../ch15/fixtures.js';
import { bulkSession } from '../ch18/prediction-drill.js';

/** A value is a reading if it is a plain decimal after trimming. Anything else stays NULL and is COUNTED, never guessed. */
export const PARSE = "CASE WHEN btrim(value) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN btrim(value)::numeric(12,4) END";

export async function createLegacy(db: pg.Pool, table: string, rows: number): Promise<void> {
  await bulkSession(db, async (c) => {
    await c.query('SELECT setseed(0.193)');
    await c.query(`CREATE TABLE ${table} (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      device_id INTEGER NOT NULL, loinc_code TEXT NOT NULL, value TEXT NOT NULL, unit TEXT NOT NULL, observed_at TIMESTAMPTZ NOT NULL)`);
    await c.query(
      `INSERT INTO ${table} (device_id, loinc_code, value, unit, observed_at)
       SELECT 1 + (g % 5000), '8867-4',
              CASE WHEN r < 0.990 THEN (55 + floor(random() * 50))::text            -- '72'
                   WHEN r < 0.994 THEN (55 + floor(random() * 50))::text || ' bpm' -- a device that appended the unit
                   WHEN r < 0.997 THEN ' ' || (55 + floor(random() * 50))::text || '.0 ' -- padded
                   WHEN r < 0.999 THEN 'n/a'
                   ELSE '' END,
              '/min', TIMESTAMPTZ '2026-01-01 00:00Z' + make_interval(secs => g * 15)
         FROM (SELECT g, random() AS r FROM generate_series(1, $1) g) s`,
      [rows],
    );
    await c.query(`CREATE INDEX ON ${table} (device_id, observed_at)`);
    await c.query(`VACUUM ANALYZE ${table}`);
  });
}

export interface Traffic {
  reads: number;
  writes: number;
  readP50: number;
  readMax: number;
  writeMax: number;
  errors: string[];
}

/** The chart's reader and the device writer, running until stopped. `readColumn` and `writeBoth` are the app's current code. */
export function traffic(db: pg.Pool, table: string, app: { readColumn: 'value' | 'value_numeric'; writeBoth: boolean }) {
  const lat: number[] = [];
  const wlat: number[] = [];
  const errors: string[] = [];
  let stop = false;
  let reads = 0;
  let writes = 0;
  const reader = (async () => {
    while (!stop) {
      const t0 = performance.now();
      await db.query(`SELECT observed_at, ${app.readColumn} FROM ${table} WHERE device_id = $1 ORDER BY observed_at DESC LIMIT 10`, [1 + (reads % 5000)]).catch((e: unknown) => errors.push(`read: ${e instanceof Error ? e.message : String(e)}`));
      lat.push(performance.now() - t0);
      reads++;
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  const writer = (async () => {
    while (!stop) {
      const t0 = performance.now();
      const v = String(55 + (writes % 50));
      const [sql, params] = app.writeBoth
        ? [`INSERT INTO ${table} (device_id, loinc_code, value, value_numeric, unit, observed_at) VALUES ($1, '8867-4', $2, $3, '/min', now())`, [1 + (writes % 5000), v, v]]
        : [`INSERT INTO ${table} (device_id, loinc_code, value, unit, observed_at) VALUES ($1, '8867-4', $2, '/min', now())`, [1 + (writes % 5000), v]];
      await db.query(sql, params).catch((e: unknown) => errors.push(`write: ${e instanceof Error ? e.message : String(e)}`));
      wlat.push(performance.now() - t0);
      writes++;
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  return {
    /** switch the app's code (a deploy), without stopping traffic */
    deploy(next: { readColumn?: 'value' | 'value_numeric'; writeBoth?: boolean }) {
      Object.assign(app, next);
    },
    async stop(): Promise<Traffic> {
      stop = true;
      await Promise.all([reader, writer]);
      const sorted = [...lat].sort((a, b) => a - b);
      const r1 = (x: number) => Math.round(x * 10) / 10;
      return { reads, writes, readP50: r1(sorted[Math.floor(sorted.length / 2)] ?? 0), readMax: r1(sorted.at(-1) ?? 0), writeMax: r1(Math.max(0, ...wlat)), errors };
    },
  };
}

const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => {
  const t0 = performance.now();
  const r = await f();
  return [r, Math.round(performance.now() - t0)];
};

/**
 * 1. The single destructive step, under traffic: ACCESS EXCLUSIVE for the whole rewrite. The first
 * try is what a hurried migration looks like: the legacy column is NOT NULL and some values aren't
 * readings, so the rewrite fails at the END, after holding the lock throughout, and rolls back.
 */
export async function naiveRetype(db: pg.Pool, table: string) {
  const t = traffic(db, table, { readColumn: 'value', writeBoth: false });
  await new Promise((r) => setTimeout(r, 500));
  const [first, firstMs] = await timed(() =>
    bulkSession(db, (c) => c.query(`ALTER TABLE ${table} ALTER COLUMN value TYPE numeric(12,4) USING ${PARSE}`)).then(
      () => 'applied',
      (e: unknown) => `failed (${e instanceof Error && 'code' in e ? String((e as { code?: unknown }).code) : '?'}: ${e instanceof Error ? e.message : String(e)})`, // boundary-ok: pg errors carry a SQLSTATE code
    ),
  );
  await new Promise((r) => setTimeout(r, 500));
  const [, ms] = await timed(() => bulkSession(db, (c) => c.query(`ALTER TABLE ${table} ALTER COLUMN value DROP NOT NULL, ALTER COLUMN value TYPE numeric(12,4) USING ${PARSE}`)));
  await new Promise((r) => setTimeout(r, 500));
  return { first, firstMs, alterMs: ms, traffic: await t.stop() };
}

/** 2. A migration that waits for its lock, behind a long report, with and without lock_timeout. */
export async function lockQueue(db: pg.Pool, table: string, withTimeout: boolean) {
  const report = await db.connect();
  const ddl = await db.connect();
  const out: { ddl: string; ddlMs: number; freshReadMs: number } = { ddl: '', ddlMs: 0, freshReadMs: 0 };
  try {
    await report.query('BEGIN');
    await report.query(`SELECT count(*) FROM ${table}`); // ACCESS SHARE, held until the report's transaction ends
    const releaseReport = setTimeout(() => void report.query('COMMIT'), 3000);
    if (withTimeout) await ddl.query("SET lock_timeout = '500ms'");
    const ddlDone = timed(() =>
      ddl.query(`ALTER TABLE ${table} ADD COLUMN reviewed_by TEXT`).then(
        () => 'applied',
        (e: unknown) => `failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
    await new Promise((r) => setTimeout(r, 200)); // the ALTER is now queued for ACCESS EXCLUSIVE
    const [, readMs] = await timed(() => db.query(`SELECT value FROM ${table} WHERE device_id = 7 ORDER BY observed_at DESC LIMIT 1`)); // an ordinary chart read
    const [what, ms] = await ddlDone;
    clearTimeout(releaseReport);
    await report.query('ROLLBACK').catch(() => undefined);
    Object.assign(out, { ddl: what, ddlMs: ms, freshReadMs: readMs });
    await ddl.query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS reviewed_by`);
  } finally {
    await ddl.query('RESET lock_timeout').catch(() => undefined);
    report.release();
    ddl.release();
  }
  return out;
}

const DDL_GUARD = "SET lock_timeout = '2s'"; // every DDL step fails fast instead of queueing the app behind it

/** Rows whose legacy value parses but whose new column disagrees. Must be 0 before reads move. */
export const mismatches = async (db: pg.Pool, table: string) =>
  Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE (${PARSE}) IS DISTINCT FROM value_numeric`)).rows[0]?.n);

export async function backfill(db: pg.Pool, table: string, batch = 10_000): Promise<{ batches: number; rows: number; maxBatchMs: number }> {
  const max = Number((await db.query<{ m: string }>(`SELECT max(id) AS m FROM ${table}`)).rows[0]?.m);
  let batches = 0;
  let rows = 0;
  let maxBatchMs = 0;
  for (let lo = 1; lo <= max; lo += batch) {
    // each batch is its own short transaction: no long lock, no long snapshot pinning VACUUM
    const [r, ms] = await timed(() => db.query(`UPDATE ${table} SET value_numeric = ${PARSE} WHERE id >= $1 AND id < $2 AND value_numeric IS NULL`, [lo, lo + batch]));
    batches++;
    rows += r.rowCount ?? 0;
    maxBatchMs = Math.max(maxBatchMs, ms);
  }
  return { batches, rows, maxBatchMs };
}

/** 3. Expand → … → contract, each step with its rollback exercised. */
export async function expandContract(db: pg.Pool, table: string) {
  const log: string[] = [];
  const step = (s: string) => log.push(s);
  const ddl = (sql: string) => bulkSession(db, async (c) => {
    await c.query(DDL_GUARD);
    const [, ms] = await timed(() => c.query(sql));
    await c.query('RESET lock_timeout');
    return ms;
  });
  const t = traffic(db, table, { readColumn: 'value', writeBoth: false });
  await new Promise((r) => setTimeout(r, 300));

  // EXPAND (and its rollback: drop it again, then re-expand)
  step(`EXPAND: ADD COLUMN value_numeric numeric(12,4) (nullable: metadata only) in ${await ddl(`ALTER TABLE ${table} ADD COLUMN value_numeric numeric(12,4)`)} ms`);
  step(`  rollback drill: DROP COLUMN value_numeric in ${await ddl(`ALTER TABLE ${table} DROP COLUMN value_numeric`)} ms; the old writer and reader never noticed`);
  step(`  re-EXPAND in ${await ddl(`ALTER TABLE ${table} ADD COLUMN value_numeric numeric(12,4)`)} ms`);

  // DUAL-WRITE (rollback: redeploy the old writer: its rows get NULL, which the backfill covers)
  t.deploy({ writeBoth: true });
  await new Promise((r) => setTimeout(r, 300));
  t.deploy({ writeBoth: false });
  await new Promise((r) => setTimeout(r, 300));
  t.deploy({ writeBoth: true });
  step('DUAL-WRITE deployed (and rolled back once and redeployed): new rows carry both columns');

  // BACKFILL in committed batches (rollback: SET value_numeric = NULL, or drop the column; reads are still on `value`)
  const bf = await backfill(db, table);
  step(`BACKFILL: ${bf.rows} rows in ${bf.batches} committed batches of 10,000 (slowest batch ${bf.maxBatchMs} ms)`);
  const unparsed = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE value_numeric IS NULL`)).rows[0]?.n);
  const samples = (await db.query<{ value: string; n: string }>(`SELECT value, count(*) AS n FROM ${table} WHERE value_numeric IS NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 4`)).rows.map((r) => `${JSON.stringify(r.value)} ×${r.n}`);
  const dead = (await db.query<{ d: string }>('SELECT n_dead_tup AS d FROM pg_stat_user_tables WHERE relid = $1::regclass', [table])).rows[0]?.d;
  step(`VERIFY: ${await mismatches(db, table)} rows where the parsed legacy value and value_numeric disagree; ${unparsed} legacy values are not readings (kept NULL, listed for review: ${samples.join(', ')}); the backfill left ${dead} dead tuples for VACUUM`);

  // SWITCH READS (rollback: read `value` again: still dual-written, so still current)
  t.deploy({ readColumn: 'value_numeric' });
  await new Promise((r) => setTimeout(r, 300));
  t.deploy({ readColumn: 'value' });
  await new Promise((r) => setTimeout(r, 300));
  t.deploy({ readColumn: 'value_numeric' });
  step('SWITCH READS to value_numeric (rolled back once and redeployed)');
  await new Promise((r) => setTimeout(r, 300));

  // CONTRACT: the point of no return. Writers first stop writing the old column (a deploy), then the DROP.
  const contractWriter = `INSERT INTO ${table} (device_id, loinc_code, value_numeric, unit, observed_at) VALUES (1, '8867-4', 70, '/min', now())`;
  let contractMs = 0;
  try {
    contractMs = await ddl(`ALTER TABLE ${table} ALTER COLUMN value DROP NOT NULL`); // writers that omit it must succeed first
    await db.query(contractWriter);
  } finally {
    t.deploy({ writeBoth: true });
  }
  const traffic1 = await t.stop();
  const dropMs = await ddl(`ALTER TABLE ${table} DROP COLUMN value`);
  step(`CONTRACT: value made optional (${contractMs} ms), then DROP COLUMN value (${dropMs} ms, metadata only: the space is reclaimed as rows are rewritten)`);
  return { log, traffic: traffic1 };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rows = Number(process.env.CH19_ROWS ?? 2_000_000);
  await withLabSchema(
    'ch19_retype',
    async (db) => {
      await createLegacy(db, 'device_readings_naive', rows);
      await createLegacy(db, 'device_readings', rows);
      console.log(`Ch 19 Ex 3: retype device_readings.value TEXT → numeric on a copy (${rows.toLocaleString('en-US')} synthetic readings), under a concurrent reader + writer`);
      const traffic0 = traffic(db, 'device_readings', { readColumn: 'value', writeBoth: false });
      await new Promise((r) => setTimeout(r, 3000));
      const base = await traffic0.stop();
      console.log(`\n  baseline (no migration): read p50 ${base.readP50} ms, read max ${base.readMax} ms, write max ${base.writeMax} ms over ${base.reads} reads / ${base.writes} writes`);
      const n = await naiveRetype(db, 'device_readings_naive');
      console.log(`\n  1. the single step: ALTER COLUMN value TYPE numeric USING <parse>: ${n.first} after ${n.firstMs} ms under ACCESS EXCLUSIVE`);
      console.log(`     second try (DROP NOT NULL in the same statement): applied in ${n.alterMs} ms under ACCESS EXCLUSIVE`);
      console.log(`     reader max ${n.traffic.readMax} ms, writer max ${n.traffic.writeMax} ms (p50 ${n.traffic.readP50} ms): every chart read and every device write queued for the whole rewrite`);
      for (const withTimeout of [false, true]) {
        const q = await lockQueue(db, 'device_readings', withTimeout);
        console.log(`\n  2. ${withTimeout ? 'WITH' : 'WITHOUT'} lock_timeout: an ADD COLUMN behind a 3 s report → ${q.ddl} after ${q.ddlMs} ms; an ordinary chart read issued meanwhile took ${q.freshReadMs} ms`);
      }
      const ec = await expandContract(db, 'device_readings');
      console.log('\n  3. expand → contract under the same traffic:');
      for (const l of ec.log) console.log(`     ${l}`);
      console.log(`     traffic during all of it: read p50 ${ec.traffic.readP50} ms, read max ${ec.traffic.readMax} ms, write max ${ec.traffic.writeMax} ms over ${ec.traffic.reads} reads / ${ec.traffic.writes} writes; errors ${JSON.stringify(ec.traffic.errors.slice(0, 3))}`);
    },
    { max: 6, upTo: '0001_patients_claims' },
  );
}
