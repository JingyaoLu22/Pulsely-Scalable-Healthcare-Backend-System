/**
 * Ch 8 Exercise 2: validate ADR-008 by hammering the export endpoint with
 * concurrent traffic WHILE the server receives SIGTERM.
 *
 * The hammer spawns Pulsely v1 (dist build) as a child process and plays two roles:
 *  - LOAD BALANCER: polls GET /readyz every --probe ms (a readiness probe). On
 *    the first non-200 it removes the endpoint (`routable = false`), after which
 *    no NEW request is routed. With --ignore-readiness it never does: the
 *    "Endpoints-removal race" the readiness flip exists to win.
 *  - CLIENTS: --workers concurrent loops, each issuing GET /exports/encounters
 *    (session sess-okafor → exactly 20,000 NDJSON rows) and verifying the WHOLE
 *    body: every line parses and the row count is exactly 20,000. Anything else
 *    is a DROPPED response (truncated, reset mid-request).
 *  - CHART READS: an open-loop stream of GET /patient/p-1001 at --rps, routed
 *    through the same LB, so NEW requests keep arriving during the drain.
 *    ECONNREFUSED = never reached the server (safe to retry elsewhere);
 *    a reset after the request was written = a dropped request.
 * At --sigterm-at ms it sends SIGTERM and waits for the child to exit. Finally it
 * counts the AUDIT rows the run wrote (x-request-id drain-<run>-<n>): every export
 * that reached the server must be audited, including the ones a deadline killed.
 *
 *   node dist/labs/ch08/drain-hammer.js --workers 16 --sigterm-at 3000 --readiness-delay 1500
 *   node dist/labs/ch08/drain-hammer.js --readiness-delay 0 --ignore-readiness     # the race
 *   node dist/labs/ch08/drain-hammer.js --provider reyes --workers 2 --deadline 2000 # forced exit
 *
 * Env: DATABASE_URL (default: the lab Postgres on 127.0.0.1:5433, Appendix A creds).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const argv = process.argv.slice(2);
const opt = (k: string, d: number) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const flag = (k: string) => argv.includes(`--${k}`);
const str = (k: string, d: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};

const workers = opt('workers', 16);
const sigtermAt = opt('sigterm-at', 3000);
const readinessDelay = opt('readiness-delay', 1500);
const deadline = opt('deadline', 30000);
const probeMs = opt('probe', 100);
const port = opt('port', 3191);
const ignoreReadiness = flag('ignore-readiness');
const rps = opt('rps', 50);
const provider = str('provider', 'okafor'); // okafor: 20,000 rows; reyes: 5,000,000 rows (slow)
const expectedRows = provider === 'okafor' ? 20_000 : 5_000_000;
// ADR-008: the export time cap must stay BELOW the drain deadline. --time-cap
// lets scenario D misconfigure it on purpose to exercise the backstop.
const timeCap = opt('time-cap', Math.max(1000, deadline - 1000));

const here = path.dirname(fileURLToPath(import.meta.url));
const mainJs = path.resolve(here, '../../src/v1/main.js');
const base = `http://127.0.0.1:${port}`;
const runId = Date.now().toString(36);
const databaseUrl = process.env.DATABASE_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:5433/pulsely';
const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);

const child = spawn(process.execPath, [mainJs], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATABASE_URL: databaseUrl,
    PULSELY_QUIET: '1',
    PULSELY_READINESS_DRAIN_DELAY_MS: String(readinessDelay),
    PULSELY_DRAIN_DEADLINE_MS: String(deadline),
    PULSELY_EXPORT_MAX_ROWS: '0',
    PULSELY_EXPORT_TIME_CAP_MS: String(timeCap),
    PULSELY_DB_POOL_MAX: String(Math.max(10, workers)),
    PULSELY_EXPORT_MAX_CONCURRENT: String(workers), // the drill wants every worker's export in flight at once
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const serverLog: string[] = [];
child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
  for (const line of chunk.split('\n').filter(Boolean)) serverLog.push(`[t=${ms()}ms] ${line}`);
});
const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));

// wait for the listener
for (;;) {
  try {
    if ((await fetch(`${base}/readyz`)).ok) break;
  } catch {
    /* not up yet */
  }
  await new Promise((r) => setTimeout(r, 50));
}
const tReady = ms();

// --- the load balancer's readiness probe ---------------------------------
let routable = true;
let removedAt: number | undefined;
let sigtermSentAt: number | undefined;
const probe = setInterval(() => {
  fetch(`${base}/readyz`)
    .then((r) => r.arrayBuffer().then(() => r.status))
    .catch(() => 0)
    .then((status) => {
      if (status !== 200 && routable && !ignoreReadiness) {
        routable = false;
        removedAt = ms();
      }
    });
}, probeMs);

// --- the clients ------------------------------------------------------------
const stats = { started: 0, complete: 0, dropped: 0, refusedBeforeSend: 0, startedAfterSigterm: 0 };
const drops: string[] = [];
const latencies: number[] = [];
let stop = false;

