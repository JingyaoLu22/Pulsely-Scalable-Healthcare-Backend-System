/**
 * Ch 2, Exercise 4: break Pulsely v0 on purpose and watch the mechanism.
 *
 *   npx tsx labs/ch02/03-break-it.ts <scenario> [port] [observeSeconds]
 *
 * Scenarios:
 *   short-body     POST that promises Content-Length: 50 but sends 11 bytes
 *   slowloris      opens a request head and trickles 1 byte/second, never finishing
 *   utf8-request   request body 'José Muñoz' framed with string.length, then a pipelined GET /
 *   utf8-response  two pipelined GETs for José against a server; frames replies by Content-Length
 *
 * Run once against v0 with protections OFF and once with them ON:
 *   PULSELY_HEADERS_TIMEOUT_MS=0 PULSELY_REQUEST_TIMEOUT_MS=0 npm run start:v0
 *   npm run start:v0
 */
import net from 'node:net';

const [scenario = 'help', portArg = '3000', observeArg = '8'] = process.argv.slice(2);
const port = Number(portArg);
const observeMs = Number(observeArg) * 1000;
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`;

function open(): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
}

/** Print everything the server sends, and when it hangs up. */
function watch(s: net.Socket, label: string): Promise<'closed' | 'still-open'> {
  return new Promise((resolve) => {
    s.on('data', (d: Buffer) => console.log(`${ts()} [${label}] received ${d.length} bytes: ${JSON.stringify(d.toString('utf8'))}`));
    s.on('error', (e) => console.log(`${ts()} [${label}] socket error: ${e.message}`));
    const timer = setTimeout(() => resolve('still-open'), observeMs);
    s.on('close', () => {
      clearTimeout(timer);
      console.log(`${ts()} [${label}] server closed the connection`);
      resolve('closed');
    });
  });
}

async function shortBody() {
  const s = await open();
  const body = '{"short":1}'; // 11 bytes
  console.log(`${ts()} sending head with Content-Length: 50 and only ${body.length} body bytes`);
  s.write(`POST /patients/p-1001/vitals HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\n${body}`);
  const outcome = await watch(s, 'short-body');
  console.log(`${ts()} outcome: ${outcome === 'still-open' ? `STILL WAITING after ${observeMs / 1000}s (server is waiting for 39 more bytes that will never come)` : 'server gave up and closed'}`);
  s.destroy();
}

async function slowloris() {
  const s = await open();
  s.write('GET / HTTP/1.1\r\n');
  console.log(`${ts()} sent request line; now trickling one header byte per second, never sending the blank line`);
  const header = 'X-Slow: ' + 'a'.repeat(1000);
  let i = 0;
  const trickle = setInterval(() => {
    if (s.destroyed) return clearInterval(trickle);
    s.write(header[i++ % header.length]!);
  }, 1000);
  const outcome = await watch(s, 'slowloris');
  clearInterval(trickle);
  console.log(`${ts()} outcome: ${outcome === 'still-open' ? `connection STILL HELD after ${observeMs / 1000}s (CPU ~0, one fd pinned)` : 'server cut it off'}`);
  s.destroy();
}

async function utf8Request() {
  const s = await open();
  const body = JSON.stringify({ type: 'note', value: 'José Muñoz feels dizzy', unit: 'text' });
  const wrong = body.length; // ← the bug: UTF-16 code units
  const right = Buffer.byteLength(body, 'utf8');
  console.log(`${ts()} body: string.length=${wrong}, utf8 bytes=${right}; sending Content-Length: ${wrong}, then a pipelined GET /`);
  s.write(
    `POST /patients/p-1001/vitals HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${wrong}\r\n\r\n${body}` +
      'GET / HTTP/1.1\r\nHost: x\r\n\r\n',
  );
  await watch(s, 'utf8-request');
  s.destroy();
}

async function utf8Response() {
  const s = await open();
  console.log(`${ts()} sending two pipelined GET /patients/p-1001, then framing replies by Content-Length`);
  s.write('GET /patients/p-1001 HTTP/1.1\r\nHost: x\r\n\r\nGET /patients/p-1001 HTTP/1.1\r\nHost: x\r\n\r\n');
  let buf = Buffer.alloc(0);
  s.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
  });
  await new Promise((r) => setTimeout(r, 500));
  for (let n = 1; n <= 2; n++) {
    const headEnd = buf.indexOf('\r\n\r\n');
    if (headEnd === -1) break;
    const head = buf.subarray(0, headEnd).toString('latin1');
    const cl = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
    const body = buf.subarray(headEnd + 4, headEnd + 4 + cl);
    console.log(`response #${n} status line: ${JSON.stringify(head.split('\r\n')[0])}`);
    console.log(`response #${n} Content-Length=${cl}, body as framed: ${JSON.stringify(body.toString('utf8'))}`);
    try {
      JSON.parse(body.toString('utf8'));
      console.log(`response #${n} body parses as JSON ✔`);
    } catch (e) {
      console.log(`response #${n} body does NOT parse: ${(e as Error).message}`);
    }
    buf = buf.subarray(headEnd + 4 + cl);
  }
  s.destroy();
}

const scenarios: Record<string, () => Promise<void>> = {
  'short-body': shortBody,
  slowloris,
  'utf8-request': utf8Request,
  'utf8-response': utf8Response,
};

const run = scenarios[scenario];
if (!run) {
  console.log(`usage: break-it <${Object.keys(scenarios).join('|')}> [port] [observeSeconds]`);
  process.exit(2);
}
run().then(() => process.exit(0));
