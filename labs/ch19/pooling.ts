/**
 * Ch 19 Ex 2: pool and prove it (ADR-019b). Run it ALONE: part A exhausts the lab Postgres'
 * connection slots on purpose (never run from the test suite, it would break parallel tests).
 *
 *   npx tsx labs/ch19/pooling.ts            (needs the lab Postgres + PgBouncer: docker compose … up -d)
 *
 * A. 12 "pods" × a 20-connection app pool, straight at Postgres (max_connections 100): the §1
 *    outage, `FATAL: sorry, too many clients already` (SQLSTATE 53300).
 * B. The same 12 × 20 through PgBouncer (transaction mode, default_pool_size 17): 240 client
 *    connections multiplexed onto ≤ 20 server connections. Errors, throughput, latency, SHOW POOLS.
 * C. The book's gotcha: protocol-level NAMED prepared statements in transaction mode, with
 *    PgBouncer's tracking off (max_prepared_statements = 0, set at runtime, restored after) and on.
 * D. Session state leaks across clients in transaction mode: a plain `SET` by one client changes
 *    the next client's session.
 */
import pg from 'pg';

const DIRECT = process.env.LAB_DIRECT_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:5433/pulsely';
const POOLED = process.env.LAB_PGBOUNCER_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:6432/pulsely';
const ADMIN = process.env.LAB_PGBOUNCER_ADMIN_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:6432/pgbouncer';

const code = (e: unknown) => (e instanceof Error && 'code' in e ? String((e as { code?: unknown }).code) : e instanceof Error ? e.message.slice(0, 60) : 'unknown'); // boundary-ok: pg errors carry a SQLSTATE `code`

export interface Fleet {
  url: string;
  pods: number;
  perPod: number;
  ok: number;
  errors: Record<string, number>;
  rps: number;
  p50: number;
  p99: number;
  maxServerConnections: number;
}

/** One request's database work: a short transaction (read + a little CPU), like an API call's. */
const WORK = 'SELECT count(*) FROM generate_series(1, 20000) g WHERE g % 7 = 0';

/** `pods` app instances, each a pg.Pool of `perPod`, each pool kept full by `perPod` concurrent callers, for `seconds`. */
export async function fleet(url: string, o: { pods: number; perPod: number; seconds: number }): Promise<Fleet> {
  const pools = Array.from({ length: o.pods }, () => new pg.Pool({ connectionString: url, max: o.perPod, connectionTimeoutMillis: 10_000 }));
  pools.forEach((p) => p.on('error', () => undefined)); // idle-client errors are counted where they surface
  const lat: number[] = [];
  const errors: Record<string, number> = {};
  let ok = 0;
  let maxServer = 0;
  const watcher = new pg.Client({ connectionString: DIRECT });
  await watcher.connect().catch(() => undefined);
  const until = performance.now() + o.seconds * 1000;
  let busy = false; // one sample at a time on the watcher's single connection
  const watch = setInterval(() => {
    if (busy) return;
    busy = true;
    watcher
      .query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'pulsely' AND backend_type = 'client backend' AND pid <> pg_backend_pid()")
      .then((r) => (maxServer = Math.max(maxServer, r.rows[0]?.n ?? 0)))
      .catch(() => undefined)
      .finally(() => (busy = false));
  }, 200);
  await Promise.all(
    pools.flatMap((pool) =>
      Array.from({ length: o.perPod }, async () => {
        while (performance.now() < until) {
          const t0 = performance.now();
          try {
            await pool.query(WORK);
            ok++;
            lat.push(performance.now() - t0);
          } catch (e) {
            errors[code(e)] = (errors[code(e)] ?? 0) + 1;
            await new Promise((r) => setTimeout(r, 50)); // a real client backs off a little
          }
        }
      }),
    ),
  );
  clearInterval(watch);
  await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
  await watcher.end().catch(() => undefined);
  const sorted = lat.sort((a, b) => a - b);
  const pct = (p: number) => Math.round((sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0) * 10) / 10;
  return { url: url.replace(/\/\/[^@]+@/, '//'), pods: o.pods, perPod: o.perPod, ok, errors, rps: Math.round(ok / o.seconds), p50: pct(0.5), p99: pct(0.99), maxServerConnections: maxServer };
}

export async function admin<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  const c = new pg.Client({ connectionString: ADMIN });
  await c.connect();
  try {
    return (await c.query<T>(sql)).rows; // the admin console speaks the simple protocol only
  } finally {
    await c.end();
  }
}

/** C: 20 clients, each running a NAMED prepared statement repeatedly, concurrently, through the pooler. */
export async function namedStatements(url: string, clients = 20, rounds = 25): Promise<{ ok: number; errors: Record<string, number> }> {
  const errors: Record<string, number> = {};
  let ok = 0;
  await Promise.all(
    Array.from({ length: clients }, async (_, i) => {
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      try {
        for (let k = 0; k < rounds; k++) {
          try {
            // pg prepares "enc_probe" ONCE per client connection, then only Binds/Executes it by name
            await c.query({ name: 'enc_probe', text: 'SELECT $1::int + 1 AS n, pg_sleep(0.002)', values: [i] });
            ok++;
          } catch (e) {
            const m = e instanceof Error ? e.message.replace(/"[^"]+"/, '"…"') : 'unknown';
            errors[m] = (errors[m] ?? 0) + 1;
          }
        }
      } finally {
        await c.end().catch(() => undefined);
      }
    }),
  );
  return { ok, errors };
}

