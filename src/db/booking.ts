/**
 * Booking a slot under concurrency (Ch 17). A slot is finite inventory with one seat:
 * `status = 'open'` is the book's `capacity >= 1`. The write is two statements (the
 * slot's state + the appointment row), always in ONE transaction.
 *
 *   naive       read → check in the app → write. Atomic (a transaction) but NOT isolated
 *               enough: two copies both read 'open' and both book (lost update).
 *   atomic      the check moves INTO the write: UPDATE … WHERE status = 'open'. rowCount 1
 *               wins, 0 is "taken". The default (ADR-017).
 *   forUpdate   SELECT … FOR UPDATE takes the row lock at read time; for decisions that
 *               need several columns and real logic before the write.
 *   optimistic  no lock; UPDATE … WHERE version = $read; a lost race is a retry. Right for
 *               rarely-contended edits (charting), wrong for a hot slot (measured).
 * Underneath all of them: appointments_one_live_per_slot_idx, the constraint floor.
 */
import type pg from 'pg';
import { withTransaction } from './tx.js';
import { pgErrorOf, SQLSTATE } from './pool.js';

export interface BookArgs {
  /** internal appointment_slots.id */
  slotId: string;
  /** internal patients.id */
  patientId: string;
  /** internal providers.id of the booking clinician */
  bookedBy: string;
}
export type BookingOutcome = { kind: 'booked'; appointmentId: string; attempts: number } | { kind: 'unavailable'; attempts: number };
export type Strategy = 'naive' | 'atomic' | 'forUpdate' | 'optimistic';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const insertAppointment = async (tx: pg.PoolClient, a: BookArgs) =>
  (await tx.query<{ id: string }>('INSERT INTO appointments (slot_id, patient_id, booked_by) VALUES ($1, $2, $3) RETURNING id', [a.slotId, a.patientId, a.bookedBy])).rows[0]?.id ?? '';

/** The §1 handler, in a transaction (which is the point: a transaction alone doesn't fix it). `gapMs` = the app's work between read and write. */
export function bookNaive(pool: pg.Pool, a: BookArgs, gapMs = 0): Promise<BookingOutcome> {
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ status: string }>('SELECT status FROM appointment_slots WHERE id = $1', [a.slotId]);
    if (rows[0]?.status !== 'open') return { kind: 'unavailable', attempts: 1 };
    if (gapMs) await sleep(gapMs);
    await tx.query("UPDATE appointment_slots SET status = 'booked', booked_patient_id = $2, version = version + 1 WHERE id = $1", [a.slotId, a.patientId]);
    return { kind: 'booked', appointmentId: await insertAppointment(tx, a), attempts: 1 };
  });
}

export function bookAtomic(pool: pg.Pool, a: BookArgs): Promise<BookingOutcome> {
  return withTransaction(pool, async (tx) => {
    const won = await tx.query("UPDATE appointment_slots SET status = 'booked', booked_patient_id = $2, version = version + 1 WHERE id = $1 AND status = 'open' AND deleted_at IS NULL", [a.slotId, a.patientId]);
    if (won.rowCount !== 1) return { kind: 'unavailable', attempts: 1 };
    return { kind: 'booked', appointmentId: await insertAppointment(tx, a), attempts: 1 };
  });
}

export function bookForUpdate(pool: pg.Pool, a: BookArgs): Promise<BookingOutcome> {
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ status: string; deleted_at: Date | null }>('SELECT status, deleted_at FROM appointment_slots WHERE id = $1 FOR NO KEY UPDATE', [a.slotId]);
    const slot = rows[0];
    if (!slot || slot.status !== 'open' || slot.deleted_at) return { kind: 'unavailable', attempts: 1 }; // the "real logic" lives here, under the lock
    await tx.query("UPDATE appointment_slots SET status = 'booked', booked_patient_id = $2, version = version + 1 WHERE id = $1", [a.slotId, a.patientId]);
    return { kind: 'booked', appointmentId: await insertAppointment(tx, a), attempts: 1 };
  });
}

/** Optimistic with a bounded retry: read (no lock), then a write conditional on the version read. */
export async function bookOptimistic(pool: pg.Pool, a: BookArgs, maxAttempts = 5): Promise<BookingOutcome> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { rows } = await pool.query<{ status: string; version: number }>('SELECT status, version FROM appointment_slots WHERE id = $1', [a.slotId]);
    const seen = rows[0];
    if (!seen || seen.status !== 'open') return { kind: 'unavailable', attempts: attempt };
    const r = await withTransaction(pool, async (tx) => {
      const won = await tx.query("UPDATE appointment_slots SET status = 'booked', booked_patient_id = $2, version = version + 1 WHERE id = $1 AND version = $3", [a.slotId, a.patientId, seen.version]);
      return won.rowCount === 1 ? insertAppointment(tx, a) : null;
    });
    if (r !== null) return { kind: 'booked', appointmentId: r, attempts: attempt };
    await sleep(Math.random() * 2 * attempt); // someone moved the version: back off, re-read, try again
  }
  return { kind: 'unavailable', attempts: maxAttempts };
}

export const STRATEGIES: Readonly<Record<Strategy, (pool: pg.Pool, a: BookArgs) => Promise<BookingOutcome>>> = {
  naive: (p, a) => bookNaive(p, a),
  atomic: bookAtomic,
  forUpdate: bookForUpdate,
  optimistic: (p, a) => bookOptimistic(p, a),
};

/** A booking that lost to the constraint floor (23505 on the live-booking index) is an "unavailable", not a crash. */
export const isFloorRefusal = (err: unknown) => pgErrorOf(err)?.code === SQLSTATE.uniqueViolation && pgErrorOf(err)?.constraint === 'appointments_one_live_per_slot_idx';
