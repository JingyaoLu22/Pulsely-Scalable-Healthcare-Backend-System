/**
 * In-memory encounters and claims for v1 (Ch 9). Same deliberate naivety as v0's
 * store (per-process, lost on restart); the Postgres clinical core is Part IV.
 * Keyed by branded ids, so a ClaimId cannot be used to look up an encounter.
 */
import type { Claim } from './domain/claims.js';
import type { Encounter } from './domain/encounters.js';
import type { ClaimId, EncounterId } from './domain/ids.js';

export interface ClinicalStore {
  addEncounter(e: Encounter): void;
  getEncounter(id: EncounterId): Encounter | undefined;
  addClaim(c: Claim): void;
  getClaim(id: ClaimId): Claim | undefined;
}

export function createClinicalStore(): ClinicalStore {
  const encounters = new Map<EncounterId, Encounter>();
  const claims = new Map<ClaimId, Claim>();
  return {
    addEncounter: (e) => void encounters.set(e.id, e),
    getEncounter: (id) => encounters.get(id),
    addClaim: (c) => void claims.set(c.id, c),
    getClaim: (id) => claims.get(id),
  };
}
