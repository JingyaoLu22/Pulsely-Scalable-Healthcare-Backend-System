/**
 * The schema is CODE (Ch 15 §5): versioned DDL files in db/schema/<name>/NNNN_*.sql,
 * applied in order, each once, in ONE transaction (Postgres DDL is transactional: a
 * failing migration leaves nothing half-applied). The full migration discipline
 * (expand/contract on a live schema, zero-downtime ALTER) is Ch 16 and Ch 38.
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

/**
 * `upTo` pins a schema VERSION (inclusive): a chapter's labs run against the schema they
 * teach (Ch 15's drills against 0001-0002), the way a git tag pins the code.
 */
export async function migrate(pool: pg.Pool, o: { schema: string; dir: string; upTo?: string }): Promise<MigrateResult> {
  const files = fs
    .readdirSync(o.dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .filter((f) => o.upTo === undefined || f.slice(0, -'.sql'.length) <= o.upTo)
    .sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schemaIdent(o.schema)}`);
    await client.query(`SET LOCAL search_path TO ${schemaIdent(o.schema)}`);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    const result: MigrateResult = { applied: [], skipped: [] };
    for (const f of files) {
      const version = f.slice(0, -'.sql'.length);
      if (done.has(version)) {
        result.skipped.push(version);
        continue;
      }
      await client.query(fs.readFileSync(path.join(o.dir, f), 'utf8'));
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      result.applied.push(version);
    }
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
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
