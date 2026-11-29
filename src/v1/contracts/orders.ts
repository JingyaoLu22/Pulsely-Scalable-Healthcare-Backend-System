/**
 * Order DTOs (Ch 11). Explicit mapping: nothing the entity gains later
 * (internal routing, fulfilment ids) leaks into the representation by default.
 */
import type { Order } from '../domain/orders.js';

export interface OrderResponse {
  id: string;
  patientId: string;
  kind: Order['kind'];
  codeSystem: Order['codeSystem'];
  code: string;
  display: string;
  status: Order['status'];
  orderedBy: string;
  performer: string;
  createdAt: string;
}

export const toOrderResponse = (o: Order): OrderResponse => ({
  id: o.id,
  patientId: o.patientId,
  kind: o.kind,
  codeSystem: o.codeSystem,
  code: o.code,
  display: o.display,
  status: o.status,
  orderedBy: o.orderedBy,
  performer: o.performer,
  createdAt: o.createdAt.toISOString(),
});
