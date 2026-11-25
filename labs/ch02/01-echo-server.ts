/**
 * Ch 2, Exercise 1: raw TCP echo server.
 *
 * The floor beneath HTTP: a "server" is just accept → read → write.
 * There is no protocol here at all. Whatever bytes arrive are written straight back.
 *
 *   npx tsx labs/ch02/01-echo-server.ts            # listens on :4000
 *   printf 'hello\r\n' | nc localhost 4000          # → hello
 */
import net from 'node:net';

const PORT = Number(process.env.PORT ?? 4000);
let open = 0;

// The callback runs ONCE PER ACCEPTED CONNECTION. Node performs accept() on the
// event loop and hands us the new *connection* socket (a "table"), while the
// *listening* socket (the "host") keeps waiting for the next arrival.
const server = net.createServer((socket) => {
  open++;
  // The 4-tuple we can see from userland; protocol (TCP) is the 5th element.
  const who = `${socket.remoteAddress}:${socket.remotePort} → ${socket.localAddress}:${socket.localPort}`;
  console.log(`[accept] ${who}  (open=${open})`);

  socket.on('data', (chunk: Buffer) => {
    // A 'data' event is an ARBITRARY slice of the byte stream, not a message.
    console.log(`[data]   ${who}  ${chunk.length} bytes`);
    socket.write(chunk); // echo the bytes back unchanged
  });

  socket.on('end', () => {
    // The peer sent FIN (half-close): it will send no more bytes. We finish too.
    console.log(`[end]    ${who}  peer finished sending`);
    socket.end();
  });

  socket.on('error', (err) => {
    // ECONNRESET etc. are normal network weather. Without this handler the
    // 'error' event is unhandled and crashes the WHOLE process (Ch 2 §6).
    console.warn(`[error]  ${who}  ${err.message}`);
  });

  socket.on('close', (hadError) => {
    open--;
    console.log(`[close]  ${who}  hadError=${hadError} (open=${open})`);
  });
});

server.on('error', (err) => {
  // e.g. EADDRINUSE: the kernel refused to let us bind() the port.
  console.error(`[listen] ${err.message}`);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`echo server listening on 0.0.0.0:${PORT} (pid ${process.pid})`);
});
