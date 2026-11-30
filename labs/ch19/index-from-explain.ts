/**
 * Ch 19 Ex 1: index from EXPLAIN (ADR-019a). The diagnostic loop of §5, on Pulsely:
 *
 *   1. drive a production-shaped workload through the real API on Postgres;
 *   2. pull the top statements from pg_stat_statements by TOTAL time;
 *   3. EXPLAIN (ANALYZE, BUFFERS) each, with the parameters the API actually sent, and read
 *      the dominant node and the estimated-vs-actual gap;
 *   4. fix the right thing (here: indexes, applied by migration 0010 with CREATE INDEX
 *      CONCURRENTLY through the runner's no-transaction mode);
 *   5. re-measure: the same workload, the same top statements, plus the write cost.
 *
 *   npx tsx labs/ch19/index-from-explain.ts            (needs the lab Postgres; ~4 min)
 *   CH19_SECONDS=10 npx tsx …                           (shorter load phases)
 */
import type pg from 'pg';
import { z } from 'zod';
import { migrate } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { LAB_DATABASE_URL, SCHEMA_DIR, withLabSchema } from '../ch15/fixtures.js';
import { bulkSession } from '../ch18/prediction-drill.js';
import type { PageShape } from '../../src/modules/encounters/postgres-encounter-store.js';
import { apiEncounterIds, apiOn, driveLoad, FULL, loadScale, type LoadResult, type Scale } from './workload.js';

export const BEFORE = '0009_encounters_for_the_api';

interface Node {
  'Node Type': string;
  'Relation Name'?: string | undefined;
  'Index Name'?: string | undefined;
  'Plan Rows': number;
  'Actual Rows': number;
  'Actual Loops': number;
  'Actual Total Time': number;
  'Shared Hit Blocks'?: number | undefined;
  'Shared Read Blocks'?: number | undefined;
  Plans?: Node[] | undefined;
}
const NodeSchema: z.ZodType<Node> = z.lazy(() =>
  z.looseObject({
    'Node Type': z.string(),
    'Relation Name': z.string().optional(),
    'Index Name': z.string().optional(),
    'Plan Rows': z.number(),
    'Actual Rows': z.number(),
    'Actual Loops': z.number(),
    'Actual Total Time': z.number(),
    'Shared Hit Blocks': z.number().optional(),
    'Shared Read Blocks': z.number().optional(),
    Plans: z.array(NodeSchema).optional(),
  }),
);
const AnalyzeJson = z.object({ 'QUERY PLAN': z.array(z.looseObject({ Plan: NodeSchema, 'Execution Time': z.number() })).length(1) });

export interface Analyzed {
  ms: number;
  pages: number;
  lines: string[];
  dominant: string;
  /** the worst estimated-vs-actual ratio on any node (≥ 1, either direction) */
  worstGap: number;
}

const label = (n: Node) => `${n['Node Type']}${n['Index Name'] ? ` using ${n['Index Name']}` : ''}${n['Relation Name'] ? ` on ${n['Relation Name']}` : ''}`;

export function analyze(plan: Node, executionMs: number): Analyzed {
  const lines: string[] = [];
  let dominant = { label: '', ms: -1 };
  let worstGap = 1;
  const walk = (n: Node, d: number) => {
    const total = n['Actual Total Time'] * n['Actual Loops'];
    const children = (n.Plans ?? []).reduce((a, c) => a + c['Actual Total Time'] * c['Actual Loops'], 0);
    const self = Math.max(0, total - children);
    if (self > dominant.ms) dominant = { label: label(n), ms: self };
    const actual = n['Actual Rows']; // per loop, like Plan Rows
    const gap = Math.max(actual, 1) / Math.max(n['Plan Rows'], 1);
    worstGap = Math.max(worstGap, gap, 1 / gap);
    lines.push(
      `${'  '.repeat(d)}-> ${label(n)}  est ${n['Plan Rows']} / actual ${actual}${n['Actual Loops'] > 1 ? ` × ${n['Actual Loops']}` : ''} rows; ${Math.round(total * 100) / 100} ms; buffers ${n['Shared Hit Blocks'] ?? 0}+${n['Shared Read Blocks'] ?? 0}`,
    );
    for (const c of n.Plans ?? []) walk(c, d + 1);
  };
  walk(plan, 0);
  return { ms: Math.round(executionMs * 100) / 100, pages: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0), lines, dominant: `${dominant.label} (${Math.round(dominant.ms * 100) / 100} ms self)`, worstGap: Math.round(worstGap * 10) / 10 };
}

/**
 * Record the raw SQL + first parameters of every distinct statement a pool runs (the app's own
 * statements), until `stop()`. Stop BEFORE running EXPLAINs on the same pool: the first version
 * kept recording, explained its own EXPLAINs, and grew the map (and the heap) without end.
 */
