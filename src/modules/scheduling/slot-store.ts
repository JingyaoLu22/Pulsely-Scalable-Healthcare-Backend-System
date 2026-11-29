/**
 * The scheduling module's storage PORT (Ch 17). Two adapters:
 *   InMemorySlotStore   one process's Map: check-then-set can't interleave inside ONE
 *                       process (run-to-completion), and is wrong across two (each has its own)
 *   PostgresSlotStore   the database decides (src/modules/scheduling/postgres-slot-store.ts)
 * `book` and `cancel` are ATOMIC in both: the port's contract, not a hope.
 */
import type { ClinicalStore } from '../../v1/clinical-store.js';
import type { ProviderId } from '../../v1/domain/ids.js';
import type { Booking, Slot, SlotId } from '../../v1/domain/slots.js';

export interface SlotFilter {
  providerId: ProviderId | undefined;
  available: 'true' | 'false' | undefined;
}

export interface SlotStore {
  list(f: SlotFilter): Promise<Slot[]>;
  get(id: SlotId): Promise<Slot | undefined>;
  /** Book an OPEN slot atomically. `won: false` → someone else holds it; `slot` is the current state. */
  book(id: SlotId, booking: Booking): Promise<{ won: boolean; slot: Slot | undefined }>;
  /** Cancel the live booking atomically. false → there was none. */
  cancel(id: SlotId): Promise<boolean>;
}

export class InMemorySlotStore implements SlotStore {
  constructor(private readonly store: ClinicalStore) {}
  async list(f: SlotFilter): Promise<Slot[]> {
    return this.store.listSlots().filter((s) => (f.providerId === undefined || s.providerId === f.providerId) && (f.available === undefined || (s.booking === null) === (f.available === 'true')));
  }
  async get(id: SlotId): Promise<Slot | undefined> {
    return this.store.getSlot(id);
  }
  async book(id: SlotId, booking: Booking) {
    const slot = this.store.getSlot(id); // no await between this read and the save: atomic in ONE process only
    if (!slot || slot.booking) return { won: false, slot };
    const booked = { ...slot, booking };
    this.store.saveSlot(booked);
    return { won: true, slot: booked };
  }
  async cancel(id: SlotId): Promise<boolean> {
    const slot = this.store.getSlot(id);
    if (!slot?.booking) return false;
    this.store.saveSlot({ ...slot, booking: null });
    return true;
  }
}
