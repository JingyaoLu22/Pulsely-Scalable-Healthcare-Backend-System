/**
 * Ch 16 against the lab Postgres: the physical model's invariants, the expand phase's
 * promise (old writers and readers keep working, existing rows are backfilled), the
 * god-table refactor, time modeling, and the denormalizations' owners. Timings are in
 * the evidence files, not asserted here.
 */
import { describe, expect, it } from 'vitest';
import { migrate, schemaIdent } from '../../src/db/migrate.js';
import { createPool, pgErrorOf } from '../../src/db/pool.js';
import { CH15_SCHEMA, CH16_SCHEMA, labAvailable, LAB_DATABASE_URL, SCHEMA_DIR, seedSynthetic, syntheticData, withLabSchema } from '../../labs/ch15/fixtures.js';
import { runGodTable } from '../../labs/ch16/god-table.js';
import { runTimeModeling } from '../../labs/ch16/time-modeling.js';
import { runDenormalization } from '../../labs/ch16/denormalization.js';

const available = await labAvailable();
const schema = (name: string) => `t16_${name}_${process.pid}`;
const refusal = async (p: Promise<unknown>) =>
  p.then(
    () => 'ACCEPTED',
    (e: unknown) => `${pgErrorOf(e)?.code} ${pgErrorOf(e)?.constraint ?? ''}`.trim(),
  );