export function recordStatements(db: pg.Pool): { seen: ReadonlyMap<string, unknown[]>; stop: () => void } {
  const seen = new Map<string, unknown[]>();
  const original = db.query;
  const bound = original.bind(db);
  const recording = (text: unknown, params?: unknown) => {
    if (typeof text === 'string' && !seen.has(text)) seen.set(text, Array.isArray(params) ? params : []);
    return bound(text as string, params as unknown[]); // boundary-ok: pass-through of pg's own arguments
  };
  db.query = recording as typeof db.query; // boundary-ok: an instrumenting wrapper with pg's call signature
  return { seen, stop: () => void (db.query = original) };
}

export interface TopStatement {
  queryid: string;
  calls: number;
  totalMs: number;
  meanMs: number;
  rowsPerCall: number;
  pagesPerCall: number;
  query: string;
  raw?: { text: string; params: unknown[] } | undefined;
  plan?: Analyzed | undefined;
}

export async function topStatements(db: pg.Pool, n: number): Promise<TopStatement[]> {
  const r = await db.query<{ queryid: string; calls: string; total: number; mean: number; rows: string; pages: string; query: string }>(
    `SELECT queryid::text, calls, total_exec_time AS total, mean_exec_time AS mean, rows, shared_blks_hit + shared_blks_read AS pages, query
       FROM public.pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND query !~* '^\\s*(BEGIN|COMMIT|ROLLBACK|SET|RESET|SHOW|EXPLAIN|SELECT pg_|SELECT 1)'
        AND query !~* 'pg_stat_statements|pg_catalog|information_schema'
      ORDER BY total_exec_time DESC LIMIT $1`,
    [n],
  );
  return r.rows.map((x) => ({
    queryid: x.queryid,
    calls: Number(x.calls),
    totalMs: Math.round(x.total),
    meanMs: Math.round(x.mean * 1000) / 1000,
    rowsPerCall: Math.round((Number(x.rows) / Number(x.calls)) * 10) / 10,
    pagesPerCall: Math.round((Number(x.pages) / Number(x.calls)) * 10) / 10,
    query: x.query.replace(/\s+/g, ' ').trim(),
  }));
}

