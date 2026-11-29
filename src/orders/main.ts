/**
 * The Pulsely ORDERS SERVICE (Ch 12): `npm run start:orders`.
 * gRPC (pulsely.orders.v1.OrderService) on an internal address.
 *
 *   PULSELY_ORDERS_HOST=127.0.0.1  PULSELY_ORDERS_PORT=50051
 *   PULSELY_LAB_ORDERS_DELAY_MS=0  LAB: artificial latency per call (the deadline drill's slow leaf)
 * SIGTERM/SIGINT: stop accepting, let in-flight calls finish (tryShutdown).
 */
import { z } from 'zod';
import { startOrdersServer } from './server.js';

const int = (d: number) => z.string().regex(/^\d{1,9}$/).transform(Number).default(d);
const Env = z.object({
  PULSELY_ORDERS_HOST: z.string().min(1).default('127.0.0.1'),
  PULSELY_ORDERS_PORT: int(50051).pipe(z.number().max(65535)),
  PULSELY_LAB_ORDERS_DELAY_MS: int(0),
});
const parsed = Env.safeParse(process.env);
if (!parsed.success) {
  console.error(`[config] ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  process.exit(78);
}
const c = parsed.data;
const delay = c.PULSELY_LAB_ORDERS_DELAY_MS;
if (delay > 0) console.log(`[WARNING] PULSELY_LAB_ORDERS_DELAY_MS=${delay}: every call is slowed on purpose (lab only)`);

const server = await startOrdersServer({
  host: c.PULSELY_ORDERS_HOST,
  port: c.PULSELY_ORDERS_PORT,
  service: { delayMs: () => delay, log: (l) => console.log(l) },
});
console.log(`Pulsely orders service (gRPC pulsely.orders.v1.OrderService) listening on ${c.PULSELY_ORDERS_HOST}:${server.port} pid=${process.pid}`);
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    console.log(`[shutdown] ${sig}: draining gRPC calls`);
    void server.close().then(() => process.exit(0));
  });
}
