/**
 * The Claims domain's own failure vocabulary (Ch 14 §5: "domain code throws domain
 * exceptions; the filter is the only place that knows they map to 409 and 404").
 * No HTTP here: src/modules/claims/http/problems.ts maps each to a problem type.
 */
import type { EncounterStatus } from '../../../v1/domain/encounters.js';

export abstract class ClaimsDomainError extends Error {
  abstract readonly code: 'unknown-encounter' | 'not-rendering-provider' | 'encounter-not-signed' | 'claim-not-found';
}

/** The encounter doesn't exist, or isn't on the caller's care team (they read the same). */
export class UnknownEncounterError extends ClaimsDomainError {
  readonly code = 'unknown-encounter';
  constructor() {
    super('no such encounter');
  }
}

/** Visible, but not yours to bill: only the rendering provider bills an encounter. */
export class NotRenderingProviderError extends ClaimsDomainError {
  readonly code = 'not-rendering-provider';
  constructor() {
    super('only the rendering provider may bill this encounter');
  }
}

/** Signed-before-billed: the note has not been attested. */
export class EncounterNotSignedError extends ClaimsDomainError {
  readonly code = 'encounter-not-signed';
  constructor(readonly status: EncounterStatus) {
    super(`the encounter is ${status}: sign the note before billing it`);
  }
}

export class ClaimNotFoundError extends ClaimsDomainError {
  readonly code = 'claim-not-found';
  constructor() {
    super('no such claim');
  }
}
