/**
 * Ch 4 lab: the EVENT-LOOP side of the head-to-head. It reuses Pulsely v0's
 * own server (node:net + the hand-written framer), so the comparison is
 * "v0's concurrency model" vs "a blocking thread-per-connection server".
 * It adds a CPU-bound route that Pulsely itself does not have.
 *
 *   PORT=3200 CPU_ITERS=20000000 node dist/labs/ch04/loop-server.js
 *
 * Routes (same as BlockingHttpServer.java):
 *   GET  /      → small JSON
 *   GET  /cpu   → CPU-bound xorshift32 work ON THE EVENT-LOOP THREAD
 *   POST *      → 201 with the body length
 */
import { json } from '../../src/v0/http1.js';
import { createServer } from '../../src/v0/server.js';
import { cpuWork } from './cpu-work.js';

const port = Number(process.env.PORT ?? 3200);
const iters = Number(process.env.CPU_ITERS ?? 20_000_000);

const { server } = createServer(
  (req) => {
    if (req.path === '/cpu') return json(200, { checksum: cpuWork(iters) }); // blocks the loop!
    if (req.method === 'POST') return json(201, { bytes: req.body.length });
    return json(200, { service: 'loop-lab' });
  },
  // Timeouts off: Ch 4 observes the raw concurrency model; the defenses come later.
  { log: () => {}, headersTimeoutMs: 0, requestTimeoutMs: 0, keepAliveTimeoutMs: 0, maxBodyBytes: 64 * 1024 * 1024 },
);
server.listen(port, '0.0.0.0', () => console.log(`loop server on :${port} cpuIters=${iters} pid=${process.pid}`));
