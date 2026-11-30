/**
 * The Claims module's OUTBOUND ADAPTERS (Ch 14): each makes something outside fit
 * a port the domain owns.
 *   InMemoryClaimRepository   ClaimRepository      over the in-memory ClinicalStore (Postgres adapter: Part IV)
 *   StubClearinghouseAdapter  ClearinghouseGateway over the stub clearinghouse "vendor" (Ch 10)
 *   EncountersLedgerAdapter   EncounterLedger      over the Encounters module's exported service
 *   AlertsNotifierAdapter     Notifier             over the Alerts module's exported service
 */
import type { AlertsService } from '../../alerts/alerts.service.js';
import type { EncountersService } from '../../encounters/encounters.service.js';
import type { Clearinghouse } from '../../../v1/clearinghouse.js';
import type { ClinicalStore } from '../../../v1/clinical-store.js';
import type { Claim, ClaimDraft } from '../../../v1/domain/claims.js';
import type { ClaimId, EncounterId } from '../../../v1/domain/ids.js';
import type { ClaimRepository, ClearinghouseGateway, EncounterLedger, Notifier } from '../domain/ports.js';

export class InMemoryClaimRepository implements ClaimRepository {
  constructor(private readonly store: ClinicalStore) {}
  async add(claim: Claim): Promise<void> {
    this.store.addClaim(claim);
  }
  async get(id: ClaimId): Promise<Claim | undefined> {
    return this.store.getClaim(id);
  }
  async listForEncounter(id: EncounterId): Promise<readonly Claim[]> {
    return this.store.listClaims().filter((c) => c.encounterId === id);
  }
}

export class StubClearinghouseAdapter implements ClearinghouseGateway {
  constructor(private readonly vendor: Clearinghouse) {}
  submit(draft: ClaimDraft): Promise<{ ref: string }> {
    return this.vendor.submit(draft.id);
  }
}

export class EncountersLedgerAdapter implements EncounterLedger {
  constructor(private readonly encounters: EncountersService) {}
  async find(id: EncounterId) {
    return this.encounters.find(id);
  }
  async markBilled(id: EncounterId): Promise<void> {
    await this.encounters.markBilled(id);
  }
}

export class AlertsNotifierAdapter implements Notifier {
  constructor(
    private readonly alerts: AlertsService,
    private readonly now: () => Date = () => new Date(),
  ) {}
  async claimSubmitted(claim: Claim): Promise<void> {
    this.alerts.raise({ kind: 'claim-submitted', claimId: claim.id, patientId: claim.patientId, at: this.now() });
  }
}
