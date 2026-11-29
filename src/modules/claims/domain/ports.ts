/**
 * The Claims module's PORTS (Ch 14, ADR-014: Claims is the hexagonal module).
 * Interfaces the INSIDE owns: the clearinghouse vendor, the storage technology and
 * the alerting module are made to fit these, never the reverse.
 *
 * TypeScript erases interfaces, so the container cannot find a port by its type.
 * Each port gets a runtime stand-in: a symbol TOKEN (book §4, "the erasure tax").
 * Symbols are plain JavaScript: this file imports no framework.
 */
import type { Claim, ClaimDraft } from '../../../v1/domain/claims.js';
import type { Encounter } from '../../../v1/domain/encounters.js';
import type { ClaimId, EncounterId } from '../../../v1/domain/ids.js';

/** Where claims live: in memory today (the ClinicalStore), Postgres in Part IV. Async so the port fits either. */
export interface ClaimRepository {
  add(claim: Claim): Promise<void>;
  get(id: ClaimId): Promise<Claim | undefined>;
  listForEncounter(id: EncounterId): Promise<readonly Claim[]>;
}

/** Transmits a claim to the payer's clearinghouse (an 837 in real life). */
export interface ClearinghouseGateway {
  submit(draft: ClaimDraft): Promise<{ ref: string }>;
}

/** What Claims needs to know about encounters, and the one thing it does to them. */
export interface EncounterLedger {
  find(id: EncounterId): Promise<Encounter | undefined>;
  /** The first submitted claim moves a signed encounter to `billed`. */
  markBilled(id: EncounterId): Promise<void>;
}

/** Tells the billing worklist. BEST EFFORT: its outage never fails a submitted claim. */
export interface Notifier {
  claimSubmitted(claim: Claim): Promise<void>;
}

export const CLAIM_REPOSITORY = Symbol('ClaimRepository');
export const CLEARINGHOUSE_GATEWAY = Symbol('ClearinghouseGateway');
export const ENCOUNTER_LEDGER = Symbol('EncounterLedger');
export const NOTIFIER = Symbol('Notifier');