/** D: client A runs a plain (session) SET; client B, a different client, then runs a query. */
export async function sessionLeak(url: string): Promise<{ bSawTimeout: string; bError?: string | undefined }> {
  const a = new pg.Client({ connectionString: url });
  const b = new pg.Client({ connectionString: url });
  await a.connect();
  await b.connect();
  try {
    await a.query("SET statement_timeout = '7ms'"); // NOT `SET LOCAL`: it outlives A's transaction, on the SERVER connection
    // transaction mode: A's server connection goes back to the pool; B's next statement may get it
    const shown = (await b.query<{ statement_timeout: string }>('SHOW statement_timeout')).rows[0]?.statement_timeout ?? '?';
    let bError: string | undefined;
    await b.query('SELECT pg_sleep(0.05)').catch((e: unknown) => (bError = e instanceof Error ? e.message : String(e)));
    return { bSawTimeout: shown, bError };
  } finally {
    await a.end();
    await b.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const seconds = Number(process.env.CH19_POOL_SECONDS ?? 15);
  const direct = new pg.Client({ connectionString: DIRECT });
  await direct.connect();
  const s = (await direct.query<{ mc: string; rs: string; cpus: string }>("SELECT current_setting('max_connections') AS mc, current_setting('superuser_reserved_connections') AS rs, (SELECT setting FROM pg_settings WHERE name = 'max_worker_processes') AS cpus")).rows[0];
  await direct.end();
  console.log(`Ch 19 Ex 2: pool and prove it. Postgres max_connections ${s?.mc} (${s?.rs} reserved for superusers); 12 pods × a 20-connection pool = 240 connections wanted; ${seconds} s per run`);
  console.log(`  pool sizing (ADR-019b): lab VM 8 CPUs, one SSD volume → (cores × 2) + effective spindles = (8 × 2) + 1 = 17 → default_pool_size 17, reserve 3, max_db_connections 20`);
  const show = (label: string, f: Fleet) =>
    console.log(`\n  ${label}\n    ${f.ok} transactions ok, ${f.rps}/s, p50 ${f.p50} ms, p99 ${f.p99} ms; errors ${JSON.stringify(f.errors)}; max server connections seen ${f.maxServerConnections}`);
  show('A. straight at Postgres (no pooler):', await fleet(DIRECT, { pods: 12, perPod: 20, seconds }));
  await new Promise((r) => setTimeout(r, 2000)); // let the refused/closed backends exit
  const midPools: Array<Record<string, string>> = [];
  const poll = setInterval(() => void admin<Record<string, string>>('SHOW POOLS').then((rows) => midPools.push(...rows.filter((r) => r.database === 'pulsely'))).catch(() => undefined), 1000);
  show('B. through PgBouncer (transaction mode):', await fleet(POOLED, { pods: 12, perPod: 20, seconds }));
  clearInterval(poll);
  const peak = midPools.reduce((m, r) => (Number(r.cl_waiting) > Number(m.cl_waiting ?? -1) ? r : m), {} as Record<string, string>);
  console.log(`    SHOW POOLS at the busiest sample: cl_active ${peak.cl_active}, cl_waiting ${peak.cl_waiting}, sv_active ${peak.sv_active}, sv_idle ${peak.sv_idle}, maxwait ${peak.maxwait} s`);
  await new Promise((r) => setTimeout(r, 2000));
  show('B2. straight at Postgres again, 4 pods × 20 = 80 connections (under max_connections): 80 server processes on the same 8 cores', await fleet(DIRECT, { pods: 4, perPod: 20, seconds }));

  console.log('\n  C. named (protocol-level) prepared statements in transaction mode, 20 clients × 25 runs');
  await admin('SET max_prepared_statements = 0');
  try {
    console.log(`    max_prepared_statements = 0 (PgBouncer < 1.21 behaviour): ${JSON.stringify(await namedStatements(POOLED))}`);
  } finally {
    await admin('SET max_prepared_statements = 200');
  }
  console.log(`    max_prepared_statements = 200 (this lab's setting): ${JSON.stringify(await namedStatements(POOLED))}`);
  console.log(`    pg's ordinary parameterized queries use the UNNAMED statement: Pulsely's code never sends a named one.`);

  console.log('\n  D. session state in transaction mode');
  const leak = await sessionLeak(POOLED);
  console.log(`    client A: SET statement_timeout = '7ms' (a session SET, not SET LOCAL)`);
  console.log(`    client B (a different client): SHOW statement_timeout → ${leak.bSawTimeout}; SELECT pg_sleep(0.05) → ${leak.bError ?? 'ok'}`);
  await admin('RECONNECT pulsely'); // close the server connections that carry the leaked setting
  console.log('    (PgBouncer RECONNECT: the poisoned server connections are replaced; connect_query restores the guards)');
}
