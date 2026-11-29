/**
 * Ch 15 §1: the split-chart race, measured. Two front desks register the same
 * returning patient (the same MRN) at the same moment, 200 times over.
 *
 *   A. check-then-insert, no UNIQUE           both checks see "free", both inserts land
 *   B. check-then-insert, UNIQUE (mrn)        both checks pass; the engine refuses the 2nd insert (23505)
 *   C. just INSERT; the constraint decides    registerPatient(): one wins, the other gets DuplicateMrnError
 *
 * `gap` is the time between the app's SELECT and its INSERT (the network round trip
 * and the app's own work); 0 ms is "as fast as this laptop goes".
 *
 *   npx tsx labs/ch15/split-chart-race.ts        (needs the lab Postgres)
 */
import type pg from 'pg';
import { DuplicateMrnError, registerPatient } from '../../src/db/patients.js';
import { pgErrorOf, SQLSTATE } from '../../src/db/pool.js';
import { CH15_SCHEMA, withLabSchema } from './fixtures.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function checkThenInsert(db: pg.Pool, table: 'patients' | 'patients_unconstrained', mrn: string, gapMs: number): Promise<'inserted' | 'refused-by-check' | 'refused-by-engine'> {
  const seen = await db.query(`SELECT id FROM ${table} WHERE mrn = $1`, [mrn]); // table: one of two literals, never input
  if (seen.rows.length > 0) return 'refused-by-check';
  if (gapMs) await sleep(gapMs);
  try {
    await db.query(`INSERT INTO ${table} (mrn, full_name, date_of_birth) VALUES ($1, 'Synthetic Returning Patient', '1970-01-01')`, [mrn]);
    return 'inserted';
  } catch (e) {
    if (pgErrorOf(e)?.code === SQLSTATE.uniqueViolation) return 'refused-by-engine';
    throw e;
  }
}

export interface RaceResult {
  variant: string;
  gapMs: number;
  mrns: number;
  splitCharts: number;
  outcomes: Record<string, number>;
}

const tally = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});

export async function race(db: pg.Pool, variant: 'A' | 'B' | 'C', gapMs: number, n = 200, offset = 0, staggerMs = 0): Promise<RaceResult> {
  const table = variant === 'A' ? 'patients_unconstrained' : 'patients';
  const mrns = Array.from({ length: n }, (_, i) => `MRN-${String(500_000 + offset + i).padStart(6, '0')}`);
  const attempt = async (mrn: string) => {
    if (staggerMs) await sleep(Math.random() * staggerMs); // the two desks don't click at the same instant
    if (variant !== 'C') return checkThenInsert(db, table, mrn, gapMs);
    try {
      await registerPatient(db, { mrn, fullName: 'Synthetic Returning Patient', dateOfBirth: '1970-01-01' });
      return 'inserted';
    } catch (e) {
      if (e instanceof DuplicateMrnError) return 'duplicate-mrn';
      throw e;
    }
  };
  const outcomes = await Promise.all(mrns.flatMap((mrn) => [attempt(mrn), attempt(mrn)])); // front desk A and B, at once
  const split = await db.query<{ n: string }>(`SELECT count(*) AS n FROM (SELECT mrn FROM ${table} WHERE mrn = ANY ($1) GROUP BY mrn HAVING count(*) > 1) s`, [mrns]);
  return { variant: staggerMs ? `${variant}~${staggerMs}` : variant, gapMs, mrns: n, splitCharts: Number(split.rows[0]?.n ?? 0), outcomes: tally(outcomes) };
}

export async function setupRace(db: pg.Pool): Promise<void> {
  await db.query(`CREATE TABLE patients_unconstrained (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, mrn TEXT NOT NULL, full_name TEXT NOT NULL, date_of_birth DATE NOT NULL)`); // no UNIQUE (mrn)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = await withLabSchema(
    'ch15_race',
    async (db) => {
      await setupRace(db);
      const out: RaceResult[] = [];
      let offset = 0;
      for (const [variant, gap, stagger] of [['A', 0, 0], ['A', 2, 0], ['A', 0, 10], ['A', 2, 10], ['B', 2, 0], ['C', 0, 0]] as const) {
        out.push(await race(db, variant, gap, 200, offset, stagger));
        offset += 1000;
      }
      return out;
    },
    { max: 20, upTo: CH15_SCHEMA },
  );
  console.log('Ch 15 §1: the split-chart race · 200 MRNs × 2 simultaneous registrations · pool of 20 connections\n');
  const label = (v: string) =>
    v.startsWith('A') ? `A. check-then-insert, NO UNIQUE${v.includes('~') ? ', desks 0-10 ms apart' : ', simultaneous     '}` : v === 'B' ? 'B. check-then-insert, UNIQUE (mrn), simultaneous    ' : 'C. INSERT only, constraint decides, simultaneous    ';
  for (const r of results) console.log(`  ${label(r.variant)}  gap ${r.gapMs} ms → split charts: ${String(r.splitCharts).padStart(3)}/${r.mrns}   ${JSON.stringify(r.outcomes)}`);
}
