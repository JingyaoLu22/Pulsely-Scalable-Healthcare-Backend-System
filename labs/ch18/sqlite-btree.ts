/**
 * Ch 18 Ex 4: see a B-tree on disk. better-sqlite3 (new in Ch 18, inspection only) writes a
 * database with a chosen PRAGMA page_size; `sqlite-pages.ts` then reads the FILE (not
 * SQLite) and prints its pages, its trees, and the pages one lookup touches. Every page is
 * cross-checked against SQLite's own `dbstat` view.
 *
 *   npx tsx labs/ch18/sqlite-btree.ts            (no services needed; files go to a temp dir)
 *
 * SQLite maps the chapter's §3 neatly:
 *   a rowid table is a CLUSTERED B+tree (rows live in the leaves, keyed by rowid, like InnoDB);
 *   an index is a separate B-tree of (indexed columns…, rowid): a SECONDARY index, so a
 *   lookup through it is two walks, index then table (the bookmark lookup).
 */
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { leafDepths, levels, lookupIndex, lookupRowid, readHeader, readPage, readSchema, type Page, type Value } from './sqlite-pages.js';

/** mulberry32: deterministic synthetic data. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const CODES: ReadonlyArray<[string, number]> = [
  ['8867-4', 0.4],
  ['59408-5', 0.3],
  ['8480-6', 0.12],
  ['8462-4', 0.12],
  ['8310-5', 0.059],
  ['4548-4', 0.001],
];

/** Build a database file: observations (+ an index), and two keyed tables differing only in key ORDER. */
export function buildDb(file: string, o: { pageSize: number; rows: number; seed?: number }): void {
  const db = new Database(file);
  try {
    db.pragma(`page_size = ${o.pageSize}`); // must precede the first table
    db.pragma('journal_mode = DELETE'); // no -wal file: every page is in the main file
    db.exec(`
      CREATE TABLE observations (id INTEGER PRIMARY KEY, loinc_code TEXT NOT NULL, value REAL NOT NULL, observed_at TEXT NOT NULL);
      CREATE INDEX observations_code_time ON observations (loinc_code, observed_at);
      CREATE TABLE keyed_sequential (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE keyed_random (k TEXT PRIMARY KEY, v INTEGER NOT NULL);`);
    const rand = prng(o.seed ?? 18);
    const obs = db.prepare('INSERT INTO observations (loinc_code, value, observed_at) VALUES (?, ?, ?)');
    const seq = db.prepare('INSERT INTO keyed_sequential (k, v) VALUES (?, ?)');
    const rnd = db.prepare('INSERT INTO keyed_random (k, v) VALUES (?, ?)');
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    db.transaction(() => {
      for (let i = 0; i < o.rows; i++) {
        const r = rand();
        let acc = 0;
        const code = CODES.find(([, share]) => r < (acc += share))?.[0] ?? '4548-4';
        obs.run(code, Math.round((50 + rand() * 60) * 10) / 10, new Date(t0 + Math.floor((i / o.rows) * 365 * 86_400_000)).toISOString());
        // the same 16-character key width; only the insertion order differs
        seq.run(String(i).padStart(16, '0'), i);
        rnd.run(Array.from({ length: 2 }, () => Math.floor(rand() * 0x100000000).toString(16).padStart(8, '0')).join(''), i);
      }
    })();
  } finally {
    db.close();
  }
}

export interface TreeSummary {
  name: string;
  type: string;
  rootPage: number;
  depth: number;
  pagesPerLevel: number[];
  leafCells: number;
  avgInteriorFanout: number;
  leafFillPct: number;
  depthsAgree: boolean;
}

