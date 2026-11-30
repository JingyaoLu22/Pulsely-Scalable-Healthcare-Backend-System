/**
 * Ch 16 Ex 5 (time modeling) + §1's "2 a.m. orphan", on Pulsely's schema (0001-0006).
 *
 *   npx tsx labs/ch16/time-modeling.ts        (needs the lab Postgres)
 *
 *   fee schedule        VALID-time history: "what did 99213 cost on the service date?"
 *   claim snapshots     retire (even delete) the service: the submitted claim doesn't move
 *   the 2 a.m. orphan   the naive design (live FK + CASCADE, no snapshot), same delete
 *   patient merge       a lifecycle state + a pointer, never a delete
 *   note history        edit → sign → amendment → co-sign, append-only (transaction time)
 *   chart access audit  every READ recorded; break-glass needs a reason; monthly partitions
 */
import type pg from 'pg';
import { pgErrorOf } from '../../src/db/pool.js';
import { withLabSchema, CH16_SCHEMA } from '../ch15/fixtures.js';

const one = async (db: pg.Pool, sql: string, params: unknown[] = []) => String(Object.values((await db.query(sql, params)).rows[0] ?? {})[0] ?? '');
const tryWrite = async (db: pg.Pool, sql: string, params: unknown[] = []) => {
  try {
    await db.query(sql, params);
    return 'ACCEPTED';
  } catch (e) {
    return `${pgErrorOf(e)?.code} ${pgErrorOf(e)?.constraint ?? ''}`.trim();
  }
};

