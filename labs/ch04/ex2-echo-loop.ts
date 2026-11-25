/**
 * Ch 4 Exercise 2 (server): a small event-loop echo server.
 *
 * Line protocol: every line is echoed back, except `BLOCK <ms>`, which
 * busy-waits on the ONE event-loop thread for <ms> milliseconds:
 *   while (Date.now() < t) {}
 * That is the §3 invariant violated on purpose.
 *
 *   PORT=4100 node dist/labs/ch04/ex2-echo-loop.js
 */
import net from 'node:net';

const port = Number(process.env.PORT ?? 4100);

net
  .createServer((socket) => {
    let pending = '';
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      let nl: number;
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        const m = /^BLOCK (\d+)$/.exec(line);
        if (m) {
          const until = Date.now() + Number(m[1]);
          while (Date.now() < until) {
            /* parks the single executor: EVERY connection waits */
          }
          socket.write('UNBLOCKED\n');
        } else {
          socket.write(line + '\n'); // echo
        }
      }
    });
    socket.on('error', () => {});
  })
  .listen(port, () => console.log(`echo loop on :${port} pid=${process.pid}`));
