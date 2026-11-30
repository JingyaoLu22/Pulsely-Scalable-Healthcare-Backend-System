/**
 * Ch 19 at a small scale: the mechanics the labs measure at full scale, asserted.
 * (Timings stay in the labs; here: plans, counts, lock outcomes, statistics.)
 */
import { describe, expect, it } from 'vitest';
import { migrate, splitStatements } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { blockedSessions, longTransactions, tableHealth, xidAge } from '../../src/db/vitals.js';
import { EnvError, parseEnv } from '../../src/v1/env.js';
import { labAvailable, LAB_DATABASE_URL, SCHEMA_DIR, withLabSchema } from '../../labs/ch15/fixtures.js';
import { bulkSession } from '../../labs/ch18/prediction-drill.js';
import { backfill, createLegacy, lockQueue, mismatches, PARSE, traffic } from '../../labs/ch19/expand-contract.js';
import { estimate, loadPayerClaims, PAIR, Q } from '../../labs/ch19/misestimate.js';
import { churn, setupClaims, vacuumVerbose } from '../../labs/ch19/mvcc-ops.js';

const available = await labAvailable();
const schema = (name: string) => `t19_${name}_${process.pid}`;

describe('Ch 19 without a database', () => {
  it('a no-transaction migration is split into its statements (comments dropped)', () => {
    expect(splitStatements('-- pulsely:no-transaction\n-- why\nCREATE INDEX CONCURRENTLY a ON t (x);\n\n-- next\nDROP INDEX CONCURRENTLY IF EXISTS b;\n')).toEqual([
      'CREATE INDEX CONCURRENTLY a ON t (x)',
      'DROP INDEX CONCURRENTLY IF EXISTS b',
    ]);
  });

  it('through PgBouncer the pool sends no startup options, and a per-pool schema is refused', () => {
    const direct = createPool('postgres://u:p@127.0.0.1:1/db', 1, { searchPath: 'pulsely' });
    const pooled = createPool('postgres://u:p@127.0.0.1:1/db', 1, { pooler: 'pgbouncer' });
    expect(direct.options).toHaveProperty('options');
    expect(pooled.options).not.toHaveProperty('options');
    expect(() => createPool('postgres://u:p@127.0.0.1:1/db', 1, { pooler: 'pgbouncer', searchPath: 'pulsely' })).toThrow(/\$user/);
    void direct.end();
    void pooled.end();
  });

  it('the env refuses PgBouncer with a schema other than the login role (search_path is "$user")', () => {
    const base = { DATABASE_URL: 'postgres://pulsely:pw@127.0.0.1:6432/pulsely', PULSELY_DB_POOLER: 'pgbouncer', PULSELY_CLINICAL_STORE: 'postgres' };
    expect(parseEnv(base).PULSELY_DB_POOLER).toBe('pgbouncer');
    expect(() => parseEnv({ ...base, PULSELY_DB_SCHEMA: 'other' })).toThrow(EnvError);
    expect(() => parseEnv({ PULSELY_CLINICAL_STORE: 'postgres' })).toThrow(/postgres needs DATABASE_URL/);
  });
});

