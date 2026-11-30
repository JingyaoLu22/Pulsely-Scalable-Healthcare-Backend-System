/**
 * Ch 18: run `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` and keep what the chapter reads:
 * the plan's shape and the page counters (§4: `shared hit` = found in the buffer pool,
 * `read` = fetched from outside it, i.e. the OS cache or the disk).
 *
 * Ch 19 reads the rest of a plan (estimates vs actuals, join choice). Here: pages.
 */
import { z } from 'zod';
import type { Queryable } from '../../src/db/pool.js';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string | undefined;
  'Index Name'?: string | undefined;
  'Index Cond'?: string | undefined;
  Filter?: string | undefined;
  'Actual Rows'?: number | undefined;
  'Actual Loops'?: number | undefined;
  'Shared Hit Blocks'?: number | undefined;
  'Shared Read Blocks'?: number | undefined;
  'Rows Removed by Filter'?: number | undefined;
  'Heap Fetches'?: number | undefined;
  Plans?: PlanNode[] | undefined;
}
const PlanNodeSchema: z.ZodType<PlanNode> = z.lazy(() =>
  z.looseObject({
    'Node Type': z.string(),
    'Relation Name': z.string().optional(),
    'Index Name': z.string().optional(),
    'Index Cond': z.string().optional(),
    Filter: z.string().optional(),
    'Actual Rows': z.number().optional(),
    'Actual Loops': z.number().optional(),
    'Shared Hit Blocks': z.number().optional(),
    'Shared Read Blocks': z.number().optional(),
    'Rows Removed by Filter': z.number().optional(),
    'Heap Fetches': z.number().optional(),
    Plans: z.array(PlanNodeSchema).optional(),
  }),
);
const ExplainRow = z.object({ 'QUERY PLAN': z.array(z.looseObject({ Plan: PlanNodeSchema, 'Execution Time': z.number() })).length(1) });

export interface Explained {
  /** the plan tree, one node per line, e.g. "Limit > Index Scan using x on encounters" */
  shape: string;
  /** every scan node, e.g. ["Seq Scan on observations"] */
  scans: string[];
  rows: number;
  /** pages found in shared_buffers */
  hit: number;
  /** pages fetched from outside shared_buffers (OS page cache or disk) */
  read: number;
  /** hit + read: the page touches the query cost */
  pages: number;
  ms: number;
  /** the plan as indented text lines, for evidence files */
  text: string[];
}

const label = (n: PlanNode) => `${n['Node Type']}${n['Index Name'] ? ` using ${n['Index Name']}` : ''}${n['Relation Name'] ? ` on ${n['Relation Name']}` : ''}`;
const SCAN = /Scan$/;

export function summarize(plan: PlanNode, executionMs: number): Explained {
  const text: string[] = [];
  const scans: string[] = [];
  const walk = (n: PlanNode, depth: number) => {
    const loops = n['Actual Loops'] ?? 1;
    const extra = [
      n['Index Cond'] ? `cond ${n['Index Cond']}` : '',
      n.Filter ? `filter ${n.Filter} (removed ${n['Rows Removed by Filter'] ?? 0})` : '',
      `rows ${n['Actual Rows'] ?? 0}${loops > 1 ? ` × ${loops} loops` : ''}`,
      `buffers hit=${n['Shared Hit Blocks'] ?? 0} read=${n['Shared Read Blocks'] ?? 0}`,
    ].filter(Boolean);
    text.push(`${'  '.repeat(depth)}-> ${label(n)}  [${extra.join('; ')}]`);
    if (SCAN.test(n['Node Type'])) scans.push(label(n));
    for (const c of n.Plans ?? []) walk(c, depth + 1);
  };
  walk(plan, 0);
  const hit = plan['Shared Hit Blocks'] ?? 0;
  const read = plan['Shared Read Blocks'] ?? 0;
  return {
    shape: text.map((l) => l.trim().replace(/^-> /, '').replace(/\s+\[.*$/, '')).join(' > '),
    scans,
    rows: plan['Actual Rows'] ?? 0,
    hit,
    read,
    pages: hit + read,
    ms: Math.round(executionMs * 100) / 100,
    text,
  };
}

/** EXPLAIN (ANALYZE, BUFFERS) a statement (it RUNS, so only point it at reads or a rolled-back write). */
export async function explain(db: Queryable, sql: string, params: unknown[] = []): Promise<Explained> {
  const r = await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const [top] = ExplainRow.parse(r.rows[0])['QUERY PLAN'];
  if (!top) throw new Error('EXPLAIN returned no plan');
  return summarize(top.Plan, top['Execution Time']);
}

/** One line for a results table. */
export const line = (x: Explained) =>
  `${x.scans.join(' + ').padEnd(64)} rows ${String(x.rows).padStart(7)}  pages ${String(x.pages).padStart(7)} (hit ${x.hit}, read ${x.read})  ${x.ms} ms`;
