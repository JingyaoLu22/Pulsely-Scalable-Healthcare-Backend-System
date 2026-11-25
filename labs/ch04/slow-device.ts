/**
 * Ch 4 Exercise 1: a dribbling RPM device.
 *
 * Opens K connections. Each POSTs a blood-pressure reading whose body arrives
 * ONE BYTE every --interval ms (a cuff on a dying rural cellular link). When a
 * reading completes it starts the next one. It runs until SIGTERM/SIGINT, then
 * prints a JSON summary.
 *
 *   node dist/labs/ch04/slow-device.js --conns 1 --interval 3000 --port 3000
 */
import net from 'node:net';

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : d;
};
const conns = Number(opt('conns', '1'));
const intervalMs = Number(opt('interval', '3000'));
const port = Number(opt('port', '3000'));
const host = opt('host', '127.0.0.1');
const path = opt('path', '/patients/p-1001/vitals');

const BODY = Buffer.from('{"type":"systolic_bp","value":128,"unit":"mmHg"}', 'utf8'); // synthetic
const stats = { devices: conns, connected: 0, bytesDribbled: 0, readingsCompleted: 0, errors: 0 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopping = false;

async function device(): Promise<void> {
  while (!stopping) {
    const socket = net.connect(port, host);
    socket.on('error', () => {});
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      stats.connected++;
      let answered = false;
      socket.on('data', () => (answered = true));
      socket.write(`POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/json\r\nContent-Length: ${BODY.length}\r\n\r\n`);
      for (let i = 0; i < BODY.length && !stopping && !socket.destroyed; i++) {
        await sleep(intervalMs);
        socket.write(BODY.subarray(i, i + 1));
        stats.bytesDribbled++;
      }
      await sleep(200);
      if (answered) stats.readingsCompleted++;
    } catch {
      stats.errors++;
      await sleep(500);
    } finally {
      if (stats.connected > 0 && !socket.destroyed) stats.connected--;
      socket.destroy();
    }
  }
}

const stop = () => {
  stopping = true;
  console.log(JSON.stringify(stats));
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
for (let i = 0; i < conns; i++) void device();
