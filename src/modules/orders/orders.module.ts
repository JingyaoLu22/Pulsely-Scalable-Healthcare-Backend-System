/** OrdersModule (Ch 14, plain-layered): the REST orders read model, for clinicians and partners. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Param, Req, Res } from '@nestjs/common';
import type { z } from 'zod';
import type { ClinicalStore } from '../../v1/clinical-store.js';
import { toOrderResponse } from '../../v1/contracts/orders.js';
import type { CursorCodec } from '../../v1/cursor.js';
import { subjectOf, type Actor, type PartnerActor } from '../../v1/domain/actors.js';
import { sendJson } from '../../v1/http.js';
import { NO_QUERY, NO_STORE, ORDER_SORTS, OrderList } from '../../v1/resources.js';
import { CONTRACT, pageRequest } from '../../nest/http/contract.js';
import { ValidQuery } from '../../nest/http/pipes.js';
import { Principal, Roles, Route } from '../../nest/http/route.js';
import { CLINICAL_STORE, CURSORS } from '../../nest/tokens.js';
import { pageOf } from '../shared/paging.js';
import { OrdersService } from './orders.service.js';

@Controller(CONTRACT)
export class OrdersController {
  constructor(
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Route('GET', '/orders', { cost: 2 })
  @Roles('clinician', 'partner')
  list(@Principal() who: Actor | PartnerActor, @ValidQuery(OrderList) q: z.output<typeof OrderList>, @Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    const { patientId, status, kind, sort } = q;
    const rows = this.orders.list(who, { patientId, status, kind });
    sendJson(res, 200, pageOf(this.cursors, pageRequest(req, q), rows, { name: sort, spec: ORDER_SORTS[sort] }, { patientId, status, kind }, subjectOf(who), toOrderResponse), NO_STORE);
  }

  @Route('GET', '/orders/{orderId}')
  @Roles('clinician', 'partner')
  get(@Principal() who: Actor | PartnerActor, @ValidQuery(NO_QUERY) _q: unknown, @Param('orderId') id: string, @Res() res: ServerResponse): void {
    sendJson(res, 200, toOrderResponse(this.orders.get(who, id)), NO_STORE);
  }
}

@Module({
  providers: [{ provide: OrdersService, useFactory: (store: ClinicalStore) => new OrdersService(store), inject: [CLINICAL_STORE] }],
  controllers: [OrdersController],
  exports: [OrdersService],
})
export class OrdersModule {}
