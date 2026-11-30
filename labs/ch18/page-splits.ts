/**
 * Ch 18 Ex 3: feel page splits. The same table four times, differing only in the primary key:
 *
 *   bigserial    8-byte key, monotonic                       (the book's baseline)
 *   uuidv7       16-byte key: ms timestamp + random bits     (the bare RFC 9562 layout)
 *   uuidv7mono   16-byte key: ms + 12-bit sub-ms fraction    (RFC 9562 §6.2 method 3: monotonic)
 *   uuidv4       16-byte key, random                         (gen_random_uuid())
 *
 * The three UUIDs share a width, so they isolate ORDER from WIDTH. The first run of this lab
 * had only `uuidv7` and it bloated MORE than v4: ~50 rows share each millisecond and land
 * in random order among the last pages. `uuidv7mono` was added to test that explanation.
 *
 *   npx tsx labs/ch18/page-splits.ts                 (needs the lab Postgres; ~5 min)
 *   CH18_SPLIT_ROWS=1000000 npx tsx …                (smaller)
 *
 * Measured: insert throughput (and how it changes as the index grows past shared_buffers),
 * WAL written, final PK size and leaf density (pgstattuple's pgstatindex), the size after a
 * REINDEX (what the same keys need when packed), and how many distinct leaf pages hold the
 * most recent ~10k rows (pageinspect): the index's share of the hot working set.
 */
import type pg from 'pg';
import { withLabSchema, CH18_SCHEMA } from '../ch15/fixtures.js';
import { bulkSession } from './prediction-drill.js';

export const KINDS = ['bigserial', 'uuidv7', 'uuidv7mono', 'uuidv4'] as const;
export type Kind = (typeof KINDS)[number];

/**
 * UUIDv7 (RFC 9562) in SQL for Postgres 16, which has no uuidv7(): 48 bits of Unix-epoch
 * milliseconds over a v4's random bits, then the version nibble set from 4 (0100) to 7 (0111).
 */
export const UUIDV7_SQL = `CREATE FUNCTION uuidv7_lab() RETURNS uuid LANGUAGE sql VOLATILE AS $$
  SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
           PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3) FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid
$$`;
/**
 * RFC 9562 §6.2 method 3 ("replace leftmost random bits with increased clock precision"): the 12
 * rand_a bits after the version nibble carry the sub-millisecond fraction (clock_timestamp() has
 * microsecond resolution), so keys generated in one session increase unless two share a µs.
 */
export const UUIDV7_MONO_SQL = `CREATE FUNCTION uuidv7_mono_lab() RETURNS uuid LANGUAGE sql VOLATILE AS $$
  SELECT encode(overlay(overlay(uuid_send(gen_random_uuid())
           PLACING substring(int8send(floor(e)::bigint) FROM 3) FROM 1 FOR 6)
           PLACING int2send(((7 << 12) | floor((e - floor(e)) * 4096)::int)::smallint) FROM 7 FOR 2), 'hex')::uuid
    FROM (SELECT extract(epoch FROM clock_timestamp()) * 1000 AS e) t
$$`;

const DDL: Record<Kind, string> = {
  bigserial: 'CREATE TABLE t_bigserial (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())',
  uuidv7: 'CREATE TABLE t_uuidv7 (id UUID PRIMARY KEY DEFAULT uuidv7_lab(), payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())',
  uuidv7mono: 'CREATE TABLE t_uuidv7mono (id UUID PRIMARY KEY DEFAULT uuidv7_mono_lab(), payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())',
  uuidv4: 'CREATE TABLE t_uuidv4 (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())',
};

export async function setupSplits(db: pg.Pool): Promise<void> {
  await bulkSession(db, async (c) => {
    // database-wide contrib extensions (like Ch 16's btree_gist), in public
    await c.query('CREATE EXTENSION IF NOT EXISTS pgstattuple SCHEMA public');
    await c.query('CREATE EXTENSION IF NOT EXISTS pageinspect SCHEMA public');
    await c.query(UUIDV7_SQL);
    await c.query(UUIDV7_MONO_SQL);
    for (const k of KINDS) await c.query(DDL[k]);
  });
}

/** What the key generator alone costs (no insert): the SQL-language v7 functions are slower than C's gen_random_uuid(). */
export async function generatorCost(db: pg.Pool, n = 1_000_000): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, expr] of [['gen_random_uuid()', 'gen_random_uuid()'], ['uuidv7_lab()', 'uuidv7_lab()'], ['uuidv7_mono_lab()', 'uuidv7_mono_lab()']] as const) {
    const t0 = performance.now();
    await bulkSession(db, (c) => c.query(`SELECT count(${expr}) FROM generate_series(1, $1)`, [n]));
    out[name] = Math.round(performance.now() - t0);
  }
  return out;
}