async function oneExport(): Promise<void> {
  const sent = performance.now();
  const requestId = `drain-${runId}-${stats.started}`;
  stats.started++;
  if (sigtermSentAt !== undefined) stats.startedAfterSigterm++;
  let res: Response;
  try {
    res = await fetch(`${base}/exports/encounters`, { headers: { cookie: `pulsely_session=sess-${provider}`, 'x-request-id': requestId } });
  } catch (err) {
    // ECONNREFUSED = the listener was already closed; the request never reached
    // the server, so a client/LB may safely retry it elsewhere. Not a dropped response.
    const code = ((err as Error).cause as { code?: string } | undefined)?.code ?? (err as Error).message;
    if (code === 'ECONNREFUSED') stats.refusedBeforeSend++;
    else {
      stats.dropped++;
      drops.push(`t=${ms()}ms before headers: ${code}`);
    }
    return;
  }
  let rows = 0;
  let tail = '';
  try {
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const parts = (tail + value).split('\n');
      tail = parts.pop()!;
      for (const p of parts) {
        JSON.parse(p); // every line must be a whole JSON object
        rows++;
      }
    }
  } catch (err) {
    stats.dropped++;
    drops.push(`t=${ms()}ms status=${res.status} after ${rows} rows: ${((err as Error).cause as Error | undefined)?.message ?? (err as Error).message}`);
    return;
  }
  if (res.status === 200 && rows === expectedRows && tail === '') {
    stats.complete++;
    latencies.push(performance.now() - sent);
  } else {
    stats.dropped++;
    drops.push(`t=${ms()}ms status=${res.status} rows=${rows}/${expectedRows} tail=${JSON.stringify(tail.slice(0, 40))}`);
  }
}

// --- open-loop chart reads ---------------------------------------------------
const reads = { sent: 0, ok: 0, refused: 0, dropped: 0, sentAfterSigterm: 0, okAfterSigterm: 0 };
const readDrops: string[] = [];
const pendingReads: Promise<void>[] = [];
const reader = setInterval(() => {
  if (!routable || stop) return;
  reads.sent++;
  const afterSigterm = sigtermSentAt !== undefined;
  if (afterSigterm) reads.sentAfterSigterm++;
  pendingReads.push(
    fetch(`${base}/patient/p-1001`)
      .then(async (r) => {
        await r.arrayBuffer();
        if (r.status === 200) {
          reads.ok++;
          if (afterSigterm) reads.okAfterSigterm++;
        } else {
          reads.dropped++;
          readDrops.push(`t=${ms()}ms HTTP ${r.status}`);
        }
      })
      .catch((err: Error) => {
        const code = (err.cause as { code?: string; message?: string } | undefined)?.code ?? (err.cause as Error | undefined)?.message ?? err.message;
        if (code === 'ECONNREFUSED') reads.refused++;
        else {
          reads.dropped++;
          readDrops.push(`t=${ms()}ms ${code}`);
        }
      }),
  );
}, 1000 / rps);

const loops = Array.from({ length: workers }, async () => {
  while (!stop) {
    if (!routable) {
      // the LB routes nowhere new; an orchestrator would send traffic to other replicas
      await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    await oneExport();
  }
});

setTimeout(() => {
  sigtermSentAt = ms();
  child.kill('SIGTERM');
}, sigtermAt);

const code = await exited;
const tExit = ms();
stop = true;
clearInterval(probe);
clearInterval(reader);
await Promise.all(loops);
await Promise.all(pendingReads);

latencies.sort((a, b) => a - b);
const pct = (p: number) => (latencies.length ? Math.round(latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!) : NaN);
console.log(
  `config: workers=${workers} provider=${provider} (${expectedRows} rows/export) chartReads=${rps}/s readinessDelay=${readinessDelay}ms deadline=${deadline}ms exportTimeCap=${timeCap}ms probe=${probeMs}ms ignoreReadiness=${ignoreReadiness}`,
);
console.log(`timeline: ready t=${tReady}ms · SIGTERM t=${sigtermSentAt}ms · LB removed endpoint t=${removedAt ?? 'never'}${removedAt ? 'ms' : ''} · child exited t=${tExit}ms code=${code}`);
console.log('server log:');
for (const l of serverLog) console.log(`  ${l}`);
console.log(
  `exports: started=${stats.started} complete=${stats.complete} DROPPED=${stats.dropped} refused-before-send=${stats.refusedBeforeSend} started-after-SIGTERM=${stats.startedAfterSigterm}`,
);
console.log(`latency of complete exports: p50=${pct(50)}ms p99=${pct(99)}ms max=${pct(100)}ms (n=${latencies.length})`);
for (const d of drops.slice(0, 10)) console.log(`  drop: ${d}`);
if (drops.length > 10) console.log(`  … ${drops.length - 10} more`);
console.log(
  `chart reads: sent=${reads.sent} ok=${reads.ok} DROPPED=${reads.dropped} refused-before-send=${reads.refused} sent-after-SIGTERM=${reads.sentAfterSigterm} (ok ${reads.okAfterSigterm})`,
);
for (const d of readDrops.slice(0, 6)) console.log(`  drop: ${d}`);
if (readDrops.length > 6) console.log(`  … ${readDrops.length - 6} more`);

// Every export that REACHED the server (complete + dropped) must have an audit row.
const db = new pg.Pool({ connectionString: databaseUrl, max: 1 });
const { rows } = await db.query<{ outcome: string; n: number }>(
  "SELECT detail->>'outcome' AS outcome, count(*)::int AS n FROM lab.audit_events WHERE request_id LIKE $1 GROUP BY 1 ORDER BY 1",
  [`drain-${runId}-%`],
);
await db.end();
const audited = rows.reduce((a, r) => a + r.n, 0);
const reached = stats.complete + stats.dropped;
console.log(
  `audit: ${audited} row(s) for ${reached} export(s) that reached the server ${audited === reached ? '✓' : '✗ MISSING ' + (reached - audited)} · by outcome: ${rows.map((r) => `${r.outcome}=${r.n}`).join(' ') || '(none)'}`,
);
