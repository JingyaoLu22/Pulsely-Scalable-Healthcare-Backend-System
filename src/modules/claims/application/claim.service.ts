/**
 * ClaimService: the use case "submit a claim", and the claim reads (Ch 14,
 * hexagonal per ADR-014). It depends on FOUR PORTS and a clock, all handed in
 * through the constructor; it imports no framework, no vendor, no storage.
 * That is what makes the signed-before-billed rule testable in about a millisecond
 * with fakes (tests/nest/ch14-claims-hexagonal.test.ts), the test the book's §1
 * handler made impossible.
 */
import type { ValidatedClaim } from '../../../v1/contracts/claims.js';
import type { Actor } from '../../../v1/domain/actors.js';
import { draftClaim, markSubmitted, type Claim } from '../../../v1/domain/claims.js';
import { isBillable } from '../../../v1/domain/encounters.js';
import type { ClaimId, EncounterId } from '../../../v1/domain/ids.js';
import type { Clock } from '../../shared/clock.js';
import { ClaimNotFoundError, EncounterNotSignedError, NotRenderingProviderError, UnknownEncounterError } from '../domain/errors.js';
import type { ClaimRepository, ClearinghouseGateway, EncounterLedger, Notifier } from '../domain/ports.js';

export class ClaimService {
  constructor(
    private readonly claims: ClaimRepository,
    private readonly clearinghouse: ClearinghouseGateway,
    private readonly encounters: EncounterLedger,
    private readonly notifier: Notifier,
    private readonly clock: Clock,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /**
   * Check the rules, transmit, record, mark the encounter billed, notify.
   * Order of the checks is part of the contract: unknown (422) → not yours to bill
   * (403) → not signed (409). Only a claim that passed all three costs a clearinghouse call.
   */
  async submit(actor: Actor, input: ValidatedClaim): Promise<Claim> {
    const encounter = await this.encounters.find(input.encounterId);
    if (!encounter || !actor.careTeam.has(encounter.patientId)) throw new UnknownEncounterError();
    if (encounter.providerId !== actor.providerId) throw new NotRenderingProviderError();
    if (!isBillable(encounter)) throw new EncounterNotSignedError(encounter.status);
    const draft = draftClaim(input, encounter, actor.providerId, this.clock.now());
    const { ref } = await this.clearinghouse.submit(draft); // ← the await a retry can arrive during (idempotency: the adapter's job)
    const claim = markSubmitted(draft, ref);
    await this.claims.add(claim);
    await this.encounters.markBilled(encounter.id);
    try {
      await this.notifier.claimSubmitted(claim);
    } catch (err) {
      // the port is the seam that contains a messaging outage: the claim is already submitted and recorded
      this.log(`[claims] notifier failed for claim=${claim.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return claim;
  }

  /** A claim on the caller's care team, else ClaimNotFoundError (not yours ≡ absent). */
  async visible(actor: Actor, id: ClaimId): Promise<Claim> {
    const claim = await this.claims.get(id);
    if (!claim || !actor.careTeam.has(claim.patientId)) throw new ClaimNotFoundError();
    return claim;
  }

  async forEncounter(id: EncounterId): Promise<readonly Claim[]> {
    return this.claims.listForEncounter(id);
  }
}
