/**
 * Ch 5 Exercise 4, applied to Pulsely v0: a SLOW-READ client.
 *
 * Pipelines --requests GET requests over one connection and NEVER reads the
 * responses. If the server ignores write() === false, every response piles up
 * in the server's memory. If it honours backpressure, the server stops reading
 * and this client's own writes stall instead (TCP flow control in reverse).
 *
 *   node dist/labs/ch05/slow-reader.js --port 3000 --requests 200000 --seconds 8
 */
import net from 'node:net';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : d;
};
const port = Number(opt('port', '3000'));
const total = Number(opt('requests', '200000'));
const seconds = Number(opt('seconds', '8'));
const path = opt('path', '/patients/p-1001');

const one = Buffer.from(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
const socket = net.connect(port, '127.0.0.1', () => {
  socket.pause(); // never read a single response byte
  let queued = 0;
  // The CLIENT honours its own backpressure, so any memory growth is the server's.
  const pump = () => {
    while (queued < total) {
      queued++;
      if (!socket.write(one)) return void socket.once('drain', pump);
    }
  };
  pump();
  setTimeout(() => {
    const accepted = socket.bytesWritten - socket.writableLength;
    console.log(
      JSON.stringify({
        requestsQueuedByClient: queued,
        requestsTheServerHasRead: Math.floor(accepted / one.length), // upper bound: accepted by OUR kernel
        clientStillBuffering: socket.writableLength > 0,
      }),
    );
    socket.destroy();
    process.exit(0);
  }, seconds * 1000);
});
socket.on('error', (e) => console.log(JSON.stringify({ error: e.message })));
