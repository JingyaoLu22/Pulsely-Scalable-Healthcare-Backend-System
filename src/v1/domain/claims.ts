/**
 * The claim ENTITY and the money arithmetic. These functions take a
 * `ValidatedClaim`: they COMPILE ONLY with the gate's output. A raw body, or an
 * object literal of the right shape, is rejected by the type checker
 * (tests/v1/boundary-types.test.ts proves it with @ts-expect-error).
 */
import type { ValidatedClaim } from '../contracts/claims.js';
import type { Encounter } from './encounters.js';
import { newClaimId, type ClaimId, type EncounterId, type PatientId, type ProviderId } from './ids.js';

export interface Claim {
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
 * The line that produced NaN in the book's §1 incident. Here both operands are
 * guaranteed integers by the type (and the schema behind it): ≤ 10,000,000 × ≤ 999
 * stays far below 2^53, so the product is exact.
 */
export function totalCents(claim: ValidatedClaim): number {
  return claim.chargeAmountCents * claim.units;
}

export function draftClaim(claim: ValidatedClaim, encounter: Encounter, actor: ProviderId, now: Date): Claim {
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
