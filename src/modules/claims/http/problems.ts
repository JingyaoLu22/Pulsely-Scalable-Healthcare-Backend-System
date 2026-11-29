/**
 * Claims domain error → problem type (Ch 14): the ONE table that knows a domain
 * failure's HTTP status. Both chokepoints (node:http/Express `services.fail`, the
 * Nest exception filter) call `claimsProblem`, so the mapping can't drift.
 */
import { ProblemError } from '../../../lib/problem.js';
import { ClaimsDomainError } from '../domain/errors.js';
import { notFound, unknownRef } from '../../shared/errors.js';

export function claimsProblem(err: unknown): ProblemError | undefined {
  if (!(err instanceof ClaimsDomainError)) return undefined;
  switch (err.code) {
    case 'unknown-encounter':
      return unknownRef('encounterId', 'unknown_encounter', 'no such encounter');
    case 'not-rendering-provider':
      return new ProblemError('forbidden', err.message); // visible but not yours to bill: the one place 403 is honest
    case 'encounter-not-signed':
      return new ProblemError('encounter-not-signed', err.message);
    case 'claim-not-found':
      return notFound('claim');
  }
}
