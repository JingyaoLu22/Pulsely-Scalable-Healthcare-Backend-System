/**
 * Ch 12 §5 "reuse the channel": one long-lived channel (many calls multiplexed
 * over one HTTP/2 connection) vs a NEW channel per call (a connection, and its
 * setup, per call: the book's "connection storm").
 *
 *   npx tsx labs/ch12/channel-bench.ts [--calls 500] [--concurrency 50]
 *
 * Peak sockets = TCP sockets open in this process (client AND server ends, the
 * orders service runs in-process), sampled every 2 ms.
 *
 * Finding: grpc-js shares connections between channels to the same target through
 * a GLOBAL subchannel pool, so "new channel per call" quietly reuses one
 * connection. With `grpc.use_local_subchannel_pool` (what a client without that
 * safety net does) every channel really opens its own connection.
 */
import { parseArgs } from 'node:util';
import * as grpc from '@grpc/grpc-js';
import { loadOrdersProto } from '../../src/orders/proto.js';
import { startOrdersServer } from '../../src/orders/server.js';
import { seedOrders } from '../../src/v1/domain/orders.js';

const { values } = parseArgs({ options: { calls: { type: 'string', default: '500' }, concurrency: { type: 'string', default: '50' } } });
const CALLS = Number(values.calls);
const CONC = Number(values.concurrency);
const server = await startOrdersServer({ host: '127.0.0.1', port: 0 });
const target = `127.0.0.1:${server.port}`;
const proto = loadOrdersProto();
const ids = seedOrders().map((o) => o.id);
const sockets = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPSocketWrap').length;

async function run(label: string, perCall: boolean, localPool = false) {
  const options = localPool ? { 'grpc.use_local_subchannel_pool': 1 } : {};
  const shared = perCall ? undefined : new proto.pulsely.orders.v1.OrderService(target, grpc.credentials.createInsecure());
  let peak = 0;
  const sampler = setInterval(() => (peak = Math.max(peak, sockets())), 2);
  let next = 0;
  let failed = 0;
  const t = performance.now();
  const worker = async () => {
    while (next < CALLS) {
      const id = ids[next++ % ids.length] ?? '';
      const client = shared ?? new proto.pulsely.orders.v1.OrderService(target, grpc.credentials.createInsecure(), options);
      await new Promise<void>((resolve) =>
        client.getOrder({ id }, { deadline: new Date(Date.now() + 5_000) }, (err) => {
          if (err) failed++;
          resolve();
        }),
      );
      if (!shared) client.close();
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
  const ms = performance.now() - t;
  clearInterval(sampler);
  shared?.close();
  console.log(`  ${label.padEnd(26)} ${String(CALLS).padStart(5)} calls in ${ms.toFixed(0).padStart(5)} ms  (${((ms * 1000) / CALLS).toFixed(0).padStart(5)} µs/call)  peak TCP sockets ${String(peak).padStart(4)}  failed ${failed}`);
  await new Promise((r) => setTimeout(r, 300)); // let closed sockets go before the next run
}

console.log(`gRPC channel reuse · ${CALLS} GetOrder calls, ${CONC} in flight, orders service in-process (loopback) · node ${process.version}\n`);
await run('shared channel', false);
await run('new channel per call', true);
await run('… with its own connection', true, true);
await run('shared channel (again)', false);
await server.close();
