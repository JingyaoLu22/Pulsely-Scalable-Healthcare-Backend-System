/**
 * Ch 15: a deterministic SYNTHETIC billing data set (no real patient data), plus helpers
 * to stand up a fresh schema in the lab Postgres (Appendix A, 127.0.0.1:5433).
 *
 * `seedSynthetic` returns what it inserted, so a test can compute every query's answer
 * independently in JavaScript (the oracle) and compare it with the engine's.
 */
import path from 'node:path';
import type pg from 'pg';
import { createStore } from '../../src/v0/store.js';
import { createPool, type Queryable } from '../../src/db/pool.js';
import { migrate, schemaIdent } from '../../src/db/migrate.js';

export const LAB_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://pulsely:devpassword@127.0.0.1:5433/pulsely';
export const SCHEMA_DIR = path.resolve('db/schema/pulsely');
/** The schema version Ch 15 teaches: its drills pin it (later chapters evolve the schema). */
export const CH15_SCHEMA = '0002_code_systems_and_diagnoses';
/**
 * Ch 19: every later chapter pins its labs and tests the same way. Two reasons: a chapter's
 * evidence stays reproducible (Ch 18's drill measured 0008's indexes, not 0010's), and 0010
 * builds indexes CONCURRENTLY, which waits for EVERY older transaction in the database: in the
 * parallel test suite that made a Ch 16 test's fresh-schema setup outlast its 5 s timeout.
 */
export const CH16_SCHEMA = '0007_fix_break_glass_check';
export const CH17_SCHEMA = '0008_appointments_and_on_call';
export const CH18_SCHEMA = CH17_SCHEMA;

// CPT descriptors are AMA-licensed: these are Pulsely's own short paraphrases.
export const CPT: ReadonlyArray<[code: string, description: string, baseCents: number]> = [
  ['99213', 'Office visit, established patient, low complexity', 12_500],
  ['99214', 'Office visit, established patient, moderate complexity', 18_500],
  ['36415', 'Routine venipuncture', 1_500],
  ['80053', 'Comprehensive metabolic panel', 4_200],
  ['83036', 'Hemoglobin A1c', 3_100],
  ['93000', 'Electrocardiogram with interpretation', 6_000],
];
// ICD-10-CM codes and titles are public domain (US NCHS/CMS).
export const ICD10: ReadonlyArray<[code: string, description: string]> = [
  ['E11.9', 'Type 2 diabetes mellitus without complications'],
  ['I10', 'Essential (primary) hypertension'],
  ['Z79.4', 'Long term (current) use of insulin'],
  ['E78.5', 'Hyperlipidemia, unspecified'],
  ['J45.909', 'Unspecified asthma, uncomplicated'],
  ['N18.30', 'Chronic kidney disease, stage 3 unspecified'],
  ['R51.9', 'Headache, unspecified'],
  ['Z00.00', 'Encounter for general adult medical examination without abnormal findings'],
];
export const STATUSES = ['draft', 'submitted', 'paid', 'denied'] as const;

const FIRST = ['Amara', 'Bastian', 'Chiara', 'Dmitri', 'Elif', 'Farid', 'Greta', 'Hiro', 'Ines', 'Jonas', 'Keziah', 'Lior', 'Maren', 'Nikhil', 'Oona', 'Pavel', 'Quinn', 'Rosa', 'Soren', 'Tamsin'];
const LAST = ['Abara', 'Brandt', 'Castellano', 'Dvorak', 'Eriksen', 'Fontaine', 'Gallo', 'Haddad', 'Iversen', 'Jovanovic', 'Kowalczyk', 'Lindqvist', 'Moreau', 'Nakashima', 'Olsen'];

