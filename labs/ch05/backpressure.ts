/**
 * Ch 5 Exercise 4: force TCP backpressure, then break it.
 *
 *   node dist/labs/ch05/backpressure.js receiver --port 5000 --rate 2000000
 *       A slow consumer: reads at most --rate bytes/s (pause/resume), so its
 *       kernel receive buffer fills and TCP advertises a shrinking, then ZERO, window.
 *   node dist/labs/ch05/backpressure.js sender --port 5000 --mode respect|ignore --seconds 8
 *       A fast producer: 8 FRESH 64 KiB chunks every 10 ms (~51 MB/s), e.g. rows
 *       streamed out of a database for a chart export.
 *         respect: stop when write() returns false, continue on 'drain'
 *         ignore:  keep writing regardless (the §6 pitfall), so the data piles
 *                  up in THIS process's memory (writableLength / external / RSS)
 *       Prints a JSON sample every 500 ms and a summary at the end.
 */
import net from 'node:net';

const [role = 'help', ...rest] = process.argv.slice(2);
const opt = (k: string, d: string) => {
  const i = rest.indexOf(`--${k}`);
  return i >= 0 && rest[i + 1] !== undefined ? rest[i + 1]! : d;
};
const port = Number(opt('port', '5000'));
const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;

if (role === 'receiver') {
  const rate = Number(opt('rate', '2000000')); // bytes per second the "app" consumes
  net
    .createServer((socket) => {
      let received = 0;
      socket.on('data', (chunk: Buffer) => {
        received += chunk.length;
        // Simulate a slow application: after each chunk, stop reading for as
        // long as it would take to "process" it at `rate` bytes/s. While
        // paused, the kernel receive buffer fills and the advertised window shrinks.
        socket.pause();
        setTimeout(() => socket.resume(), (chunk.length / rate) * 1000);
      });
      socket.on('close', () => console.log(JSON.stringify({ role: 'receiver', receivedMB: mb(received) })));
      socket.on('error', () => {});
    })
    .listen(port, () => console.log(`slow receiver on :${port}, consuming ${mb(rate)} MB/s`));
} else if (role === 'sender') {
  const mode = opt('mode', 'respect');
  const seconds = Number(opt('seconds', '8'));
  // Each chunk is a NEW buffer, as a real producer's would be. (Writing the same
  // Buffer object repeatedly makes Node queue references, not copies, so
  // writableLength balloons while memory measures only the queue bookkeeping.
  // We fell into that in the first run; see ex4-shared-buffer-artifact.txt.)
  const nextChunk = () => Buffer.alloc(64 * 1024, 0x42);
  const socket = net.connect(port, '127.0.0.1');
  let written = 0; // bytes handed to socket.write() by the application
  let falseCount = 0;
  let drainCount = 0;
  let stopped = false;
  socket.on('drain', () => drainCount++);
  socket.on('error', (e) => console.log(JSON.stringify({ role: 'sender', error: e.message })));

  const sample = (t: number) => {
    const m = process.memoryUsage();
    return {
      role: 'sender',
      mode,
      t,
      appWrittenMB: mb(written),
      kernelAcceptedMB: mb(socket.bytesWritten - socket.writableLength), // left this process
      writableLengthMB: mb(socket.writableLength), // queued in OUR memory, not yet handed to the kernel
      writeReturnedFalse: falseCount,
      drainEvents: drainCount,
      rssMB: mb(m.rss),
      externalMB: mb(m.external),
    };
  };

  socket.on('connect', () => {
    const t0 = Date.now();
    const timer = setInterval(() => console.log(JSON.stringify(sample(Math.round((Date.now() - t0) / 100) / 10))), 500);
    const finish = () => {
      stopped = true;
      clearInterval(timer);
      console.log(JSON.stringify({ ...sample(Math.round((Date.now() - t0) / 100) / 10), final: true }));
      socket.destroy();
      process.exit(0);
    };
    setTimeout(finish, seconds * 1000);

    // The same producer in both modes: every 10 ms it has 8 new chunks ready.
    let paused = false;
    const produce = () => {
      if (stopped) return;
      if (paused) return; // respect mode: the producer is paused until 'drain'
      for (let i = 0; i < 8; i++) {
        const c = nextChunk();
        written += c.length;
        if (!socket.write(c)) {
          falseCount++;
          if (mode === 'respect') {
            // Correct: stop producing until the kernel has room again.
            paused = true;
            socket.once('drain', () => (paused = false));
            break;
          }
          // The pitfall: ignore the false and keep going; the data piles up in OUR memory.
        }
      }
      // Safety rail for the lab: don't actually OOM the container.
      if (process.memoryUsage().rss > 1.5 * 1024 ** 3) return finish();
    };
    setInterval(produce, 10);
  });
} else {
  console.log('usage: backpressure <receiver|sender> [--port 5000] [--rate B/s] [--mode respect|ignore] [--seconds N]');
  process.exit(2);
}
