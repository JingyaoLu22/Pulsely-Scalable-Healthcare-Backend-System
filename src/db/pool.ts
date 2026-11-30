/**
 * A pg pool with HONEST type parsers (Ch 15 §4 "where TypeScript stops protecting you").
 * pg's defaults, measured (docs/chapters/evidence/chapter-15/types-at-the-boundary.txt):
 *   BIGINT / COUNT(*) → a JS string ("2"): typed as `number` it concatenates ("2" + 1 = "21")
 *   DATE              → a JS Date at LOCAL midnight: a 1815-12-10 birth date serialises as
 *                       1815-12-09T23:42:30Z in Europe/Amsterdam (a DOB off by one day)
 * Here DATE stays its ISO text ('YYYY-MM-DD', a calendar date has no time zone) and
 * BIGINT stays a string; row schemas (zod) turn counts into numbers deliberately.
 */
import pg from 'pg';

const DATE_OID = 1082;

export const pulselyTypes: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) => (oid === DATE_OID ? (value: string) => value : pg.types.getTypeParser(oid, format === 'binary' ? 'binary' : 'text'))) as pg.CustomTypesConfig['getTypeParser'], // boundary-ok: pg's overloaded getTypeParser signature
};

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * `searchPath` pins every connection of the pool to one schema (a lab's or a test's).
 * It is an identifier, sent as a connection option: allow-listed, never interpolated raw.
 *
 * `pooler: 'pgbouncer'` (Ch 19, ADR-019b): the URL points at PgBouncer in transaction mode,
 * which REFUSES startup options (measured: "unsupported startup parameter in options:
 * statement_timeout", and the same for search_path, which Postgres 16 doesn't report to
 * clients, so PgBouncer can't track it per client). Then:
 * - the guards come from PgBouncer's `connect_query`, set once per SERVER connection;
 * - the schema comes from the role's default search_path `"$user", public`, so it must be
 *   the schema named after the login role (the env refuses anything else);
 * - nothing here may use session state across transactions (no session advisory locks, no
 *   `SET` without LOCAL). pg's parameterized queries use the UNNAMED prepared statement, so
 *   the book's "S_1 does not exist" can't happen; PgBouncer >= 1.21 also tracks named ones.
 */
export function createPool(connectionString: string, max = 10, o: { searchPath?: string; pooler?: 'pgbouncer' } = {}): pg.Pool {
  if (o.searchPath !== undefined && !SCHEMA_NAME.test(o.searchPath)) throw new Error(`refusing search_path ${JSON.stringify(o.searchPath)}`);
  if (o.pooler === 'pgbouncer' && o.searchPath !== undefined) throw new Error('through PgBouncer the schema is the login role\'s ("$user"): searchPath cannot be sent');
  return new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5_000,
    types: pulselyTypes,
    // Ch 17: server-side guards. A transaction left open (a bug, a hung client) can't pin
    // locks for longer than this, and no statement can run away.
    ...(o.pooler === 'pgbouncer'
      ? {}
      : { options: [o.searchPath ? `-c search_path=${o.searchPath}` : '', '-c idle_in_transaction_session_timeout=5000', '-c statement_timeout=30000'].filter(Boolean).join(' ') }),
  });
}

/** Anything that can run a query: a pool, or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

/** pg's error carries the SQLSTATE and the constraint name: that is how a violation is told apart from a crash. */
export function pgErrorOf(e: unknown): { code: string; constraint?: string; detail?: string } | undefined {
  if (!(e instanceof Error) || !('code' in e) || typeof e.code !== 'string') return undefined;
  const constraint = 'constraint' in e && typeof e.constraint === 'string' ? e.constraint : undefined;
  const detail = 'detail' in e && typeof e.detail === 'string' ? e.detail : undefined;
  return { code: e.code, ...(constraint ? { constraint } : {}), ...(detail ? { detail } : {}) };
}

/** SQLSTATEs Pulsely relies on (Postgres appendix A). */
export const SQLSTATE = { uniqueViolation: '23505', foreignKeyViolation: '23503', checkViolation: '23514', notNullViolation: '23502' } as const;