describe.skipIf(!available)('Ch 19 on the lab Postgres', () => {
  it('migration 0010 runs outside a transaction (CONCURRENTLY), leaves only VALID indexes, and drops the redundant (patient_id) index', async () => {
    await withLabSchema(
      schema('mig'),
      async (db) => {
        const r = await migrate(db, { schema: schema('mig'), dir: SCHEMA_DIR });
        expect(r.applied).toEqual(['0010_index_choices_from_explain', '0011_autovacuum_for_churning_tables']);
        const ix = (await db.query<{ name: string; valid: boolean }>("SELECT indexrelid::regclass::text AS name, indisvalid AS valid FROM pg_index WHERE indrelid = 'encounters'::regclass ORDER BY 1")).rows;
        expect(ix.map((x) => x.name)).toEqual(expect.arrayContaining(['encounters_patient_created_idx', 'encounters_open_idx']));
        expect(ix.map((x) => x.name)).not.toContain('encounters_patient_id_idx');
        expect(ix.every((x) => x.valid)).toBe(true);
        expect((await tableHealth(db, 'encounters')).scale_factor).toBe(0.02);
      },
      { max: 2, upTo: '0009_encounters_for_the_api' },
    );
  }, 60_000);

  it('Ex 4: the planner multiplies correlated selectivities (est ≪ actual); a multivariate MCV statistic fixes the estimate and the self-join plan', async () => {
    await withLabSchema(
      schema('stx'),
      async (db) => {
        await loadPayerClaims(db, 300_000, 2_000);
        await db.query('CREATE INDEX ON payer_claims (billed_on)');
        await db.query('ANALYZE payer_claims');
        const before = await estimate(db, Q.dup, [...PAIR], 'payer_claims');
        expect(before.actual).toBeGreaterThan(before.estimated * 20); // the independence assumption, measured
        await db.query('CREATE STATISTICS t19_stx (mcv) ON payer_id, cpt_code FROM payer_claims');
        await db.query('ALTER STATISTICS t19_stx SET STATISTICS 1000');
        await db.query('ANALYZE payer_claims');
        const after = await estimate(db, Q.dup, [...PAIR], 'payer_claims');
        expect(after.estimated).toBeGreaterThan(after.actual / 2);
        expect(after.estimated).toBeLessThan(after.actual * 2);
        expect(after.lines.join('\n')).toMatch(/Materialize/); // the inner side is read once, not once per outer row
      },
      { max: 2, upTo: '0001_patients_claims' },
    );
  }, 120_000);

  it('Ex 3: the backfill is exact, garbage stays NULL (counted, not guessed), and the expand step rolls back without the app noticing', async () => {
    await withLabSchema(
      schema('ret'),
      async (db) => {
        await createLegacy(db, 'readings', 50_000);
        const t = traffic(db, 'readings', { readColumn: 'value', writeBoth: false });
        await db.query("SET lock_timeout = '2s'");
        await db.query('ALTER TABLE readings ADD COLUMN value_numeric numeric(12,4)');
        await db.query('ALTER TABLE readings DROP COLUMN value_numeric'); // rollback drill
        await db.query('ALTER TABLE readings ADD COLUMN value_numeric numeric(12,4)');
        t.deploy({ writeBoth: true });
        const bf = await backfill(db, 'readings', 5_000);
        expect(bf.batches).toBeGreaterThanOrEqual(10);
        expect(await mismatches(db, 'readings')).toBe(0);
        t.deploy({ readColumn: 'value_numeric' });
        await new Promise((r) => setTimeout(r, 200));
        const garbage = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM readings WHERE (${PARSE}) IS NULL`)).rows[0]?.n);
        const nulls = Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM readings WHERE value_numeric IS NULL')).rows[0]?.n);
        expect(nulls).toBe(garbage);
        expect(garbage).toBeGreaterThan(0);
        const traffic1 = await t.stop();
        expect(traffic1.errors).toEqual([]);
        expect(traffic1.writes).toBeGreaterThan(0);
      },
      { max: 4, upTo: '0001_patients_claims' },
    );
  }, 60_000);

  it('§6: a DDL without lock_timeout queues behind a report and stalls an ordinary read; with lock_timeout it fails fast and the read goes through', async () => {
    await withLabSchema(
      schema('lock'),
      async (db) => {
        await createLegacy(db, 'readings', 20_000);
        const without = await lockQueue(db, 'readings', false);
        expect(without.ddl).toBe('applied');
        expect(without.freshReadMs).toBeGreaterThan(2000); // queued behind the queued ALTER, behind the 3 s report
        const withTimeout = await lockQueue(db, 'readings', true);
        expect(withTimeout.ddl).toMatch(/lock timeout/);
        expect(withTimeout.freshReadMs).toBeLessThan(1500);
      },
      { max: 4, upTo: '0001_patients_claims' },
    );
  }, 60_000);

  it('MVCC: an open snapshot keeps dead tuples unremovable; the vitals see it, and see who blocks whom', async () => {
    await withLabSchema(
      schema('mvcc'),
      async (db) => {
        await setupClaims(db, 'churn', 20_000);
        const holder = createPool(LAB_DATABASE_URL, 1);
        const h = await holder.connect();
        try {
          await h.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
          await h.query('SELECT 1 FROM pg_class LIMIT 1');
          await new Promise((r) => setTimeout(r, 600));
          await churn(db, 'churn', ['accepted']);
          expect((await longTransactions(db, 300)).some((x) => x.state === 'idle in transaction')).toBe(true);
          expect(await vacuumVerbose(db, 'churn')).toMatch(/[1-9]\d* are dead but not yet removable/);
          await h.query('COMMIT');
          // The horizon is CLUSTER-WIDE: in the full suite, another test file's open transaction can
          // hold it after ours ends (observed: "0 removed … 20000 are dead but not yet removable").
          // Those are seconds long, so VACUUM again until the horizon passes, within 10 s.
          let report = '';
          for (let i = 0; i < 20 && !/tuples: [1-9]\d* removed/.test(report); i++) {
            if (i > 0) await new Promise((r) => setTimeout(r, 500));
            report = await vacuumVerbose(db, 'churn');
          }
          expect(report).toMatch(/tuples: [1-9]\d* removed/);
        } finally {
          h.release();
          await holder.end();
        }
        const a = await db.connect();
        const b = await db.connect();
        try {
          await a.query('BEGIN');
          await a.query("UPDATE churn SET status = 'paid' WHERE id = 1");
          const waiting = b.query("UPDATE churn SET status = 'denied' WHERE id = 1");
          await new Promise((r) => setTimeout(r, 300));
          const blocked = await blockedSessions(db);
          expect(blocked.some((x) => /UPDATE churn SET status = 'paid'/.test(x.blocking_query))).toBe(true);
          await a.query('COMMIT');
          await waiting;
        } finally {
          a.release();
          b.release();
        }
        expect((await xidAge(db)).every((x) => x.age < 200_000_000)).toBe(true);
        await bulkSession(db, (c) => c.query('SELECT 1'));
      },
      { max: 4, upTo: '0001_patients_claims' },
    );
  }, 60_000);
});
