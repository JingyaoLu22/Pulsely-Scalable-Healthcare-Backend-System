/**
 * Keyset pagination (Ch 10 contract, Ch 11 mechanics).
 *
 * Every collection takes `limit` (1-100, default 20) and an opaque `cursor`, and
 * answers `{ items, nextCursor }` (null on the last page). The cursor is a
 * BOOKMARK IN THE DATA ("the last row you saw had sort key (t, id); continue
 * strictly after it"), not a page number (a coordinate in a snapshot that no
 * longer exists). So, under concurrent inserts and deletes:
 *   stability:    a row appears at most once across pages;
 *   completeness: a row present before AND after the scan is never skipped.
 *
 * Both need a TOTAL order: every sort spec ends in the row's unique id (the
 * tiebreaker). `createdAt` alone ties within a millisecond, and a keyset on a
 * tied key skips or repeats the tied rows (labs/ch11 measures it in Postgres).
 *
 * `page` and `offset` are recognised only to be refused with a useful message:
 * offset is O(depth) and inconsistent under mutation (ADR-011).
 * (There is no `total_count` either: it is the full scan keyset exists to avoid.)
 */
import { z } from 'zod';
import type { KeyTuple } from './cursor.js';

export const MAX_LIMIT = 100;

const noOffset = (name: string) => z.never(`${name} is not supported: this API uses cursor pagination; pass the nextCursor from the previous page`).optional();

/** Spread into every collection's strict query schema. */
export const PageQuery = {
  limit: z
    .string()
    .regex(/^\d{1,9}$/, 'limit must be a positive integer') // length-bounded, so the range check below can say what's wrong
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_LIMIT))
    .default(20),
  cursor: z.string().min(1).max(1024).optional(),
  page: noOffset('page'),
  offset: noOffset('offset'),
};

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** One allow-listed sort: a key tuple ending in a UNIQUE id, and a direction applied to the whole tuple. */
export interface SortSpec<T> {
  readonly key: (t: T) => KeyTuple;
  readonly dir: 'asc' | 'desc';
}

/** Lexicographic tuple order ("dictionary order"): the first differing position decides. */
export function compareTuples(a: KeyTuple, b: KeyTuple): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) break;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * The in-memory analogue of `WHERE (k1, id) > ($k1, $id) ORDER BY k1, id LIMIT n`.
 * (In memory it still sorts and scans; the flat-cost index SEEK is what Postgres
 * adds in Part IV, with an index matching the sort, e.g. (created_at DESC, id DESC).)
 */
export function keysetPage<T>(items: readonly T[], sort: SortSpec<T>, limit: number, after: KeyTuple | undefined): { items: T[]; last: KeyTuple | undefined; hasMore: boolean } {
  const sign = sort.dir === 'asc' ? 1 : -1;
  const ordered = [...items].sort((a, b) => sign * compareTuples(sort.key(a), sort.key(b)));
  const rest = after === undefined ? ordered : ordered.filter((t) => sign * compareTuples(sort.key(t), after) > 0);
  const page = rest.slice(0, limit);
  const lastItem = page[page.length - 1];
  return { items: page, last: lastItem === undefined ? undefined : sort.key(lastItem), hasMore: rest.length > limit };
}