/** Match each top statement to a recorded raw statement by query id, and EXPLAIN ANALYZE it (writes inside a rolled-back transaction). */
export async function explainTop(db: pg.Pool, top: TopStatement[], recorded: ReadonlyMap<string, unknown[]>): Promise<void> {
  const byId = new Map<string, { text: string; params: unknown[] }>();
  for (const [text, params] of [...recorded]) {
    // TEXT format: the 64-bit query id as digits. In JSON it is a number, and JSON.parse rounds it
    // past 2^53, so it never equals pg_stat_statements' exact queryid (the first version's bug).
    const v = await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (VERBOSE) ${text}`, params).catch(() => undefined);
    const id = v?.rows.map((r) => /^\s*Query Identifier: (-?\d+)/.exec(r['QUERY PLAN'])?.[1]).find(Boolean);
    if (id !== undefined) byId.set(id, { text, params });
  }
  for (const t of top) {
    t.raw = byId.get(t.queryid);
    if (!t.raw) continue;
    const raw = t.raw;
    const plan = await bulkSession(db, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${raw.text}`, raw.params); // warm
        const r = await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${raw.text}`, raw.params);
        const [top1] = AnalyzeJson.parse(r.rows[0])['QUERY PLAN'];
        return top1 ? analyze(top1.Plan, top1['Execution Time']) : undefined;
      } finally {
        await c.query('ROLLBACK');
      }
    });
    t.plan = plan;
  }
}

/** The write side of every index: one batch of 20,000 encounter inserts, in a rolled-back transaction. */
export async function writeCost(db: pg.Pool): Promise<{ ms: number; walMb: number }> {
  return bulkSession(db, async (c) => {
    await c.query('BEGIN');
    try {
      const t0 = performance.now();
      const r = await c.query(
        `EXPLAIN (ANALYZE, WAL, TIMING OFF, FORMAT JSON)
         INSERT INTO encounters (patient_id, provider_id, created_by, reason, duration_minutes, scheduled_for, status, note, note_version, signed_at, signed_by, created_at, updated_at)
         SELECT p.id, v.id, v.id, 'Synthetic batch visit', 15, TIMESTAMPTZ '2026-10-01 09:00Z' + make_interval(mins => g), 'signed',
                'Patient reports productive cough and low-grade fever. Results reviewed with the patient.', 2, TIMESTAMPTZ '2026-10-01 12:00Z', v.id,
                TIMESTAMPTZ '2026-10-01 08:00Z' + make_interval(secs => g), TIMESTAMPTZ '2026-10-01 08:00Z' + make_interval(secs => g)
           FROM generate_series(1, 20000) g, (SELECT id FROM patients WHERE api_id = 'p-1003') p, (SELECT id FROM providers WHERE handle = 'c-reyes') v`,
      );
      const ms = performance.now() - t0;
      const wal = z.object({ 'QUERY PLAN': z.array(z.object({ Plan: z.looseObject({ 'WAL Bytes': z.number() }) })) }).parse(r.rows[0])['QUERY PLAN'][0]?.Plan['WAL Bytes'] ?? 0;
      return { ms: Math.round(ms), walMb: Math.round((wal / 1048576) * 10) / 10 };
    } finally {
      await c.query('ROLLBACK');
    }
  });
}

export async function encounterIndexes(db: pg.Pool) {
  return (
    await db.query<{ name: string; mb: string; def: string }>(
      `SELECT i.indexrelid::regclass::text AS name, round(pg_relation_size(i.indexrelid) / 1048576.0, 1) AS mb, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i WHERE i.indrelid = 'encounters'::regclass ORDER BY 1`,
    )
  ).rows;
}

export interface Phase {
  load: LoadResult;
  top: TopStatement[];
  write: { ms: number; walMb: number };
  indexes: Array<{ name: string; mb: string; def: string }>;
}

const stage = (s: string) => process.stderr.write(`[${new Date().toISOString().slice(11, 19)}] ${s} (heap ${Math.round(process.memoryUsage().heapUsed / 1048576)} MB)\n`);

export async function phase(db: pg.Pool, ids: readonly string[], o: { seconds: number; clients: number; shape: PageShape }): Promise<Phase> {
  const recorded = recordStatements(db);
  const h = await apiOn(db, o.shape);
  try {
    stage('warm-up load');
    await driveLoad(h, ids, { seconds: 3, clients: o.clients, seed: 7 }); // warm the caches and the planner
    await db.query('SELECT public.pg_stat_statements_reset()');
    stage('measured load');
    const load = await driveLoad(h, ids, o);
    recorded.stop();
    stage(`top statements (${recorded.seen.size} distinct recorded)`);
    const top = await topStatements(db, 5);
    stage('explain');
    await explainTop(db, top, recorded.seen);
    stage('write cost');
    return { load, top, write: await writeCost(db), indexes: await encounterIndexes(db) };
  } finally {
    await h.close();
  }
}

export function print(title: string, p: Phase): void {
  console.log(`\n=== ${title} ===`);
  console.log(`  load: ${p.load.requests} requests in ${p.load.seconds} s (${Math.round(p.load.requests / p.load.seconds)} req/s); errors: ${JSON.stringify(p.load.errors)}`);
  for (const [route, s] of Object.entries(p.load.byRoute)) console.log(`    ${route.padEnd(26)} n ${String(s.n).padStart(6)}  p50 ${String(s.p50).padStart(7)} ms  p95 ${String(s.p95).padStart(7)} ms`);
  console.log('\n  top 5 statements by total time (pg_stat_statements):');
  p.top.forEach((t, i) => {
    console.log(`\n  #${i + 1}  total ${t.totalMs} ms · ${t.calls} calls · mean ${t.meanMs} ms · ${t.rowsPerCall} rows/call · ${t.pagesPerCall} pages/call`);
    console.log(`      ${t.query.slice(0, 260)}${t.query.length > 260 ? ' …' : ''}`);
    if (!t.plan) return console.log('      (no recorded raw statement matched this query id)');
    console.log(`      EXPLAIN ANALYZE: ${t.plan.ms} ms, ${t.plan.pages} pages; dominant node ${t.plan.dominant}; worst est/actual gap ×${t.plan.worstGap}`);
    for (const l of t.plan.lines) console.log(`        ${l}`);
  });
  console.log(`\n  write cost: 20,000 encounter inserts ${p.write.ms} ms, WAL ${p.write.walMb} MB (rolled back)`);
  console.log('  indexes on encounters:');
  for (const x of p.indexes) console.log(`    ${x.name.padEnd(44)} ${String(x.mb).padStart(6)} MB  ${x.def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ USING /, '')}`);
}

/** Every phase starts from the same data: no rows created by an earlier load, no dead tuples (a rolled-back write leaves them too). */
async function resetPhase(db: pg.Pool): Promise<void> {
  await bulkSession(db, async (c) => {
    await c.query("DELETE FROM encounters WHERE reason = 'Synthetic load visit'");
    await c.query('VACUUM ANALYZE encounters');
  });
}

