/**
 * Ch 19 Ex 4: induce and fix a misestimate. The planner assumes columns are independent and
 * MULTIPLIES their selectivities; correlated columns (a payer and the procedures it pays for)
 * break that, and a wrong row estimate picks a wrong plan. CREATE STATISTICS teaches it the
 * dependency.
 *
 *   npx tsx labs/ch19/misestimate.ts            (needs the lab Postgres; ~1 min)
 *
 * All data synthetic: payers `PAYER-0001…`, procedure codes `PX0001…` (not real CPT codes).
 * The remittance table is a STAGING table for an imported 835 file, deliberately unindexed on
 * claim_id: that's where a nested loop chosen from a 1-row estimate does the damage.
 */
import type pg from 'pg';
import { z } from 'zod';
import type { Queryable } from '../../src/db/pool.js';
import { withLabSchema } from '../ch15/fixtures.js';
import { bulkSession } from '../ch18/prediction-drill.js';
import { loadObservations } from '../ch18/selectivity.js';

interface Node {
  'Node Type': string;
  'Relation Name'?: string | undefined;
  'Plan Rows': number;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: Node[] | undefined;
}
const NodeSchema: z.ZodType<Node> = z.lazy(() =>
  z.looseObject({
    'Node Type': z.string(),
    'Relation Name': z.string().optional(),
    'Plan Rows': z.number(),
    'Actual Rows': z.number(),
    'Actual Loops': z.number(),
    Plans: z.array(NodeSchema).optional(),
  }),
);
const Explain = z.object({ 'QUERY PLAN': z.array(z.looseObject({ Plan: NodeSchema, 'Execution Time': z.number() })).length(1) });

export interface Estimate {
  relation: string;
  /** the plan, one node per line: "Nested Loop  est 1 / actual 912 rows" */
  lines: string[];
  joinNode: string;
  /** the scan of payer_claims (or observations): estimated vs actual rows */
  estimated: number;
  actual: number;
  ms: number;
}

export async function estimate(db: Queryable, sql: string, params: unknown[], relation: string): Promise<Estimate> {
  const r = await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
  const [top] = Explain.parse(r.rows[0])['QUERY PLAN'];
  if (!top) throw new Error('no plan');
  const lines: string[] = [];
  let scan: Node | undefined;
  let join = '';
  const walk = (n: Node, d: number) => {
    lines.push(`${'  '.repeat(d)}-> ${n['Node Type']}${n['Relation Name'] ? ` on ${n['Relation Name']}` : ''}  est ${n['Plan Rows']} / actual ${n['Actual Rows']} rows${n['Actual Loops'] > 1 ? ` × ${n['Actual Loops']} loops` : ''}`);
    if (!join && /Join|Nested Loop/.test(n['Node Type'])) join = n['Node Type'];
    if (!scan && n['Relation Name'] === relation) scan = n;
    for (const c of n.Plans ?? []) walk(c, d + 1);
  };
  walk(top.Plan, 0);
  return { relation, lines, joinNode: join, estimated: scan?.['Plan Rows'] ?? 0, actual: (scan?.['Actual Rows'] ?? 0) * (scan?.['Actual Loops'] ?? 1), ms: Math.round(top['Execution Time'] * 10) / 10 };
}

export const PAYERS = 1000;
export const CODES = 1000;

/** 1M claims: each payer bills ~90% its own signature code, ~10% anything. 20k staged remittance lines. */
export async function loadPayerClaims(db: pg.Pool, claims = 1_000_000, remits = 20_000): Promise<void> {
  await bulkSession(db, async (c) => {
    await c.query('SELECT setseed(0.19)');
    await c.query(`CREATE TABLE payer_claims (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      payer_id TEXT NOT NULL, cpt_code TEXT NOT NULL, billed_on DATE NOT NULL, amount_cents INTEGER NOT NULL)`);
    await c.query(
      `INSERT INTO payer_claims (payer_id, cpt_code, billed_on, amount_cents)
       SELECT 'PAYER-' || lpad(p::text, 4, '0'),
              'PX' || lpad((CASE WHEN random() < 0.9 THEN p ELSE 1 + floor(random() * $3)::int END)::text, 4, '0'),
              DATE '2026-01-01' + floor(random() * 330)::int, 5000 + floor(random() * 20000)::int
         FROM (SELECT 1 + floor(random() * $2)::int AS p FROM generate_series(1, $1)) g`,
      [claims, PAYERS, CODES],
    );
    await c.query('CREATE INDEX payer_claims_payer_idx ON payer_claims (payer_id)');
    // an imported remittance (835) staged for matching: no index on claim_id yet
    await c.query('CREATE TABLE remit_staging (claim_id BIGINT NOT NULL, paid_cents INTEGER NOT NULL)');
    await c.query('INSERT INTO remit_staging SELECT 1 + floor(random() * $1)::bigint, 4000 + floor(random() * 15000)::int FROM generate_series(1, $2)', [claims, remits]);
    await c.query('ANALYZE payer_claims');
    await c.query('ANALYZE remit_staging');
  });
}

