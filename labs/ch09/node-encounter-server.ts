/**
 * Ch 9 Ex 3: the same POST /encounters handler on Node's event loop, shaped
 * exactly like labs/ch09/EncounterServer.java so the two can be measured side
 * by side: bounded body read, minimal parse gate, then a 50 ms database wait
 * that is AWAITED (a timer standing in for `await pool.query(...)`), so the one
 * loop thread serves other requests meanwhile.
 *
 *   node dist/labs/ch09/node-encounter-server.js <port> [dbMs=50]
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const port = Number(process.argv[2] ?? 3195);
const dbMs = Number(process.argv[3] ?? 50);
const PATIENT = /"patientId"\s*:\s*"(p-\d{4})"/;
const DURATION = /"durationMinutes"\s*:\s*(\d{1,3})(?=[,}\s])/;

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/encounters') {
    res.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) break; // bounded read
    chunks.push(chunk as Buffer);
  }
  const json = Buffer.concat(chunks).toString('utf8');
  const p = PATIENT.exec(json);
  if (!p || !DURATION.test(json)) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"validation failed"}');
    return;
  }
  await sleep(dbMs); // ← the database round-trip: the loop is FREE while this waits
  res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: randomUUID(), patientId: p[1], status: 'scheduled' }));
});
server.keepAliveTimeout = 5000;
server.listen({ port, host: '127.0.0.1', backlog: 16384 }, () => console.log(`node-encounter-server listening on 127.0.0.1:${port} pid=${process.pid}`));
