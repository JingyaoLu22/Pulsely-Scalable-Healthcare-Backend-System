/**
 * In-memory encounters, claims, appointment slots and orders for v1 (Ch 9-11). Same
 * deliberate naivety as v0's store (per process, lost on restart); the Postgres
 * clinical core is Part IV. Keyed by branded ids, so a ClaimId cannot be used to
 * look up an encounter. Entities are immutable values: an update REPLACES them.
 */
import type { Claim } from './domain/claims.js';
import type { Encounter } from './domain/encounters.js';
import type { ClaimId, EncounterId } from './domain/ids.js';
import { EncounterIdSchema, ProviderIdSchema } from './domain/ids.js';
import { seededUuidV7, seedOrders, type Order, type OrderId } from './domain/orders.js';
import { seedSlots, type Slot, type SlotId } from './domain/slots.js';

export interface ClinicalStore {
  addEncounter(e: Encounter): void;
  getEncounter(id: EncounterId): Encounter | undefined;
  /** Replace an encounter by id (PUT). */
  saveEncounter(e: Encounter): void;
  /** Sorted by id (the keyset order). */
  listEncounters(): Encounter[];
  addClaim(c: Claim): void;
  getClaim(id: ClaimId): Claim | undefined;
  /** Replace a claim by id (a status change from the clearinghouse, Ch 12). */
  saveClaim(c: Claim): void;
  /**
   * Post a remittance (Ch 12). IDEMPOTENT by event id: posting the same event twice
   * is posting it once (book §3, f(f(x)) = f(x)). Returns false when already posted.
   */
  postRemittance(r: Remittance): boolean;
  listRemittances(claimId: ClaimId): Remittance[];
  listClaims(): Claim[];
  getSlot(id: SlotId): Slot | undefined;
  saveSlot(s: Slot): void;
  listSlots(): Slot[];
  /** Seeded, read-only in Ch 11. Unordered: every list endpoint states its own sort (keyset needs an explicit total order). */
  listOrders(): Order[];
  getOrder(id: OrderId): Order | undefined;
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Ch 12: a deterministic WORKLIST: for each patient, upcoming visits that review
 * one of the patient's lab orders (the rounding app's screen). Off by default so
 * the earlier chapters' tests, which count encounters, see an empty store.
 */
export function seedWorklist(orders: readonly Order[]): Encounter[] {
  const out: Encounter[] = [];
  const base = Date.parse('2026-12-01T13:00:00.000Z');
  for (const patient of ['p-1001', 'p-1003', 'p-1002'] as const) {
    const labs = orders.filter((o) => o.patientId === patient && o.kind === 'lab');
    labs.slice(0, 12).forEach((lab, i) => {
      const scheduled = base + (out.length * 37 + i * 3) * 60_000;
      const created = Date.parse('2026-11-20T09:00:00.000Z') + out.length * 1000;
      out.push({
        id: EncounterIdSchema.parse(seededUuidV7(created, out.length)),
        patientId: lab.patientId,
        providerId: lab.orderedBy,
        reason: `Review ${lab.display.split(' [')[0]} result`,
        durationMinutes: 15,
        scheduledFor: new Date(scheduled),
        note: '',
        status: 'scheduled',
        createdAt: new Date(created),
        updatedAt: new Date(created),
        createdBy: ProviderIdSchema.parse(lab.orderedBy),
        version: 1,
        labOrderId: lab.id,
        signedAt: null,
      });
    });
  }
  return out;
}

/** A payment posted against a claim, from one clearinghouse event. */
export interface Remittance {
  readonly claimId: ClaimId;
  readonly eventId: string;
  readonly amountCents: number;
  readonly postedAt: Date;
}

export function createClinicalStore(o: { worklist?: boolean } = {}): ClinicalStore {
  const encounters = new Map<EncounterId, Encounter>();
  const remittances = new Map<string, Remittance>(); // event id → posting (the ledger's dedup key)
  const claims = new Map<ClaimId, Claim>();
  const slots = new Map<SlotId, Slot>(seedSlots().map((s) => [s.id, s]));
  const seeded = seedOrders();
  const orders = new Map<OrderId, Order>(seeded.map((ord) => [ord.id, ord]));
  if (o.worklist) for (const e of seedWorklist(seeded)) encounters.set(e.id, e);
  return {
    addEncounter: (e) => void encounters.set(e.id, e),
    getEncounter: (id) => encounters.get(id),
    saveEncounter: (e) => void encounters.set(e.id, e),
    listEncounters: () => [...encounters.values()].sort(byId),
    addClaim: (c) => void claims.set(c.id, c),
    getClaim: (id) => claims.get(id),
    saveClaim: (c) => void claims.set(c.id, c),
    postRemittance(r) {
      if (remittances.has(r.eventId)) return false;
      remittances.set(r.eventId, r);
      return true;
    },
    listRemittances: (claimId) => [...remittances.values()].filter((r) => r.claimId === claimId),
    listClaims: () => [...claims.values()].sort(byId),
    getSlot: (id) => slots.get(id),
    saveSlot: (s) => void slots.set(s.id, s),
    listSlots: () => [...slots.values()].sort(byId),
    listOrders: () => [...orders.values()],
    getOrder: (id) => orders.get(id),
  };
}
