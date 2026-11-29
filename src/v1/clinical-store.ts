/**
 * In-memory encounters, claims, appointment slots and orders for v1 (Ch 9-11). Same
 * deliberate naivety as v0's store (per process, lost on restart); the Postgres
 * clinical core is Part IV. Keyed by branded ids, so a ClaimId cannot be used to
 * look up an encounter. Entities are immutable values: an update REPLACES them.
 */
import type { Claim } from './domain/claims.js';
import type { Encounter } from './domain/encounters.js';
import type { ClaimId, EncounterId } from './domain/ids.js';
import { seedOrders, type Order, type OrderId } from './domain/orders.js';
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
  listClaims(): Claim[];
  getSlot(id: SlotId): Slot | undefined;
  saveSlot(s: Slot): void;
  listSlots(): Slot[];
  /** Seeded, read-only in Ch 11. Unordered: every list endpoint states its own sort (keyset needs an explicit total order). */
  listOrders(): Order[];
  getOrder(id: OrderId): Order | undefined;
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function createClinicalStore(): ClinicalStore {
  const encounters = new Map<EncounterId, Encounter>();
  const claims = new Map<ClaimId, Claim>();
  const slots = new Map<SlotId, Slot>(seedSlots().map((s) => [s.id, s]));
  const orders = new Map<OrderId, Order>(seedOrders().map((o) => [o.id, o]));
  return {
    addEncounter: (e) => void encounters.set(e.id, e),
    getEncounter: (id) => encounters.get(id),
    saveEncounter: (e) => void encounters.set(e.id, e),
    listEncounters: () => [...encounters.values()].sort(byId),
    addClaim: (c) => void claims.set(c.id, c),
    getClaim: (id) => claims.get(id),
    listClaims: () => [...claims.values()].sort(byId),
    getSlot: (id) => slots.get(id),
    saveSlot: (s) => void slots.set(s.id, s),
    listSlots: () => [...slots.values()].sort(byId),
    listOrders: () => [...orders.values()],
    getOrder: (id) => orders.get(id),
  };
}
