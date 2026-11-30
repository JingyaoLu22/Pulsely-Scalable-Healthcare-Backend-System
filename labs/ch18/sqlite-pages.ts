/**
 * Ch 18 Ex 4: read a SQLite database file as what it is, an array of fixed-size pages, each
 * one node of a B-tree. Written from the published file format
 * (https://sqlite.org/fileformat2.html), with no SQLite code involved, so what it prints
 * is what's on disk. `labs/ch18/sqlite-btree.ts` cross-checks every page against SQLite's
 * own `dbstat` view.
 *
 * Page anatomy (§3's diagram, literally):
 *   [ header 8 or 12 bytes ][ cell pointer array: 2 bytes per cell → ][ free … ][ ← cells, from the end ]
 * The cell pointer array is the slot array: outsiders find a cell through its slot, so
 * SQLite can move a cell's bytes inside the page without telling anyone.
 */

export type PageType = 'interior-index' | 'interior-table' | 'leaf-index' | 'leaf-table';
const TYPES: Record<number, PageType> = { 2: 'interior-index', 5: 'interior-table', 10: 'leaf-index', 13: 'leaf-table' };

export interface DbHeader {
  pageSize: number;
  usable: number;
  pageCount: number;
  freelistPages: number;
  encoding: number;
}

export interface Cell {
  /** byte offset of the cell inside its page (from the cell pointer array) */
  offset: number;
  /** interior pages: the child page left of this cell's key */
  leftChild?: number;
  /** table b-trees: the rowid (the key) */
  rowid?: number;
  /** leaf-table and index cells: the decoded record (only when fully local; overflow is not followed) */
  record?: Value[];
  payloadBytes?: number;
  overflowPage?: number;
}
export type Value = null | number | string | Uint8Array;

export interface Page {
  pageNo: number;
  type: PageType;
  /** where the b-tree header starts (100 on page 1, after the database header) */
  headerAt: number;
  firstFreeblock: number;
  cellCount: number;
  cellContentStart: number;
  fragmentedBytes: number;
  rightMost?: number;
  cellPointers: number[];
  cells: Cell[];
  /** unallocated gap + freeblocks + fragments: the page's unused bytes */
  unused: number;
}

/** SQLite varint: 1–9 bytes, big-endian, 7 bits per byte with a continuation bit; the 9th byte gives all 8. */
export function varint(buf: Uint8Array, at: number): [value: number, length: number] {
  let v = 0n;
  for (let i = 0; i < 8; i++) {
    const b = buf[at + i] ?? 0;
    v = (v << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) return [Number(v), i + 1];
  }
  v = (v << 8n) | BigInt(buf[at + 8] ?? 0);
  return [Number(BigInt.asIntN(64, v)), 9];
}

const u16 = (b: Uint8Array, at: number) => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u32 = (b: Uint8Array, at: number) => (((b[at] ?? 0) << 24) >>> 0) + ((b[at + 1] ?? 0) << 16) + ((b[at + 2] ?? 0) << 8) + (b[at + 3] ?? 0);

export function readHeader(file: Uint8Array): DbHeader {
  const magic = new TextDecoder().decode(file.subarray(0, 16));
  if (magic !== 'SQLite format 3\u0000') throw new Error('not a SQLite 3 database');
  const raw = u16(file, 16);
  const pageSize = raw === 1 ? 65536 : raw;
  return { pageSize, usable: pageSize - (file[20] ?? 0), pageCount: u32(file, 28), freelistPages: u32(file, 36), encoding: u32(file, 56) };
}