export const Q = {
  /** the two correlated predicates alone */
  pair: 'SELECT id, billed_on FROM payer_claims WHERE payer_id = $1 AND cpt_code = $2',
  /** revenue-cycle duplicate-billing check: the same payer + procedure billed again within 7 days (§3's "self-join from hell") */
  dup: `SELECT count(*) FROM payer_claims a JOIN payer_claims b
          ON b.payer_id = a.payer_id AND b.cpt_code = a.cpt_code AND b.id <> a.id AND b.billed_on BETWEEN a.billed_on AND a.billed_on + 7
         WHERE a.payer_id = $1 AND a.cpt_code = $2`,
  /** the newest claims for the pair: a LIMIT plan whose choice depends on the estimate the other way round */
  latest: 'SELECT id, billed_on FROM payer_claims WHERE payer_id = $1 AND cpt_code = $2 ORDER BY billed_on DESC LIMIT 20',
} as const;
export const PAIR = ['PAYER-0042', 'PX0042'] as const;

/** EXPLAIN ANALYZE twice; keep the warm run. */
const warm = async (db: Queryable, sql: string) => {
  await estimate(db, sql, [...PAIR], 'payer_claims');
  return estimate(db, sql, [...PAIR], 'payer_claims');
};
const all = async (db: Queryable) => ({ pair: await warm(db, Q.pair), dup: await warm(db, Q.dup), latest: await warm(db, Q.latest) });

export async function runMisestimate(db: pg.Pool) {
  await bulkSession(db, async (c) => {
    await c.query('CREATE INDEX payer_claims_billed_idx ON payer_claims (billed_on)');
    await c.query('ANALYZE payer_claims');
  });
  const before = await all(db);
  // 1. functional dependencies: Postgres credits a payer group only if ALL its sampled rows agree
  await bulkSession(db, async (c) => {
    await c.query('CREATE STATISTICS payer_claims_dep_stx (dependencies, ndistinct) ON payer_id, cpt_code FROM payer_claims');
    await c.query('ANALYZE payer_claims');
  });
  const deps = (await db.query<{ dependencies: string }>("SELECT dependencies::text FROM pg_stats_ext WHERE statistics_name = 'payer_claims_dep_stx'")).rows[0]?.dependencies ?? '';
  const withDependencies = await all(db);
  // 2. a multivariate MCV list: the frequencies of the common (payer, code) PAIRS themselves
  await bulkSession(db, async (c) => {
    await c.query('DROP STATISTICS payer_claims_dep_stx');
    await c.query('CREATE STATISTICS payer_claims_mcv_stx (mcv) ON payer_id, cpt_code FROM payer_claims');
    await c.query('ALTER STATISTICS payer_claims_mcv_stx SET STATISTICS 1000'); // room for ~1,000 pairs (default target 100)
    await c.query('ANALYZE payer_claims');
  });
  const mcvItems = Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM pg_statistic_ext s JOIN pg_statistic_ext_data d ON d.stxoid = s.oid, pg_mcv_list_items(d.stxdmcv) i WHERE s.stxname = 'payer_claims_mcv_stx'")).rows[0]?.n);
  const withMcv = await all(db);
  return { before, deps, withDependencies, mcvItems, withMcv };
}

/** The same mistake on Pulsely's own data: an observation's unit is DETERMINED by its LOINC code. */
export async function runObservationsUnit(db: pg.Pool) {
  await loadObservations(db, 500_000, 10_000);
  const sql = "SELECT id FROM observations WHERE loinc_code = '8867-4' AND unit = '/min'";
  const before = await estimate(db, sql, [], 'observations');
  await bulkSession(db, async (c) => {
    await c.query('CREATE STATISTICS observations_code_unit_stx (dependencies) ON loinc_code, unit FROM observations');
    await c.query('ANALYZE observations');
  });
  const after = await estimate(db, sql, [], 'observations');
  return { before, after };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await withLabSchema(
    'ch19_misestimate',
    async (db) => {
      await loadPayerClaims(db);
      const r = await runMisestimate(db);
      const o = await runObservationsUnit(db);
      return { r, o };
    },
    { max: 2 },
  );
  const show = (label: string, e: Estimate) => {
    console.log(`  ${label.padEnd(8)} estimated ${String(e.estimated).padStart(5)} rows of ${e.relation}, actual ${e.actual}; ${e.joinNode || 'no join'}; ${e.ms} ms`);
    for (const l of e.lines) console.log(`             ${l}`);
  };
  const block = (title: string, x: { pair: Estimate; dup: Estimate; latest: Estimate }) => {
    console.log(`\n  ${title}`);
    show('pair', x.pair);
    show('dup', x.dup);
    show('latest', x.latest);
  };
  console.log(`Ch 19 Ex 4: a correlated-column misestimate and CREATE STATISTICS (1,000,000 synthetic claims, ${PAYERS} payers × ${CODES} procedure codes; each payer bills ~90% one signature code; pair = ${PAIR.join(' + ')})\n`);
  console.log(`  pair:   ${Q.pair}`);
  console.log(`  dup:    ${Q.dup.replace(/\s+/g, ' ')}`);
  console.log(`  latest: ${Q.latest}`);
  block('BEFORE: per-column statistics only (the selectivities are multiplied)', out.r.before);
  block(`AFTER CREATE STATISTICS (dependencies, ndistinct); learned degrees ${out.r.deps}`, out.r.withDependencies);
  block(`AFTER CREATE STATISTICS (mcv) with SET STATISTICS 1000 (${out.r.mcvItems} pair frequencies stored)`, out.r.withMcv);
  console.log(`\n  Pulsely's own case: observations (loinc_code, unit); the unit is DETERMINED by the code (500,000 rows)`);
  show('before', out.o.before);
  show('after', out.o.after);
}
