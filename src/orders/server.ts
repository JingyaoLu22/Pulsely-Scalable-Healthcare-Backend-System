/**
 * Start the orders service's gRPC server (Ch 12). Plaintext HTTP/2 on an
 * INTERNAL address only: this is the east-west hop. Authenticating it (mTLS) is
 * Ch 32, like the rest of the internal network.
 */
import * as grpc from '@grpc/grpc-js';
import { seedOrders, type Order } from '../v1/domain/orders.js';
import { loadOrdersProto, ORDERS_PROTO } from './proto.js';
import { createOrdersService, type OrdersServiceOptions, type OrdersServiceStats } from './service.js';

export interface OrdersServer {
  port: number;
  stats: OrdersServiceStats;
  close(): Promise<void>;
}

export function startOrdersServer(o: {
  host: string;
  port: number;
  catalog?: ReadonlyMap<string, Order>;
  service?: OrdersServiceOptions;
  /** LAB: serve a different copy of the contract (the Ch 12 Ex 3 renumber drill). */
  protoDir?: string;
}): Promise<OrdersServer> {
  const proto = o.protoDir ? loadOrdersProto(ORDERS_PROTO, o.protoDir) : loadOrdersProto();
  const catalog = o.catalog ?? new Map(seedOrders().map((order) => [order.id, order]));
  const { handlers, stats } = createOrdersService(catalog, o.service);
  const server = new grpc.Server();
  server.addService(proto.pulsely.orders.v1.OrderService.service, handlers);
  return new Promise((resolve, reject) => {
    server.bindAsync(`${o.host}:${o.port}`, grpc.ServerCredentials.createInsecure(), (err, port) => {
      if (err) return reject(err);
      resolve({
        port,
        stats,
        close: () => new Promise<void>((r) => server.tryShutdown(() => r())),
      });
    });
  });
}
