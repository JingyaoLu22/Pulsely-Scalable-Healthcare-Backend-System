/** SchedulingModule (Ch 14, plain-layered): appointment slots and bookings. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Param, Req, Res } from '@nestjs/common';
import type { z } from 'zod';
import { parseJsonBody } from '../../v1/boundary.js';
import { BookSlotRequest, toBookingResponse, toSlotResponse } from '../../v1/contracts/scheduling.js';
import type { CursorCodec } from '../../v1/cursor.js';
import type { Actor } from '../../v1/domain/actors.js';
import { sendEmpty, sendJson } from '../../v1/http.js';
import { NO_QUERY, NO_STORE, PUBLIC_SHORT, SlotList, versionPrefix } from '../../v1/resources.js';
import { CONTRACT, pageRequest } from '../../nest/http/contract.js';
import { RawBody, ValidQuery } from '../../nest/http/pipes.js';
import { Clinician, Public, Roles, Route } from '../../nest/http/route.js';
import { CLOCK, CURSORS, SLOT_STORE } from '../../nest/tokens.js';
import { PatientsModule } from '../patients/patients.module.js';
import { PatientsService } from '../patients/patients.service.js';
import type { Clock } from '../shared/clock.js';
import { BY_ID, pageOf } from '../shared/paging.js';
import { SchedulingService } from './scheduling.service.js';
import type { SlotStore } from './slot-store.js';

const BOOKING = '/appointment-slots/{slotId}/booking';

@Controller(CONTRACT)
export class SlotsController {
  constructor(
    @Inject(SchedulingService) private readonly scheduling: SchedulingService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Route('GET', '/appointment-slots', { cost: 2 })
  @Public() // availability carries no PHI
  async list(@ValidQuery(SlotList) q: z.output<typeof SlotList>, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { providerId, available } = q;
    sendJson(res, 200, pageOf(this.cursors, pageRequest(req, q), await this.scheduling.list({ providerId, available }), { name: 'id', spec: BY_ID }, { providerId, available }, 'public', toSlotResponse), PUBLIC_SHORT);
  }

  @Route('GET', '/appointment-slots/{slotId}')
  @Public()
  async get(@ValidQuery(NO_QUERY) _q: unknown, @Param('slotId') id: string, @Res() res: ServerResponse): Promise<void> {
    sendJson(res, 200, toSlotResponse(await this.scheduling.get(id)), PUBLIC_SHORT);
  }

  @Route('GET', BOOKING)
  @Roles('clinician')
  async booking(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('slotId') id: string, @Res() res: ServerResponse): Promise<void> {
    sendJson(res, 200, toBookingResponse(await this.scheduling.bookingOf(actor, id)), NO_STORE);
  }

  /** A PUT on a sub-resource: the slot's existence (404) outranks the body, so the body is parsed here. */
  @Route('PUT', BOOKING)
  @Roles('clinician')
  async book(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('slotId') id: string, @RawBody() body: Buffer, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    await this.scheduling.get(id);
    const { created, slot } = await this.scheduling.book(actor, id, parseJsonBody(req.headers, body, BookSlotRequest));
    if (!created) return sendJson(res, 200, toBookingResponse(slot), NO_STORE);
    sendJson(res, 201, toBookingResponse(slot), { ...NO_STORE, Location: `${versionPrefix(req)}/appointment-slots/${slot.id}/booking` });
  }

  @Route('DELETE', BOOKING)
  @Roles('clinician')
  async cancel(@Clinician() actor: Actor, @ValidQuery(NO_QUERY) _q: unknown, @Param('slotId') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.scheduling.cancel(actor, id);
    sendEmpty(res, 204);
  }
}

@Module({
  imports: [PatientsModule],
  providers: [
    {
      provide: SchedulingService,
      useFactory: (slots: SlotStore, patients: PatientsService, clock: Clock) => new SchedulingService(slots, patients, clock),
      inject: [SLOT_STORE, PatientsService, CLOCK],
    },
  ],
  controllers: [SlotsController],
  exports: [SchedulingService],
})
export class SchedulingModule {}
