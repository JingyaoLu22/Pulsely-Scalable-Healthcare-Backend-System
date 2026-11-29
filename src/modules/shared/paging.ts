/**
 * One page of a collection (Ch 11, ADR-011 a), transport-neutral since Ch 14:
 * decode the caller's cursor (signed, scoped to resource + filters + sort +
 * principal), take `limit` rows strictly after it in the sort's total order, and
 * sign a cursor for the last row served.
 */
import { queryFingerprint, type CursorCodec } from '../../v1/cursor.js';
import { keysetPage, type Page, type SortSpec } from '../../v1/pagination.js';

export interface PageRequest {
  /** The request path WITHOUT the version prefix: cursors minted under /v1 work on the alias and back. */
  path: string;
  limit: number;
  cursor?: string | undefined;
}

export function pageOf<T, R>(
  cursors: CursorCodec,
  req: PageRequest,
  items: readonly T[],
  sort: { name: string; spec: SortSpec<T> },
  filters: Record<string, unknown>,
  sub: string,
  map: (t: T) => R,
): Page<R> {
  const scope = { s: sort.name, q: queryFingerprint(req.path.replace(/^\/v1/, ''), filters), u: sub };
  const after = req.cursor === undefined ? undefined : cursors.decode(req.cursor, scope);
  const p = keysetPage(items, sort.spec, req.limit, after);
  return { items: p.items.map(map), nextCursor: p.hasMore && p.last ? cursors.encode({ v: 1, ...scope, k: [...p.last] }) : null };
}

const byCreated = <T extends { createdAt: Date; id: string }>(dir: 'asc' | 'desc'): SortSpec<T> => ({ dir, key: (t) => [t.createdAt.getTime(), t.id] });
export { byCreated };
export const BY_ID: SortSpec<{ id: string }> = { dir: 'asc', key: (t) => [t.id] };
