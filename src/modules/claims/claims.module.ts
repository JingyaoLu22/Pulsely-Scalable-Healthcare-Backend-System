/**
 * ClaimsModule (Ch 14 Ex 2, HEXAGONAL per ADR-014). The module is the DI boundary:
 *
 *   ports (domain/ports.ts)     ClaimRepository · ClearinghouseGateway · EncounterLedger · Notifier
 *   bound here, by TOKEN        CLAIM_REPOSITORY → InMemoryClaimRepository (Postgres: Part IV)
 *                               CLEARINGHOUSE_GATEWAY → StubClearinghouseAdapter
 *                               ENCOUNTER_LEDGER → EncountersLedgerAdapter (over EncountersModule's export)
 *                               NOTIFIER → AlertsNotifierAdapter (over AlertsModule's export)
 *   use case                    ClaimService(4 ports, clock, log): built from tokens only
 *   inbound adapters            ClaimsController (HTTP), ClaimWebhookController (the clearinghouse's callback)
 *
 * A test swaps any port with `.overrideProvider(TOKEN).useValue(fake)` and never
 * touches storage or the network (tests/nest/ch14-claims-hexagonal.test.ts).
 * Adapters and the service are plain classes (no decorators), so they are bound
 * with useFactory; the book's `useClass` needs @Injectable + @Inject on the class.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Param, Req, Res, type Provider } from '@nestjs/common';
import type { z } from 'zod';
import { ProblemError } from '../../lib/problem.js';
import type { Clearinghouse } from '../../v1/clearinghouse.js';
import type { ClinicalStore } from '../../v1/clinical-store.js';
import { CreateClaimRequest, toClaimResponse, type ValidatedClaim } from '../../v1/contracts/claims.js';
import type { CursorCodec } from '../../v1/cursor.js';
import { subjectOf, type Actor } from '../../v1/domain/actors.js';
import { ClaimIdSchema } from '../../v1/domain/ids.js';
import { sendJson } from '../../v1/http.js';
import type { IdempotencyStore } from '../../v1/idempotency.js';
import { CLAIM_SORTS, ClaimList, NO_QUERY, NO_STORE, versionPrefix, writeStored } from '../../v1/resources.js';
import { SIGNATURE_HEADER } from '../../v1/webhooks.js';
import { CONTRACT, pageRequest } from '../../nest/http/contract.js';
import { JsonBody, RawBody, ValidQuery } from '../../nest/http/pipes.js';
import { Clinician, Public, Roles, Route } from '../../nest/http/route.js';
import { CLEARINGHOUSE_VENDOR, CLINICAL_STORE, CLOCK, CURSORS, IDEMPOTENCY, LOG, WEBHOOK_RECEIVER } from '../../nest/tokens.js';
import { AlertsModule } from '../alerts/alerts.module.js';
import { AlertsService } from '../alerts/alerts.service.js';
import { EncountersModule } from '../encounters/encounters.module.js';
import { EncountersService } from '../encounters/encounters.service.js';
import type { Clock } from '../shared/clock.js';
import { idOr404 } from '../shared/errors.js';
import { pageOf } from '../shared/paging.js';
import { ClaimService } from './application/claim.service.js';
import { CLAIM_REPOSITORY, CLEARINGHOUSE_GATEWAY, ENCOUNTER_LEDGER, NOTIFIER, type ClaimRepository, type ClearinghouseGateway, type EncounterLedger, type Notifier } from './domain/ports.js';
import { submitIdempotently } from './http/submit.js';
import { receiveClaimWebhook, type WebhookReceiver } from './http/webhook-intake.js';
import { AlertsNotifierAdapter, EncountersLedgerAdapter, InMemoryClaimRepository, StubClearinghouseAdapter } from './infra/adapters.js';

@Controller(CONTRACT)
export class ClaimsController {
  constructor(
    @Inject(ClaimService) private readonly claims: ClaimService,
    @Inject(EncountersService) private readonly encounters: EncountersService,
    @Inject(IDEMPOTENCY) private readonly idempotency: IdempotencyStore,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Route('GET', '/claims', { cost: 2 })
  @Roles('clinician')
  async list(@Clinician() actor: Actor, @ValidQuery(ClaimList) q: z.output<typeof ClaimList>, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const encounter = await this.encounters.visible(actor, q.encounterId);
    const rows = await this.claims.forEncounter(encounter.id);
    sendJson(res, 200, pageOf(this.cursors, pageRequest(req, q), rows, { name: q.sort, spec: CLAIM_SORTS[q.sort] }, { encounterId: encounter.id }, subjectOf(actor), toClaimResponse), NO_STORE);
  }

  @Route('GET', '/claims/{claimId}')
  @Roles('clinician')
  async get(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('claimId') id: string, @Res() res: ServerResponse): Promise<void> {
    sendJson(res, 200, toClaimResponse(await this.claims.visible(actor, idOr404(ClaimIdSchema, id, 'claim'))), NO_STORE);
  }

  /**
   * Submit. The body is validated by the pipe BEFORE this runs (server-owned fields
   * such as status or clearinghouseRef are unknown keys of a strict schema: 422).
   * Money write: fail CLOSED if the limiter can't be consulted (ADR-011 b).
   */
  @Route('POST', '/claims', { onLimiterFailure: 'closed' })
  @Roles('clinician')
  async submit(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @JsonBody(CreateClaimRequest) claim: ValidatedClaim, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { stored, replayed } = await submitIdempotently({
      idempotency: this.idempotency,
      principal: actor.providerId,
      keyHeader: req.headers['idempotency-key'],
      raw: claim,
      run: async () => {
        const submitted = await this.claims.submit(actor, claim);
        return { status: 201, headers: { Location: `${versionPrefix(req)}/claims/${submitted.id}`, ...NO_STORE }, body: toClaimResponse(submitted) };
      },
    });
    writeStored(res, stored, replayed);
  }
}

