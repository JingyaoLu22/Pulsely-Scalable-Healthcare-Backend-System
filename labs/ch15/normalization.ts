/**
 * Ch 15 Ex 4: the normalization drill. A flat table, the anomaly each form removes,
 * shown on real queries, then the decomposition into Pulsely's schema (patients,
 * claims, icd10_codes, claim_diagnoses: migrations 0001 + 0002) and a lossless check.
 *
 *   npx tsx labs/ch15/normalization.ts        (needs the lab Postgres)
 */
import type pg from 'pg';
import { pgErrorOf } from '../../src/db/pool.js';
import { CPT, ICD10, withLabSchema, CH15_SCHEMA } from './fixtures.js';

const ids = async (db: pg.Pool, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows.map((r: Record<string, unknown>) => String(Object.values(r)[0]));

export async function runNormalization(db: pg.Pool) {
  // ── the flat table, as it arrives from a spreadsheet that grew into a database ──
  await db.query(`CREATE TABLE claims_with_patient_and_dx (
    claim_id INT PRIMARY KEY, cpt_code TEXT NOT NULL, charge_amount_cents INT NOT NULL,
    patient_name TEXT NOT NULL, patient_mrn TEXT NOT NULL, dx_csv TEXT NOT NULL)`);
  await db.query(`INSERT INTO claims_with_patient_and_dx VALUES
    (1, '99213', 12500, 'Ada Brandt',    'MRN-000101', 'E11.9,I10,Z79.4'),
    (2, '83036',  3100, 'Ada Brandt',    'MRN-000101', 'I10'),
    (3, '80053',  4200, 'Ada Brandt',    'MRN-000101', 'E78.5, I10'),
    (4, '99214', 18500, 'Bastian Gallo', 'MRN-000102', 'i10;E11.9'),
    (5, '99213', 12500, 'Chiara Moreau', 'MRN-000103', 'J45.909'),
    (6, '99213', 12500, 'Dmitri Olsen',  'MRN-000104', 'R51.9'),
    (7, '36415',  1500, 'Chiara Moreau', 'MRN-000103', 'I1O')`); // 'I1O': a letter O typed for a zero
  const truthI10 = ['1', '2', '3', '4']; // what the coders MEANT: claims 1-4 carry I10

  // ── 1NF: a repeating group in one cell ─────────────────────────────────────
  const like = await ids(db, "SELECT claim_id FROM claims_with_patient_and_dx WHERE dx_csv LIKE '%I10%' ORDER BY 1");
  const split = await ids(db, "SELECT claim_id FROM claims_with_patient_and_dx WHERE 'I10' = ANY (string_to_array(dx_csv, ',')) ORDER BY 1");
  const typoAccepted = await ids(db, "SELECT claim_id FROM claims_with_patient_and_dx WHERE dx_csv = 'I1O'");

  // ── 3NF: the patient's name depends on the MRN, not on the claim ────────────
  await db.query("UPDATE claims_with_patient_and_dx SET patient_name = 'Ada Brandt-Lindqvist' WHERE claim_id = 1"); // the correction reached ONE row
  const namesForAda = await ids(db, "SELECT DISTINCT patient_name FROM claims_with_patient_and_dx WHERE patient_mrn = 'MRN-000101' ORDER BY 1");

  // ── deletion and insertion anomalies ───────────────────────────────────────
  await db.query('CREATE TABLE flat_backup AS TABLE claims_with_patient_and_dx');
  await db.query('DELETE FROM claims_with_patient_and_dx WHERE claim_id = 6'); // Dmitri's only claim, voided
  const dmitriLeft = await ids(db, "SELECT count(*) FROM claims_with_patient_and_dx WHERE patient_mrn = 'MRN-000104'");
  let insertionAnomaly = '';
  try {
    await db.query("INSERT INTO claims_with_patient_and_dx (patient_name, patient_mrn, dx_csv, cpt_code, charge_amount_cents) VALUES ('Elif Haddad', 'MRN-000105', '', '99213', 0)");
  } catch (e) {
    insertionAnomaly = `${pgErrorOf(e)?.code}: ${e instanceof Error ? e.message : ''}`;
  }
  await db.query('DROP TABLE claims_with_patient_and_dx; ALTER TABLE flat_backup RENAME TO claims_with_patient_and_dx'); // decompose the pre-delete data

  // ── the decomposition (into migrations 0001 + 0002) ─────────────────────────
  await db.query('INSERT INTO cpt_codes (code, description) SELECT * FROM unnest($1::text[], $2::text[])', [CPT.map((c) => c[0]), CPT.map((c) => c[1])]);
  await db.query('INSERT INTO icd10_codes (code, description) SELECT * FROM unnest($1::text[], $2::text[])', [ICD10.map((c) => c[0]), ICD10.map((c) => c[1])]);
  // data-quality gate BEFORE the move: one MRN, two names → which is right? (policy here: the latest correction wins)
  const conflicts = await ids(db, 'SELECT patient_mrn FROM claims_with_patient_and_dx GROUP BY patient_mrn HAVING count(DISTINCT patient_name) > 1 ORDER BY 1');
  await db.query(`INSERT INTO patients (mrn, full_name, date_of_birth)
    SELECT DISTINCT ON (patient_mrn) patient_mrn, patient_name, DATE '1970-01-01' FROM claims_with_patient_and_dx
    ORDER BY patient_mrn, (patient_name = 'Ada Brandt-Lindqvist') DESC, claim_id DESC`); // DOB unknown in the flat data: a synthetic placeholder
  // keep the original claim ids (OVERRIDING SYSTEM VALUE), then move the identity past them
  await db.query(`INSERT INTO claims (id, patient_id, cpt_code, charge_amount_cents, status) OVERRIDING SYSTEM VALUE
    SELECT f.claim_id, p.id, f.cpt_code, f.charge_amount_cents, 'submitted' FROM claims_with_patient_and_dx f JOIN patients p ON p.mrn = f.patient_mrn`);
  await db.query("SELECT setval(pg_get_serial_sequence('claims', 'id'), (SELECT max(id) FROM claims))");
  // one cell → many rows: split on , or ;, trim, uppercase; keep the reported order as `position`
  // a plain VIEW, not TEMP: a temp object lives in ONE session, and a pool hands the next query to any connection
  await db.query(`CREATE VIEW dx_tokens AS
    SELECT f.claim_id, upper(trim(t.code)) AS code, t.ord::smallint AS position
      FROM claims_with_patient_and_dx f, regexp_split_to_table(f.dx_csv, '[,;]') WITH ORDINALITY AS t(code, ord)`);
  const quarantined = await ids(db, "SELECT claim_id || ':' || code FROM dx_tokens t WHERE NOT EXISTS (SELECT 1 FROM icd10_codes c WHERE c.code = t.code) ORDER BY 1");
  await db.query('INSERT INTO claim_diagnoses (claim_id, icd10_code, position) SELECT claim_id, code, position FROM dx_tokens t WHERE EXISTS (SELECT 1 FROM icd10_codes c WHERE c.code = t.code)');
  // lossless, checked BEFORE anything below mutates the result: re-join the decomposition and
  // compare with the cleaned tokens of the original (the quarantined typo excepted)
  const lossless = await ids(
    db,
    `SELECT count(*) FROM (
       SELECT claim_id, string_agg(code, ',' ORDER BY position) AS codes FROM dx_tokens WHERE code <> 'I1O' GROUP BY claim_id
       EXCEPT
       SELECT d.claim_id, string_agg(d.icd10_code, ',' ORDER BY d.position) FROM claim_diagnoses d GROUP BY d.claim_id
     ) diff`,
  );
  let fkRefusesTypo = '';
  try {
    await db.query("INSERT INTO claim_diagnoses (claim_id, icd10_code, position) VALUES (7, 'I1O', 1)");
  } catch (e) {
    fkRefusesTypo = `${pgErrorOf(e)?.code} ${pgErrorOf(e)?.constraint ?? ''}`;
  }

  // ── after: the same questions, now exact ───────────────────────────────────
  const joinI10 = await ids(db, "SELECT claim_id FROM claim_diagnoses WHERE icd10_code = 'I10' ORDER BY 1");
  await db.query("UPDATE patients SET full_name = 'Ada Brandt-Lindqvist' WHERE mrn = 'MRN-000101'"); // one row, one place
  const namesAfter = await ids(db, "SELECT DISTINCT p.full_name FROM claims c JOIN patients p ON p.id = c.patient_id WHERE p.mrn = 'MRN-000101'");
  await db.query('DELETE FROM claims WHERE id = 6'); // claim_diagnoses rows go with it (CASCADE); the patient stays
  const dmitriAfter = await ids(db, "SELECT count(*) FROM patients WHERE mrn = 'MRN-000104'");
  await db.query("INSERT INTO patients (mrn, full_name, date_of_birth) VALUES ('MRN-000105', 'Elif Haddad', '1990-05-01')"); // a patient with no claims yet: fine
  return { truthI10, like, split, typoAccepted, namesForAda, dmitriLeft, insertionAnomaly, conflicts, quarantined, fkRefusesTypo, joinI10, namesAfter, dmitriAfter, lossless };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await withLabSchema('ch15_normalize', runNormalization, { upTo: CH15_SCHEMA });
  console.log(`Ch 15 Ex 4: claims_with_patient_and_dx(claim_id, cpt_code, charge, patient_name, patient_mrn, dx_csv)\n`);
  console.log(`1NF, a repeating group in one cell ("which claims carry I10?" truth: ${r.truthI10.join(',')})`);
  console.log(`   dx_csv LIKE '%I10%'                  → ${r.like.join(',')}   (misses 'i10;E11.9': case)`);
  console.log(`   'I10' = ANY(string_to_array(dx_csv)) → ${r.split.join(',')}     (misses 'E78.5, I10': a space; and the ';')`);
  console.log(`   the typo 'I1O' (letter O) sits in claim ${r.typoAccepted.join(',')}: no constraint can reach inside a cell`);
  console.log(`3NF, a transitive dependency (name depends on MRN, not on the claim)`);
  console.log(`   correct Ada's name on claim 1 only → MRN-000101 now has names: ${r.namesForAda.join(' | ')}   (UPDATE anomaly)`);
  console.log(`deletion / insertion anomalies`);
  console.log(`   void Dmitri's only claim → rows left for MRN-000104: ${r.dmitriLeft.join('')}   (the PATIENT is gone too)`);
  console.log(`   register Elif before any claim → ${r.insertionAnomaly}`);
  console.log(`\ndecomposition → patients · claims · icd10_codes · claim_diagnoses (+ cpt_codes)`);
  console.log(`   quality gate: MRNs with conflicting names: ${r.conflicts.join(',')} (resolved: latest correction wins)`);
  console.log(`   diagnosis tokens quarantined (not in icd10_codes): ${r.quarantined.join(',')}`);
  console.log(`   and the FK refuses it outright: ${r.fkRefusesTypo}`);
  console.log(`after`);
  console.log(`   claims carrying I10 (a join on a code, not a substring)  → ${r.joinI10.join(',')}   ${JSON.stringify(r.joinI10) === JSON.stringify(r.truthI10) ? '= truth' : '≠ truth'}`);
  console.log(`   rename Ada once → names seen across her claims: ${r.namesAfter.join(' | ')}`);
  console.log(`   void Dmitri's claim → patients with MRN-000104: ${r.dmitriAfter.join('')} (kept)`);
  console.log(`   register Elif with no claims → ok`);
  console.log(`   lossless: re-joined diagnosis lists that differ from the cleaned original: ${r.lossless.join('')}`);
}
