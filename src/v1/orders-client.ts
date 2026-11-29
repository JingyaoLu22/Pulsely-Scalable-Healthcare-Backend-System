/**
 * v1's client for the orders service (Ch 12, increment A): the worklist's
 * east-west hop, over gRPC.
 *
 *   - ONE long-lived channel per process: every call multiplexes over one
 *     HTTP/2 connection (a channel per call is the book's "connection storm";
 *     labs/ch12/channel-bench.ts measures it). Keepalive pings stop an idle
 *     middlebox from silently dropping it.
 *   - Every call carries the request's ABSOLUTE deadline from the edge
 *     (context.deadline), so a slow orders service cancels with the request
 *     instead of hanging it. A call without a request context still gets a bounded default.
 *   - Status codes map to the problem registry: DEADLINE_EXCEEDED → 504,
 *     UNAVAILABLE → 502, NOT_FOUND → null (absence is an answer).
 */
import * as grpc from '@grpc/grpc-js';
import type { Order__Output as WireOrder } from '../generated/pulsely/orders/v1/Order.js';
import type { OrderServiceClient } from '../generated/pulsely/orders/v1/OrderService.js';
import { errorMessage } from '../lib/errors.js';
import { ProblemError } from '../lib/problem.js';
import { loadOrdersProto } from '../orders/proto.js';
import { currentContext } from './context.js';

export type { WireOrder };

export interface OrdersClient {
  getOrder(id: string): Promise<WireOrder | null>;
  /** One round trip for many ids: the DataLoader batch function. Missing ids are absent from the map. */
  batchGetOrders(ids: readonly string[]): Promise<Map<string, WireOrder>>;
  /** Calls made since start (for /metrics and the N+1 drill). */
  calls(): number;
  close(): void;
}

export interface OrdersClientOptions {
  /** Deadline for calls made outside a request context (ms from now). */
  defaultBudgetMs?: number;
}

const isServiceError = (e: unknown): e is grpc.ServiceError => e instanceof Error && 'code' in e && typeof e.code === 'number';

function toProblem(err: unknown, method: string): Error {
  if (isServiceError(err)) {
    if (err.code === grpc.status.DEADLINE_EXCEEDED) return new ProblemError('upstream-timeout', `the orders service did not answer ${method} within the request deadline`);
    if (err.code === grpc.status.UNAVAILABLE) return new ProblemError('upstream-unavailable', 'the orders service is unavailable');
  }
  return new Error(`orders ${method} failed: ${errorMessage(err)}`); // an unexpected failure: a generic 500 at the chokepoint
}

export function createGrpcOrdersClient(address: string, o: OrdersClientOptions = {}): OrdersClient {
  const proto = loadOrdersProto();
  const client: OrderServiceClient = new proto.pulsely.orders.v1.OrderService(address, grpc.credentials.createInsecure(), {
    'grpc.keepalive_time_ms': 30_000,
    'grpc.keepalive_timeout_ms': 10_000,
  });
  let calls = 0;
  const deadline = () => new Date(currentContext()?.deadline ?? Date.now() + (o.defaultBudgetMs ?? 2_000));

  return {
    getOrder(id) {
      calls++;
      return new Promise((resolve, reject) => {
        client.getOrder({ id }, { deadline: deadline() }, (err, order) => {
          if (err?.code === grpc.status.NOT_FOUND) return resolve(null);
          if (err || !order) return reject(toProblem(err, 'GetOrder'));
          resolve(order);
        });
      });
    },
    batchGetOrders(ids) {
      calls++;
      return new Promise((resolve, reject) => {
        client.batchGetOrders({ ids: [...ids] }, { deadline: deadline() }, (err, res) => {
          if (err || !res) return reject(toProblem(err, 'BatchGetOrders'));
          resolve(new Map((res.orders ?? []).flatMap((ord) => (ord.id ? [[ord.id, ord] as const] : []))));
        });
      });
    },
    calls: () => calls,
    close: () => client.close(),
  };
}
