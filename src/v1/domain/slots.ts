/**
 * Appointment slots (Ch 10): provider availability, and the booking that fills
 * one. The public representation says only whether a slot is FREE. Who booked it
 * is PHI and lives behind /appointment-slots/{id}/booking.
 *
 * Double-booking: in ONE v1 process, check-then-set on this Map cannot interleave
 * (run-to-completion, no await in between), so a slot can't be booked twice here.
 * With a database and several instances it can, and Ch 17 shows the race and
 * fixes it with transactions and constraints.
 */
import { z } from 'zod';
import { ProviderIdSchema, type PatientId, type ProviderId } from './ids.js';

export const SlotIdSchema = z.string().regex(/^slot-\d{4}$/, 'expected a slot id like slot-0001').brand<'SlotId'>();
export type SlotId = z.infer<typeof SlotIdSchema>;

export interface Booking {
  readonly patientId: PatientId;
  readonly bookedBy: ProviderId;
  readonly bookedAt: Date;
}

export interface Slot {
  readonly id: SlotId;
  readonly providerId: ProviderId;
  readonly start: Date;
  readonly durationMinutes: number;
  readonly booking: Booking | null;
}

/** Synthetic availability: two providers × 3 days × 6 half-hour slots from 14:00Z. */
export function seedSlots(): Slot[] {
  const slots: Slot[] = [];
  let n = 1;
  for (const provider of ['c-reyes', 'c-okafor']) {
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      for (let i = 0; i < 6; i++) {
        const start = new Date(`${day}T14:00:00Z`);
        start.setUTCMinutes(i * 30);
        slots.push({
          id: SlotIdSchema.parse(`slot-${String(n++).padStart(4, '0')}`),
          providerId: ProviderIdSchema.parse(provider),
          start,
          durationMinutes: 30,
          booking: null,
        });
      }
    }
  }
  return slots;
}
