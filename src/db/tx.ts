/**
 * Transactions (Ch 17). A transaction is bound to ONE connection: every statement of it
 * runs on the client checked out here, never on the pool (a `pool.query` may land on
 * another connection and silently run outside the BEGIN).
 */
import type pg from 'pg';
import { pgErrorOf } from './pool.js';

export type Isolation = 'read committed' | 'repeatable read' | 'serializable';
const BEGIN: Readonly<Record<Isolation, string>> = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

export async function withTransaction<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>, o: { isolation?: Isolation } = {}): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query(BEGIN[o.isolation ?? 'read committed']);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true; // the connection is unusable: destroy it instead of returning it to the pool
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/** The SQLSTATEs that mean "run the WHOLE transaction again": serialization failure, deadlock. */
export const RETRYABLE = new Set(['40001', '40P01']);

/**
 * A bounded retry of a WHOLE transaction (book §5): retry only retryable outcomes, cap
 * the attempts, and back off with full jitter so a contention spike doesn't become a
 * lockstep retry storm on the same hot row.
 */
export async function withRetry<T>(fn: () => Promise<T>, o: { max?: number; baseMs?: number; onRetry?: (code: string, attempt: number) => void } = {}): Promise<T> {
  const max = o.max ?? 5;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = pgErrorOf(err)?.code ?? '';
      if (!RETRYABLE.has(code) || attempt >= max) throw err;
      o.onRetry?.(code, attempt);
      await new Promise((r) => setTimeout(r, Math.random() * (o.baseMs ?? 5) * 2 ** (attempt - 1)));
    }
  }
}
