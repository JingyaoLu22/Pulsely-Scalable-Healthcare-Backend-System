/**
 * Ch 16: the two denormalizations ACCESS_PATTERNS.md justifies, with their named owners,
 * checked and measured.
 *
 *   npx tsx labs/ch16/denormalization.ts        (needs the lab Postgres)
 *
 *   #2 encounters.observation_count   owner: a synchronous trigger. Correct under insert,
 *                                     delete and move? And the cost (§8): a HOT ROW.
 *   #1 provider_worklist (MV)         owner: refresh_provider_worklist(). Stale until it runs;
 *                                     how long does a refresh take?
 */
import type pg from 'pg';
import { withLabSchema, CH16_SCHEMA } from '../ch15/fixtures.js';

const one = async (db: pg.Pool, sql: string, params: unknown[] = []) => String(Object.values((await db.query(sql, params)).rows[0] ?? {})[0] ?? '');

async function setup(db: pg.Pool, encounters: number) {
  await db.query("INSERT INTO loinc_codes VALUES ('8867-4', 'Heart rate'), ('2823-3', 'Potassium [Moles/volume] in Serum or Plasma')");
  await db.query("INSERT INTO providers (handle, npi, full_name) VALUES ('c-reyes', '1000000001', 'Dr. Synthetic Reyes')");
  await db.query(
    `INSERT INTO patients (mrn, full_name, date_of_birth)
     SELECT 'MRN-' || lpad(g::text, 6, '0'), 'Synthetic Patient ' || g, DATE '1960-01-01' + g FROM generate_series(1, $1) g`,
    [encounters],
  );
  await db.query(
    `INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for)
     SELECT p.id, (SELECT id FROM providers), 'Follow-up', 15, TIMESTAMPTZ '2026-12-01 08:00Z' + (p.id || ' minutes')::interval FROM patients p`,
  );
}

const drift = (db: pg.Pool) =>
  one(db, 'SELECT count(*) FROM encounters e WHERE e.observation_count <> (SELECT count(*) FROM observations o WHERE o.encounter_id = e.id)');

/** `writers` concurrent clients each insert `each` observations; target = one encounter (hot row) or one per writer. */
async function insertLoad(db: pg.Pool, writers: number, each: number, hot: boolean): Promise<number> {
  const ids = (await db.query<{ id: string }>('SELECT id FROM encounters ORDER BY id LIMIT $1', [writers])).rows.map((r) => r.id);
  const started = performance.now();
  await Promise.all(
    Array.from({ length: writers }, async (_, w) => {
      const target = hot ? ids[0] : ids[w];
      for (let i = 0; i < each; i++) await db.query("INSERT INTO observations (encounter_id, loinc_code, value_num, unit) VALUES ($1, '8867-4', 72, '/min')", [target]);
    }),
  );
  return Math.round((writers * each) / ((performance.now() - started) / 1000));
}

export async function runDenormalization(db: pg.Pool, o: { writers?: number; each?: number } = {}) {
  const writers = o.writers ?? 8;
  const each = o.each ?? 300;
  const out: Array<[string, string]> = [];
  await setup(db, 2000);

  // ── #2: correctness of the trigger-owned counter ──
  await db.query("INSERT INTO observations (encounter_id, loinc_code, value_num, unit) SELECT e.id, '2823-3', 4.1, 'mmol/L' FROM encounters e, generate_series(1, (e.id % 5)::int)");
  await db.query('DELETE FROM observations WHERE id % 7 = 0');
  await db.query('UPDATE observations SET encounter_id = encounter_id + 1 WHERE id % 11 = 0 AND encounter_id < (SELECT max(id) FROM encounters)');
  out.push(['observation_count drift after inserts, deletes and moves (encounters wrong)', await drift(db)]);

  // ── #2: the cost: a hot row ──
  const spread = await insertLoad(db, writers, each, false);
  const hotRow = await insertLoad(db, writers, each, true);
  await db.query('ALTER TABLE observations DISABLE TRIGGER observations_count_trg');
  const noTrigger = await insertLoad(db, writers, each, true);
  await db.query('ALTER TABLE observations ENABLE TRIGGER observations_count_trg');
  out.push([`inserts/s, ${writers} writers × ${each}, trigger ON, each writer its own encounter`, String(spread)]);
  out.push([`inserts/s, ${writers} writers × ${each}, trigger ON, all on ONE encounter (hot row)`, String(hotRow)]);
  out.push([`inserts/s, ${writers} writers × ${each}, trigger OFF, all on one encounter`, String(noTrigger)]);
  out.push(['  (with the trigger off, the counter is wrong by exactly the rows inserted meanwhile)', `${await drift(db)} encounter(s) drifted`]);
  await db.query('UPDATE encounters e SET observation_count = (SELECT count(*) FROM observations o WHERE o.encounter_id = e.id)'); // the repair job a disabled owner forces on you

  // ── #1: the worklist projection: stale until refreshed ──
  await db.query('SELECT refresh_provider_worklist()');
  const before = await one(db, 'SELECT count(*) FROM provider_worklist');
  await db.query("INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for) SELECT id, (SELECT id FROM providers), 'Walk-in', 10, '2026-12-01T17:00Z' FROM patients LIMIT 25");
  const stale = await one(db, 'SELECT count(*) FROM provider_worklist');
  const t0 = performance.now();
  await db.query('SELECT refresh_provider_worklist()');
  const refreshMs = (performance.now() - t0).toFixed(1);
  const fresh = await one(db, 'SELECT count(*) FROM provider_worklist');
  out.push(['worklist rows: before / after 25 new encounters (no refresh) / after refresh', `${before} / ${stale} / ${fresh}`]);
  out.push([`REFRESH MATERIALIZED VIEW CONCURRENTLY over ${fresh} rows (ms)`, refreshMs]);
  out.push(['worklist read for one provider, next 30 (rows)', await one(db, 'SELECT count(*) FROM (SELECT * FROM provider_worklist WHERE provider_id = (SELECT id FROM providers) ORDER BY scheduled_for LIMIT 30) w')]);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await withLabSchema('ch16_denorm', (db) => runDenormalization(db), { max: 12, upTo: CH16_SCHEMA });
  console.log(`Ch 16: denormalizations and their owners · Postgres 16 lab · node ${process.version}\n`);
  for (const [k, v] of out) console.log(`  ${k.padEnd(86)} ${v}`);
}
