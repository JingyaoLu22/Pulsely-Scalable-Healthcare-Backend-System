/**
 * The scheduling port on Postgres (Ch 17, ADR-017). Booking is the atomic conditional
 * UPDATE (`… WHERE status = 'open'`, rowCount decides) and the appointment INSERT in ONE
 * transaction at READ COMMITTED; appointments_one_live_per_slot_idx is the floor beneath it.
 * Correct across any number of API instances: the database is the one place they share.
 *
 * The v1 contract's handle ids map onto the schema: slots by `api_id` ('slot-0001'),
 * patients by `api_id` ('p-1001'), clinicians by `providers.handle` ('c-reyes').
 */
import type pg from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/tx.js';
import type { Queryable } from '../../db/pool.js';
import type { Store } from '../../v0/store.js';
import { PatientIdSchema, ProviderIdSchema } from '../../v1/domain/ids.js';
import { seedSlots, SlotIdSchema, type Booking, type Slot, type SlotId } from '../../v1/domain/slots.js';
import type { SlotFilter, SlotStore } from './slot-store.js';

const SlotRow = z.object({
  api_id: SlotIdSchema,
  provider: ProviderIdSchema,
  starts_at: z.date(),
  duration_minutes: z.number().int(),
  patient: PatientIdSchema.nullable(),
  booked_by: ProviderIdSchema.nullable(),
  booked_at: z.date().nullable(),
});
const toSlot = (r: z.output<typeof SlotRow>): Slot => ({
  id: r.api_id,
  providerId: r.provider,
  start: r.starts_at,
  durationMinutes: r.duration_minutes,
  booking: r.patient && r.booked_by && r.booked_at ? { patientId: r.patient, bookedBy: r.booked_by, bookedAt: r.booked_at } : null,
});

const SELECT_SLOTS = `
  SELECT s.api_id, p.handle AS provider, s.starts_at, s.duration_minutes,
         pt.api_id AS patient, bp.handle AS booked_by, a.booked_at
    FROM appointment_slots s
    JOIN providers p ON p.id = s.provider_ref
    LEFT JOIN appointments a ON a.slot_id = s.id AND a.status = 'booked'
    LEFT JOIN patients pt ON pt.id = a.patient_id
    LEFT JOIN providers bp ON bp.id = a.booked_by
   WHERE s.api_id IS NOT NULL AND s.deleted_at IS NULL`;

export class PostgresSlotStore implements SlotStore {
  /** `ready`: reference data (providers, the patient directory, the slot seed) loaded before the first call. */
  constructor(
    private readonly pool: pg.Pool,
    private readonly ready: Promise<void> = Promise.resolve(),
  ) {}

  async list(f: SlotFilter): Promise<Slot[]> {
    await this.ready;
    const r = await this.pool.query(
      `${SELECT_SLOTS}
         AND ($1::text IS NULL OR p.handle = $1)
         AND ($2::text IS NULL OR (a.id IS NULL) = ($2 = 'true'))
       ORDER BY s.api_id`,
      [f.providerId ?? null, f.available ?? null],
    );
    return r.rows.map((row) => toSlot(SlotRow.parse(row)));
  }

  async get(id: SlotId): Promise<Slot | undefined> {
    await this.ready;
    return this.read(this.pool, id);
  }

  private async read(db: Queryable, id: SlotId): Promise<Slot | undefined> {
    const r = await db.query(`${SELECT_SLOTS} AND s.api_id = $1`, [id]);
    return r.rows[0] ? toSlot(SlotRow.parse(r.rows[0])) : undefined;
  }

  async book(id: SlotId, booking: Booking) {
    await this.ready;
    return withTransaction(this.pool, async (tx) => {
      const won = await tx.query<{ id: string }>(
        `UPDATE appointment_slots SET status = 'booked', version = version + 1,
                booked_patient_id = (SELECT id FROM patients WHERE api_id = $2)
          WHERE api_id = $1 AND status = 'open' AND deleted_at IS NULL
          RETURNING id`,
        [id, booking.patientId],
      );
      const slotId = won.rows[0]?.id;
      if (!slotId) return { won: false, slot: await this.read(tx, id) };
      await tx.query(
        `INSERT INTO appointments (slot_id, patient_id, booked_by, booked_at)
         VALUES ($1, (SELECT id FROM patients WHERE api_id = $2), (SELECT id FROM providers WHERE handle = $3), $4)`,
        [slotId, booking.patientId, booking.bookedBy, booking.bookedAt],
      );
      return { won: true, slot: await this.read(tx, id) };
    });
  }

  async cancel(id: SlotId): Promise<boolean> {
    await this.ready;
    return withTransaction(this.pool, async (tx) => {
      const r = await tx.query(
        `UPDATE appointments a SET status = 'cancelled', cancelled_at = now()
           FROM appointment_slots s WHERE s.id = a.slot_id AND s.api_id = $1 AND a.status = 'booked'`,
        [id],
      );
      if (r.rowCount !== 1) return false;
      await tx.query("UPDATE appointment_slots SET status = 'open', booked_patient_id = NULL, version = version + 1 WHERE api_id = $1", [id]);
      return true;
    });
  }
}

/** Synthetic NPIs for the lab clinicians (10 digits, not real). */
const CLINICIANS: ReadonlyArray<[handle: string, npi: string, name: string]> = [
  ['c-reyes', '1000000001', 'Dr. Ana Reyes (synthetic)'],
  ['c-okafor', '1000000002', 'Dr. Femi Okafor (synthetic)'],
  ['c-nakamura', '1000000003', 'Dr. Kenji Nakamura (synthetic)'],
];

/**
 * Load what the API's scheduling needs into the schema, idempotently: the clinicians,
 * the patient directory (by api_id), and the deterministic slot seed. Existing rows
 * (and bookings) are left alone, so every API instance can run it at boot.
 *
 * Every instance runs this at boot, possibly at the SAME moment. The first version used
 * `ON CONFLICT (handle) DO NOTHING` and two instances booting together failed: the other
 * instance's in-flight row tripped the *npi* unique index, which that clause doesn't
 * arbitrate (found by tests/db/ch17-concurrency.test.ts). Now: one seeder at a time (a
 * transaction-scoped advisory lock), and conflict clauses that cover every unique index.
 */
export async function ensureSchedulingReferenceData(pool: pg.Pool, directory: Store): Promise<void> {
  await withTransaction(pool, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('pulsely.scheduling.reference-data'))");
    for (const [handle, npi, name] of CLINICIANS) {
      await tx.query('INSERT INTO providers (handle, npi, full_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [handle, npi, name]);
    }
    for (const p of directory.listPatients()) {
      await tx.query('INSERT INTO patients (mrn, full_name, date_of_birth, api_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [p.mrn, p.name, p.birthDate, p.id]);
      await tx.query('UPDATE patients SET api_id = $2 WHERE mrn = $1 AND api_id IS NULL', [p.mrn, p.id]); // a pre-existing chart (Ch 15 rows) gets its API id
    }
    for (const s of seedSlots()) {
      await tx.query(
        `INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes, api_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`, // already seeded (by api_id), or the instant is taken (provider, start): leave it
        [s.providerId, s.start, s.durationMinutes, s.id],
      );
    }
  });
}
