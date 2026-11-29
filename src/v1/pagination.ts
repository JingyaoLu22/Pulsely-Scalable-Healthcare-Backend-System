/**
 * Collection pagination as a CONTRACT decision (Ch 10): every collection takes
 * `limit` (1-100, default 20) and an opaque `cursor`, and answers
 * `{ items, nextCursor }` (null on the last page). Keyset style: the cursor
 * names the last id the client saw, so pages stay stable while items are added.
 *
 * The cursor is opaque to clients but NOT tamper-proof yet: Ch 11 signs it
 * (HMAC) and benchmarks keyset vs offset. A decoded cursor is still untrusted
 * input, so it goes through a schema like everything else.
 */
import { z } from 'zod';
import { ProblemError } from '../lib/problem.js';

export const PageQuery = {
  limit: z
    .string()
    .regex(/^\d{1,3}$/, 'limit must be an integer')
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(20),
  cursor: z.string().max(200).optional(),
};

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

const CursorBody = z.strictObject({ after: z.string().min(1).max(100) });

export const encodeCursor = (afterId: string): string => Buffer.from(JSON.stringify({ after: afterId })).toString('base64url');

export function decodeCursor(cursor: string): string {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ProblemError('bad-request', 'invalid cursor');
  }
  const r = CursorBody.safeParse(raw);
  if (!r.success) throw new ProblemError('bad-request', 'invalid cursor');
  return r.data.after;
}

/** `items` must already be sorted by `idOf` ascending (the keyset order). */
export function paginate<T>(items: readonly T[], idOf: (t: T) => string, limit: number, cursor: string | undefined): Page<T> {
  const after = cursor === undefined ? undefined : decodeCursor(cursor);
  const start = after === undefined ? 0 : items.findIndex((t) => idOf(t) > after);
  const rest = start === -1 ? [] : items.slice(start);
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page, nextCursor: rest.length > limit && last !== undefined ? encodeCursor(idOf(last)) : null };
}
