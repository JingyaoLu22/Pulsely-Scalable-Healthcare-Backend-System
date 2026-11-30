/**
 * The patient directory on Postgres (Ch 19). Rows are validated at the boundary (zod) and
 * mapped to the API's Patient: the handle is `patients.api_id`, the internal BIGINT id
 * never leaves the database (ADR-016/018).
 *
 * Soft-deleted charts are invisible here, exactly as a nonexistent one (existence is PHI).
 */
import type pg from 'pg';
import { z } from 'zod';
import type { Patient } from '../../v0/store.js';
import type { PatientDirectory } from './patient-directory.js';

const PatientRow = z.object({ api_id: z.string(), mrn: z.string(), full_name: z.string(), date_of_birth: z.string() });
const toPatient = (r: z.output<typeof PatientRow>): Patient => ({ id: r.api_id, mrn: r.mrn, name: r.full_name, birthDate: r.date_of_birth });

const SELECT = 'SELECT api_id, mrn, full_name, date_of_birth FROM patients';

export class PostgresPatientDirectory implements PatientDirectory {
  constructor(
    private readonly pool: pg.Pool,
    /** reference data loaded (and the schema checked) before the first read */
    private readonly ready: Promise<void> = Promise.resolve(),
  ) {}

  async get(id: string): Promise<Patient | undefined> {
    await this.ready;
    const r = await this.pool.query(`${SELECT} WHERE api_id = $1 AND deleted_at IS NULL`, [id]);
    return r.rows[0] === undefined ? undefined : toPatient(PatientRow.parse(r.rows[0]));
  }

  async many(ids: Iterable<string>): Promise<Patient[]> {
    await this.ready;
    const want = [...ids];
    if (want.length === 0) return [];
    const r = await this.pool.query(`${SELECT} WHERE api_id = ANY($1::text[]) AND deleted_at IS NULL ORDER BY api_id`, [want]);
    return r.rows.map((row) => toPatient(PatientRow.parse(row)));
  }
}