export function summarize(file: Uint8Array): { header: ReturnType<typeof readHeader>; trees: TreeSummary[] } {
  const h = readHeader(file);
  const trees = readSchema(file, h).map((s) => {
    const lv = levels(file, h, s.rootPage);
    const all = lv.flat();
    const leaves = all.filter((p) => p.type.startsWith('leaf'));
    const interior = all.filter((p) => p.type.startsWith('interior'));
    const usedLeaf = leaves.reduce((a, p) => a + (h.pageSize - p.unused - (p.pageNo === 1 ? 100 : 0)), 0);
    return {
      name: s.name,
      type: s.type,
      rootPage: s.rootPage,
      depth: lv.length,
      pagesPerLevel: lv.map((l) => l.length),
      leafCells: leaves.reduce((a, p) => a + p.cellCount, 0),
      avgInteriorFanout: interior.length ? Math.round((interior.reduce((a, p) => a + p.cellCount + 1, 0) / interior.length) * 10) / 10 : 0,
      leafFillPct: Math.round((usedLeaf / (leaves.length * h.pageSize)) * 1000) / 10,
      depthsAgree: leafDepths(file, h, s.rootPage).size === 1,
    };
  });
  return { header: h, trees };
}

/**
 * Locality: how many pages of an index hold its newest entries (rowid ≥ `minRowid`; an index
 * entry's last column is the rowid, and rowids here follow insertion order). These are the
 * pages the last inserts had to touch, i.e. the index's share of the hot working set.
 */
export function pagesHoldingRecent(file: Uint8Array, root: number, minRowid: number): { pages: number; of: number } {
  const h = readHeader(file);
  const all = levels(file, h, root).flat();
  const hot = all.filter((p) => p.cells.some((c) => {
    const last = c.record?.at(-1);
    return typeof last === 'number' && last >= minRowid;
  }));
  return { pages: hot.length, of: all.length };
}

/** Compare every b-tree page with SQLite's dbstat (page type, cell count, unused bytes). */
export function crossCheck(fileName: string, file: Uint8Array): { pages: number; mismatches: string[] } {
  const h = readHeader(file);
  const db = new Database(fileName, { readonly: true });
  try {
    const stat = db.prepare('SELECT name, pageno, pagetype, ncell, unused FROM dbstat ORDER BY pageno').all() as Array<{ name: string; pageno: number; pagetype: string; ncell: number; unused: number }>; // boundary-ok: dbstat's documented columns
    const mismatches: string[] = [];
    for (const s of stat) {
      if (s.pagetype === 'overflow') continue;
      const p = readPage(file, h, s.pageno);
      const kind = p.type.startsWith('leaf') ? 'leaf' : 'internal';
      if (kind !== s.pagetype || p.cellCount !== s.ncell || p.unused !== s.unused) mismatches.push(`page ${s.pageno} (${s.name}): ours ${kind}/${p.cellCount}/${p.unused} vs dbstat ${s.pagetype}/${s.ncell}/${s.unused}`);
    }
    return { pages: stat.length, mismatches };
  } finally {
    db.close();
  }
}