/** The clearinghouse calls US (ADR-012b): a second inbound adapter of the same module. */
@Controller(CONTRACT)
export class ClaimWebhookController {
  constructor(
    @Inject(WEBHOOK_RECEIVER) private readonly receiver: WebhookReceiver | null,
    @Inject(CLINICAL_STORE) private readonly clinical: ClinicalStore,
  ) {}

  @Route('POST', '/webhooks/claims', { budget: 'write', onLimiterFailure: 'closed', anonTier: 'partner' })
  @Public() // authenticated by its HMAC signature, not by a session
  receive(@ValidQuery(NO_QUERY) _q: unknown, @RawBody() raw: Buffer, @Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    if (!this.receiver) throw new ProblemError('service-unavailable', 'the claim webhook receiver is not configured', {}, { 'Retry-After': '300' });
    const header = req.headers[SIGNATURE_HEADER];
    const { status, body } = receiveClaimWebhook(this.receiver, raw, req.headers, typeof header === 'string' ? header : undefined, req.socket.remoteAddress ?? '?', (id) => Boolean(this.clinical.getClaim(id)));
    sendJson(res, status, body, NO_STORE);
  }
}

/** The use case and its four port bindings (exported so a test can build JUST this and override the ports). */
export const CLAIMS_USE_CASE: Provider[] = [
  { provide: CLAIM_REPOSITORY, useFactory: (store: ClinicalStore): ClaimRepository => new InMemoryClaimRepository(store), inject: [CLINICAL_STORE] },
  { provide: CLEARINGHOUSE_GATEWAY, useFactory: (vendor: Clearinghouse): ClearinghouseGateway => new StubClearinghouseAdapter(vendor), inject: [CLEARINGHOUSE_VENDOR] },
  { provide: ENCOUNTER_LEDGER, useFactory: (encounters: EncountersService): EncounterLedger => new EncountersLedgerAdapter(encounters), inject: [EncountersService] },
  { provide: NOTIFIER, useFactory: (alerts: AlertsService, clock: Clock): Notifier => new AlertsNotifierAdapter(alerts, () => clock.now()), inject: [AlertsService, CLOCK] },
  {
    provide: ClaimService,
    useFactory: (repo: ClaimRepository, gateway: ClearinghouseGateway, ledger: EncounterLedger, notifier: Notifier, clock: Clock, log: (line: string) => void) =>
      new ClaimService(repo, gateway, ledger, notifier, clock, log),
    inject: [CLAIM_REPOSITORY, CLEARINGHOUSE_GATEWAY, ENCOUNTER_LEDGER, NOTIFIER, CLOCK, LOG],
  },
];

@Module({
  imports: [EncountersModule, AlertsModule],
  providers: CLAIMS_USE_CASE,
  controllers: [ClaimsController, ClaimWebhookController],
  exports: [ClaimService],
})
export class ClaimsModule {}
