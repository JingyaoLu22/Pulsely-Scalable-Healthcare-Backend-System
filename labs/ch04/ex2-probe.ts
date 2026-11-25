/**
 * Ch 4 Exercise 2 (probes): 20 independent connections each send a ping every
 * 50 ms and record the round-trip time. At t=2 s a 21st connection sends
 * `BLOCK 2000`. If one blocker poisons the loop, EVERY probe's RTT should jump
 * to about 2 s during that window, not just the blocker's.
 *
 *   node dist/labs/ch04/ex2-probe.js --port 4100
 */
import net from 'node:net';
import { performance } from 'node:perf_hooks';

const argv = process.argv.slice(2);
const port = Number(argv[argv.indexOf('--port') + 1] ?? 4100);
const PROBES = 20;
const BLOCK_AT_MS = 2000;
const BLOCK_MS = 2000;
const RUN_MS = 6000;

interface Sample {
  sentAt: number;
  rtt: number;
}

function connect(): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
    s.setNoDelay(true);
  });
}

async function main() {
  const t0 = performance.now();
  const samples: Sample[][] = Array.from({ length: PROBES }, () => []);
  const sockets = await Promise.all(Array.from({ length: PROBES }, connect));

  sockets.forEach((s, i) => {
    const inflight = new Map<number, number>(); // seq -> sentAt
    let seq = 0;
    let buf = '';
    s.on('data', (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const n = Number(line.split(' ')[1]);
        const sentAt = inflight.get(n);
        if (sentAt !== undefined) {
          inflight.delete(n);
          samples[i]!.push({ sentAt: sentAt - t0, rtt: performance.now() - sentAt });
        }
      }
    });
    const timer = setInterval(() => {
      if (performance.now() - t0 > RUN_MS) return clearInterval(timer);
      inflight.set(seq, performance.now());
      s.write(`ping ${seq++}\n`);
    }, 50);
  });

  // the blocker
  const blocker = await connect();
  let blockerRtt = 0;
  setTimeout(() => {
    const sent = performance.now();
    blocker.once('data', () => (blockerRtt = performance.now() - sent));
    blocker.write(`BLOCK ${BLOCK_MS}\n`);
  }, BLOCK_AT_MS);

  await new Promise((r) => setTimeout(r, RUN_MS + 2500));

  // summarize by phase (by SEND time)
  const phase = (from: number, to: number) => {
    const rtts = samples.flat().filter((s) => s.sentAt >= from && s.sentAt < to).map((s) => s.rtt).sort((a, b) => a - b);
    const pct = (p: number) => rtts[Math.min(rtts.length - 1, Math.ceil((p / 100) * rtts.length) - 1)] ?? NaN;
    return { pings: rtts.length, p50: +pct(50).toFixed(2), p99: +pct(99).toFixed(2), max: +(rtts[rtts.length - 1] ?? NaN).toFixed(2) };
  };
  const probesHit = samples.filter((list) => list.some((s) => s.rtt > 500)).length;
  console.log(
    JSON.stringify({
      probes: PROBES,
      blockAtMs: BLOCK_AT_MS,
      blockMs: BLOCK_MS,
      before_0_to_2s: phase(0, BLOCK_AT_MS),
      during_block_2_to_4s: phase(BLOCK_AT_MS, BLOCK_AT_MS + BLOCK_MS),
      after_4_5_to_6s: phase(BLOCK_AT_MS + BLOCK_MS + 500, RUN_MS),
      probeConnectionsThatSawRttOver500ms: `${probesHit}/${PROBES}`,
      blockerRttMs: +blockerRtt.toFixed(1),
    }),
  );
  sockets.forEach((s) => s.destroy());
  blocker.destroy();
  process.exit(0);
}

void main();
