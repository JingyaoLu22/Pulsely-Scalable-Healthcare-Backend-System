/**
 * Ch 18 against the lab Postgres, at a small scale: the facts the chapter's predictions rest
 * on, asserted from the plans' page counters (not from timings, which are the labs' job).
 * The labs themselves (labs/ch18/*.ts) produce the full-scale evidence.
 */
import { describe, expect, it } from 'vitest';
import { CH18_SCHEMA, labAvailable, withLabSchema } from '../../labs/ch15/fixtures.js';
import { loadDrill, runDrill, type Step } from '../../labs/ch18/prediction-drill.js';
import { loadObservations, Q, COMMON, RARE, LAST_WEEK, LAST_DAY, selectivity, writeTax } from '../../labs/ch18/selectivity.js';
import { insertRun, setupSplits } from '../../labs/ch18/page-splits.js';
import { explain, summarize } from '../../labs/ch18/explain.js';

const available = await labAvailable();
const schema = (name: string) => `t18_${name}_${process.pid}`;

describe('explain summarizer (no database)', () => {
  it('reads the plan tree and the page counters', () => {
    const x = summarize(
      { 'Node Type': 'Limit', 'Actual Rows': 20, 'Shared Hit Blocks': 21, 'Shared Read Blocks': 1, Plans: [{ 'Node Type': 'Index Scan', 'Index Name': 'i', 'Relation Name': 't', 'Actual Rows': 20, 'Shared Hit Blocks': 21, 'Shared Read Blocks': 1 }] },
      0.123,
    );
    expect(x).toMatchObject({ shape: 'Limit > Index Scan using i on t', scans: ['Index Scan using i on t'], rows: 20, hit: 21, read: 1, pages: 22, ms: 0.12 });
  });
});

