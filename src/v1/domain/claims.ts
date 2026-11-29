/**
 * The claim ENTITY and the money arithmetic. These functions take a
 * `ValidatedClaim`: they COMPILE ONLY with the gate's output. A raw body, or an
 * object literal of the right shape, is rejected by the type checker
 * (tests/v1/boundary-types.test.ts proves it with @ts-expect-error).
 */
import type { ValidatedClaim } from '../contracts/claims.js';
import type { Encounter } from './encounters.js';
import { newClaimId, type ClaimId, type EncounterId, type PatientId, type ProviderId } from './ids.js';

/** A claim before the clearinghouse has accepted it. */
export interface ClaimDraft {
  readonly id: ClaimId;
  readonly encounterId: EncounterId;
  readonly patientId: PatientId;
  readonly cptCode: string;
  readonly units: number;
  readonly chargeAmountCents: number;
  readonly totalCents: number;
  readonly status: 'draft';
  readonly createdBy: ProviderId;
  readonly createdAt: Date;
}

/**
 * Where a claim can be, after submission (Ch 12: the clearinghouse tells us, by
 * webhook). Monotonic: submitted → accepted → paid | denied; paid and denied are
 * terminal. Webhooks arrive AT LEAST ONCE and in ANY ORDER, so a transition that
 * would go backwards (a late "accepted" after "paid") is ignored, not applied.
 */
export const CLAIM_STATUSES = ['submitted', 'accepted', 'paid', 'denied'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
const RANK: Readonly<Record<ClaimStatus, number>> = { submitted: 0, accepted: 1, paid: 2, denied: 2 };

/** What Pulsely records: a claim the clearinghouse accepted (Ch 10), and what the payer decided (Ch 12). */
export interface Claim extends Omit<ClaimDraft, 'status'> {
  readonly status: ClaimStatus;
  readonly clearinghouseRef: string;
  /** Set when paid (the remittance), else null. */
  readonly paidAmountCents: number | null;
}

/** The next state, or null when the event must not change anything (a duplicate, a late arrival, a terminal claim). */
export function transitionClaim(c: Claim, to: Exclude<ClaimStatus, 'submitted'>, paidAmountCents: number | null): Claim | null {
  if (RANK[to] <= RANK[c.status]) return null; // never backwards, never sideways out of a terminal state
  return { ...c, status: to, paidAmountCents: to === 'paid' ? paidAmountCents : null };
}

/**
 * The line that produced NaN in the book's §1 incident. Here both operands are
 * guaranteed integers by the type (and the schema behind it): ≤ 10,000,000 × ≤ 999
 * stays far below 2^53, so the product is exact.
 */
export function totalCents(claim: ValidatedClaim): number {
  return claim.chargeAmountCents * claim.units;
}

export function draftClaim(claim: ValidatedClaim, encounter: Encounter, actor: ProviderId, now: Date): ClaimDraft {
  return {
    id: newClaimId(),
    encounterId: encounter.id,
    patientId: encounter.patientId,
    cptCode: claim.cptCode,
    units: claim.units,
    chargeAmountCents: claim.chargeAmountCents,
    totalCents: totalCents(claim),
    status: 'draft',
    createdBy: actor,
    createdAt: now,
  };
}

export function markSubmitted(draft: ClaimDraft, clearinghouseRef: string): Claim {
  return { ...draft, status: 'submitted', clearinghouseRef, paidAmountCents: null };
}