/** Decode a record: a header of serial types, then the values (https://sqlite.org/fileformat2.html#record_format). */
export function decodeRecord(buf: Uint8Array): Value[] {
  const [headerSize, n0] = varint(buf, 0);
  const types: number[] = [];
  for (let at = n0; at < headerSize; ) {
    const [t, n] = varint(buf, at);
    types.push(t);
    at += n;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: Value[] = [];
  let at = headerSize;
  const int = (bytes: number) => {
    let v = 0n;
    for (let i = 0; i < bytes; i++) v = (v << 8n) | BigInt(buf[at + i] ?? 0);
    return Number(BigInt.asIntN(bytes * 8, v));
  };
  for (const t of types) {
    if (t === 0) out.push(null);
    else if (t >= 1 && t <= 6) {
      const bytes = [0, 1, 2, 3, 4, 6, 8][t] ?? 0;
      out.push(int(bytes));
      at += bytes;
    } else if (t === 7) {
      out.push(view.getFloat64(at));
      at += 8;
    } else if (t === 8 || t === 9) out.push(t - 8);
    else if (t >= 12 && t % 2 === 0) {
      const len = (t - 12) / 2;
      out.push(buf.slice(at, at + len));
      at += len;
    } else if (t >= 13) {
      const len = (t - 13) / 2;
      out.push(new TextDecoder().decode(buf.subarray(at, at + len)));
      at += len;
    } else throw new Error(`reserved serial type ${t}`);
  }
  return out;
}

/** How many payload bytes are stored on the page itself (the rest spills to overflow pages). */
function localPayload(p: number, usable: number, table: boolean): number {
  const x = table ? usable - 35 : Math.floor(((usable - 12) * 64) / 255) - 23;
  if (p <= x) return p;
  const m = Math.floor(((usable - 12) * 32) / 255) - 23;
  const k = m + ((p - m) % (usable - 4));
  return k <= x ? k : m;
}

export function readPage(file: Uint8Array, h: DbHeader, pageNo: number): Page {
  const base = (pageNo - 1) * h.pageSize;
  const page = file.subarray(base, base + h.pageSize);
  const headerAt = pageNo === 1 ? 100 : 0;
  const type = TYPES[page[headerAt] ?? -1];
  if (!type) throw new Error(`page ${pageNo} is not a b-tree page (type byte ${page[headerAt]})`);
  const interior = type.startsWith('interior');
  const cellCount = u16(page, headerAt + 3);
  const rawStart = u16(page, headerAt + 5);
  const p: Page = {
    pageNo,
    type,
    headerAt,
    firstFreeblock: u16(page, headerAt + 1),
    cellCount,
    cellContentStart: rawStart === 0 ? 65536 : rawStart,
    fragmentedBytes: page[headerAt + 7] ?? 0,
    cellPointers: [],
    cells: [],
    unused: 0,
  };
  if (interior) p.rightMost = u32(page, headerAt + 8);
  const pointersAt = headerAt + (interior ? 12 : 8);
  for (let i = 0; i < cellCount; i++) p.cellPointers.push(u16(page, pointersAt + 2 * i));
  for (const off of p.cellPointers) {
    let at = off;
    const cell: Cell = { offset: off };
    if (interior) {
      cell.leftChild = u32(page, at);
      at += 4;
    }
    if (type === 'interior-table') {
      cell.rowid = varint(page, at)[0];
    } else {
      const [payload, n1] = varint(page, at);
      at += n1;
      if (type === 'leaf-table') {
        const [rowid, n2] = varint(page, at);
        cell.rowid = rowid;
        at += n2;
      }
      const local = localPayload(payload, h.usable, type === 'leaf-table');
      cell.payloadBytes = payload;
      if (local === payload) cell.record = decodeRecord(page.subarray(at, at + payload));
      else cell.overflowPage = u32(page, at + local);
    }
    p.cells.push(cell);
  }
  let free = 0;
  for (let fb = p.firstFreeblock; fb !== 0; fb = u16(page, fb)) free += u16(page, fb + 2);
  p.unused = p.cellContentStart - (pointersAt + 2 * cellCount) + free + p.fragmentedBytes + (h.pageSize - h.usable);
  return p;
}

export interface SchemaEntry {
  type: string;
  name: string;
  table: string;
  rootPage: number;
}
/** sqlite_schema is the b-tree rooted at page 1: one row per table and index, with its root page. */
export function readSchema(file: Uint8Array, h: DbHeader): SchemaEntry[] {
  const out: SchemaEntry[] = [];
  for (const leaf of leaves(file, h, 1))
    for (const c of leaf.cells) {
      const [type, name, table, root] = c.record ?? [];
      if (typeof type === 'string' && typeof name === 'string' && typeof table === 'string' && typeof root === 'number' && root > 0) out.push({ type, name, table, rootPage: root });
    }
  return out;
}

function children(p: Page): number[] {
  return p.type.startsWith('interior') ? [...p.cells.map((c) => c.leftChild ?? 0), p.rightMost ?? 0] : [];
}

/** The tree level by level, from the root. */
export function levels(file: Uint8Array, h: DbHeader, root: number): Page[][] {
  const out: Page[][] = [];
  let frontier = [readPage(file, h, root)];
  while (frontier.length) {
    out.push(frontier);
    frontier = frontier.flatMap((p) => children(p).map((c) => readPage(file, h, c)));
  }
  return out;
}

export function leaves(file: Uint8Array, h: DbHeader, root: number): Page[] {
  return levels(file, h, root).flat().filter((p) => p.type.startsWith('leaf'));
}

/** Every leaf's depth: the B-tree invariant says they are all equal. */
export function leafDepths(file: Uint8Array, h: DbHeader, root: number): Set<number> {
  const depths = new Set<number>();
  const walk = (pageNo: number, d: number) => {
    const p = readPage(file, h, pageNo);
    if (p.type.startsWith('leaf')) depths.add(d);
    else for (const c of children(p)) walk(c, d + 1);
  };
  walk(root, 1);
  return depths;
}

/** Find a rowid in a table b-tree: the pages visited, root to leaf, and the row. */
export function lookupRowid(file: Uint8Array, h: DbHeader, root: number, rowid: number): { path: number[]; record?: Value[] } {
  const path: number[] = [];
  let p = readPage(file, h, root);
  for (;;) {
    path.push(p.pageNo);
    if (p.type === 'leaf-table') {
      const hit = p.cells.find((c) => c.rowid === rowid);
      return hit?.record ? { path, record: hit.record } : { path };
    }
    if (p.type !== 'interior-table') throw new Error(`page ${p.pageNo} is not a table page`);
    // interior-table cell i: every rowid ≤ key lives under leftChild; beyond the last key, rightMost
    const next = p.cells.find((c) => rowid <= (c.rowid ?? -Infinity));
    p = readPage(file, h, next?.leftChild ?? p.rightMost ?? 0);
  }
}

const rank = (v: Value) => (v === null ? 0 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : 3);
/** SQLite ordering for the value kinds used here: NULL < numbers < text (BINARY collation: bytes) < blobs. */
export function compareValues(a: Value, b: Value): number {
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const ea = typeof a === 'string' ? new TextEncoder().encode(a) : a;
  const eb = typeof b === 'string' ? new TextEncoder().encode(b) : b;
  if (ea instanceof Uint8Array && eb instanceof Uint8Array) return Buffer.compare(ea, eb);
  return 0;
}
const comparePrefix = (rec: Value[], key: Value[]) => {
  for (let i = 0; i < key.length; i++) {
    const c = compareValues(rec[i] ?? null, key[i] ?? null);
    if (c !== 0) return c;
  }
  return 0;
};

/**
 * Find the first index entry whose leading columns equal `key`. SQLite's INDEX b-trees keep real
 * entries in interior pages too (a B-tree; table b-trees are B+trees), so a search can stop on an
 * interior page. The entry's last column is the rowid: the pointer for the bookmark lookup.
 */
export function lookupIndex(file: Uint8Array, h: DbHeader, root: number, key: Value[]): { path: number[]; entry?: Value[] } {
  const path: number[] = [];
  let candidate: Value[] | undefined;
  let p = readPage(file, h, root);
  for (;;) {
    path.push(p.pageNo);
    const i = p.cells.findIndex((c) => comparePrefix(c.record ?? [], key) >= 0);
    const at = i === -1 ? undefined : p.cells[i];
    if (at?.record && comparePrefix(at.record, key) === 0) candidate = at.record; // the leftmost match so far
    if (p.type === 'leaf-index') return candidate ? { path, entry: candidate } : { path };
    if (p.type !== 'interior-index') throw new Error(`page ${p.pageNo} is not an index page`);
    p = readPage(file, h, at?.leftChild ?? p.rightMost ?? 0);
  }
}
