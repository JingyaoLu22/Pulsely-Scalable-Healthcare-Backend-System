/**
 * Ch 16 Ex 4: refactor a god table, as expand/contract, with a tested rollback per step.
 *
 *   npx tsx labs/ch16/god-table.ts        (needs the lab Postgres; runs in its own schema)
 *
 * `clinical_items`: 50 columns, a `type` discriminator, encounters + claims + appointments
 * mashed together. First the anomalies it allows, then the decomposition:
 *
 *   1 EXPAND    create the per-entity tables (additive)                rollback: drop them
 *   2 BACKFILL  copy existing rows in batches + DUAL-WRITE new ones     rollback: drop trigger, empty the new tables
 *   3 MIGRATE   switch reads to the new shape, verify they agree        rollback: switch reads back
 *   4 CONTRACT  stop dual-writing, retire the old table (rename, keep), rollback: un-retire + re-arm the trigger
 *               then tighten the new tables' constraints
 * Every forward step is verified, rolled back, verified again, then re-applied.
 */
import type pg from 'pg';
import { pgErrorOf } from '../../src/db/pool.js';
import { withLabSchema, CH16_SCHEMA } from '../ch15/fixtures.js';

const q = async (db: pg.Pool, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as Array<Record<string, unknown>>; // boundary-ok: lab rows, compared as JSON
const one = async (db: pg.Pool, sql: string, params: unknown[] = []) => String(Object.values((await q(db, sql, params))[0] ?? {})[0] ?? '');
const tryWrite = async (db: pg.Pool, sql: string): Promise<string> => {
  try {
    await db.query(sql);
    return 'ACCEPTED';
  } catch (e) {
    return `${pgErrorOf(e)?.code} ${pgErrorOf(e)?.constraint ?? ''}`.trim();
  }
};

const JUNK = Array.from({ length: 20 }, (_, i) => `misc_${i + 1} TEXT`).join(', ');
const GOD_TABLE = `CREATE TABLE clinical_items (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('encounter','claim','appointment')),
  patient_mrn TEXT, patient_name TEXT, patient_dob DATE, provider_handle TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT, scheduled_for TIMESTAMPTZ, enc_status TEXT, note TEXT, signed_at TIMESTAMPTZ, signed_by TEXT,
  cpt_code TEXT, charge_cents INT, claim_status TEXT, clearinghouse_ref TEXT, paid_amount_cents INT, encounter_ref BIGINT,
  starts_at TIMESTAMPTZ, duration_minutes INT, slot_status TEXT, booked_mrn TEXT,
  referral_source TEXT, insurance_member_id TEXT, legacy_coverage_json TEXT, plan_tier TEXT, plan_tier_v2 TEXT, notif_pref_blob TEXT, address_2 TEXT,
  ${JUNK})`; // 50 columns, most NULL for two of the three types

async function seed(db: pg.Pool) {
  await db.query(`INSERT INTO clinical_items (type, patient_mrn, patient_name, patient_dob, provider_handle, reason, scheduled_for, enc_status, note) VALUES
    ('encounter','MRN-000201','Amara Abara','1961-04-02','c-reyes','BP check','2026-12-01T09:00Z','scheduled',''),
    ('encounter','MRN-000202','Bastian Brandt','1979-08-19','c-reyes','Diabetes follow-up','2026-12-01T09:30Z','signed','A1c 7.9'),
    ('encounter','MRN-000201','Amara Abara','1961-04-02','c-okafor','Asthma review','2026-12-02T10:00Z','scheduled','')`);
  await db.query(`UPDATE clinical_items SET signed_at = '2026-12-01T10:00Z', signed_by = 'c-reyes' WHERE enc_status = 'signed'`);
  await db.query(`INSERT INTO clinical_items (type, patient_mrn, patient_name, patient_dob, provider_handle, cpt_code, charge_cents, claim_status, encounter_ref) VALUES
    ('claim','MRN-000202','Bastian Brandt','1979-08-19','c-reyes','99214',18500,'submitted',2),
    ('claim','MRN-000202','Bastian Brandt','1979-08-19','c-reyes','83036',3100,'paid',2)`);
  await db.query(`UPDATE clinical_items SET paid_amount_cents = 2900 WHERE claim_status = 'paid'`);
  await db.query(`INSERT INTO clinical_items (type, provider_handle, starts_at, duration_minutes, slot_status, booked_mrn) VALUES
    ('appointment','c-reyes','2026-12-03T09:00Z',30,'open',NULL), ('appointment','c-reyes','2026-12-03T09:30Z',30,'booked','MRN-000201')`);
}

// the canonical reads, in the OLD shape and in the NEW shape: step 3 verifies they agree
const READS = {
  old: {
    encountersPerProvider: `SELECT provider_handle AS k, count(*)::int AS n FROM clinical_items WHERE type = 'encounter' GROUP BY 1 ORDER BY 1`,
    billedPerPatient: `SELECT patient_mrn AS k, sum(charge_cents)::int AS n FROM clinical_items WHERE type = 'claim' GROUP BY 1 ORDER BY 1`,
    openSlots: `SELECT provider_handle AS k, count(*)::int AS n FROM clinical_items WHERE type = 'appointment' AND slot_status = 'open' GROUP BY 1 ORDER BY 1`,
  },
  new: {
    encountersPerProvider: `SELECT provider_handle AS k, count(*)::int AS n FROM gt_encounters GROUP BY 1 ORDER BY 1`,
    billedPerPatient: `SELECT p.mrn AS k, sum(c.charge_cents)::int AS n FROM gt_claims c JOIN gt_patients p ON p.id = c.patient_id GROUP BY 1 ORDER BY 1`,
    openSlots: `SELECT provider_handle AS k, count(*)::int AS n FROM gt_appointments WHERE status = 'open' GROUP BY 1 ORDER BY 1`,
  },
} as const;
const readAll = async (db: pg.Pool, shape: 'old' | 'new') =>
  JSON.stringify(Object.fromEntries(await Promise.all(Object.entries(READS[shape]).map(async ([name, sql]) => [name, await q(db, sql)]))));

const STEP = {
  expand: `
    CREATE TABLE gt_patients (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, mrn TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL, date_of_birth DATE NOT NULL);
    CREATE TABLE gt_encounters (id BIGINT PRIMARY KEY, patient_id BIGINT NOT NULL REFERENCES gt_patients(id), provider_handle TEXT NOT NULL,
      reason TEXT NOT NULL, scheduled_for TIMESTAMPTZ NOT NULL, status TEXT NOT NULL CHECK (status IN ('scheduled','arrived','in-progress','signed','billed')),
      note TEXT NOT NULL DEFAULT '', signed_at TIMESTAMPTZ, signed_by TEXT,
      CHECK ((status IN ('signed','billed')) = (signed_at IS NOT NULL AND signed_by IS NOT NULL)));
    CREATE TABLE gt_claims (id BIGINT PRIMARY KEY, patient_id BIGINT NOT NULL REFERENCES gt_patients(id), encounter_id BIGINT REFERENCES gt_encounters(id),
      cpt_code TEXT, charge_cents INT, status TEXT NOT NULL CHECK (status IN ('submitted','accepted','paid','denied')), paid_amount_cents INT);
    CREATE TABLE gt_appointments (id BIGINT PRIMARY KEY, provider_handle TEXT NOT NULL, starts_at TIMESTAMPTZ NOT NULL, duration_minutes INT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open','held','booked','cancelled')), booked_patient_id BIGINT REFERENCES gt_patients(id),
      UNIQUE (provider_handle, starts_at));`,
  expandRollback: `DROP TABLE gt_appointments, gt_claims, gt_encounters, gt_patients;`,
  // backfill: the SAME function serves the batch copy and the dual-write trigger, so they can't disagree
  backfill: `
    CREATE FUNCTION gt_mirror(r clinical_items) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE pid BIGINT;
    BEGIN
      IF r.patient_mrn IS NOT NULL THEN
        INSERT INTO gt_patients (mrn, full_name, date_of_birth) VALUES (r.patient_mrn, r.patient_name, r.patient_dob)
          ON CONFLICT (mrn) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id INTO pid;
      END IF;
      IF r.type = 'encounter' THEN
        INSERT INTO gt_encounters VALUES (r.id, pid, r.provider_handle, r.reason, r.scheduled_for, r.enc_status, coalesce(r.note, ''), r.signed_at, r.signed_by)
          ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, signed_at = EXCLUDED.signed_at, signed_by = EXCLUDED.signed_by;
      ELSIF r.type = 'claim' THEN
        INSERT INTO gt_claims VALUES (r.id, pid, r.encounter_ref, r.cpt_code, r.charge_cents, r.claim_status, r.paid_amount_cents)
          ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, paid_amount_cents = EXCLUDED.paid_amount_cents;
      ELSE
        INSERT INTO gt_appointments VALUES (r.id, r.provider_handle, r.starts_at, r.duration_minutes, r.slot_status,
          (SELECT id FROM gt_patients WHERE mrn = r.booked_mrn))
          ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, booked_patient_id = EXCLUDED.booked_patient_id;
      END IF;
    END $$;
    CREATE FUNCTION gt_dual_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM gt_mirror(NEW); RETURN NULL; END $$;
    CREATE TRIGGER gt_dual_write_trg AFTER INSERT OR UPDATE ON clinical_items FOR EACH ROW EXECUTE FUNCTION gt_dual_write();`,
  backfillBatches: `SELECT gt_mirror(c) FROM clinical_items c WHERE c.id > $1 AND c.id <= $2 ORDER BY c.id`, // batches of ids: short transactions on a live table
  backfillRollback: `DROP TRIGGER gt_dual_write_trg ON clinical_items; DROP FUNCTION gt_dual_write(); DROP FUNCTION gt_mirror(clinical_items);
    TRUNCATE gt_appointments, gt_claims, gt_encounters, gt_patients RESTART IDENTITY CASCADE;`,
  contract: `
    DROP TRIGGER gt_dual_write_trg ON clinical_items;
    ALTER TABLE clinical_items RENAME TO clinical_items_retired;          -- retired, not dropped: the rollback needs it
    ALTER TABLE gt_claims ALTER COLUMN cpt_code SET NOT NULL, ALTER COLUMN charge_cents SET NOT NULL,
      ADD CONSTRAINT gt_claims_charge_check CHECK (charge_cents >= 0),
      ADD CONSTRAINT gt_claims_paid_check CHECK ((status = 'paid') = (paid_amount_cents IS NOT NULL));`,
  contractRollback: `
    ALTER TABLE gt_claims DROP CONSTRAINT gt_claims_paid_check, DROP CONSTRAINT gt_claims_charge_check,
      ALTER COLUMN cpt_code DROP NOT NULL, ALTER COLUMN charge_cents DROP NOT NULL;
    ALTER TABLE clinical_items_retired RENAME TO clinical_items;
    CREATE TRIGGER gt_dual_write_trg AFTER INSERT OR UPDATE ON clinical_items FOR EACH ROW EXECUTE FUNCTION gt_dual_write();`,
} as const;

const tables = (db: pg.Pool) =>
  q(db, "SELECT string_agg(tablename, ',' ORDER BY tablename) AS t FROM pg_tables WHERE schemaname = current_schema() AND (tablename LIKE 'gt\\_%' OR tablename LIKE 'clinical\\_items%')").then((r) => String(r[0]?.['t'] ?? ''));

export async function runGodTable(db: pg.Pool) {
  const log: Array<[string, string]> = [];
  const note = (k: string, v: unknown) => void log.push([k, typeof v === 'string' ? v : JSON.stringify(v)]);
  await db.query(GOD_TABLE);
  await seed(db);
  note('columns in clinical_items', await one(db, "SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'clinical_items'"));
  note('NULL cells (share of all cells)', await one(db, `SELECT round(100.0 * count(*) FILTER (WHERE j.value = 'null'::jsonb) / count(*), 1) || '%' FROM clinical_items c, jsonb_each(to_jsonb(c)) j`));

  // ── what the god table lets through ──
  note('anomaly: a claim with NO charge', await tryWrite(db, "INSERT INTO clinical_items (type, patient_mrn, cpt_code, claim_status) VALUES ('claim','MRN-000202','99213','submitted')"));
  note('anomaly: an appointment with a CPT code and a paid amount', await tryWrite(db, "INSERT INTO clinical_items (type, provider_handle, starts_at, duration_minutes, slot_status, cpt_code, paid_amount_cents) VALUES ('appointment','c-reyes','2026-12-04T09:00Z',30,'open','99213',1)"));
  note('anomaly: a second 09:00 slot for c-reyes (no per-type UNIQUE possible)', await tryWrite(db, "INSERT INTO clinical_items (type, provider_handle, starts_at, duration_minutes, slot_status) VALUES ('appointment','c-reyes','2026-12-03T09:00Z',30,'open')"));
  note("a 'status' query that forgot the type filter: rows with ANY status in ('signed','paid')", await one(db, "SELECT count(*) FROM clinical_items WHERE coalesce(enc_status, claim_status, slot_status) IN ('signed','paid')"));
  await db.query("DELETE FROM clinical_items WHERE (type = 'claim' AND charge_cents IS NULL) OR (type = 'appointment' AND (cpt_code IS NOT NULL OR starts_at = '2026-12-03T09:00Z' AND slot_status = 'open' AND id > 7))"); // a human cleans up by hand
  const before = await readAll(db, 'old');

  // ── 1 EXPAND ──
  await db.query(STEP.expand);
  note('1 expand → tables', await tables(db));
  await db.query(STEP.expandRollback);
  note('1 rollback → tables', await tables(db));
  await db.query(STEP.expand);

  // ── 2 BACKFILL in batches + DUAL-WRITE ──
  await db.query(STEP.backfill);
  const maxId = Number(await one(db, 'SELECT max(id) FROM clinical_items'));
  for (let lo = 0; lo < maxId; lo += 3) await db.query(STEP.backfillBatches, [lo, lo + 3]);
  await db.query("INSERT INTO clinical_items (type, provider_handle, starts_at, duration_minutes, slot_status) VALUES ('appointment','c-okafor','2026-12-05T08:00Z',20,'open')"); // a live write during the migration
  note('2 backfilled + dual-written rows (patients/encounters/claims/appointments)', [
    await one(db, 'SELECT count(*) FROM gt_patients'),
    await one(db, 'SELECT count(*) FROM gt_encounters'),
    await one(db, 'SELECT count(*) FROM gt_claims'),
    await one(db, 'SELECT count(*) FROM gt_appointments'),
  ]);
  await db.query(STEP.backfillRollback);
  note('2 rollback → rows in new tables', await one(db, 'SELECT (SELECT count(*) FROM gt_patients) + (SELECT count(*) FROM gt_encounters) + (SELECT count(*) FROM gt_claims) + (SELECT count(*) FROM gt_appointments)'));
  await db.query(STEP.backfill);
  // re-backfill up to the CURRENT max id: a row written during the rolled-back attempt must be copied too
  // (a first version of this lab reused the old max, missed that row, and step 3 caught it)
  const maxNow = Number(await one(db, 'SELECT max(id) FROM clinical_items'));
  for (let lo = 0; lo < maxNow; lo += 3) await db.query(STEP.backfillBatches, [lo, lo + 3]);

  // ── 3 MIGRATE READS: both shapes must answer identically ──
  const oldReads = await readAll(db, 'old');
  const newReads = await readAll(db, 'new');
  note('3 reads agree (old shape vs new shape)', oldReads === newReads);
  note('3 rollback = switch the reader flag back (no schema change); old reads unchanged since start', oldReads !== before ? 'changed by the live write (expected: +1 open slot for c-okafor)' : 'unchanged');

  // ── 4 CONTRACT ──
  await db.query(STEP.contract);
  note('4 contract → tables', await tables(db));
  note('4 after: a claim with NO charge', await tryWrite(db, "INSERT INTO gt_claims (id, patient_id, cpt_code, status) VALUES (900, 1, '99213', 'submitted')"));
  note('4 after: a paid claim with no paid amount', await tryWrite(db, "INSERT INTO gt_claims (id, patient_id, cpt_code, charge_cents, status) VALUES (901, 1, '99213', 100, 'paid')"));
  note('4 after: a second 09:00 slot for c-reyes', await tryWrite(db, "INSERT INTO gt_appointments (id, provider_handle, starts_at, duration_minutes, status) VALUES (902, 'c-reyes', '2026-12-03T09:00Z', 30, 'open')"));
  note("4 after: an appointment can't carry a CPT code (no such column)", await tryWrite(db, "INSERT INTO gt_appointments (id, provider_handle, starts_at, duration_minutes, status, cpt_code) VALUES (903, 'c-reyes', '2026-12-09T09:00Z', 30, 'open', '99213')"));
  await db.query(STEP.contractRollback);
  note('4 rollback → tables', await tables(db));
  await db.query("INSERT INTO clinical_items (type, provider_handle, starts_at, duration_minutes, slot_status) VALUES ('appointment','c-okafor','2026-12-06T08:00Z',20,'open')");
  note('4 rollback → old writers dual-write again (gt_appointments rows)', await one(db, 'SELECT count(*) FROM gt_appointments'));
  await db.query(STEP.contract);
  note('4 re-applied → tables', await tables(db));
  return log;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const log = await withLabSchema('ch16_god_table', runGodTable, { upTo: CH16_SCHEMA });
  console.log('Ch 16 Ex 4: the god table, refactored by expand/contract (each step rolled back and re-applied)\n');
  for (const [k, v] of log) console.log(`  ${k.padEnd(78)} ${v}`);
}