/** One leaf page's anatomy: header, slot array, cells growing from the end. */
export function anatomy(p: Page, pageSize: number): string[] {
  const firstCell = p.cells[0];
  const lastCell = p.cells.at(-1);
  const show = (v: Value[] | undefined) => JSON.stringify(v?.map((x) => (x instanceof Uint8Array ? `blob(${x.length})` : x)));
  return [
    `page ${p.pageNo}: ${p.type}, ${p.cellCount} cells, page size ${pageSize}`,
    `  header @${p.headerAt}: type byte, first freeblock ${p.firstFreeblock}, cell count ${p.cellCount}, cell content starts @${p.cellContentStart}, fragmented bytes ${p.fragmentedBytes}`,
    `  slot array @${p.headerAt + 8}..${p.headerAt + 8 + 2 * p.cellCount}: [${p.cellPointers.slice(0, 6).join(', ')}, …, ${p.cellPointers.slice(-3).join(', ')}]`,
    `  free gap: ${p.unused} bytes between the slot array's end (@${p.headerAt + 8 + 2 * p.cellCount}) and the first cell (@${p.cellContentStart})`,
    `  slot 0 (smallest key) → offset ${firstCell?.offset}: rowid ${firstCell?.rowid} ${show(firstCell?.record)}`,
    `  slot ${p.cellCount - 1} (largest key) → offset ${lastCell?.offset}: rowid ${lastCell?.rowid} ${show(lastCell?.record)}`,
    `  (key order runs through the slots; the bytes were placed from the page's end inward as rows arrived)`,
  ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pulsely-ch18-'));
  try {
    const rows = 100_000;
    const mem = new Database(':memory:');
    const version = String(mem.prepare('SELECT sqlite_version()').pluck().get());
    mem.close();
    console.log(`Ch 18 Ex 4: a B-tree on disk (SQLite ${version} via better-sqlite3; ${rows.toLocaleString('en-US')} synthetic rows per table)\n`);
    for (const pageSize of [1024, 4096, 65536]) {
      const name = path.join(dir, `obs-${pageSize}.db`);
      buildDb(name, { pageSize, rows });
      const file = readFileSync(name);
      const { header, trees } = summarize(file);
      const check = crossCheck(name, file);
      console.log(`PRAGMA page_size = ${pageSize}: file ${statSync(name).size.toLocaleString('en-US')} bytes = ${header.pageCount} pages × ${header.pageSize}; dbstat agrees on ${check.pages - check.mismatches.length}/${check.pages} pages${check.mismatches.length ? ` (MISMATCH: ${check.mismatches.slice(0, 3).join('; ')})` : ''}`);
      for (const t of trees)
        console.log(
          `  ${t.type.padEnd(5)} ${t.name.padEnd(36)} root page ${String(t.rootPage).padStart(5)}  depth ${t.depth}  pages per level [${t.pagesPerLevel.join(', ')}]  leaf cells ${t.leafCells}  interior fan-out ${t.avgInteriorFanout}  leaf fill ${t.leafFillPct}%  all leaves same depth: ${t.depthsAgree}`,
        );
      if (pageSize === 4096) {
        const h = readHeader(file);
        const schema = readSchema(file, h);
        for (const name of ['sqlite_autoindex_keyed_sequential_1', 'sqlite_autoindex_keyed_random_1']) {
          const ix = schema.find((s) => s.name === name);
          const hot = ix ? pagesHoldingRecent(file, ix.rootPage, rows - 999) : undefined;
          console.log(`  the newest 1,000 entries of ${name} live on ${hot?.pages} of its ${hot?.of} pages`);
        }
        const table = schema.find((s) => s.name === 'observations');
        const index = schema.find((s) => s.name === 'observations_code_time');
        if (!table || !index) throw new Error('schema');
        const leaf = levels(file, h, table.rootPage).at(-1)?.[0];
        if (leaf) {
          console.log('');
          for (const l of anatomy(leaf, h.pageSize)) console.log(`  ${l}`);
        }
        const rowid = 77_777;
        const viaTable = lookupRowid(file, h, table.rootPage, rowid);
        const db = new Database(name, { readonly: true });
        const sqlRow = db.prepare('SELECT id, loinc_code, value, observed_at FROM observations WHERE id = ?').get(rowid) as { id: number; loinc_code: string; value: number; observed_at: string }; // boundary-ok: the four declared columns
        const target = db.prepare("SELECT loinc_code, observed_at, id FROM observations WHERE loinc_code = '4548-4' ORDER BY observed_at LIMIT 1 OFFSET 40").get() as { loinc_code: string; observed_at: string; id: number }; // boundary-ok: declared columns
        db.close();
        console.log(`\n  lookup rowid ${rowid} in the table b-tree: pages ${viaTable.path.join(' → ')} (${viaTable.path.length} page reads), row from the raw bytes ${JSON.stringify(viaTable.record)}; SQLite says ${JSON.stringify(sqlRow)}`);
        const viaIndex = lookupIndex(file, h, index.rootPage, [target.loinc_code, target.observed_at]);
        const pointer = viaIndex.entry?.at(-1);
        const thenTable = typeof pointer === 'number' ? lookupRowid(file, h, table.rootPage, pointer) : undefined;
        console.log(
          `  lookup (loinc_code, observed_at) = (${target.loinc_code}, ${target.observed_at}) through the index: pages ${viaIndex.path.join(' → ')} → entry ${JSON.stringify(viaIndex.entry)} → rowid ${pointer} → table pages ${thenTable?.path.join(' → ')}: ${viaIndex.path.length} + ${thenTable?.path.length} page reads (the bookmark lookup); SQLite says rowid ${target.id}`,
        );
      }
      console.log('');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
