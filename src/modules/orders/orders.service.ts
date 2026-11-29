/** OrdersService (plain-layered): the REST read model of lab/imaging orders (Ch 11), for clinicians and partners. */
import type { ClinicalStore } from '../../v1/clinical-store.js';
import type { Actor, PartnerActor } from '../../v1/domain/actors.js';
import type { PatientId } from '../../v1/domain/ids.js';
import { OrderIdSchema, type Order, type OrderKind, type OrderStatus } from '../../v1/domain/orders.js';
import { idOr404, notFound } from '../shared/errors.js';

const visibleTo = (who: Actor | PartnerActor, o: Order) => ('partnerId' in who ? o.performer === who.partnerId : who.careTeam.has(o.patientId));

export class OrdersService {
  constructor(private readonly store: ClinicalStore) {}

  list(who: Actor | PartnerActor, f: { patientId: PatientId | undefined; status: OrderStatus | undefined; kind: OrderKind | undefined }): Order[] {
    return this.store
      .listOrders()
      .filter((o) => visibleTo(who, o) && (f.patientId === undefined || o.patientId === f.patientId) && (f.status === undefined || o.status === f.status) && (f.kind === undefined || o.kind === f.kind));
  }

  get(who: Actor | PartnerActor, rawId: string): Order {
    const order = this.store.getOrder(idOr404(OrderIdSchema, rawId, 'order'));
    if (!order || !visibleTo(who, order)) throw notFound('order');
    return order;
  }
}
