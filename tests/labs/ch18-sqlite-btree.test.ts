/**
 * Ch 18 Ex 4: our reader of SQLite's file format against SQLite itself. If the reader
 * mis-parsed a page, the "B-tree on disk" it prints would be fiction; dbstat, PRAGMA
 * page_count and plain SELECTs are the oracle.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDb, crossCheck, pagesHoldingRecent, summarize } from '../../labs/ch18/sqlite-btree.js';
import { decodeRecord, levels, lookupIndex, lookupRowid, readHeader, readSchema, varint } from '../../labs/ch18/sqlite-pages.js';

const ROWS = 20_000;
let dir = '';
const fileFor = (pageSize: number) => path.join(dir, `t-${pageSize}.db`);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'pulsely-ch18-test-'));
  for (const ps of [1024, 65536]) buildDb(fileFor(ps), { pageSize: ps, rows: ROWS });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('Ch 18 Ex 4: SQLite file = pages = B-trees (our reader vs SQLite)', () => {
  it('varints and records decode per the file format', () => {
    expect(varint(Uint8Array.of(0x7f), 0)).toEqual([127, 1]);
    expect(varint(Uint8Array.of(0x81, 0x00), 0)).toEqual([128, 2]);
    // header size 4: serial types 1 (int8), 23 (text of 5 bytes), 0 (NULL)
    expect(decodeRecord(Uint8Array.of(4, 1, 23, 0, 0xfe, ...new TextEncoder().encode('hello')))).toEqual([-2, 'hello', null]);
  });

  it('the header, the file size and PRAGMA page_count agree', () => {
    const file = readFileSync(fileFor(1024));
    const h = readHeader(file);
    const db = new Database(fileFor(1024), { readonly: true });
    const pageCount = Number(db.pragma('page_count', { simple: true }));
    db.close();
    expect(h.pageSize).toBe(1024);
    expect(h.pageCount).toBe(pageCount);
    expect(statSync(fileFor(1024)).size).toBe(h.pageCount * h.pageSize);
  });

  it('every b-tree page matches dbstat (type, cells, unused bytes)', () => {
    for (const ps of [1024, 65536]) {
      const r = crossCheck(fileFor(ps), readFileSync(fileFor(ps)));
      expect(r.pages).toBeGreaterThan(10);
      expect(r.mismatches).toEqual([]);
    }
  });

  it('the B-tree invariants hold: all leaves at one depth; the table keeps every row in its leaves; the index holds every entry (interior pages too)', () => {
    const file = readFileSync(fileFor(1024));
    const h = readHeader(file);
    const { trees } = summarize(file);
    for (const t of trees) expect(t.depthsAgree).toBe(true);
    expect(trees.find((t) => t.name === 'observations')?.leafCells).toBe(ROWS);
    const index = readSchema(file, h).find((s) => s.name === 'observations_code_time');
    if (!index) throw new Error('index missing');
    const entries = levels(file, h, index.rootPage).flat().reduce((a, p) => a + p.cellCount, 0);
    expect(entries).toBe(ROWS); // SQLite index b-trees are B-trees: interior cells are real entries
  });

  it('a lookup is one page per level; through the index it is two walks (the bookmark lookup) to the same row SQLite returns', () => {
    const file = readFileSync(fileFor(1024));
    const h = readHeader(file);
    const schema = readSchema(file, h);
    const table = schema.find((s) => s.name === 'observations');
    const index = schema.find((s) => s.name === 'observations_code_time');
    if (!table || !index) throw new Error('schema');
    const depth = levels(file, h, table.rootPage).length;
    const db = new Database(fileFor(1024), { readonly: true });
    const row = db.prepare('SELECT loinc_code, value, observed_at FROM observations WHERE id = 12345').get() as { loinc_code: string; value: number; observed_at: string }; // boundary-ok: declared columns
    const target = db.prepare("SELECT loinc_code, observed_at, id FROM observations WHERE loinc_code = '8867-4' ORDER BY observed_at LIMIT 1 OFFSET 777").get() as { loinc_code: string; observed_at: string; id: number }; // boundary-ok
    db.close();
    const hit = lookupRowid(file, h, table.rootPage, 12345);
    expect(hit.path).toHaveLength(depth);
    expect(hit.record).toEqual([null, row.loinc_code, row.value, row.observed_at]); // INTEGER PRIMARY KEY is the rowid: stored as NULL
    const viaIndex = lookupIndex(file, h, index.rootPage, [target.loinc_code, target.observed_at]);
    expect(viaIndex.entry).toEqual([target.loinc_code, target.observed_at, target.id]);
    expect(lookupRowid(file, h, table.rootPage, target.id).record?.[3]).toBe(target.observed_at);
  });

  it('bigger pages, bigger fan-out, a shallower tree', () => {
    const small = summarize(readFileSync(fileFor(1024))).trees;
    const big = summarize(readFileSync(fileFor(65536))).trees;
    const depth = (ts: typeof small, n: string) => ts.find((t) => t.name === n)?.depth ?? 0;
    expect(depth(small, 'observations')).toBeGreaterThan(depth(big, 'observations'));
  });

  it('random keys (same width) do NOT leave SQLite leaves half-empty (it rebalances across siblings), but they scatter the newest entries over the whole index', () => {
    const file = readFileSync(fileFor(1024));
    const trees = summarize(file).trees;
    const fill = (n: string) => trees.find((t) => t.name === n)?.leafFillPct ?? 0;
    // the prediction (≈⅔ full) was wrong for SQLite: measured within a few points of sequential
    expect(Math.abs(fill('sqlite_autoindex_keyed_sequential_1') - fill('sqlite_autoindex_keyed_random_1'))).toBeLessThan(5);
    const schema = readSchema(file, readHeader(file));
    const hot = (n: string) => pagesHoldingRecent(file, schema.find((s) => s.name === n)?.rootPage ?? 0, ROWS - 999);
    const seq = hot('sqlite_autoindex_keyed_sequential_1');
    const rnd = hot('sqlite_autoindex_keyed_random_1');
    // sequential: the newest 1,000 entries are one contiguous run (~28 pages of 1 KB, of ~560);
    // random: they land on most of the index
    expect(seq.pages).toBeLessThan(seq.of / 10);
    expect(rnd.pages).toBeGreaterThan(rnd.of / 2);
    expect(rnd.pages).toBeGreaterThan(seq.pages * 10);
  });
});
