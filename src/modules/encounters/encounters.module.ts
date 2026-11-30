/**
 * EncountersModule (Ch 14, plain-layered). Exports EncountersService, which the
 * Claims module adapts to its EncounterLedger port. Encounters does NOT import
 * Claims: the arrow points one way (labs/ch14/cycle-drill.ts shows the other way).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Param, Req, Res } from '@nestjs/common';
import type { z } from 'zod';
import { createEncounterRequest, replaceEncounterRequest, type CreateEncounterRequest } from '../../v1/contracts/encounters.js';
import type { CursorCodec } from '../../v1/cursor.js';
import { clientOf, type DeprecationTracker } from '../../v1/deprecations.js';
import { subjectOf, type Actor } from '../../v1/domain/actors.js';
import { isNoOpReplacement, type Encounter } from '../../v1/domain/encounters.js';
import { parseOrThrow, readJson } from '../../v1/boundary.js';
import { etagFor, ifMatchHolds, ifNoneMatchHits, sendEmpty, sendJson } from '../../v1/http.js';
import { ProblemError } from '../../lib/problem.js';
import { ENCOUNTER_SORTS, EncounterList, encounterOut, NO_QUERY, NO_STORE, signatureAlreadyApplied, tryParseReplacement, versionPrefix } from '../../v1/resources.js';
import { CONTRACT, pageRequest } from '../../nest/http/contract.js';
import { JsonBody, RawBody, ValidQuery } from '../../nest/http/pipes.js';
import { Clinician, Roles, Route } from '../../nest/http/route.js';
import { CLOCK, CURSORS, DEPRECATIONS, ENCOUNTER_STORE, OPTIONS } from '../../nest/tokens.js';
import type { NormalisedOptions } from '../../nest/core.module.js';
import { PatientsModule } from '../patients/patients.module.js';
import { PatientsService } from '../patients/patients.service.js';
import type { Clock } from '../shared/clock.js';
import { pageVia } from '../shared/paging.js';
import type { EncounterStore } from './encounter-store.js';
import { EncountersService } from './encounters.service.js';

@Controller(CONTRACT)
export class EncountersController {
  constructor(
    @Inject(EncountersService) private readonly encounters: EncountersService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(DEPRECATIONS) private readonly deprecations: DeprecationTracker,
    @Inject(OPTIONS) private readonly o: NormalisedOptions,
  ) {}
  private out(req: IncomingMessage, e: Encounter) {
    return encounterOut(this.deprecations, req, e);
  }

  @Route('GET', '/encounters', { cost: 2 })
  @Roles('clinician')
  async list(@Clinician() actor: Actor, @ValidQuery(EncounterList) q: z.output<typeof EncounterList>, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const body = await pageVia(
      this.cursors,
      pageRequest(req, q),
      { name: q.sort, key: ENCOUNTER_SORTS[q.sort].key },
      { patientId: q.patientId, q: q.q },
      subjectOf(actor),
      (after, limit) => this.encounters.page(actor, { patientId: q.patientId, text: q.q, order: q.sort, after, limit }),
      (e) => this.out(req, e),
    );
    sendJson(res, 200, body, NO_STORE);
  }

  /** A CREATE: the body is validated by the pipe, before this method runs. */
  @Route('POST', '/encounters')
  @Roles('clinician')
  async create(
    @Clinician() actor: Actor,
    @ValidQuery(NO_QUERY) _q: unknown,
    @JsonBody((o) => createEncounterRequest(o.reasonGate ?? 'safe')) input: CreateEncounterRequest,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const e = await this.encounters.schedule(actor, input);
    sendJson(res, 201, this.out(req, e), { ...NO_STORE, Location: `${versionPrefix(req)}/encounters/${e.id}`, ETag: etagFor(e.version) });
  }

  @Route('GET', '/encounters/{encounterId}')
  @Roles('clinician')
  async get(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('encounterId') id: string, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const e = await this.encounters.visible(actor, id);
    const etag = etagFor(e.version);
    if (ifNoneMatchHits(req.headers['if-none-match'], etag)) return sendEmpty(res, 304, { ETag: etag, ...NO_STORE });
    sendJson(res, 200, this.out(req, e), { ETag: etag, ...NO_STORE });
  }

  /**
   * A REPLACEMENT: preconditions are evaluated BEFORE the content (RFC 9110 §13.2.2),
   * so this takes the raw body and parses it after the If-Match checks (a stale
   * writer gets 412, not a 422 about a body we should never have looked at).
   */
  @Route('PUT', '/encounters/{encounterId}')
  @Roles('clinician')
  async replace(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('encounterId') id: string, @RawBody() body: Buffer, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const schema = replaceEncounterRequest(this.o.reasonGate ?? 'safe');
    const e = await this.encounters.visible(actor, id);
    const ifMatch = req.headers['if-match'];
    if (ifMatch === undefined) throw new ProblemError('precondition-required', 'PUT /encounters/{encounterId} requires If-Match with the ETag you read');
    const current = etagFor(e.version);
    if (!ifMatchHolds(ifMatch, current)) {
      const retry = tryParseReplacement(req, body, schema);
      if (retry && isNoOpReplacement(e, retry)) return sendJson(res, 200, this.out(req, e), { ETag: current, ...NO_STORE });
      throw new ProblemError('precondition-failed', `the encounter changed since you read it (now ${current}); re-read, merge, retry`, {}, { ETag: current });
    }
    const raw = readJson(req.headers, body);
    const input = parseOrThrow(schema, raw);
    if (typeof raw === 'object' && raw !== null && 'note' in raw) this.deprecations.received('ReplaceEncounter.note', clientOf(req.headers));
    const updated = await this.encounters.replace(e, input);
    sendJson(res, 200, this.out(req, updated), { ETag: etagFor(updated.version), ...NO_STORE });
  }

  /** Ch 14: sign the version you reviewed (If-Match required). */
  @Route('POST', '/encounters/{encounterId}/signature')
  @Roles('clinician')
  async sign(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('encounterId') id: string, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const e = await this.encounters.visible(actor, id);
    const ifMatch = req.headers['if-match'];
    if (ifMatch === undefined) throw new ProblemError('precondition-required', 'signing requires If-Match with the ETag of the version you reviewed');
    const current = etagFor(e.version);
    if (!ifMatchHolds(ifMatch, current)) {
      if (signatureAlreadyApplied(actor, e)) return sendJson(res, 200, this.out(req, e), { ETag: current, ...NO_STORE });
      throw new ProblemError('precondition-failed', `the encounter changed since you read it (now ${current}); review it again before signing`, {}, { ETag: current });
    }
    const signed = await this.encounters.sign(actor, e);
    sendJson(res, 200, this.out(req, signed), { ETag: etagFor(signed.version), ...NO_STORE });
  }
}

@Module({
  imports: [PatientsModule],
  providers: [
    {
      provide: EncountersService,
      useFactory: (store: EncounterStore, patients: PatientsService, clock: Clock) => new EncountersService(store, patients, clock),
      inject: [ENCOUNTER_STORE, PatientsService, CLOCK],
    },
  ],
  controllers: [EncountersController],
  exports: [EncountersService],
})
export class EncountersModule {}
