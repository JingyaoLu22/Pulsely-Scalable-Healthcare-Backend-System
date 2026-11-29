/**
 * POST /claims: request and response CONTRACTS (Ch 9 Ex 1). They are DTOs, the
 * promise made to the outside world, deliberately separate from the domain
 * entity (`domain/claims.ts`) and mapped explicitly, field by field.
 *
 * The request schema is the single source of truth: the static type is INFERRED
 * from it (`z.infer`), so the check and the type cannot drift, and `.brand()`
 * makes the parsed value a `ValidatedClaim`, a type nothing but this schema can produce.
 */
import { z } from 'zod';
import type { Claim } from '../domain/claims.js';
import { EncounterIdSchema } from '../domain/ids.js';

/**
 * Units: a JSON integer, or a string of 1-3 decimal digits from a sloppy client.
 * NOT the book's `z.coerce.number()`: that is `Number(x)`, which also accepts
 * `true` (→1), `"0x10"` (→16), `"1e2"` (→100) and `[3]` (→3). Evidence: labs/ch09/zod-probe.ts.
 */
export const Units = z
  .union([z.number(), z.string().regex(/^\d{1,3}$/).transform(Number)])
  .pipe(z.number().int().min(1).max(999));

/**
 * Money is NEVER coerced. `"150.00"` is rejected at the gate. Coercing it would
 * give 150 CENTS ($1.50) for a $150.00 charge, a silent 100× undercharge, which
 * is worse than the NaN of the book's §1 incident because nothing downstream can tell.
 */
export const ChargeAmountCents = z.number().int().positive().max(10_000_000); // ≤ $100,000.00 per unit

/** CPT/HCPCS-shaped procedure code: 4 digits + 1 digit or letter. Anchored and linear. */
export const CptCode = z.string().regex(/^\d{4}[0-9A-Z]$/, 'expected a 5-character CPT code like 99213');

export const CreateClaimRequest = z
  .strictObject({
    // strict: unknown keys (role, createdBy, totalCents, __proto__ …) are REJECTED, not ignored
    encounterId: EncounterIdSchema,
    cptCode: CptCode,
    units: Units,
    chargeAmountCents: ChargeAmountCents,
  })
  .brand<'ValidatedClaim'>();

/** The ONLY producer of this type is CreateClaimRequest.parse/safeParse. */
export type ValidatedClaim = z.output<typeof CreateClaimRequest>;

/** What clients see. No createdBy, no patient id: the DTO is the disclosure boundary. */
export interface ClaimResponse {
  id: string;
  encounterId: string;
  cptCode: string;
  units: number;
  chargeAmountCents: number;
  totalCents: number;
  status: Claim['status'];
  clearinghouseRef: string;
  /** Ch 12 (additive): set once the payer has paid (from the clearinghouse webhook). */
  paidAmountCents: number | null;
  createdAt: string;
}

export function toClaimResponse(c: Claim): ClaimResponse {
  return {
    id: c.id,
    encounterId: c.encounterId,
    cptCode: c.cptCode,
    units: c.units,
    chargeAmountCents: c.chargeAmountCents,
    totalCents: c.totalCents,
    status: c.status,
    clearinghouseRef: c.clearinghouseRef,
    paidAmountCents: c.paidAmountCents,
    createdAt: c.createdAt.toISOString(),
  };
}
