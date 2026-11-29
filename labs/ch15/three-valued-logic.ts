/**
 * Ch 15 Ex 3: the three-valued-logic drill. Each query's result is PREDICTED (and
 * explained) before it runs; the lab then runs it and checks the prediction.
 *
 * Pulsely's real `claims.cpt_code` is NOT NULL, so a NULL can't get in there at all
 * (proved first): NOT NULL by default removes the hazard on that column. The drill
 * runs on a scratch table where the column IS nullable, as it would be in a schema
 * that didn't make that decision.
 *
 *   npx tsx labs/ch15/three-valued-logic.ts        (needs the lab Postgres)
 */
import type pg from 'pg';
import { pgErrorOf } from '../../src/db/pool.js';
import { withLabSchema, CH15_SCHEMA } from './fixtures.js';

interface Check {
  sql: string;
  predicted: string[];
  why: string;
}

const CHECKS: Check[] = [
  { sql: 'SELECT id FROM drill_claims WHERE cpt_code = NULL ORDER BY id', predicted: [], why: 'NULL = NULL is UNKNOWN, never TRUE; WHERE keeps only TRUE rows: zero rows, always' },
  { sql: 'SELECT id FROM drill_claims WHERE cpt_code IS NULL ORDER BY id', predicted: ['3'], why: 'IS NULL is the presence test: it is TRUE for the seeded NULL row' },
  {
    sql: "SELECT code FROM drill_catalog WHERE code NOT IN (SELECT cpt_code FROM drill_claims) ORDER BY code",
    predicted: [],
    why: "'80053' is billed by nobody, but NOT IN against a set holding a NULL is UNKNOWN for every outer row (is x ≠ unknown?): the anti-join comes back EMPTY",
  },
  {
    sql: 'SELECT code FROM drill_catalog k WHERE NOT EXISTS (SELECT 1 FROM drill_claims c WHERE c.cpt_code = k.code) ORDER BY code',
    predicted: ['80053'],
    why: 'NOT EXISTS asks "is there a matching row?" (TRUE/FALSE only): the NULL row matches nothing and spoils nothing',
  },
  { sql: "SELECT id FROM drill_claims WHERE cpt_code != '99213' ORDER BY id", predicted: ['2'], why: "row 3 is silently DROPPED: NULL != '99213' is UNKNOWN, not TRUE" },
  { sql: "SELECT id FROM drill_claims WHERE cpt_code IS DISTINCT FROM '99213' ORDER BY id", predicted: ['2', '3'], why: 'IS DISTINCT FROM is the NULL-safe inequality: NULL is distinct from 99213' },
  { sql: 'SELECT COUNT(*)::text AS n FROM drill_claims', predicted: ['3'], why: 'COUNT(*) counts rows' },
  { sql: 'SELECT COUNT(cpt_code)::text AS n FROM drill_claims', predicted: ['2'], why: 'COUNT(col) counts non-NULL values: off by exactly the NULL count' },
];

export async function runDrill(db: pg.Pool) {
  // Pulsely's schema first: the NULL can't even be written there
  await db.query("INSERT INTO cpt_codes (code, description) VALUES ('99213', 'Office visit, established patient, low complexity')");
  const p = await db.query<{ id: string }>("INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000315', 'Synthetic Patient', '1980-01-01') RETURNING id");
  let realSchema = '';
  try {
    await db.query('INSERT INTO claims (patient_id, cpt_code, charge_amount_cents) VALUES ($1, NULL, 100)', [p.rows[0]?.id]);
    realSchema = 'ACCEPTED';
  } catch (e) {
    realSchema = `${pgErrorOf(e)?.code}: ${e instanceof Error ? e.message : ''}`;
  }

  await db.query('CREATE TABLE drill_claims (id INT PRIMARY KEY, cpt_code TEXT)'); // deliberately nullable
  await db.query("INSERT INTO drill_claims VALUES (1, '99213'), (2, '83036'), (3, NULL)");
  await db.query("CREATE TABLE drill_catalog (code TEXT PRIMARY KEY); INSERT INTO drill_catalog VALUES ('99213'), ('83036'), ('80053')");
  const results: Array<Check & { actual: string[]; match: boolean }> = [];
  for (const c of CHECKS) {
    const rows = (await db.query(c.sql)).rows.map((r: Record<string, unknown>) => String(Object.values(r)[0]));
    results.push({ ...c, actual: rows, match: JSON.stringify(rows) === JSON.stringify(c.predicted) });
  }
  return { realSchema, results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await withLabSchema('ch15_3vl', runDrill, { upTo: CH15_SCHEMA });
  console.log(`Ch 15 Ex 3: three-valued logic\n\nPulsely's claims (cpt_code NOT NULL), INSERT … cpt_code = NULL → ${r.realSchema}\n`);
  console.log("scratch table drill_claims: (1,'99213') (2,'83036') (3,NULL); catalog: 99213, 83036, 80053\n");
  for (const c of r.results) {
    console.log(`  ${c.sql}\n    predicted ${JSON.stringify(c.predicted)} because ${c.why}\n    actual    ${JSON.stringify(c.actual)}  ${c.match ? '✓ prediction held' : '✗ PREDICTION WRONG'}`);
  }
  console.log(`\n${r.results.filter((c) => c.match).length}/${r.results.length} predictions held`);
}