/** mulberry32: a tiny deterministic PRNG, so the same seed gives the same data everywhere. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SeedPatient {
  mrn: string;
  fullName: string;
  dateOfBirth: string;
}
export interface SeedClaim {
  mrn: string;
  cptCode: string;
  chargeAmountCents: number;
  status: (typeof STATUSES)[number];
  diagnoses: string[];
}
export interface SeedData {
  patients: SeedPatient[];
  claims: SeedClaim[];
}

export function syntheticData(o: { patients?: number; seed?: number } = {}): SeedData {
  const rand = prng(o.seed ?? 15);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] ?? xs[0]!; // boundary-ok: xs is a non-empty literal list
  const directory = createStore().listPatients(); // the app's own three synthetic patients first
  const patients: SeedPatient[] = directory.map((p) => ({ mrn: p.mrn, fullName: p.name, dateOfBirth: p.birthDate }));
  for (let i = patients.length; i < (o.patients ?? 40); i++) {
    const y = 1940 + Math.floor(rand() * 60);
    const m = 1 + Math.floor(rand() * 12);
    const d = 1 + Math.floor(rand() * 28);
    patients.push({ mrn: `MRN-${String(i + 1).padStart(6, '0')}`, fullName: `${pick(FIRST)} ${pick(LAST)}`, dateOfBirth: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` });
  }
  const claims: SeedClaim[] = [];
  for (const p of patients) {
    const n = rand() < 0.2 ? 0 : 1 + Math.floor(rand() * 6); // ~20% of patients have no claims at all
    for (let k = 0; k < n; k++) {
      const [cptCode, , base] = pick(CPT);
      const r = rand();
      const status = r < 0.15 ? 'draft' : r < 0.6 ? 'submitted' : r < 0.9 ? 'paid' : 'denied';
      const dx = [...new Set([pick(ICD10)[0], ...(rand() < 0.5 ? [pick(ICD10)[0]] : []), ...(rand() < 0.25 ? [pick(ICD10)[0]] : [])])];
      claims.push({ mrn: p.mrn, cptCode, chargeAmountCents: base + Math.floor(rand() * 20) * 100, status, diagnoses: dx });
    }
  }
  return { patients, claims };
}

/** Insert the data set with set-based, parameterized INSERTs (arrays bound as parameters, unnest()ed by the engine). */
export async function seedSynthetic(db: Queryable, data: SeedData = syntheticData()): Promise<{ patients: number; claims: number; diagnoses: number; ids: Map<string, string> }> {
  await db.query('INSERT INTO cpt_codes (code, description) SELECT * FROM unnest($1::text[], $2::text[])', [CPT.map((c) => c[0]), CPT.map((c) => c[1])]);
  await db.query('INSERT INTO icd10_codes (code, description) SELECT * FROM unnest($1::text[], $2::text[])', [ICD10.map((c) => c[0]), ICD10.map((c) => c[1])]);
  const inserted = await db.query<{ id: string; mrn: string }>(
    'INSERT INTO patients (mrn, full_name, date_of_birth) SELECT * FROM unnest($1::text[], $2::text[], $3::date[]) RETURNING id, mrn',
    [data.patients.map((p) => p.mrn), data.patients.map((p) => p.fullName), data.patients.map((p) => p.dateOfBirth)],
  );
  const ids = new Map(inserted.rows.map((r) => [r.mrn, r.id]));
  // One INSERT per claim: each claim's id must be matched to ITS diagnoses, and a multi-row
  // INSERT … RETURNING does not promise to return rows in insertion order (a result is a set).
  const lines: Array<{ claimId: string; code: string; position: number }> = [];
  for (const c of data.claims) {
    const r = await db.query<{ id: string }>('INSERT INTO claims (patient_id, cpt_code, charge_amount_cents, status) VALUES ($1, $2, $3, $4) RETURNING id', [
      ids.get(c.mrn),
      c.cptCode,
      c.chargeAmountCents,
      c.status,
    ]);
    const claimId = r.rows[0]?.id ?? '';
    c.diagnoses.forEach((code, j) => lines.push({ claimId, code, position: j + 1 }));
  }
  await db.query('INSERT INTO claim_diagnoses (claim_id, icd10_code, position) SELECT * FROM unnest($1::bigint[], $2::text[], $3::smallint[])', [
    lines.map((l) => l.claimId),
    lines.map((l) => l.code),
    lines.map((l) => l.position),
  ]);
  return { patients: data.patients.length, claims: data.claims.length, diagnoses: lines.length, ids };
}

/** A fresh schema with the Pulsely migrations applied. DROPs only the named LAB schema. */
export async function freshSchema(pool: pg.Pool, schema: string, upTo?: string): Promise<void> {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaIdent(schema)} CASCADE`);
  await migrate(pool, { schema, dir: SCHEMA_DIR, ...(upTo ? { upTo } : {}) });
}

/** Is the lab Postgres reachable? (Tests skip, visibly, when it isn't.) */
export async function labAvailable(): Promise<boolean> {
  const pool = createPool(LAB_DATABASE_URL, 1);
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

/**
 * Run a lab in a FRESH schema of the lab Postgres: migrate, run, drop (unless `keep`).
 * `db` is a pool pinned to the schema (search_path), so concurrent work sees it too.
 */
export async function withLabSchema<T>(schema: string, fn: (db: pg.Pool) => Promise<T>, o: { keep?: boolean; max?: number; upTo?: string } = {}): Promise<T> {
  const admin = createPool(LAB_DATABASE_URL, 1);
  await freshSchema(admin, schema, o.upTo);
  const db = createPool(LAB_DATABASE_URL, o.max ?? 10, { searchPath: schema });
  try {
    return await fn(db);
  } finally {
    await db.end();
    if (!o.keep) await admin.query(`DROP SCHEMA IF EXISTS ${schemaIdent(schema)} CASCADE`);
    await admin.end();
  }
}