describe.skipIf(!available)('Ch 18 on the lab Postgres', () => {
  it('Ex 1: the prediction drill: UNIQUE already indexes the MRN; composites remove the scan or the sort; 95% is not worth an index; the date that lives in another table', async () => {
    await withLabSchema(
      schema('drill'),
      async (db) => {
        const p = await loadDrill(db, { providers: 50, patients: 20_000, encounters: 100_000, claims: 50_000, heavyClaims: 400 });
        const r = await runDrill(db, p);
        const step = (path: string, variant: string): Step['x'] => {
          const s = r.steps.find((x) => x.path === path && x.variant.startsWith(variant));
          if (!s) throw new Error(`no step ${path} / ${variant}`);
          return s.x;
        };
        // P1: confirm, don't duplicate; the function on the column defeats it
        expect(r.patientsIndexes.some((d) => d.includes('UNIQUE INDEX patients_mrn_key'))).toBe(true);
        expect(step('P1 patient by MRN', 'mrn = $1').scans).toEqual(['Index Scan using patients_mrn_key on patients']);
        expect(step('P1 patient by MRN', 'lower(mrn)').scans).toEqual(['Seq Scan on patients']);
        // P2: the composite reads 20 rows in order instead of the provider's whole history
        const p2before = step('P2 notes by provider', 'existing');
        const p2after = step('P2 notes by provider', '+ (provider_id, signed_at DESC)');
        expect(p2after.scans).toEqual(['Index Scan using encounters_provider_signed_idx on encounters']);
        expect(p2before.rows).toBe(20);
        expect(p2after.pages * 10).toBeLessThan(p2before.pages);
        expect(r.nullsFirst).toEqual({ withoutPredicate: 20, withPredicate: 0 }); // DESC = NULLS FIRST
        // P3: only the denormalized composite makes the work proportional to the answer
        for (const code of ['N18.30', 'I10']) {
          const base = step(`P3 dx ${code} + month`, 'existing');
          const denorm = step(`P3 dx ${code} + month`, 'denormalized');
          expect(denorm.rows).toBe(base.rows);
          expect(denorm.pages * 5).toBeLessThan(base.pages);
        }
        // P4: no gain for a typical patient, a large one for a heavy patient; and the old index is now redundant
        expect(Math.abs(step('P4 claims, typical patient', '+').pages - step('P4 claims, typical patient', 'existing').pages)).toBeLessThanOrEqual(2);
        expect(step('P4 claims, heavy patient', '+').pages * 5).toBeLessThan(step('P4 claims, heavy patient', 'existing').pages);
        expect(r.hygiene['after the drill’s indexes']).toContainEqual({ redundant: 'claims_patient_id_idx', coveredBy: 'claims_patient_submitted_idx' });
        expect(r.hygiene['migrated schema (0001–0008)']).toEqual([]);
        // P5: the planner ignores an index for 95% and uses the same index for 2%
        expect(step("P5 status = 'active' (95%)", '+ (status)').scans).toEqual(['Seq Scan on patients']);
        expect(step("P5 status = 'deceased' (2%)", '+ (status)').scans.join(' ')).toContain('patients_status_idx');
        // P5b: forced through an uncorrelated index, a 98% range costs one page touch per row
        const seq = step('P5b date_of_birth range (~98%)', '+ (date_of_birth)');
        const forcedIndex = step('P5b date_of_birth range (~98%)', 'forced: seqscan + bitmapscan off');
        expect(seq.scans).toEqual(['Seq Scan on patients']);
        expect(forcedIndex.pages).toBeGreaterThan(seq.pages * 10);
      },
      { max: 4, upTo: CH18_SCHEMA },
    );
  }, 120_000);

  it('Ex 2: selectivity decides; the composite seeks equality + range; a cast or a missing leading column falls back to a scan; extra indexes cost writes', async () => {
    await withLabSchema(
      schema('sel'),
      async (db) => {
        const load = await loadObservations(db, 400_000, 10_000);
        expect(load.drift).toBe(0); // the denormalized counter was rebuilt correctly
        const rows = await selectivity(db);
        const at = (step: string, query: string, run = '2nd') => {
          const r = rows.find((x) => x.step.startsWith(step) && x.query.startsWith(query) && x.run === run);
          if (!r) throw new Error(`no row ${step} / ${query} / ${run}`);
          return r.x;
        };
        const scan = at('A.', `code = ${COMMON}`);
        expect(scan.scans).toEqual(expect.arrayContaining(['Seq Scan on observations']));
        expect(at('A.', `code = ${RARE}`).scans).toEqual(expect.arrayContaining(['Seq Scan on observations']));
        const rare = at('B.', `code = ${RARE}`);
        expect(rare.scans.join(' ')).toContain('observations_code_idx');
        expect(rare.pages * 5).toBeLessThan(scan.pages);
        expect(rare.hit).toBeGreaterThan(rare.read); // a small working set stays cached (the pool is shared with parallel test files, so not asserted to be 100%)
        const composite = at('D.', `code = ${COMMON} AND observed_at ≥`);
        expect(composite.scans.join(' ')).toContain('observations_code_time_idx');
        expect(composite.pages * 10).toBeLessThan(at('C.', `code = ${COMMON} AND observed_at ≥`).pages);
        expect(at('D.', 'observed_at ≥ last 7 days ONLY').scans).toEqual(expect.arrayContaining(['Seq Scan on observations']));
        expect(at('D.', `code = ${COMMON} AND observed_at in`).pages * 10).toBeLessThan(at('D.', `code = ${COMMON} AND observed_at::date`).pages);
        expect(at('E.', `code = ${RARE}`).scans.join(' ')).toContain('observations_code_time_idx'); // the prefix serves it
        // the queries are what the lab says they are
        expect((await explain(db, Q.rangeDay, [COMMON, LAST_DAY])).rows).toBe((await explain(db, Q.castDay, [COMMON, LAST_DAY])).rows);
        expect((await explain(db, Q.codeRecent, [COMMON, LAST_WEEK])).rows).toBeGreaterThan(0);
        const tax = await writeTax(db, 100_000, 1);
        expect(tax.map((t) => t.secondary)).toEqual([0, 1, 3, 6]);
        expect(tax[3]?.walMb ?? 0).toBeGreaterThan((tax[0]?.walMb ?? 0) * 2);
        expect(tax[3]?.indexMb ?? 0).toBeGreaterThan((tax[0]?.indexMb ?? 0) * 4);
      },
      { max: 4, upTo: CH18_SCHEMA },
    );
  }, 180_000);

  it('Ex 3: a random UUIDv4 key spreads the newest rows over most of its leaves and leaves them emptier; a monotonic UUIDv7 appends; REINDEX packs both to the same size', async () => {
    await withLabSchema(
      schema('split'),
      async (db) => {
        await setupSplits(db);
        const v4 = await insertRun(db, 'uuidv4', 200_000, 50_000);
        const mono = await insertRun(db, 'uuidv7mono', 200_000, 50_000);
        expect(mono.ascendingPct).toBeGreaterThan(99);
        expect(v4.ascendingPct).toBeLessThan(60);
        expect(mono.pk.avgLeafDensity).toBeGreaterThan(85);
        expect(v4.pk.avgLeafDensity).toBeLessThan(mono.pk.avgLeafDensity - 10);
        expect(v4.pk.sizeMb).toBeGreaterThan(mono.pk.sizeMb * 1.15);
        expect(v4.recent.leafPages).toBeGreaterThan(mono.recent.leafPages * 10);
        expect(Math.abs(v4.pkAfterReindex.sizeMb - mono.pkAfterReindex.sizeMb)).toBeLessThan(0.5); // same keys, packed: the extra was splits
      },
      { max: 2, upTo: CH18_SCHEMA },
    );
  }, 120_000);
});
