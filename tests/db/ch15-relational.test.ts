/**
 * Ch 15 against a REAL Postgres (the Appendix A lab, 127.0.0.1:5433). Each test runs in
 * its own throwaway schema. Query answers are checked against a JavaScript ORACLE
 * computed from the same synthetic data, not against the engine's own output.
 * Skipped (visibly) when the lab isn't running.
 */
import { describe, expect, it } from 'vitest';
import { billedChargesPerPatient, patientsWithoutClaims, submittedByCpt, submittedClaimsPerPatient, topProcedureCodes } from '../../src/db/billing-queries.js';
import { migrate, schemaIdent } from '../../src/db/migrate.js';
import { DuplicateMrnError, NewPatient, registerPatient } from '../../src/db/patients.js';
import { createPool } from '../../src/db/pool.js';
import { proveConstraints } from '../../labs/ch15/constraint-proof.js';
import { CH15_SCHEMA, labAvailable, LAB_DATABASE_URL, SCHEMA_DIR, seedSynthetic, syntheticData, withLabSchema, CPT } from '../../labs/ch15/fixtures.js';
import { runNormalization } from '../../labs/ch15/normalization.js';
import { race, setupRace } from '../../labs/ch15/split-chart-race.js';
import { runDrill } from '../../labs/ch15/three-valued-logic.js';
import { compare } from '../../labs/ch15/types-at-the-boundary.js';

const available = await labAvailable();
const schema = (name: string) => `t15_${name}_${process.pid}`;

