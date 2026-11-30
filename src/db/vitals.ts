/**
 * The database's vital signs (Ch 19 §4–§5; the lock-monitoring item carried in from Ch 17).
 * Plain queries over Postgres' statistics views, rows validated at the boundary. Labs and tests
 * use them now; Ch 34 exports them as metrics and alerts.
 *
 * Every query reads statistics only: no locks beyond what a catalog read takes.
 */
import { z } from 'zod';
import type { Queryable } from './pool.js';

const num = z.union([z.number(), z.string()]).transform(Number);

/** Sessions whose transaction is older than `olderThanMs`, oldest first: they hold the snapshot horizon back (bloat, §4). */
export async function longTransactions(db: Queryable, olderThanMs: number) {
  const r = await db.query(
    `SELECT pid, state, extract(epoch FROM now() - xact_start) * 1000 AS xact_ms, age(backend_xmin) AS xmin_age, left(query, 120) AS query
       FROM pg_stat_activity
      WHERE xact_start IS NOT NULL AND now() - xact_start > make_interval(secs => $1 / 1000.0) AND pid <> pg_backend_pid()
      ORDER BY xact_start`,
    [olderThanMs],
  );
  return z.array(z.object({ pid: z.number(), state: z.string().nullable(), xact_ms: num, xmin_age: num.nullable(), query: z.string() })).parse(r.rows);
}

/** Who waits on whom (pg_blocking_pids), with what each is running: the first query in a lock incident. */
export async function blockedSessions(db: Queryable) {
  const r = await db.query(
    `SELECT w.pid AS waiting_pid, b.pid AS blocking_pid, extract(epoch FROM now() - w.query_start) * 1000 AS waiting_ms,
            w.wait_event_type, left(w.query, 120) AS waiting_query, b.state AS blocking_state, left(b.query, 120) AS blocking_query
       FROM pg_stat_activity w
       JOIN LATERAL unnest(pg_blocking_pids(w.pid)) AS bp(pid) ON true
       JOIN pg_stat_activity b ON b.pid = bp.pid
      ORDER BY waiting_ms DESC`,
  );
  return z
    .array(z.object({ waiting_pid: z.number(), blocking_pid: z.number(), waiting_ms: num, wait_event_type: z.string().nullable(), waiting_query: z.string(), blocking_state: z.string().nullable(), blocking_query: z.string() }))
    .parse(r.rows);
}

/** Live vs dead tuples and the last (auto)vacuum of one table (in the current search_path). */
export async function tableHealth(db: Queryable, table: string) {
  const r = await db.query(
    `SELECT n_live_tup, n_dead_tup, last_vacuum, last_autovacuum, pg_relation_size(relid) AS bytes,
            coalesce((SELECT option_value FROM pg_options_to_table((SELECT reloptions FROM pg_class WHERE oid = relid)) WHERE option_name = 'autovacuum_vacuum_scale_factor'), current_setting('autovacuum_vacuum_scale_factor')) AS scale_factor
       FROM pg_stat_user_tables WHERE relid = $1::regclass`,
    [table],
  );
  return z.object({ n_live_tup: num, n_dead_tup: num, last_vacuum: z.date().nullable(), last_autovacuum: z.date().nullable(), bytes: num, scale_factor: num }).parse(r.rows[0]);
}

/** Transaction-ID age per database: the wraparound alarm (§3). Alert well before ~2 billion; Pulsely warns at 200 million. */
export const XID_AGE_WARN = 200_000_000;
export async function xidAge(db: Queryable) {
  const r = await db.query('SELECT datname, age(datfrozenxid) AS age FROM pg_database WHERE datallowconn ORDER BY age DESC');
  return z.array(z.object({ datname: z.string(), age: num })).parse(r.rows);
}
