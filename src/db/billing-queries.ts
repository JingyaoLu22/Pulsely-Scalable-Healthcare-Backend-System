/**
 * Pulsely's first set-based queries (Ch 15 Ex 2). Each answer is ONE statement over the
 * whole set: the engine writes the loop, picks the strategy, and reads a consistent
 * view. Values travel as bind parameters ($1…), never spliced into the SQL text; every
 * row is parsed at the boundary; every result has an explicit ORDER BY (a table is a
 * set: without one, the order is whatever the plan happens to produce).
 */
import { z } from 'zod';
import { BigIntId, Count } from './rows.js';
import type { Queryable } from './pool.js';

const parseRows = <S extends z.ZodType>(schema: S, rows: unknown[]): Array<z.output<S>> => rows.map((r) => schema.parse(r));

/** (a) Submitted claims per patient: WHERE filters rows before grouping, HAVING filters the groups after. */
export async function submittedClaimsPerPatient(db: Queryable, minCount = 0) {
  const r = await db.query(
    `SELECT patient_id, COUNT(*) AS submitted_count
       FROM claims
      WHERE status = 'submitted'
      GROUP BY patient_id
     HAVING COUNT(*) > $1
      ORDER BY submitted_count DESC, patient_id`,
    [minCount],
  );
  return parseRows(z.object({ patient_id: BigIntId, submitted_count: Count }), r.rows);
}

/**
 * (b) Patients with zero claims: the ANTI-JOIN, two spellings that must agree.
 * NOT EXISTS is the preferred one: NULL-safe, and it never multiplies rows. (NOT IN is
 * not offered: one NULL in its subquery empties the whole answer; see the 3VL drill.)
 */
export async function patientsWithoutClaims(db: Queryable, spelling: 'not-exists' | 'left-join') {
  const sql =
    spelling === 'not-exists'
      ? `SELECT p.id, p.mrn FROM patients p
          WHERE NOT EXISTS (SELECT 1 FROM claims c WHERE c.patient_id = p.id)
          ORDER BY p.id`
      : `SELECT p.id, p.mrn FROM patients p
           LEFT JOIN claims c ON c.patient_id = p.id
          WHERE c.id IS NULL
          ORDER BY p.id`;
  return parseRows(z.object({ id: BigIntId, mrn: z.string() }), (await db.query(sql)).rows);
}

/** (c) Top procedure codes by submitted-claim count, readable top-to-bottom with a CTE. */
export async function topProcedureCodes(db: Queryable, limit = 5) {
  const r = await db.query(
    `WITH submitted AS (
       SELECT cpt_code FROM claims WHERE status = 'submitted'
     )
     SELECT s.cpt_code, c.description, COUNT(*) AS n
       FROM submitted s
       JOIN cpt_codes c ON c.code = s.cpt_code
      GROUP BY s.cpt_code, c.description
      ORDER BY n DESC, s.cpt_code
      LIMIT $1`,
    [limit],
  );
  return parseRows(z.object({ cpt_code: z.string(), description: z.string(), n: Count }), r.rows);
}

/** The book's §4 parameterized query: the value can never be parsed as SQL. */
export async function submittedByCpt(db: Queryable, cptCode: string, maxCents: number) {
  const r = await db.query(
    `SELECT id, cpt_code, charge_amount_cents
       FROM claims
      WHERE cpt_code = $1 AND status = 'submitted' AND charge_amount_cents <= $2
      ORDER BY charge_amount_cents, id`,
    [cptCode, maxCents],
  );
  return parseRows(z.object({ id: BigIntId, cpt_code: z.string(), charge_amount_cents: z.number().int() }), r.rows);
}

/**
 * Billed charges per patient, aggregated BEFORE joining (book §6, join fan-out): a
 * patient's claims are summed in the CTE, so joining diagnoses or other one-to-many
 * facts afterwards can't multiply the total.
 */
export async function billedChargesPerPatient(db: Queryable) {
  const r = await db.query(
    `WITH per_patient AS (
       SELECT patient_id, SUM(charge_amount_cents) AS billed_cents, COUNT(*) AS claims
         FROM claims WHERE status IN ('submitted', 'paid')
        GROUP BY patient_id
     )
     SELECT p.id, p.mrn, pp.billed_cents, pp.claims
       FROM patients p JOIN per_patient pp ON pp.patient_id = p.id
      ORDER BY pp.billed_cents DESC, p.id`,
  );
  return parseRows(z.object({ id: BigIntId, mrn: z.string(), billed_cents: Count, claims: Count }), r.rows);
}