/** Are the generated keys in insertion order? (fraction of adjacent pairs, by heap order, that ascend) */
export async function ascendingShare(c: pg.PoolClient | pg.Pool, kind: Kind): Promise<number> {
  const r = await c.query<{ share: number }>(`SELECT avg((id > lag)::int)::float8 AS share FROM (SELECT id, lag(id) OVER (ORDER BY ctid) AS lag FROM t_${kind}) x WHERE lag IS NOT NULL`);
  return Math.round((r.rows[0]?.share ?? 0) * 10000) / 100;
}

export interface IndexStats {
  levels: number;
  leafPages: number;
  sizeMb: number;
  avgLeafDensity: number;
  leafFragmentation: number;
}
export async function indexStats(c: pg.PoolClient | pg.Pool, index: string): Promise<IndexStats> {
  const r = (
    await c.query<{ tree_level: number; leaf_pages: string; index_size: string; avg_leaf_density: number; leaf_fragmentation: number }>(
      'SELECT tree_level, leaf_pages, index_size, avg_leaf_density, leaf_fragmentation FROM public.pgstatindex($1::regclass)',
      [index],
    )
  ).rows[0];
  if (!r) throw new Error(`no stats for ${index}`);
  return { levels: r.tree_level + 1, leafPages: Number(r.leaf_pages), sizeMb: Math.round((Number(r.index_size) / 1048576) * 10) / 10, avgLeafDensity: r.avg_leaf_density, leafFragmentation: r.leaf_fragmentation };
}

/** Distinct leaf pages holding the rows on the table's last heap pages (the newest ~`recent` rows). */
export async function recentLeafPages(c: pg.PoolClient | pg.Pool, kind: Kind, recent = 10_000): Promise<{ rows: number; leafPages: number }> {
  const t = `t_${kind}`;
  const from = Number((await c.query<{ b: string }>(`SELECT (ctid::text::point)[0]::bigint AS b FROM ${t} ORDER BY ctid DESC OFFSET $1 LIMIT 1`, [recent - 1])).rows[0]?.b);
  const r = (
    await c.query<{ rows: string; leaves: string }>(
      `SELECT count(*) AS rows, count(DISTINCT blkno) AS leaves
         FROM generate_series(1, pg_relation_size($1::regclass) / 8192 - 1) AS blkno,
              LATERAL public.bt_page_items($1::text, blkno::int) AS i
        WHERE i.htid IS NOT NULL AND (i.htid::text::point)[0] >= $2`,
      [`${t}_pkey`, from],
    )
  ).rows[0];
  return { rows: Number(r?.rows), leafPages: Number(r?.leaves) };
}

export interface SplitRun {
  kind: Kind;
  rows: number;
  seconds: number;
  rowsPerSec: number;
  firstTenthRowsPerSec: number;
  lastTenthRowsPerSec: number;
  walMb: number;
  checkpoints: number;
  tableMb: number;
  pk: IndexStats;
  pkAfterReindex: IndexStats;
  recent: { rows: number; leafPages: number };
  ascendingPct: number;
}

const GENERATOR: Record<Kind, string> = { bigserial: 'g::bigint', uuidv7: 'uuidv7_lab()', uuidv7mono: 'uuidv7_mono_lab()', uuidv4: 'gen_random_uuid()' };

/**
 * One run. The keys are generated FIRST, in insertion order, into an unlogged staging table, so
 * the timed INSERTs measure the B-tree and not the generator (the SQL-language v7 functions
 * cost 2–6× gen_random_uuid(); an earlier version of this lab timed them together).
 */
