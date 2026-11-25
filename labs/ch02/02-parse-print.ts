/**
 * Ch 2, Exercise 2: hand-parse one HTTP/1.1 request and print its structure.
 *
 * Logs every 'data' event's size, so you can SEE a single request arrive as
 * several arbitrary slices, and prints the request only once the framer
 * (the same `tryParseRequest` Pulsely v0 uses) says it is complete.
 *
 *   npx tsx labs/ch02/02-parse-print.ts       # :4001
 *   # "type slowly": three writes one second apart → three data events, one request
 *   (printf 'POST /vitals HTTP/1.1\r\nHost: x\r\n'; sleep 1; \
 *    printf 'Content-Length: 11\r\n\r\n{"hr":'; sleep 1; printf '72}  ') | nc -w 3 localhost 4001
 */
import net from 'node:net';
import { HttpError, tryParseRequest } from '../../src/v0/http1.js';

const PORT = Number(process.env.PORT ?? 4001);

net
  .createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let events = 0;
    socket.on('data', (chunk: Buffer) => {
      events++;
      console.log(`data event #${events}: ${chunk.length} bytes ${JSON.stringify(chunk.toString('latin1'))}`);
      buffer = Buffer.concat([buffer, chunk]);
      try {
        let frame;
        while ((frame = tryParseRequest(buffer)) !== null) {
          buffer = buffer.subarray(frame.totalBytes);
          const { request } = frame;
          console.log('parsed request (after', events, 'data events):');
          console.log(
            JSON.stringify(
              { ...request, body: request.body.toString('utf8'), bodyBytes: request.body.length, totalBytes: frame.totalBytes },
              null,
              2,
            ),
          );
          console.log(`left in buffer for the next request: ${buffer.length} bytes`);
          socket.write('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
          socket.end();
        }
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        console.log(`rejected: ${err.status} ${err.message}`);
        socket.end(`HTTP/1.1 ${err.status} Bad\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('error', (e) => console.warn('socket error:', e.message));
  })
  .listen(PORT, () => console.log(`parse-print listening on :${PORT}`));
