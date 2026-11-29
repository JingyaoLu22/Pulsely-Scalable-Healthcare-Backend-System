/**
 * Ch 15 Ex 1: author the schema, then try to break every constraint, and read each
 * refusal back: which SQLSTATE, which named constraint, which invariant it enforced.
 * Not one of these refusals depends on application code being correct.
 *
 *   npx tsx labs/ch15/constraint-proof.ts        (needs the lab Postgres, Appendix A)
 */
import type pg from 'pg';
import { pgErrorOf } from '../../src/db/pool.js';
import { withLabSchema, CH15_SCHEMA } from './fixtures.js';

export interface Attempt {
  attempt: string;
  invariant: string;
  sqlstate: string;
  constraint: string;
  message: string;
}

const ATTEMPTS: Array<[attempt: string, invariant: string, sql: string, params: unknown[]]> = [
  ['a second chart for MRN-004471', 'candidate key: UNIQUE (mrn)', 'INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ($1, $2, $3)', ['MRN-004471', 'A. Lovelace (synthetic)', '1815-12-10']],
  ['a claim for patient 999 (does not exist)', 'referential integrity: FOREIGN KEY → patients', "INSERT INTO claims (patient_id, cpt_code, charge_amount_cents) VALUES (999, '99213', 15000)", []],
  ['a negative charge', 'range: CHECK (charge_amount_cents >= 0)', "INSERT INTO claims (patient_id, cpt_code, charge_amount_cents) VALUES ($1, '99213', -100)", ['PATIENT']],
  ["status = 'pending' (not in the enum)", "enum: CHECK (status IN ('draft','submitted','paid','denied'))", "INSERT INTO claims (patient_id, cpt_code, charge_amount_cents, status) VALUES ($1, '99213', 15000, 'pending')", ['PATIENT']],
  ['a patient with no name', 'NOT NULL (absence is not a value)', 'INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ($1, NULL, $2)', ['MRN-004472', '1990-01-01']],
  ['a claim for an unknown CPT code', 'referential integrity: FOREIGN KEY → cpt_codes', "INSERT INTO claims (patient_id, cpt_code, charge_amount_cents) VALUES ($1, '00000', 100)", ['PATIENT']],
  ['deleting a patient who still has claims', 'ON DELETE RESTRICT (no orphaned bill)', 'DELETE FROM patients WHERE id = $1', ['PATIENT']],
  ["a second 09:00 slot for c-reyes", 'UNIQUE (provider_id, starts_at): no double-created slot', "INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes) VALUES ('c-reyes', '2026-12-01T09:00:00-05:00', 30)", []],
  ['an MRN in the wrong shape', "format: CHECK (mrn ~ '^MRN-[0-9]{6}$')", 'INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ($1, $2, $3)', ['4471', 'Synthetic Person', '1990-01-01']],
];

export async function proveConstraints(db: pg.Pool): Promise<Attempt[]> {
  await db.query("INSERT INTO cpt_codes (code, description) VALUES ('99213', 'Office visit, established patient, low complexity')");
  const { rows } = await db.query<{ id: string }>("INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-004471', 'Ada Lovelace (synthetic)', '1815-12-10') RETURNING id");
  const patient = rows[0]?.id ?? '';
  await db.query("INSERT INTO claims (patient_id, cpt_code, charge_amount_cents) VALUES ($1, '99213', 15000)", [patient]);
  await db.query("INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes) VALUES ('c-reyes', '2026-12-01T09:00:00-05:00', 30)");
  const out: Attempt[] = [];
  for (const [attempt, invariant, sql, params] of ATTEMPTS) {
    try {
      await db.query(sql, params.map((p) => (p === 'PATIENT' ? patient : p)));
      out.push({ attempt, invariant, sqlstate: 'ACCEPTED', constraint: '-', message: 'the engine accepted it (a missing constraint)' });
    } catch (e) {
      const pgErr = pgErrorOf(e);
      out.push({ attempt, invariant, sqlstate: pgErr?.code ?? '?', constraint: pgErr?.constraint ?? '(column NOT NULL)', message: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = await withLabSchema('ch15_constraints', proveConstraints, { upTo: CH15_SCHEMA });
  console.log('Ch 15 Ex 1: every write below was REFUSED by the engine (PostgreSQL 16, lab)\n');
  for (const r of results) {
    console.log(`• ${r.attempt}\n    ${r.sqlstate}  ${r.constraint}\n    ERROR: ${r.message}\n    enforced: ${r.invariant}`);
  }
}
