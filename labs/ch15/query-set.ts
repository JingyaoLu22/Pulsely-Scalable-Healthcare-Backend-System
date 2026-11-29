/**
 * Ch 15 Ex 2: the query set over Pulsely's synthetic billing data, every answer ONE
 * set-based statement (src/db/billing-queries.ts), plus the join fan-out bug (§6)
 * reproduced next to its fix.
 *
 *   npx tsx labs/ch15/query-set.ts        (needs the lab Postgres)
 */
import type pg from 'pg';
import { z } from 'zod';
import { billedChargesPerPatient, patientsWithoutClaims, submittedClaimsPerPatient, topProcedureCodes } from '../../src/db/billing-queries.js';
import { Count } from '../../src/db/rows.js';
import { seedSynthetic, withLabSchema, CH15_SCHEMA } from './fixtures.js';

export async function runQuerySet(db: pg.Pool) {
  const seeded = await seedSynthetic(db);
  const a = await submittedClaimsPerPatient(db, 0);
  const viaNotExists = await patientsWithoutClaims(db, 'not-exists');
  const viaLeftJoin = await patientsWithoutClaims(db, 'left-join');
  const c = await topProcedureCodes(db, 5);
  const billed = await billedChargesPerPatient(db);
  // §6 fan-out: join claims to their diagnosis lines, THEN sum the charges → each claim counted once per diagnosis
  const Total = z.object({ total: Count });
  const wrong = Total.parse(
    (await db.query(`SELECT SUM(c.charge_amount_cents) AS total FROM claims c JOIN claim_diagnoses d ON d.claim_id = c.id WHERE c.status IN ('submitted','paid')`)).rows[0],
  ).total;
  const right = Total.parse((await db.query(`SELECT SUM(charge_amount_cents) AS total FROM claims WHERE status IN ('submitted','paid')`)).rows[0]).total;
  const viaSemiJoin = Total.parse(
    (
      await db.query(
        `SELECT SUM(c.charge_amount_cents) AS total FROM claims c
          WHERE c.status IN ('submitted','paid') AND EXISTS (SELECT 1 FROM claim_diagnoses d WHERE d.claim_id = c.id)`,
      )
    ).rows[0],
  ).total;
  return { seeded, a, viaNotExists, viaLeftJoin, c, billed, fanOut: { wrong, right, viaSemiJoin } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await withLabSchema('ch15_queries', runQuerySet, { upTo: CH15_SCHEMA });
  const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  console.log(`Ch 15 Ex 2 · synthetic data: ${r.seeded.patients} patients, ${r.seeded.claims} claims, ${r.seeded.diagnoses} diagnosis lines\n`);
  console.log(`(a) submitted claims per patient (GROUP BY patient_id HAVING COUNT(*) > 0): ${r.a.length} patients; top 5:`);
  for (const row of r.a.slice(0, 5)) console.log(`      patient ${row.patient_id.padStart(2)}  ${row.submitted_count}`);
  const same = JSON.stringify(r.viaNotExists) === JSON.stringify(r.viaLeftJoin);
  console.log(`\n(b) patients with ZERO claims:\n      NOT EXISTS        → ${r.viaNotExists.map((p) => p.mrn).join(', ')}`);
  console.log(`      LEFT JOIN … NULL  → ${r.viaLeftJoin.map((p) => p.mrn).join(', ')}\n      identical: ${same}`);
  console.log(`\n(c) top procedure codes by submitted-claim count (WITH submitted AS (…)):`);
  for (const row of r.c) console.log(`      ${row.cpt_code}  ${String(row.n).padStart(3)}  ${row.description}`);
  console.log(`\nbilled charges (submitted + paid), the §6 fan-out:`);
  console.log(`      SUM after JOIN claim_diagnoses (WRONG)  ${usd(r.fanOut.wrong)}`);
  console.log(`      SUM over claims (RIGHT)                 ${usd(r.fanOut.right)}`);
  console.log(`      SUM with EXISTS (semi-join, RIGHT)      ${usd(r.fanOut.viaSemiJoin)}`);
  console.log(`      inflation: ×${(r.fanOut.wrong / r.fanOut.right).toFixed(2)} (each claim counted once per diagnosis line)`);
  console.log(`\nper-patient billed (aggregated BEFORE the join), top 3: ${r.billed.slice(0, 3).map((b) => `${b.mrn} ${usd(b.billed_cents)} over ${b.claims}`).join(' · ')}`);
}