/** A pool on the lab schema whose every connection pins random_page_cost (the server's value is 1.1 since Ch 19). */
function poolWith(randomPageCost: string): pg.Pool {
  const p = createPool(LAB_DATABASE_URL, 12, { searchPath: 'ch19_app' });
  p.on('connect', (client) => void client.query('SELECT set_config($1, $2, false)', ['random_page_cost', randomPageCost]));
  return p;
}

const idxScans = async (db: pg.Pool) =>
  (await db.query<{ name: string; scans: string }>("SELECT indexrelname AS name, idx_scan AS scans FROM pg_stat_user_indexes WHERE schemaname = 'ch19_app' AND relname = 'encounters' ORDER BY 1")).rows;

if (import.meta.url === `file://${process.argv[1]}`) {
  const seconds = Number(process.env.CH19_SECONDS ?? 30);
  const scale: Scale = { patients: Number(process.env.CH19_PATIENTS ?? FULL.patients), encounters: Number(process.env.CH19_ENCOUNTERS ?? FULL.encounters) };
  await withLabSchema(
    'ch19_app',
    async (db) => {
      const t0 = performance.now();
      await apiOn(db).then((h) => h.close()); // reference rows first (the API patients must exist before the scale load)
      await loadScale(db, scale);
      const ids = await apiEncounterIds(db);
      console.log(`Ch 19 Ex 1: index from EXPLAIN. ${scale.encounters.toLocaleString('en-US')} encounters, ${scale.patients.toLocaleString('en-US')} patients (loaded in ${Math.round((performance.now() - t0) / 1000)} s); 8 clients × ${seconds} s per phase; every phase starts from the same rows (load-created ones deleted, VACUUM)`);
      const run = async (title: string, rpc: string, shape: PageShape) => {
        await resetPhase(db);
        const pool = poolWith(rpc);
        try {
          print(`${title}  [random_page_cost ${rpc}, shape ${shape}]`, await phase(pool, ids, { seconds, clients: 8, shape }));
        } finally {
          await pool.end();
        }
      };
      await run(`A. BEFORE: schema at ${BEFORE}, the first query shape (join every candidate row, then sort, then LIMIT)`, '4', 'joinAll');
      const m0 = performance.now();
      const applied = await migrate(db, { schema: 'ch19_app', dir: SCHEMA_DIR });
      console.log(`\n  migrate → applied ${JSON.stringify(applied.applied)} in ${Math.round(performance.now() - m0)} ms (no-transaction, CONCURRENTLY, on the loaded table)`);
      await run('B. + 0010 (the indexes chosen from A), the SAME query shape: what do the indexes alone fix?', '4', 'joinAll');
      await run("C. + the store's top-N shape (each patient's first n through the index, LIMIT, then join)", '4', 'topN');
      await run('D. + random_page_cost 1.1 (the lab is SSD): the shipped configuration', '1.1', 'topN');
      console.log(`\n  index scans after D (pg_stat_user_indexes, cumulative): ${JSON.stringify(await idxScans(db))}`);
      // E. the book's third index: built, used?
      await bulkSession(db, (c) => c.query("CREATE INDEX encounters_note_search_idx ON encounters USING gin (to_tsvector('english', note))"));
      const before = new Map((await idxScans(db)).map((x) => [x.name, Number(x.scans)]));
      await run('E. D + a GIN index on to_tsvector(note) (the book\'s third index): is it used?', '1.1', 'topN');
      const after = await idxScans(db);
      console.log(`\n  E. scans during the E load, per index: ${after.map((x) => `${x.name} +${Number(x.scans) - (before.get(x.name) ?? 0)}`).join(', ')}`);
      const whole = "SELECT count(*) FROM encounters e WHERE to_tsvector('english', e.note) @@ plainto_tsquery('english', $1)";
      for (const [label, sets] of [['whole-table search, planner (GIN)', []], ['whole-table search, no bitmap (seq scan)', ['enable_bitmapscan']]] as const) {
        const x = await bulkSession(db, async (c) => {
          await c.query('BEGIN');
          for (const k of sets) await c.query(`SET LOCAL ${k} = off`);
          await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${whole}`, ['palpitations']);
          const r = await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${whole}`, ['palpitations']);
          await c.query('ROLLBACK');
          const [top] = AnalyzeJson.parse(r.rows[0])['QUERY PLAN'];
          return top ? analyze(top.Plan, top['Execution Time']) : undefined;
        });
        console.log(`  E. ${label}: ${x?.ms} ms, ${x?.pages} pages; dominant ${x?.dominant}`);
      }
      await bulkSession(db, (c) => c.query('DROP INDEX encounters_note_search_idx'));
    },
    { max: 4, upTo: BEFORE },
  );
}
