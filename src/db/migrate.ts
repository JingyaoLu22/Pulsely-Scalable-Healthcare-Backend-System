/**
 * The schema is CODE (Ch 15 §5): versioned DDL files in db/schema/<name>/NNNN_*.sql,
 * applied in order, each once, each in its own transaction (Postgres DDL is transactional:
 * a failing migration leaves nothing half-applied), except the ones marked
 * `-- pulsely:no-transaction` (Ch 19). The full migration discipline (expand/contract on a
 * live schema, zero-downtime ALTER) is Ch 16, Ch 19 and Ch 38.
 *
 * The target schema is an IDENTIFIER, and identifiers cannot be bind parameters
 * ($1 binds values only). So it is allow-listed by pattern AND escaped: the one place
 * SQL text is built from a variable, and the variable can't be anything but a name.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type { Queryable } from './pool.js';

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function schemaIdent(name: string): string {
  if (!SCHEMA_NAME.test(name)) throw new Error(`refusing schema name ${JSON.stringify(name)}: lowercase letters, digits, underscores only`);
  return pg.escapeIdentifier(name);
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

/** A migration whose first line is this marker runs OUTSIDE a transaction (Ch 19: CREATE INDEX CONCURRENTLY can't run in one). */
export const NO_TRANSACTION = '-- pulsely:no-transaction';

/**
 * The statements of a no-transaction migration: comments stripped, split on `;` at a line end.
 * Deliberately simple: such files hold plain DDL (no functions, no semicolons inside strings).
 */
export function splitStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export interface MigrateOptions {
  schema: string;
  dir: string;
  /** pin a schema VERSION (inclusive): a chapter's labs run against the schema they teach, the way a git tag pins code */
  upTo?: string;
  /** Ch 19 safe DDL: a migration that can't get its lock FAILS FAST instead of queueing every query behind it */
  lockTimeout?: string;
  /** long index builds are fine (CONCURRENTLY doesn't block writers); runaway ones are not */
  statementTimeout?: string;
}

/**
 * Apply the pending migrations in order, each ONCE (recorded in schema_migrations):
 * - a normal migration runs in its own transaction (Postgres DDL is transactional: a failing
 *   one leaves nothing half-applied; the ones before it stay applied and recorded);
 * - a `-- pulsely:no-transaction` migration runs statement by statement (CONCURRENTLY), and is
 *   recorded only after its last statement. It must therefore be safe to re-run: Pulsely's
 *   drop an INVALID leftover first (`DROP INDEX CONCURRENTLY IF EXISTS` before each CREATE).
 * Every migration runs under `lock_timeout` + `statement_timeout`, one runner at a time
 * (a session advisory lock: run migrations on a DIRECT connection, never through PgBouncer's
 * transaction mode, where session state doesn't survive).
 */
export async function migrate(pool: pg.Pool, o: MigrateOptions): Promise<MigrateResult> {
  const files = fs
    .readdirSync(o.dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .filter((f) => o.upTo === undefined || f.slice(0, -'.sql'.length) <= o.upTo)
    .sort();
  const schema = schemaIdent(o.schema);
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('pulsely.migrate.' || $1))", [o.schema]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query("SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)", [o.lockTimeout ?? '5s', o.statementTimeout ?? '15min']);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    const result: MigrateResult = { applied: [], skipped: [] };
    for (const f of files) {
      const version = f.slice(0, -'.sql'.length);
      if (done.has(version)) {
        result.skipped.push(version);
        continue;
      }
      const sql = fs.readFileSync(path.join(o.dir, f), 'utf8');
      if (sql.startsWith(NO_TRANSACTION)) {
        for (const statement of splitStatements(sql)) await client.query(statement);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      } else {
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }
      result.applied.push(version);
    }
    return result;
  } catch (err) {
    broken = true;
    throw err;
  } finally {
    if (!broken) {
      await client.query('RESET search_path; RESET lock_timeout; RESET statement_timeout');
      await client.query("SELECT pg_advisory_unlock(hashtext('pulsely.migrate.' || $1))", [o.schema]);
    }
    client.release(broken); // a connection that failed mid-migration is destroyed, with its session state and lock
  }
}

/** Run `fn` with search_path set to `schema` on one pooled client (labs, tests, scripts). */
export async function inSchema<T>(pool: pg.Pool, schema: string, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO ${schemaIdent(schema)}`);
    return await fn(client);
  } finally {
    await client.query('RESET search_path');
    client.release();
  }
}
