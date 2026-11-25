/**
 * Ch 2, Exercise 4(c): the UTF-8 trap, on purpose.
 *
 * A deliberately WRONG server that computes Content-Length from `string.length`
 * (UTF-16 code units) instead of the encoded byte count. Do not copy this.
 *
 *   npx tsx labs/ch02/04-buggy-length-server.ts       # :4002
 *   curl -sv http://localhost:4002/patients/p-1001     # truncated JSON
 */
import net from 'node:net';
import { tryParseRequest } from '../../src/v0/http1.js';

const PORT = Number(process.env.PORT ?? 4002);
const patient = { id: 'p-1001', mrn: 'MRN-000001', name: 'José Muñoz', birthDate: '1958-03-14' };

net
  .createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let frame;
      while ((frame = tryParseRequest(buffer)) !== null) {
        buffer = buffer.subarray(frame.totalBytes);
        const body = JSON.stringify(patient);
        socket.write(
          'HTTP/1.1 200 OK\r\n' +
            'Content-Type: application/json\r\n' +
            `Content-Length: ${body.length}\r\n` + // ← BUG: code units, not bytes
            'Connection: keep-alive\r\n' +
            '\r\n' +
            body, // written as UTF-8: 2 more bytes than the header promised
        );
      }
    });
    socket.on('error', () => {});
  })
  .listen(PORT, () => console.log(`BUGGY string-length server listening on :${PORT}`));
