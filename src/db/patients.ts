/**
 * Registering a patient (Ch 15 §1). The UNIQUE constraint decides, at write time, in the
 * engine: there is no "check, then insert" gap for a second front-desk writer to slip
 * into. A duplicate MRN is not a crash; it is a known outcome (SQLSTATE 23505 on
 * patients_mrn_key), mapped to a domain error the caller can act on.
 */
import { z } from 'zod';
import { PatientRow } from './rows.js';
import { pgErrorOf, SQLSTATE, type Queryable } from './pool.js';

export const NewPatient = z.strictObject({
  mrn: z.string().regex(/^MRN-[0-9]{6}$/),
  fullName: z.string().trim().min(1).max(200),
  dateOfBirth: z.iso.date(),
});
export type NewPatient = z.output<typeof NewPatient>;

export class DuplicateMrnError extends Error {
  readonly code = 'duplicate-mrn';
  constructor(readonly mrn: string) {
    super(`a chart already exists for ${mrn}`);
  }
}

export async function registerPatient(db: Queryable, input: NewPatient): Promise<PatientRow> {
  try {
    const r = await db.query(
      `INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ($1, $2, $3)
       RETURNING id, mrn, full_name, date_of_birth, created_at`,
      [input.mrn, input.fullName, input.dateOfBirth],
    );
    return PatientRow.parse(r.rows[0]);
  } catch (e) {
    const pgErr = pgErrorOf(e);
    if (pgErr?.code === SQLSTATE.uniqueViolation && pgErr.constraint === 'patients_mrn_key') throw new DuplicateMrnError(input.mrn);
    throw e;
  }
}

export async function patientByMrn(db: Queryable, mrn: string): Promise<PatientRow | undefined> {
  const r = await db.query('SELECT id, mrn, full_name, date_of_birth, created_at FROM patients WHERE mrn = $1', [mrn]);
  return r.rows.length ? PatientRow.parse(r.rows[0]) : undefined;
}
