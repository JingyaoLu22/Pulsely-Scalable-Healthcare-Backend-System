/** PatientsModule (Ch 14, plain-layered): the care-team view of the directory. Exports PatientsService. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Param, Req, Res } from '@nestjs/common';
import type { z } from 'zod';
import type { PatientDirectory } from './patient-directory.js';
import { toPatientResponse } from '../../v1/contracts/scheduling.js';
import type { CursorCodec } from '../../v1/cursor.js';
import { subjectOf, type Actor } from '../../v1/domain/actors.js';
import { sendJson } from '../../v1/http.js';
import { NO_QUERY, NO_STORE, PatientList } from '../../v1/resources.js';
import { CONTRACT, pageRequest } from '../../nest/http/contract.js';
import { ValidQuery } from '../../nest/http/pipes.js';
import { Clinician, Roles, Route } from '../../nest/http/route.js';
import { CURSORS, PATIENT_DIRECTORY } from '../../nest/tokens.js';
import { BY_ID, pageOf } from '../shared/paging.js';
import { PatientsService } from './patients.service.js';

@Controller(CONTRACT)
export class PatientsController {
  constructor(
    @Inject(PatientsService) private readonly patients: PatientsService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Route('GET', '/patients', { cost: 2 })
  @Roles('clinician')
  async list(@Clinician() actor: Actor, @ValidQuery(PatientList) q: z.output<typeof PatientList>, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    sendJson(res, 200, pageOf(this.cursors, pageRequest(req, q), await this.patients.visible(actor), { name: 'id', spec: BY_ID }, {}, subjectOf(actor), toPatientResponse), NO_STORE);
  }

  @Route('GET', '/patients/{patientId}')
  @Roles('clinician')
  async get(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('patientId') id: string, @Res() res: ServerResponse): Promise<void> {
    sendJson(res, 200, toPatientResponse(await this.patients.get(actor, id)), NO_STORE);
  }
}

@Module({
  providers: [{ provide: PatientsService, useFactory: (directory: PatientDirectory) => new PatientsService(directory), inject: [PATIENT_DIRECTORY] }],
  controllers: [PatientsController],
  exports: [PatientsService],
})
export class PatientsModule {}
