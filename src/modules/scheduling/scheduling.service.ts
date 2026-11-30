/**
 * SchedulingService (plain-layered): appointment slots and their booking, over the
 * SlotStore port (Ch 17: in memory or Postgres). The PUT semantics live here, the
 * atomicity lives in the store: two concurrent PUTs for different patients → one 201,
 * one 409; for the SAME patient → 201 and 200 (idempotent), even when they race.
 */
import { ProblemError } from '../../lib/problem.js';
import type { BookSlotRequest } from '../../v1/contracts/scheduling.js';
import type { Actor } from '../../v1/domain/actors.js';
import type { ProviderId } from '../../v1/domain/ids.js';
import { SlotIdSchema, type Booking, type Slot } from '../../v1/domain/slots.js';
import type { z } from 'zod';
import type { Clock } from '../shared/clock.js';
import { idOr404, notFound, unknownRef } from '../shared/errors.js';
import type { PatientsService } from '../patients/patients.service.js';
import type { SlotStore } from './slot-store.js';

export type BookedSlot = Slot & { booking: Booking };
const isBooked = (s: Slot): s is BookedSlot => s.booking !== null;

export class SchedulingService {
  constructor(
    private readonly slots: SlotStore,
    private readonly patients: PatientsService,
    private readonly clock: Clock,
  ) {}

  list(filter: { providerId: ProviderId | undefined; available: 'true' | 'false' | undefined }): Promise<Slot[]> {
    return this.slots.list(filter);
  }

  async get(rawId: string): Promise<Slot> {
    const s = await this.slots.get(idOr404(SlotIdSchema, rawId, 'slot'));
    if (!s) throw notFound('slot');
    return s;
  }

  async bookingOf(actor: Actor, rawId: string): Promise<BookedSlot> {
    const slot = await this.get(rawId);
    if (!isBooked(slot) || !actor.careTeam.has(slot.booking.patientId)) throw notFound('booking');
    return slot;
  }

  /** PUT is IDEMPOTENT: the same booking again is a 200 with nothing changed; another patient's is a 409. */
  async book(actor: Actor, rawId: string, input: z.output<typeof BookSlotRequest>): Promise<{ created: boolean; slot: BookedSlot }> {
    const slot = await this.get(rawId);
    if (!(await this.patients.canReference(actor, input.patientId))) throw unknownRef('patientId', 'unknown_patient', 'no such patient');
    const settle = (current: Slot | undefined): { created: boolean; slot: BookedSlot } => {
      if (current && isBooked(current) && current.booking.patientId === input.patientId) return { created: false, slot: current };
      throw new ProblemError('slot-unavailable', `${slot.id} is already booked`);
    };
    if (slot.booking) return settle(slot);
    const r = await this.slots.book(slot.id, { patientId: input.patientId, bookedBy: actor.providerId, bookedAt: this.clock.now() });
    if (r.won && r.slot && isBooked(r.slot)) return { created: true, slot: r.slot };
    return settle(r.slot); // lost the race: judged against what actually won
  }

  async cancel(actor: Actor, rawId: string): Promise<void> {
    const slot = await this.bookingOf(actor, rawId); // second DELETE: 404, same state
    if (!(await this.slots.cancel(slot.id))) throw notFound('booking'); // cancelled concurrently by someone else
  }
}
