/**
 * Ch 19 §4–§6: MVCC operations, read off the instruments (src/db/vitals.ts).
 *
 *   npx tsx labs/ch19/mvcc-ops.ts          (needs the lab Postgres; ~1 min)
 *
 * 1. Bloat: claims churn through their lifecycle (submitted → accepted → paid); every UPDATE
 *    leaves a dead version. VACUUM makes the space reusable (the file doesn't shrink);
 *    VACUUM FULL shrinks it, under ACCESS EXCLUSIVE.
 * 2. The long-transaction invariant: one open REPEATABLE READ snapshot, and VACUUM can't remove
 *    tuples that died after it began, until it ends.
 * 3. Lock monitoring (carried from Ch 17): who blocks whom, from pg_blocking_pids.
 * 4. Autovacuum's trigger, per table, and the transaction-ID age.
 */
import pg from 'pg';
import { blockedSessions, longTransactions, tableHealth, xidAge, XID_AGE_WARN } from '../../src/db/vitals.js';
import { withLabSchema } from '../ch15/fixtures.js';
import { bulkSession } from '../ch18/prediction-drill.js';

const mb = (b: number) => `${Math.round((b / 1048576) * 10) / 10} MB`;

/** VACUUM VERBOSE's INFO lines arrive as notices: keep the tuple accounting line. */
export async function vacuumVerbose(db: pg.Pool, table: string): Promise<string> {
  return bulkSession(db, async (c) => {
    const lines: string[] = [];
    const onNotice = (m: { message?: string | undefined }) => lines.push(m.message ?? '');
    c.on('notice', onNotice);
    try {
      await c.query(`VACUUM (VERBOSE) ${table}`);
    } finally {
      c.off('notice', onNotice);
    }
    return lines.flatMap((l) => l.split('\n')).find((l) => /tuples: \d+ removed/.test(l))?.trim() ?? lines.join(' | ');
  });
}

export async function churn(db: pg.Pool, table: string, rounds: string[]): Promise<void> {
  for (const status of rounds) await db.query(`UPDATE ${table} SET status = $1, updated_at = now()`, [status]);
}

export async function setupClaims(db: pg.Pool, table: string, n: number): Promise<void> {
  await bulkSession(db, async (c) => {
    await c.query(`CREATE TABLE ${table} (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, patient_ref INTEGER NOT NULL, status TEXT NOT NULL, charge_cents INTEGER NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`);
    await c.query(`INSERT INTO ${table} (patient_ref, status, charge_cents, updated_at) SELECT g % 20000, 'submitted', 5000 + g % 20000, now() FROM generate_series(1, $1) g`, [n]);
    await c.query(`VACUUM ANALYZE ${table}`);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await withLabSchema(
    'ch19_mvcc',
    async (db) => {
      const T = 'claim_churn';
      await setupClaims(db, T, 200_000);
      const h0 = await tableHealth(db, T);
      console.log(`Ch 19: MVCC operations on ${T} (200,000 synthetic claims)\n`);
      console.log(`1. bloat. fresh: ${h0.n_live_tup} live, ${h0.n_dead_tup} dead, ${mb(h0.bytes)}`);
      await churn(db, T, ['accepted', 'paid', 'appealed']); // three lifecycle steps: each rewrites every row
      await db.query('SELECT pg_stat_force_next_flush()');
      const h1 = await tableHealth(db, T);
      console.log(`   after 3 lifecycle UPDATEs: ${h1.n_live_tup} live, ${h1.n_dead_tup} dead, ${mb(h1.bytes)} (${Math.round((h1.bytes / h0.bytes) * 10) / 10}× the fresh size)`);
      console.log(`   VACUUM: ${await vacuumVerbose(db, T)}`);
      await db.query('SELECT pg_stat_force_next_flush()');
      const h2 = await tableHealth(db, T);
      console.log(`   after VACUUM: ${h2.n_dead_tup} dead, ${mb(h2.bytes)}: the space is REUSABLE, not returned`);
      await churn(db, T, ['paid']);
      const h3 = await tableHealth(db, T);
      console.log(`   one more lifecycle step after VACUUM: ${mb(h3.bytes)} (the new versions filled the freed space instead of growing the file)`);
      const t0 = performance.now();
      await bulkSession(db, (c) => c.query(`VACUUM FULL ${T}`));
      const h4 = await tableHealth(db, T);
      console.log(`   VACUUM FULL: ${mb(h4.bytes)} in ${Math.round(performance.now() - t0)} ms, holding ACCESS EXCLUSIVE (no reads, no writes) the whole time`);

      console.log(`\n2. the long-transaction invariant`);
      const holder = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:5433/pulsely' });
      await holder.connect();
      await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await holder.query('SELECT count(*) FROM pg_class'); // the snapshot is taken here, and kept
      await new Promise((r) => setTimeout(r, 1200));
      await churn(db, T, ['denied']);
      const lt = await longTransactions(db, 1000);
      console.log(`   an idle REPEATABLE READ transaction, ${Math.round(lt[0]?.xact_ms ?? 0)} ms old, xmin age ${lt[0]?.xmin_age}: ${JSON.stringify(lt.map((x) => ({ pid: x.pid, state: x.state })))}`);
      console.log(`   200,000 rows updated after its snapshot. VACUUM: ${await vacuumVerbose(db, T)}`);
      await holder.query('COMMIT');
      await holder.end();
      console.log(`   the transaction ends. VACUUM: ${await vacuumVerbose(db, T)}`);

      console.log(`\n3. who blocks whom (pg_blocking_pids)`);
      const a = await db.connect();
      const b = await db.connect();
      try {
        await a.query('BEGIN');
        await a.query(`UPDATE ${T} SET status = 'appealed' WHERE id = 1`); // holds the row lock
        const waiting = b.query(`UPDATE ${T} SET status = 'paid' WHERE id = 1`); // waits for it
        await new Promise((r) => setTimeout(r, 400));
        for (const s of await blockedSessions(db))
          console.log(`   pid ${s.waiting_pid} waits ${Math.round(s.waiting_ms)} ms (${s.wait_event_type}) on pid ${s.blocking_pid} (${s.blocking_state}: ${s.blocking_query})`);
        await a.query('COMMIT');
        await waiting;
        console.log(`   after the blocker commits: ${(await blockedSessions(db)).length} blocked sessions`);
      } finally {
        a.release();
        b.release();
      }

      console.log(`\n4. autovacuum's trigger and the XID clock`);
      const live = (await tableHealth(db, T)).n_live_tup;
      for (const sf of [0.2, 0.02]) console.log(`   scale factor ${sf}: autovacuum after ${Math.round(sf * live + 50).toLocaleString('en-US')} dead tuples on this ${live.toLocaleString('en-US')}-row table`);
      await db.query(`ALTER TABLE ${T} SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02)`);
      console.log(`   per-table setting applied: scale factor now ${(await tableHealth(db, T)).scale_factor} (ALTER TABLE … SET, a SHARE UPDATE EXCLUSIVE lock: writes continue)`);
      for (const x of await xidAge(db)) console.log(`   age(datfrozenxid) ${x.datname}: ${x.age.toLocaleString('en-US')} (warn at ${XID_AGE_WARN.toLocaleString('en-US')}; wraparound protection stops writes near 2,000,000,000)`);
    },
    { max: 6, upTo: '0001_patients_claims' },
  );
}
