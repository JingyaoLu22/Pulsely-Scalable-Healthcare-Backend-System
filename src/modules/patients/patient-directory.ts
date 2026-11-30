/**
 * The patient directory port (Ch 19: patients' reads move to Postgres, ADR-016/017's
 * schedule). Async because one adapter is a database. The care-team rule is NOT here:
 * it is policy, applied by PatientsService over whatever the directory returns.
 *
 * The v0 routes (chart, vitals) keep reading v0's own in-memory Store: they are the
 * Part I artifact that Ch 40 strangles.
 */
import type { Patient, Store } from '../../v0/store.js';

export interface PatientDirectory {
  /** One patient by its API handle (`p-1001`), or undefined. */
  get(id: string): Promise<Patient | undefined>;
  /** The patients with these handles (unknown ones are skipped), sorted by handle. */
  many(ids: Iterable<string>): Promise<Patient[]>;
}

/** The directory as v0's in-memory Store (the default; tests and single-instance labs). */
export class InMemoryPatientDirectory implements PatientDirectory {
  constructor(private readonly store: Store) {}
  async get(id: string): Promise<Patient | undefined> {
    return this.store.getPatient(id);
  }
  async many(ids: Iterable<string>): Promise<Patient[]> {
    const want = new Set(ids);
    return this.store.listPatients().filter((p) => want.has(p.id));
  }
}