export async function insertRun(db: pg.Pool, kind: Kind, rows: number, batch = 100_000): Promise<SplitRun> {
  return bulkSession(db, async (c) => {
    const keyType = kind === 'bigserial' ? 'bigint' : 'uuid';
    await c.query(`CREATE UNLOGGED TABLE stage_${kind} (n int PRIMARY KEY, id ${keyType} NOT NULL)`);
    await c.query(`INSERT INTO stage_${kind} (n, id) SELECT g AS n, ${GENERATOR[kind]} AS id FROM generate_series(1, $1) g ORDER BY 1`, [rows]);
    await c.query(`VACUUM ANALYZE stage_${kind}`);
    const overriding = kind === 'bigserial' ? 'OVERRIDING SYSTEM VALUE' : '';
    await c.query('CHECKPOINT'); // every run starts from the same WAL/full-page-image state
    const ck = async () => Number((await c.query<{ n: string }>('SELECT checkpoints_timed + checkpoints_req AS n FROM pg_stat_bgwriter')).rows[0]?.n);
    const ck0 = await ck();
    const lsn0 = (await c.query<{ l: string }>('SELECT pg_current_wal_lsn()::text AS l')).rows[0]?.l;
    const batches: number[] = [];
    const t0 = performance.now();
    for (let from = 1; from <= rows; from += batch) {
      const b0 = performance.now();
      await c.query(`INSERT INTO t_${kind} (id, payload) ${overriding} SELECT id, 'synthetic vitals payload ' || n FROM stage_${kind} WHERE n BETWEEN $1 AND $2 ORDER BY n`, [from, Math.min(rows, from + batch - 1)]);
      batches.push(performance.now() - b0);
    }
    const seconds = (performance.now() - t0) / 1000;
    const walMb = Math.round(Number((await c.query<{ d: string }>('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1::pg_lsn) AS d', [lsn0])).rows[0]?.d) / 1048576);
    const checkpoints = (await ck()) - ck0;
    const tenth = Math.max(1, Math.floor(batches.length / 10));
    const rate = (xs: number[]) => Math.round((xs.length * batch) / (xs.reduce((a, b) => a + b, 0) / 1000));
    await c.query(`VACUUM ANALYZE t_${kind}`);
    const tableMb = Math.round(Number((await c.query<{ s: string }>(`SELECT pg_relation_size('t_${kind}') AS s`)).rows[0]?.s) / 1048576);
    const pk = await indexStats(c, `t_${kind}_pkey`);
    const recent = await recentLeafPages(c, kind);
    const ascendingPct = await ascendingShare(c, kind);
    await c.query(`DROP TABLE stage_${kind}`);
    await c.query(`REINDEX INDEX t_${kind}_pkey`);
    const pkAfterReindex = await indexStats(c, `t_${kind}_pkey`);
    return {
      kind,
      rows,
      seconds: Math.round(seconds * 10) / 10,
      rowsPerSec: Math.round(rows / seconds),
      firstTenthRowsPerSec: rate(batches.slice(0, tenth)),
      lastTenthRowsPerSec: rate(batches.slice(-tenth)),
      walMb,
      checkpoints,
      tableMb,
      pk,
      pkAfterReindex,
      recent,
      ascendingPct,
    };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rows = Number(process.env.CH18_SPLIT_ROWS ?? 5_000_000);
  await withLabSchema(
    'ch18_splits',
    async (db) => {
      await setupSplits(db);
      const sb = (await db.query<{ s: string }>("SELECT current_setting('shared_buffers') AS s")).rows[0]?.s;
      const mw = (await db.query<{ s: string }>("SELECT current_setting('max_wal_size') AS s")).rows[0]?.s;
      console.log(`Ch 18 Ex 3: page splits, ${rows.toLocaleString('en-US')} rows per table in batches of 100,000 (shared_buffers ${sb}, max_wal_size ${mw})\n`);
      const gen = await generatorCost(db);
      console.log(`  generator alone, 1,000,000 keys: ${Object.entries(gen).map(([k, v]) => `${k} ${v} ms`).join(', ')}\n`);
      const out: SplitRun[] = [];
      for (const k of KINDS) {
        const r = await insertRun(db, k, rows);
        out.push(r);
        console.log(`  ${k.padEnd(10)} done in ${r.seconds} s; keys ascending in insert order: ${r.ascendingPct}% of adjacent pairs`);
      }
      console.log('\n  key         rows/s   first 10%   last 10%   WAL MB  ckpts  table MB │ PK MB  levels  leaf pages  leaf density  leaf frag │ after REINDEX: MB  leaf pages  density │ newest ~10k rows: leaf pages');
      for (const r of out)
        console.log(
          `  ${r.kind.padEnd(10)} ${String(r.rowsPerSec).padStart(7)}  ${String(r.firstTenthRowsPerSec).padStart(9)}  ${String(r.lastTenthRowsPerSec).padStart(8)}  ${String(r.walMb).padStart(7)}  ${String(r.checkpoints).padStart(5)}  ${String(r.tableMb).padStart(8)} │ ${String(r.pk.sizeMb).padStart(5)}  ${String(r.pk.levels).padStart(6)}  ${String(r.pk.leafPages).padStart(10)}  ${r.pk.avgLeafDensity.toFixed(1).padStart(11)}%  ${r.pk.leafFragmentation.toFixed(1).padStart(8)}% │ ${String(r.pkAfterReindex.sizeMb).padStart(17)}  ${String(r.pkAfterReindex.leafPages).padStart(10)}  ${r.pkAfterReindex.avgLeafDensity.toFixed(1).padStart(6)}% │ ${String(r.recent.leafPages).padStart(6)} (of ${r.recent.rows} rows)`,
        );
      const v4 = out.find((r) => r.kind === 'uuidv4');
      for (const v7 of out.filter((r) => r.kind.startsWith('uuidv7')))
        if (v4)
          console.log(
            `\n  v4 vs ${v7.kind} (same 16-byte key; only the order differs): PK ${(v4.pk.sizeMb / v7.pk.sizeMb).toFixed(2)}× the size, ${(v4.walMb / v7.walMb).toFixed(2)}× the WAL, insert rate last 10% ${v4.lastTenthRowsPerSec} vs ${v7.lastTenthRowsPerSec} rows/s, ${Math.round(v4.recent.leafPages / Math.max(1, v7.recent.leafPages))}× the leaf pages for the newest rows; REINDEX shrinks ${v7.kind} ${(v7.pk.sizeMb / v7.pkAfterReindex.sizeMb).toFixed(2)}×, v4 ${(v4.pk.sizeMb / v4.pkAfterReindex.sizeMb).toFixed(2)}×`,
          );
    },
    { max: 2 , upTo: CH18_SCHEMA },
  );
}
