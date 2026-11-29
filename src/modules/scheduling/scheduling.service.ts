/** SchedulingService (plain-layered): appointment slots and their booking. */
import { ProblemError } from '../../lib/problem.js';
import type { ClinicalStore } from '../../v1/clinical-store.js';
import type { BookSlotRequest } from '../../v1/contracts/scheduling.js';
import type { Actor } from '../../v1/domain/actors.js';
import type { ProviderId } from '../../v1/domain/ids.js';
import { SlotIdSchema, type Booking, type Slot } from '../../v1/domain/slots.js';
import type { z } from 'zod';
import type { Clock } from '../shared/clock.js';
import { idOr404, notFound, unknownRef } from '../shared/errors.js';
import type { PatientsService } from '../patients/patients.service.js';

export type BookedSlot = Slot & { booking: Booking };

export class SchedulingService {
  constructor(
    private readonly store: ClinicalStore,
    private readonly patients: PatientsService,
    private readonly clock: Clock,
  ) {}

  list(filter: { providerId: ProviderId | undefined; available: 'true' | 'false' | undefined }): Slot[] {
    return this.store
      .listSlots()
      .filter((s) => (filter.providerId === undefined || s.providerId === filter.providerId) && (filter.available === undefined || (s.booking === null) === (filter.available === 'true')));
  }

  get(rawId: string): Slot {
    const s = this.store.getSlot(idOr404(SlotIdSchema, rawId, 'slot'));
    if (!s) throw notFound('slot');
    return s;
  }

  bookingOf(actor: Actor, rawId: string): BookedSlot {
    const slot = this.get(rawId);
    if (!slot.booking || !actor.careTeam.has(slot.booking.patientId)) throw notFound('booking');
    return { ...slot, booking: slot.booking };
  }

  /** PUT is IDEMPOTENT: the same booking again is a 200 with nothing changed; another patient's is a 409. */
  book(actor: Actor, rawId: string, input: z.output<typeof BookSlotRequest>): { created: boolean; slot: BookedSlot } {
    // no await from here to saveSlot(): check-then-set cannot interleave in one process
    const slot = this.get(rawId);
    if (!this.patients.canReference(actor, input.patientId)) throw unknownRef('patientId', 'unknown_patient', 'no such patient');
    if (slot.booking) {
      if (slot.booking.patientId === input.patientId) return { created: false, slot: { ...slot, booking: slot.booking } };
      throw new ProblemError('slot-unavailable', `${slot.id} is already booked`);
    }
    const booked = { ...slot, booking: { patientId: input.patientId, bookedBy: actor.providerId, bookedAt: this.clock.now() } };
    this.store.saveSlot(booked);
    return { created: true, slot: booked };
  }

  cancel(actor: Actor, rawId: string): void {
    const slot = this.bookingOf(actor, rawId); // second DELETE: 404, same state
    this.store.saveSlot({ ...slot, booking: null });
  }
}
