/** SearchModule (Ch 14, plain-layered): patient lookup over the PatientsModule's public API. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Req, Res } from '@nestjs/common';
import type { z } from 'zod';
import { toPatientResponse } from '../../v1/contracts/scheduling.js';
import type { CursorCodec } from '../../v1/cursor.js';
import { subjectOf, type Actor } from '../../v1/domain/actors.js';
import { sendJson } from '../../v1/http.js';
import { NO_STORE, SearchQuery } from '../../v1/resources.js';
import { CONTRACT, pageRequest } from '../../nest/http/contract.js';
import { ValidQuery } from '../../nest/http/pipes.js';
import { Clinician, Roles, Route } from '../../nest/http/route.js';
import { CURSORS } from '../../nest/tokens.js';
import { PatientsModule } from '../patients/patients.module.js';
import { PatientsService } from '../patients/patients.service.js';
import { pageOf } from '../shared/paging.js';
import { BY_NAME, SearchService } from './search.service.js';

@Controller(CONTRACT)
export class SearchController {
  constructor(
    @Inject(SearchService) private readonly search: SearchService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Route('GET', '/search/patients', { cost: 5 })
  @Roles('clinician')
  async patients(@Clinician() actor: Actor, @ValidQuery(SearchQuery) q: z.output<typeof SearchQuery>, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { needle, hits } = await this.search.patientsMatching(actor, q.q);
    sendJson(res, 200, pageOf(this.cursors, pageRequest(req, q), hits, { name: 'name', spec: BY_NAME }, { q: needle }, subjectOf(actor), toPatientResponse), NO_STORE);
  }
}

@Module({
  imports: [PatientsModule],
  providers: [{ provide: SearchService, useFactory: (patients: PatientsService) => new SearchService(patients), inject: [PatientsService] }],
  controllers: [SearchController],
  exports: [SearchService],
})
export class SearchModule {}