export async function runTimeModeling(db: pg.Pool) {
  const out: Array<[string, string]> = [];
  const note = (k: string, v: string) => void out.push([k, v]);
  await db.query("INSERT INTO cpt_codes VALUES ('99213', 'Office visit, established patient, low complexity'), ('83036', 'Hemoglobin A1c')");
  await db.query("INSERT INTO providers (handle, npi, full_name) VALUES ('c-reyes', '1000000001', 'Dr. Synthetic Reyes'), ('c-okafor', '1000000002', 'Dr. Synthetic Okafor')");
  const pid = await one(db, "INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000301', 'Amara Abara', '1961-04-02') RETURNING id");
  const reyes = await one(db, "SELECT id FROM providers WHERE handle = 'c-reyes'");

  // ── fee schedule: valid time ──
  const svc = await one(db, "INSERT INTO billable_services (cpt_code, description) VALUES ('99213', 'Established visit (Pulsely fee schedule)') RETURNING id");
  await db.query(
    `INSERT INTO service_charge_history (service_id, charge_cents, valid_from, valid_to) VALUES
       ($1, 12500, '2026-01-01', '2026-03-03'), ($1, 13500, '2026-03-03', NULL)`,
    [svc],
  );
  const chargeOn = (d: string) => one(db, "SELECT charge_cents FROM service_charge_history WHERE service_id = $1 AND tstzrange(valid_from, valid_to, '[)') @> $2::timestamptz", [svc, d]);
  note('charge for 99213 on 2026-02-15 (service date)', await chargeOn('2026-02-15'));
  note('charge for 99213 on 2026-06-01', await chargeOn('2026-06-01'));
  note('an overlapping price period', await tryWrite(db, "INSERT INTO service_charge_history (service_id, charge_cents, valid_from) VALUES ($1, 9900, '2026-02-01')", [svc]));
  // a back-dated correction: valid time in the past, transaction time = now (two clocks)
  await db.query("UPDATE service_charge_history SET valid_to = '2026-02-20' WHERE service_id = $1 AND valid_from = '2026-01-01'", [svc]);
  await db.query("INSERT INTO service_charge_history (service_id, charge_cents, valid_from, valid_to) VALUES ($1, 12900, '2026-02-20', '2026-03-03')", [svc]);
  note('after a back-dated correction, the charge on 2026-02-25', await chargeOn('2026-02-25'));
  note('  valid_from vs recorded_at of that correction', await one(db, "SELECT valid_from::date || ' (valid) vs ' || recorded_at::date || ' (recorded)' FROM service_charge_history WHERE service_id = $1 AND charge_cents = 12900", [svc]));

  // ── a claim captures a SNAPSHOT on the service date ──
  const enc = await one(
    db,
    `INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for, status, signed_at, signed_by)
     VALUES ($1, $2, 'Diabetes follow-up', 20, '2026-02-25T09:00Z', 'signed', '2026-02-25T10:00Z', $2) RETURNING id`,
    [pid, reyes],
  );
  const claim = await one(db, "INSERT INTO claims (patient_id, encounter_id, status, submitted_at) VALUES ($1, $2, 'submitted', '2026-02-26') RETURNING id", [pid, enc]);
  await db.query(
    `INSERT INTO claim_line_items (claim_id, line_no, service_id, cpt_code_snapshot, description_snapshot, charge_amount_cents_snapshot, units)
     SELECT $1, 1, s.id, s.cpt_code, s.description, h.charge_cents, 1
       FROM billable_services s JOIN service_charge_history h ON h.service_id = s.id
      WHERE s.id = $2 AND tstzrange(h.valid_from, h.valid_to, '[)') @> '2026-02-25T09:00Z'::timestamptz`,
    [claim, svc],
  );
  const claimTotal = () => one(db, 'SELECT coalesce(sum(charge_amount_cents_snapshot * units), 0) || \' cents, line 1: \' || coalesce(max(cpt_code_snapshot), \'-\') || \' (service link: \' || coalesce(max(service_id)::text, \'NULL\') || \')\' FROM claim_line_items WHERE claim_id = $1', [claim]);
  note('claim total at submission', await claimTotal());
  await db.query("UPDATE billable_services SET retired_at = now() WHERE id = $1", [svc]); // the biller retires the service…
  await db.query('DELETE FROM service_charge_history WHERE service_id = $1', [svc]); // …purges its price history…
  await db.query('DELETE FROM billable_services WHERE id = $1', [svc]); // …and even deletes it (ON DELETE SET NULL on the provenance link)
  note('the same claim after the service is retired AND deleted', await claimTotal());

  // ── the 2 a.m. orphan: the naive design, same deletion ──
  await db.query(`CREATE TABLE naive_services (id BIGINT PRIMARY KEY, cpt_code TEXT NOT NULL, charge_cents INT NOT NULL);
    CREATE TABLE naive_claim_lines (claim_id BIGINT NOT NULL, line_no INT NOT NULL, service_id BIGINT NOT NULL REFERENCES naive_services(id) ON DELETE CASCADE, PRIMARY KEY (claim_id, line_no));
    INSERT INTO naive_services VALUES (1, '99213', 12900); INSERT INTO naive_claim_lines VALUES (1, 1, 1);`);
  const naiveTotal = () => one(db, 'SELECT count(*) || \' line(s), \' || coalesce(sum(s.charge_cents), 0) || \' cents\' FROM naive_claim_lines l JOIN naive_services s ON s.id = l.service_id WHERE l.claim_id = 1');
  note('naive: claim before the service is deleted', await naiveTotal());
  await db.query('DELETE FROM naive_services WHERE id = 1');
  note('naive: the same claim after "keeping things tidy" (CASCADE)', await naiveTotal());

  // ── patient merge: a state, never a delete ──
  const dup = await one(db, "INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000302', 'Amara Abara', '1961-04-02') RETURNING id");
  note("merge without a pointer (status 'merged', merged_into_id NULL)", await tryWrite(db, "UPDATE patients SET status = 'merged' WHERE id = $1", [dup]));
  note('merge a chart into itself', await tryWrite(db, "UPDATE patients SET status = 'merged', merged_into_id = id WHERE id = $1", [dup]));
  await db.query("UPDATE patients SET status = 'merged', merged_into_id = $2, updated_at = now() WHERE id = $1", [dup, pid]);
  // the survivor of a merge can't be deleted out from under the merged chart (a survivor with no claims,
  // so the merge FK is the one that answers: the first version of this lab used one WITH claims and got the claims FK)
  const survivor = await one(db, "INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000303', 'Bastian Brandt', '1979-08-19') RETURNING id");
  const dup2 = await one(db, "INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000304', 'Bastian Brandt', '1979-08-19') RETURNING id");
  await db.query("UPDATE patients SET status = 'merged', merged_into_id = $2 WHERE id = $1", [dup2, survivor]);
  note('deleting the surviving chart a duplicate points at', await tryWrite(db, 'DELETE FROM patients WHERE id = $1', [survivor]));
  note('live charts for "Amara Abara" (merged excluded)', await one(db, "SELECT count(*) FROM patients WHERE full_name = 'Amara Abara' AND status <> 'merged' AND deleted_at IS NULL"));

  // ── note history: edit → sign → amendment → co-sign (append-only, transaction time) ──
  const enc2 = await one(db, "INSERT INTO encounters (patient_id, provider_id, reason, duration_minutes, scheduled_for) VALUES ($1, $2, 'Asthma review', 20, '2026-12-02T10:00Z') RETURNING id", [pid, reyes]);
  const okafor = await one(db, "SELECT id FROM providers WHERE handle = 'c-okafor'");
  const steps: Array<[string, string, string]> = [
    ['edit', 'Wheeze on exam.', reyes],
    ['sign', 'Wheeze on exam.', reyes],
    ['amendment', 'Wheeze on exam. ADDENDUM: peak flow 70% predicted.', reyes],
    ['cosign', 'Wheeze on exam. ADDENDUM: peak flow 70% predicted.', okafor],
  ];
  let version = 1;
  let previous = '';
  for (const [change, text, by] of steps) {
    version += change === 'cosign' ? 0 : 1;
    await db.query('INSERT INTO encounter_note_audit (encounter_id, note_version, change_type, changed_by, old_note, new_note) VALUES ($1, $2, $3, $4, $5, $6)', [enc2, version, change, by, previous, text]);
    previous = text;
  }
  note('note history of the encounter', await one(db, "SELECT string_agg(change_type || ' v' || note_version, ' → ' ORDER BY id) FROM encounter_note_audit WHERE encounter_id = $1", [enc2]));

  // ── HIPAA: every read is an event ──
  await db.query("INSERT INTO chart_access_audit (patient_id, accessed_by, accessed_at, access_type) VALUES ($1, $2, '2026-12-01T09:01Z', 'view'), ($1, $3, '2026-12-01T11:30Z', 'view'), ($1, $2, '2026-11-15T08:00Z', 'export')", [pid, reyes, okafor]);
  note('break-glass access with no justification', await tryWrite(db, "INSERT INTO chart_access_audit (patient_id, accessed_by, access_type) VALUES ($1, $2, 'break_glass')", [pid, okafor]));
  await db.query("INSERT INTO chart_access_audit (patient_id, accessed_by, accessed_at, access_type, justification) VALUES ($1, $2, '2026-12-01T23:50Z', 'break_glass', 'ED attending: unconscious patient, allergy check')", [pid, okafor]);
  note('"who viewed this chart in December?"', await one(db, "SELECT string_agg(p.handle || ' ' || a.access_type || ' ' || to_char(a.accessed_at AT TIME ZONE 'UTC', 'MM-DD HH24:MI'), ', ' ORDER BY a.accessed_at) FROM chart_access_audit a JOIN providers p ON p.id = a.accessed_by WHERE a.patient_id = $1 AND a.accessed_at >= '2026-12-01' AND a.accessed_at < '2027-01-01'", [pid]));
  note('which partition each audit row landed in', await one(db, "SELECT string_agg(DISTINCT tableoid::regclass::text, ', ') FROM chart_access_audit"));
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await withLabSchema('ch16_time', runTimeModeling, { upTo: CH16_SCHEMA });
  console.log('Ch 16 Ex 5: time and lifecycle, on Pulsely’s schema (migrations 0001-0006)\n');
  for (const [k, v] of out) console.log(`  ${k.padEnd(64)} ${v}`);
}
