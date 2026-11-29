/**
 * Ch 11 Ex 1 + Ex 2: keyset pagination with signed cursors, and the validation
 * boundary on every collection.
 *
 * The two invariants (book §3), checked under mutation:
 *   stability    an item appears at most once across pages (no duplicates)
 *   completeness an item present before AND after the scan is never skipped
 * and the total-order invariant: a sort key that ties (createdAt alone) breaks
 * keyset too; the (createdAt, id) tiebreaker fixes it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CursorCodec, queryFingerprint } from '../../src/v1/cursor.js';
import { compareTuples, keysetPage, type SortSpec } from '../../src/v1/pagination.js';
import { ProblemError } from '../../src/lib/problem.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

interface Row {
  id: string;
  createdAt: number;
}
const NEWEST_FIRST: SortSpec<Row> = { dir: 'desc', key: (r) => [r.createdAt, r.id] };
const BY_TIME_ONLY: SortSpec<Row> = { dir: 'desc', key: (r) => [r.createdAt] }; // the pitfall: not a total order

/** The naive alternative, here only to show what it does wrong: ORDER BY … LIMIT n OFFSET (page-1)*n. */
function offsetPage(rows: readonly Row[], limit: number, page: number): Row[] {
  return [...rows].sort((a, b) => -compareTuples(NEWEST_FIRST.key(a), NEWEST_FIRST.key(b))).slice((page - 1) * limit, page * limit);
}
/** Keyset page 1, then whatever `mutate` does to the live set, then keyset page 2. */
function keysetTwoPages(rows: Row[], limit: number, mutate: (rows: Row[]) => void, sort = NEWEST_FIRST): Row[] {
  const p1 = keysetPage(rows, sort, limit, undefined);
  mutate(rows);
  const p2 = keysetPage(rows, sort, limit, p1.last);
  return [...p1.items, ...p2.items];
}
const timeline = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `e${String(i).padStart(3, '0')}`, createdAt: 1000 + i * 10 }));
const ids = (rs: Row[]) => rs.map((r) => r.id);

describe('the two invariants under mutation (book §3)', () => {
  it('an INSERT between pages: offset repeats a row (stability broken); keyset does not', () => {
    const rows = timeline(10); // newest first: e009 … e000
    const p1 = offsetPage(rows, 5, 1);
    rows.push({ id: 'e999', createdAt: 9999 }); // a nurse records a new vital
    const p2 = offsetPage(rows, 5, 2);
    const seen = [...ids(p1), ...ids(p2)];
    expect(seen.filter((id) => id === 'e005')).toHaveLength(2); // "row 5" again on page 2

    const ks = ids(keysetTwoPages(timeline(10), 5, (r) => r.push({ id: 'e999', createdAt: 9999 })));
    expect(new Set(ks).size).toBe(ks.length);
    expect(ks).toEqual(['e009', 'e008', 'e007', 'e006', 'e005', 'e004', 'e003', 'e002', 'e001', 'e000']);
  });

  it('a DELETE (a result retracted) between pages: offset silently skips a row (completeness broken); keyset does not', () => {
    const rows = timeline(10);
    const p1 = offsetPage(rows, 5, 1);
    rows.splice(rows.findIndex((r) => r.id === 'e008'), 1); // retracted: posted to the wrong patient
    const p2 = offsetPage(rows, 5, 2);
    const seen = [...ids(p1), ...ids(p2)];
    expect(seen).not.toContain('e004'); // never shown, though it existed before AND after
    const ks = ids(keysetTwoPages(timeline(10), 5, (r) => r.splice(r.findIndex((x) => x.id === 'e008'), 1)));
    expect(ks).toContain('e004');
    expect(ks.filter((id) => id !== 'e008')).toEqual(['e009', 'e007', 'e006', 'e005', 'e004', 'e003', 'e002', 'e001', 'e000']);
  });

  it('the total-order invariant: a keyset on createdAt ALONE skips the tied rows; (createdAt, id) does not', () => {
    // an order set: three rows in the same millisecond, split by the page boundary
    const rows: Row[] = [
      { id: 'a', createdAt: 50 },
      { id: 'b', createdAt: 40 },
      { id: 'c', createdAt: 30 },
      { id: 'd', createdAt: 30 },
      { id: 'e', createdAt: 30 },
      { id: 'f', createdAt: 20 },
    ];
    const tiesOnly = ids(keysetTwoPages([...rows], 3, () => {}, BY_TIME_ONLY));
    expect(tiesOnly.length).toBeLessThan(6); // "strictly after 30" drops the other rows at 30
    const total = ids(keysetTwoPages([...rows], 3, () => {}));
    expect(total).toEqual(['a', 'b', 'e', 'd', 'c', 'f']); // all six, once (ties broken by id, descending)
  });
});

