/**
 * Ch 19 Ex 2 / ADR-019b against the lab PgBouncer (transaction mode). Skipped, visibly, when
 * PgBouncer isn't running. The connection-exhaustion half lives only in labs/ch19/pooling.ts:
 * exhausting max_connections here would break the other database tests running in parallel.
 */
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { admin, namedStatements, sessionLeak } from '../../labs/ch19/pooling.js';

const POOLED = process.env.LAB_PGBOUNCER_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:6432/pulsely';
const reachable = await (async () => {
  const c = new pg.Client({ connectionString: POOLED, connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
    await c.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
})();

describe.skipIf(!reachable)('Ch 19: PgBouncer in transaction mode', () => {
  it('refuses startup options; every server connection carries the guards from connect_query; the schema is the role\'s ("$user")', async () => {
    const refused = new pg.Client({ connectionString: POOLED, options: '-c statement_timeout=1000' });
    await expect(refused.connect()).rejects.toThrow(/unsupported startup parameter in options: statement_timeout/);
    await refused.end().catch(() => undefined);
    const c = new pg.Client({ connectionString: POOLED });
    await c.connect();
    try {
      const r = (await c.query<{ st: string; it: string; sp: string }>("SELECT current_setting('statement_timeout') AS st, current_setting('idle_in_transaction_session_timeout') AS it, current_setting('search_path') AS sp")).rows[0];
      expect(r).toEqual({ st: '30s', it: '5s', sp: '"$user", public' });
    } finally {
      await c.end();
    }
  });

  it('120 concurrent clients are multiplexed onto at most max_db_connections (20) server connections, with no errors', async () => {
    const pool = new pg.Pool({ connectionString: POOLED, max: 120 });
    let peak = 0;
    const probe = setInterval(() => {
      void admin<{ database: string; sv_active: string; sv_idle: string; sv_used: string }>('SHOW POOLS')
        .then((rows) => {
          for (const r of rows.filter((x) => x.database === 'pulsely')) peak = Math.max(peak, Number(r.sv_active) + Number(r.sv_idle) + Number(r.sv_used));
        })
        .catch(() => undefined);
    }, 100);
    try {
      const results = await Promise.allSettled(Array.from({ length: 120 }, () => pool.query('SELECT pg_sleep(0.05)')));
      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    } finally {
      clearInterval(probe);
      await pool.end();
    }
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(20);
  });

  it('named prepared statements survive transaction pooling with PgBouncer tracking them (max_prepared_statements > 0)', async () => {
    expect(await namedStatements(POOLED, 10, 10)).toEqual({ ok: 100, errors: {} });
  });

  it('why session state is forbidden here: one client\'s plain SET reaches another client', async () => {
    try {
      const leak = await sessionLeak(POOLED);
      expect(leak.bSawTimeout).toBe('7ms');
      expect(leak.bError).toMatch(/statement timeout/);
    } finally {
      await admin('RECONNECT pulsely'); // replace the server connections that carry the leaked setting
    }
  });
});
