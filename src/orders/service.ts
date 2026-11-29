/**
 * The ORDERS SERVICE's gRPC implementation (Ch 12, increment A): the internal,
 * east-west side of Pulsely. It owns orders and their lab results; v1's worklist
 * calls it with a DEADLINE propagated from the edge request.
 *
 * Even an internal caller's input is parsed (an id that isn't a UUID is
 * INVALID_ARGUMENT, a batch over 200 ids too). A caller whose deadline passes
 * CANCELS the call: the handler stops working on it instead of computing an
 * answer nobody will read (book §3, "the entire subtree cancels together").
 */
import * as grpc from '@grpc/grpc-js';
import type { Order as WireOrder } from '../generated/pulsely/orders/v1/Order.js';
import type { OrderServiceHandlers } from '../generated/pulsely/orders/v1/OrderService.js';
import { OrderIdSchema, type Order } from '../v1/domain/orders.js';

export const MAX_BATCH = 200;

export interface OrdersServiceOptions {
  /** LAB: artificial latency per call (the slow leaf of the deadline drill). */
  delayMs?: () => number;
  log?: (line: string) => void;
}

export interface OrdersServiceStats {
  calls: Record<string, number>;
  cancelled: number;
}

/** Domain → wire. Explicit, like every DTO mapping: absent result fields are OMITTED, never sent as 0. */
export function toWire(o: Order): WireOrder {
  return {
    id: o.id,
    testName: o.display,
    patientId: o.patientId,
    code: o.code,
    codeSystem: o.codeSystem,
    status: o.status,
    kind: o.kind,
    unit: o.result?.unit ?? '',
    resultedAt: o.result ? o.result.resultedAt.toISOString() : '',
    ...(o.result ? { valueNum: o.result.valueNum, referenceHigh: o.result.referenceHigh } : {}),
  };
}

export function createOrdersService(catalog: ReadonlyMap<string, Order>, o: OrdersServiceOptions = {}): { handlers: OrderServiceHandlers; stats: OrdersServiceStats } {
  const log = o.log ?? (() => {});
  const stats: OrdersServiceStats = { calls: { GetOrder: 0, BatchGetOrders: 0 }, cancelled: 0 };

  /** Run `work` after the (lab) delay, unless the caller gave up first. */
  function afterDelay(call: grpc.ServerUnaryCall<unknown, unknown>, method: string, work: () => void): void {
    stats.calls[method] = (stats.calls[method] ?? 0) + 1;
    const delay = o.delayMs?.() ?? 0;
    if (delay <= 0) return work();
    const timer = setTimeout(work, delay);
    call.on('cancelled', () => {
      clearTimeout(timer); // the caller's deadline passed: stop, don't compute an answer nobody will read
      stats.cancelled++;
      log(`[orders-grpc] ${method} cancelled by the caller (deadline ${call.getDeadline().toString()})`);
    });
  }

  const handlers: OrderServiceHandlers = {
    GetOrder(call, callback) {
      afterDelay(call, 'GetOrder', () => {
        const id = OrderIdSchema.safeParse(call.request.id);
        if (!id.success) return callback({ code: grpc.status.INVALID_ARGUMENT, details: 'id must be an order UUID' });
        const order = catalog.get(id.data);
        if (!order) return callback({ code: grpc.status.NOT_FOUND, details: `no order ${id.data}` });
        callback(null, toWire(order));
      });
    },
    BatchGetOrders(call, callback) {
      afterDelay(call, 'BatchGetOrders', () => {
        const ids = call.request.ids ?? [];
        if (ids.length > MAX_BATCH) return callback({ code: grpc.status.INVALID_ARGUMENT, details: `at most ${MAX_BATCH} ids per batch` });
        const orders = ids.flatMap((raw) => {
          const order = catalog.get(raw);
          return order ? [toWire(order)] : [];
        });
        callback(null, { orders });
      });
    },
  };
  return { handlers, stats };
}
