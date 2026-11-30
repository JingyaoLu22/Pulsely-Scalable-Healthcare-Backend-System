/**
 * What every API instance makes sure exists in its schema at boot (Ch 17, generalized in
 * Ch 19): the lab clinicians, the patient directory by `api_id`, and optionally a seed.
 *
 * Every instance runs this, possibly at the SAME moment, so it is a concurrent writer like
 * any other: one seeder at a time (a transaction-scoped advisory lock, safe through
 * PgBouncer's transaction mode), and conflict clauses that cover every unique index (Ch 17
 * found two instances racing on `providers_npi_key` with a narrower clause).
 */
import type pg from 'pg';
import type { Store } from '../v0/store.js';
import type { Encounter } from '../v1/domain/encounters.js';
import type { Queryable } from './pool.js';
import { withTransaction } from './tx.js';

/** Synthetic NPIs for the lab clinicians (10 digits, not real). */
export const CLINICIANS: ReadonlyArray<[handle: string, npi: string, name: string]> = [
  ['c-reyes', '1000000001', 'Dr. Ana Reyes (synthetic)'],
  ['c-okafor', '1000000002', 'Dr. Femi Okafor (synthetic)'],
  ['c-nakamura', '1000000003', 'Dr. Kenji Nakamura (synthetic)'],
];

/** One lock for every boot-time seeder (scheduling's and the clinical store's insert the same reference rows). */
export const REFERENCE_DATA_LOCK = 'pulsely.reference-data';

/** Clinicians + the patient directory, inside the caller's transaction (which holds REFERENCE_DATA_LOCK). */
export async function loadDirectory(tx: Queryable, directory: Store): Promise<void> {
  for (const [handle, npi, name] of CLINICIANS) {
    await tx.query('INSERT INTO providers (handle, npi, full_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [handle, npi, name]);
  }
  for (const p of directory.listPatients()) {
    await tx.query('INSERT INTO patients (mrn, full_name, date_of_birth, api_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [p.mrn, p.name, p.birthDate, p.id]);
    await tx.query('UPDATE patients SET api_id = $2 WHERE mrn = $1 AND api_id IS NULL', [p.mrn, p.id]); // a pre-existing chart (Ch 15 rows) gets its API id
  }
}

/** The INSERT the encounter store uses, shared with the seed (`ON CONFLICT (public_id) DO NOTHING` when seeding). */
export async function insertEncounter(q: Queryable, e: Encounter, o: { ifAbsent?: boolean } = {}): Promise<number> {
  const r = await q.query(
    `INSERT INTO encounters (public_id, patient_id, provider_id, created_by, reason, duration_minutes, scheduled_for, status, note,
                             note_version, signed_at, signed_by, lab_order_id, created_at, updated_at)
     SELECT $1::uuid, p.id, v.id, cb.id, $5, $6, $7, $8, $9, $10, $11::timestamptz, CASE WHEN $11::timestamptz IS NULL THEN NULL ELSE v.id END, $12, $13, $14
       FROM patients p, providers v, providers cb
      WHERE p.api_id = $2 AND v.handle = $3 AND cb.handle = $4
     ${o.ifAbsent ? 'ON CONFLICT (public_id) DO NOTHING' : ''}`,
    [e.id, e.patientId, e.providerId, e.createdBy, e.reason, e.durationMinutes, e.scheduledFor, e.status, e.note, e.version, e.signedAt, e.labOrderId, e.createdAt, e.updatedAt],
  );
  return r.rowCount ?? 0;
}

/** Ch 19: the directory, plus (once) a seed of encounters: the clinical store's boot work. */
export async function ensureClinicalReferenceData(pool: pg.Pool, directory: Store, seed: readonly Encounter[] = []): Promise<void> {
  await withTransaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [REFERENCE_DATA_LOCK]);
    await loadDirectory(tx, directory);
    for (const e of seed) await insertEncounter(tx, e, { ifAbsent: true });
  });
}