describe('cursors: opaque, signed, scoped (book §4, §8)', () => {
  const codec = new CursorCodec('x'.repeat(32));
  const scope = { s: 'new', q: queryFingerprint('/orders', { kind: 'lab' }), u: 'user:c-reyes' };
  const cursor = codec.encode({ v: 1, ...scope, k: [1_700_000_000_000, '0193-a'] });
  const reject = (raw: string, sc = scope) => {
    try {
      codec.decode(raw, sc);
    } catch (err) {
      return err instanceof ProblemError ? `${err.status} ${err.message}` : 'other';
    }
    return 'accepted';
  };

  it('round-trips, and the payload is not a page number', () => {
    expect(codec.decode(cursor, scope)).toEqual([1_700_000_000_000, '0193-a']);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it('a hand-crafted or edited cursor is a 400: payload tampered, signature tampered, unsigned, garbage', () => {
    const [payload = '', sig = ''] = cursor.split('.');
    const forged = Buffer.from(JSON.stringify({ v: 1, ...scope, k: [9_999_999_999_999, 'zzz'] })).toString('base64url');
    expect(reject(`${forged}.${sig}`)).toBe('400 invalid cursor');
    expect(reject(`${payload}.${sig.slice(0, -2)}AA`)).toBe('400 invalid cursor');
    expect(reject(payload)).toBe('400 invalid cursor');
    expect(reject('not-a-cursor')).toBe('400 invalid cursor');
    expect(reject(Buffer.from(JSON.stringify({ after: 'e1' })).toString('base64url'))).toBe('400 invalid cursor'); // a Ch 10 cursor
  });

  it('scoped: another principal, another sort or other filters cannot use it', () => {
    expect(reject(cursor, { ...scope, u: 'user:c-nakamura' })).toBe('400 invalid cursor');
    expect(reject(cursor, { ...scope, s: 'oldest' })).toBe('400 invalid cursor');
    expect(reject(cursor, { ...scope, q: queryFingerprint('/orders', { kind: 'prescription' }) })).toBe('400 invalid cursor');
  });

  it('a different secret (another instance, not sharing PULSELY_CURSOR_SECRET) refuses it', () => {
    expect(() => new CursorCodec('y'.repeat(32)).decode(cursor, scope)).toThrow(ProblemError);
    expect(() => new CursorCodec('short')).toThrow(/32 bytes/);
  });
});

describe('over HTTP (/v1)', () => {
  let h: V1Harness;
  beforeAll(async () => {
    h = await startV1();
  });
  afterAll(() => h.close());
  const get = (path: string, cookie: string = SESSIONS.reyes) => fetch(`${h.base}/v1${path}`, { headers: { cookie } });

  async function walk(path: string, cookie: string = SESSIONS.reyes) {
    const all: Array<{ id: string; createdAt: string }> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const sep = path.includes('?') ? '&' : '?';
      const res = await get(`${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''}`, cookie);
      expect(res.status).toBe(200);
      const body = await res.json();
      all.push(...body.items);
      cursor = body.nextCursor;
      pages++;
    } while (cursor !== null && pages < 100);
    return { all, pages };
  }

  it('walks every order exactly once, newest first, across order-set ties (limit 7)', async () => {
    const { all, pages } = await walk('/orders?limit=7');
    const mine = h.clinical.listOrders().filter((o) => o.patientId === 'p-1001' || o.patientId === 'p-1003');
    expect(all).toHaveLength(mine.length);
    expect(new Set(all.map((o) => o.id)).size).toBe(mine.length);
    expect(pages).toBe(Math.ceil(mine.length / 7));
    for (let i = 1; i < all.length; i++) {
      const [a, b] = [all[i - 1], all[i]];
      if (!a || !b) continue;
      expect(compareTuples([Date.parse(a.createdAt), a.id], [Date.parse(b.createdAt), b.id])).toBeGreaterThan(0); // strictly descending
    }
    const ties = mine.length - new Set(mine.map((o) => o.createdAt.getTime())).size;
    expect(ties).toBeGreaterThan(0); // the seed really has same-millisecond order sets
  });

  it('a partner sees only the orders routed to it, and nothing clinical', async () => {
    const { all } = await walk('/orders?limit=50', SESSIONS.acme);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((o) => (o as unknown as { performer: string }).performer === 'org-acme-labs')).toBe(true);
    expect((await get('/encounters', SESSIONS.acme)).status).toBe(403);
    expect((await get('/search/patients?q=jo', SESSIONS.acme)).status).toBe(403);
  });

  it('an encounter created between pages shifts nothing: the 5 that existed before AND after appear exactly once', async () => {
    const post = async () =>
      (await (await fetch(`${h.base}/v1/encounters`, { method: 'POST', headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json' }, body: JSON.stringify({ ...ENCOUNTER, patientId: 'p-1003' }) })).json()).id as string;
    const before: string[] = [];
    for (let i = 0; i < 5; i++) before.push(await post());
    const p1 = await (await get('/encounters?sort=new&limit=3&patientId=p-1003')).json();
    await new Promise((r) => setTimeout(r, 2));
    const inserted = await post(); // at the head, while the clinician reads page 1 (with offset: page 2 would repeat a row)
    const p2 = await (await get(`/encounters?sort=new&limit=3&patientId=p-1003&cursor=${encodeURIComponent(p1.nextCursor)}`)).json();
    const seen = [...p1.items, ...p2.items].map((e: { id: string }) => e.id);
    expect(seen).toHaveLength(5); // no duplicate (stability)
    expect([...seen].sort()).toEqual([...before].sort()); // none skipped (completeness)
    expect(seen).not.toContain(inserted); // it is NEWER than the bookmark: the next refresh shows it
    expect(p2.nextCursor).toBeNull();
  });

  it('a cursor is refused for another principal or other filters (and counted on /metrics)', async () => {
    const page = await (await get('/orders?limit=2&kind=lab')).json();
    const c = encodeURIComponent(page.nextCursor);
    expect((await get(`/orders?limit=2&kind=lab&cursor=${c}`)).status).toBe(200);
    expect((await get(`/orders?limit=2&kind=lab&cursor=${c}`, SESSIONS.nakamura)).status).toBe(400);
    expect((await get(`/orders?limit=2&kind=prescription&cursor=${c}`)).status).toBe(400);
    const m = await (await fetch(`${h.base}/metrics`)).json();
    expect(m.cursors.decodeFailures).toBeGreaterThanOrEqual(2);
  });

  it('Ex 2: ?limit=99999 and ?sort=ssn are 400 with a field-level issue; page/offset get a useful message', async () => {
    const limit = await get('/encounters?limit=99999');
    expect(limit.status).toBe(400);
    expect((await limit.json()).issues).toEqual([expect.objectContaining({ path: 'limit', code: 'too_big' })]); // "max 100", not "not an integer"
    const sort = await get('/encounters?sort=ssn');
    expect(sort.status).toBe(400);
    expect((await sort.json()).issues).toEqual([expect.objectContaining({ path: 'sort', message: 'sort must be one of: oldest, new, scheduled' })]);
    const page = await get('/orders?page=2');
    expect(page.status).toBe(400);
    expect((await page.json()).issues[0].message).toMatch(/cursor pagination/);
    expect((await get('/patients/p-1001?expand=all')).status).toBe(400); // a point read takes no parameters
  });

  it('Ex 2: an unknown body key on a write is rejected by the strict schema (mass assignment)', async () => {
    const res = await fetch(`${h.base}/v1/encounters`, {
      method: 'POST',
      headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json' },
      body: JSON.stringify({ ...ENCOUNTER, status: 'signed' }), // "attest" a note you had no authority to sign
    });
    expect(res.status).toBe(422);
    expect((await res.json()).issues[0]).toMatchObject({ code: 'unrecognized_keys' });
  });

  it('patient search: accent- and case-insensitive, MRN exact, care-team scoped', async () => {
    const jose = await (await get('/search/patients?q=JOSE')).json();
    expect(jose.items.map((p: { name: string }) => p.name)).toEqual(['José Muñoz']);
    expect((await (await get('/search/patients?q=MRN-000003')).json()).items).toHaveLength(1);
    expect((await (await get('/search/patients?q=okafor')).json()).items).toEqual([]); // exists, not on Dr. Reyes's team
  });
});