describe.skipIf(!available)('Ch 16 on the lab Postgres', () => {
  it('EXPAND against live data: a Ch 15-era schema WITH rows migrates to the full model; every claim gets its line 1; legacy writes stay in sync', async () => {
    const pool = createPool(LAB_DATABASE_URL, 2);
    const s = schema('expand');
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaIdent(s)} CASCADE`);
      await migrate(pool, { schema: s, dir: SCHEMA_DIR, upTo: CH15_SCHEMA });
      const db = createPool(LAB_DATABASE_URL, 2, { searchPath: s });
      try {
        const data = syntheticData();
        await seedSynthetic(db, data); // rows written by the OLD shape
        const later = await migrate(pool, { schema: s, dir: SCHEMA_DIR }); // 0003… on top of live rows
        expect(later.applied[0]).toBe('0003_identity_and_lifecycle');
        const n = await db.query<{ claims: string; lines: string; mismatched: string }>(
          `SELECT (SELECT count(*) FROM claims) AS claims, (SELECT count(*) FROM claim_line_items) AS lines,
                  (SELECT count(*) FROM claims c JOIN claim_line_items l ON l.claim_id = c.id AND l.line_no = 1
                    WHERE l.cpt_code_snapshot <> c.cpt_code OR l.charge_amount_cents_snapshot <> c.charge_amount_cents) AS mismatched`,
        );
        expect(n.rows[0]).toEqual({ claims: String(data.claims.length), lines: String(data.claims.length), mismatched: '0' });
        // a legacy (single-line) writer after the migration: the sync trigger keeps line 1 in step
        const id = (await db.query<{ id: string }>("INSERT INTO claims (patient_id, cpt_code, charge_amount_cents) VALUES ((SELECT min(id) FROM patients), '99213', 15000) RETURNING id")).rows[0]?.id;
        await db.query('UPDATE claims SET charge_amount_cents = 15500 WHERE id = $1', [id]);
        expect((await db.query('SELECT charge_amount_cents_snapshot AS c FROM claim_line_items WHERE claim_id = $1 AND line_no = 1', [id])).rows[0]?.c).toBe('15500');
        // public ids are random, not a sequence (§8 IDOR)
        const ids = (await db.query<{ public_id: string }>('SELECT public_id FROM patients ORDER BY id LIMIT 3')).rows.map((r) => r.public_id);
        expect(new Set(ids.map((x) => x.slice(0, 8))).size).toBe(3);
      } finally {
        await db.end();
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaIdent(s)} CASCADE`);
      await pool.end();
    }
  });

  it('the model refuses impossible states: unsigned "signed" encounters, contradictory bookings, a second primary diagnosis, out-of-range audit rows still land (default partition)', async () => {
    await withLabSchema(schema('states'), async (db) => {
      await db.query("INSERT INTO providers (handle, npi, full_name) VALUES ('c-reyes', '1000000001', 'Dr. Synthetic Reyes')");
      await db.query("INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000401', 'Synthetic Person', '1980-01-01')");
      await db.query("INSERT INTO icd10_codes VALUES ('I10', 'Essential (primary) hypertension'), ('E11.9', 'Type 2 diabetes mellitus without complications')");
      const enc = `INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for, status) VALUES (1, 1, 'Visit', 15, now(), $1) RETURNING id`;
      expect(await refusal(db.query(enc, ['signed']))).toBe('23514 encounters_signature_consistency_check');
      const e = (await db.query<{ id: string }>(enc, ['scheduled'])).rows[0]?.id;
      await db.query('INSERT INTO encounter_diagnoses (encounter_id, icd10_code, is_primary) VALUES ($1, $2, true)', [e, 'I10']);
      expect(await refusal(db.query('INSERT INTO encounter_diagnoses (encounter_id, icd10_code, is_primary) VALUES ($1, $2, true)', [e, 'E11.9']))).toBe('23505 encounter_diagnoses_one_primary_idx');
      expect(await refusal(db.query("INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes, status) VALUES ('c-reyes', now(), 30, 'booked')"))).toBe('23514 appointment_slots_booking_consistency_check');
      const slot = await db.query<{ provider_ref: string }>("INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes) VALUES ('c-reyes', now(), 30) RETURNING provider_ref");
      expect(slot.rows[0]?.provider_ref).toBe('1'); // the expand-phase sync filled the new FK from the legacy handle
      await db.query("INSERT INTO chart_access_audit (patient_id, accessed_by, accessed_at, access_type) VALUES (1, 1, '2031-06-01', 'view')");
      expect((await db.query("SELECT tableoid::regclass::text AS p FROM chart_access_audit WHERE accessed_at = '2031-06-01'")).rows[0]?.p).toBe('chart_access_audit_default');
    }, { upTo: CH16_SCHEMA });
  });

  it('Ex 4: the god table accepts the anomalies; the refactor’s reads agree; contract refuses them; every rollback restores the previous step', async () => {
    const log = new Map(await withLabSchema(schema('god'), runGodTable, { upTo: CH16_SCHEMA }));
    expect(log.get('columns in clinical_items')).toBe('50');
    expect(log.get('anomaly: a claim with NO charge')).toBe('ACCEPTED');
    expect(log.get('anomaly: a second 09:00 slot for c-reyes (no per-type UNIQUE possible)')).toBe('ACCEPTED');
    expect(log.get('1 rollback → tables')).toBe('clinical_items');
    expect(log.get('2 rollback → rows in new tables')).toBe('0');
    expect(log.get('3 reads agree (old shape vs new shape)')).toBe('true');
    expect(log.get('4 after: a claim with NO charge')).toBe('23502');
    expect(log.get('4 after: a paid claim with no paid amount')).toBe('23514 gt_claims_paid_check');
    expect(log.get('4 rollback → tables')).toContain('clinical_items,');
    expect(log.get('4 re-applied → tables')).toContain('clinical_items_retired');
  });

  it('Ex 5: valid-time charges, snapshots that survive the catalog, the 2 a.m. cascade, merges, note history, the read audit', async () => {
    const r = new Map(await withLabSchema(schema('time'), runTimeModeling, { upTo: CH16_SCHEMA }));
    expect(r.get('charge for 99213 on 2026-02-15 (service date)')).toBe('12500');
    expect(r.get('an overlapping price period')).toBe('23P01 service_charge_history_no_overlap');
    expect(r.get('after a back-dated correction, the charge on 2026-02-25')).toBe('12900');
    expect(r.get('the same claim after the service is retired AND deleted')).toBe('12900 cents, line 1: 99213 (service link: NULL)');
    expect(r.get('naive: the same claim after "keeping things tidy" (CASCADE)')).toBe('0 line(s), 0 cents');
    expect(r.get('deleting the surviving chart a duplicate points at')).toBe('23503 patients_merged_into_fkey');
    expect(r.get('break-glass access with no justification')).toBe('23514 chart_access_audit_break_glass_check'); // fixed by 0007
    expect(r.get('note history of the encounter')).toBe('edit v2 → sign v3 → amendment v4 → cosign v4');
  });

  it('denormalizations: the trigger-owned counter never drifts; the worklist projection is stale until its owner refreshes it', async () => {
    const r = new Map(await withLabSchema(schema('denorm'), (db) => runDenormalization(db, { writers: 4, each: 40 }), { max: 8, upTo: CH16_SCHEMA }));
    expect(r.get('observation_count drift after inserts, deletes and moves (encounters wrong)')).toBe('0');
    expect(r.get('worklist rows: before / after 25 new encounters (no refresh) / after refresh')).toBe('2000 / 2000 / 2025');
  });
});