describe.skipIf(!available)('Ch 15 on the lab Postgres', () => {
  it('Ex 1: every invalid write is refused by the engine, with the named constraint', async () => {
    const r = await withLabSchema(schema('constraints'), proveConstraints, { upTo: CH15_SCHEMA });
    expect(r.map((a) => [a.sqlstate, a.constraint])).toEqual([
      ['23505', 'patients_mrn_key'],
      ['23503', 'claims_patient_id_fkey'],
      ['23514', 'claims_charge_amount_cents_check'],
      ['23514', 'claims_status_check'],
      ['23502', '(column NOT NULL)'],
      ['23503', 'claims_cpt_code_fkey'],
      ['23503', 'claims_patient_id_fkey'], // RESTRICT on delete
      ['23505', 'appointment_slots_provider_id_starts_at_key'],
      ['23514', 'patients_mrn_format_check'],
    ]);
  });

  it('Ex 2: the query set equals the JavaScript oracle; both anti-join spellings agree; fan-out inflates, pre-aggregation does not', async () => {
    const data = syntheticData();
    const billable = data.claims.filter((c) => c.status === 'submitted' || c.status === 'paid');
    await withLabSchema(schema('queries'), async (db) => {
      const { ids } = await seedSynthetic(db, data);
      const mrnOf = new Map([...ids].map(([mrn, id]) => [id, mrn]));
      // (a)
      const oracleA = new Map<string, number>();
      for (const c of data.claims) if (c.status === 'submitted') oracleA.set(c.mrn, (oracleA.get(c.mrn) ?? 0) + 1);
      const a = await submittedClaimsPerPatient(db);
      expect(new Map(a.map((r) => [mrnOf.get(r.patient_id), r.submitted_count]))).toEqual(oracleA);
      // (b)
      const oracleB = data.patients.filter((p) => !data.claims.some((c) => c.mrn === p.mrn)).map((p) => p.mrn);
      const viaNotExists = await patientsWithoutClaims(db, 'not-exists');
      expect(viaNotExists.map((p) => p.mrn).sort()).toEqual(oracleB.sort());
      expect(await patientsWithoutClaims(db, 'left-join')).toEqual(viaNotExists);
      // (c)
      const counts = new Map<string, number>();
      for (const c of data.claims) if (c.status === 'submitted') counts.set(c.cptCode, (counts.get(c.cptCode) ?? 0) + 1);
      const oracleC = [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 5);
      expect((await topProcedureCodes(db, 5)).map((r) => [r.cpt_code, r.n])).toEqual(oracleC);
      expect((await topProcedureCodes(db, 5))[0]?.description).toBe(CPT.find((c) => c[0] === oracleC[0]?.[0])?.[1]);
      // fan-out
      const billed = await billedChargesPerPatient(db);
      const total = billable.reduce((s, c) => s + c.chargeAmountCents, 0);
      expect(billed.reduce((s, r) => s + r.billed_cents, 0)).toBe(total);
      const inflated = await db.query<{ t: string }>(`SELECT SUM(c.charge_amount_cents)::text AS t FROM claims c JOIN claim_diagnoses d ON d.claim_id = c.id WHERE c.status IN ('submitted','paid')`);
      expect(Number(inflated.rows[0]?.t)).toBe(billable.reduce((s, c) => s + c.chargeAmountCents * c.diagnoses.length, 0)); // exactly once per diagnosis line
    });
  });

  it('Ex 3: three-valued logic: every prediction holds (NOT IN with a NULL is empty, != drops the NULL row, COUNT(*) ≠ COUNT(col))', async () => {
    const r = await withLabSchema(schema('tvl'), runDrill, { upTo: CH15_SCHEMA });
    expect(r.realSchema).toMatch(/^23502/);
    expect(r.results.filter((c) => !c.match).map((c) => c.sql)).toEqual([]);
  });

  it('Ex 4: the flat table shows each anomaly; the decomposition answers exactly and is lossless', async () => {
    const r = await withLabSchema(schema('norm'), runNormalization, { upTo: CH15_SCHEMA });
    expect(r.like).toEqual(['1', '2', '3']); // misses the lowercase entry
    expect(r.split).toEqual(['1', '2']); // misses the spaced and ';'-separated entries
    expect(r.namesForAda).toHaveLength(2); // update anomaly
    expect(r.dmitriLeft).toEqual(['0']); // deletion anomaly
    expect(r.insertionAnomaly).toMatch(/^23502/); // insertion anomaly
    expect(r.quarantined).toEqual(['7:I1O']);
    expect(r.fkRefusesTypo).toBe('23503 claim_diagnoses_icd10_code_fkey');
    expect(r.joinI10).toEqual(r.truthI10);
    expect(r.namesAfter).toEqual(['Ada Brandt-Lindqvist']);
    expect(r.dmitriAfter).toEqual(['1']);
    expect(r.lossless).toEqual(['0']);
  });

  it('§1: check-then-insert splits charts under concurrency; UNIQUE makes it impossible (both ways of using it)', async () => {
    await withLabSchema(
      schema('race'),
      async (db) => {
        await setupRace(db);
        expect((await race(db, 'A', 0, 50, 0)).splitCharts).toBeGreaterThan(0);
        const b = await race(db, 'B', 2, 50, 1000);
        const c = await race(db, 'C', 0, 50, 2000);
        expect([b.splitCharts, b.outcomes['inserted'], b.outcomes['refused-by-engine']]).toEqual([0, 50, 50]);
        expect([c.splitCharts, c.outcomes['inserted'], c.outcomes['duplicate-mrn']]).toEqual([0, 50, 50]);
      },
      { max: 20, upTo: CH15_SCHEMA },
    );
  });

  it('a duplicate MRN is a domain error; the input schema is strict; values are bound, never spliced (injection is inert)', async () => {
    await withLabSchema(schema('reg'), async (db) => {
      const p = await registerPatient(db, { mrn: 'MRN-123456', fullName: 'Synthetic Person', dateOfBirth: '1815-12-10' });
      expect(p.date_of_birth).toBe('1815-12-10'); // a calendar date, unshifted
      expect(p.id).toMatch(/^[1-9]\d*$/); // BIGINT stays a string
      await expect(registerPatient(db, { mrn: 'MRN-123456', fullName: 'Same MRN', dateOfBirth: '1990-01-01' })).rejects.toBeInstanceOf(DuplicateMrnError);
      expect(NewPatient.safeParse({ mrn: 'MRN-1', fullName: 'x', dateOfBirth: '1990-01-01' }).success).toBe(false);
      expect(NewPatient.safeParse({ mrn: 'MRN-123457', fullName: 'x', dateOfBirth: '1990-01-01', status: 'vip' }).success).toBe(false);
      expect(await submittedByCpt(db, "x'; DROP TABLE claims;--", 1_000_000)).toEqual([]);
      expect((await db.query("SELECT to_regclass('claims') IS NOT NULL AS present")).rows[0]?.present).toBe(true);
    });
  });

  it('migrations: applied once, in order, atomically; re-running applies nothing; schema names are allow-listed', async () => {
    const pool = createPool(LAB_DATABASE_URL, 2);
    const s = schema('mig');
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaIdent(s)} CASCADE`);
      const ch15 = ['0001_patients_claims', '0002_code_systems_and_diagnoses'];
      expect(await migrate(pool, { schema: s, dir: SCHEMA_DIR, upTo: CH15_SCHEMA })).toEqual({ applied: ch15, skipped: [] });
      const rest = await migrate(pool, { schema: s, dir: SCHEMA_DIR }); // the later chapters' migrations, on top
      expect(rest.skipped).toEqual(ch15);
      expect(rest.applied.length).toBeGreaterThan(0);
      expect(await migrate(pool, { schema: s, dir: SCHEMA_DIR })).toEqual({ applied: [], skipped: [...ch15, ...rest.applied] });
      expect(() => schemaIdent('pulsely; DROP SCHEMA public')).toThrow(/refusing schema name/);
      expect(() => createPool(LAB_DATABASE_URL, 1, { searchPath: 'x,public' })).toThrow(/refusing search_path/);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaIdent(s)} CASCADE`);
      await pool.end();
    }
  });

  it('types at the boundary: pg returns COUNT as text and DATE as a shifted Date by default; src/db keeps both honest', async () => {
    const r = await compare();
    expect([r.defaultCount.type, r.defaultCount.plusOne]).toEqual(['string', '21']);
    // (a JS number literal 9007199254740993 is ALREADY …992: compare exactly, as BigInt)
    expect(BigInt(r.defaultBig.value)).toBe(9007199254740993n); // the string pg returns is exact
    expect(BigInt(r.defaultBig.asNumber)).toBe(9007199254740992n); // Number() of it is not
    expect(r.honestDob).toBe('1815-12-10');
    expect(r.parsedCount).toBe(2);
    expect(r.rejected).toBe(false);
  });
});
