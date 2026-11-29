/**
 * Ch 15 §4 "where TypeScript stops protecting you", measured: what pg hands back,
 * what a `rows as T[]` would have claimed, and what src/db (honest parsers + zod rows) does.
 *
 *   npx tsx labs/ch15/types-at-the-boundary.ts        (needs the lab Postgres)
 */
import pg from 'pg';
import { createPool } from '../../src/db/pool.js';
import { Count, PatientRow } from '../../src/db/rows.js';
import { LAB_DATABASE_URL } from './fixtures.js';

const SQL = `SELECT count(*) AS n, 9007199254740993::bigint AS big, DATE '1815-12-10' AS dob,
                    '42'::bigint AS id, 'MRN-004471' AS mrn, 'Ada Lovelace (synthetic)' AS full_name, now() AS created_at
               FROM (VALUES (1), (2)) t(x)`;

export async function compare() {
  const naive = new pg.Pool({ connectionString: LAB_DATABASE_URL, max: 1 });
  const honest = createPool(LAB_DATABASE_URL, 1);
  try {
    const a = (await naive.query(SQL)).rows[0];
    const b = (await honest.query(SQL)).rows[0];
    // what a `as { n: number; big: number; dob: Date }` cast would have let through:
    const claimedCount: number = a.n; // compiles: pg's rows are `any`
    return {
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      defaultCount: { type: typeof a.n, value: a.n, plusOne: claimedCount + 1 },
      defaultBig: { type: typeof a.big, value: a.big, asNumber: Number(a.big) },
      defaultDob: { type: a.dob instanceof Date ? 'Date' : typeof a.dob, iso: a.dob instanceof Date ? a.dob.toISOString() : String(a.dob), dateOnly: a.dob instanceof Date ? a.dob.toISOString().slice(0, 10) : '' },
      honestDob: b.dob,
      parsedCount: Count.parse(b.n),
      parsedRow: PatientRow.parse({ id: b.id, mrn: b.mrn, full_name: b.full_name, date_of_birth: b.dob, created_at: b.created_at }),
      rejected: PatientRow.safeParse({ id: 42, mrn: b.mrn, full_name: b.full_name, date_of_birth: a.dob, created_at: b.created_at }).success,
    };
  } finally {
    await naive.end();
    await honest.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await compare();
  console.log(`Ch 15 §4: types at the database boundary · node ${process.version} · pg default parsers vs src/db/pool.ts · TZ=${r.tz}\n`);
  console.log(`COUNT(*)            pg default: ${r.defaultCount.type} ${JSON.stringify(r.defaultCount.value)}; typed as number, n + 1 = ${JSON.stringify(r.defaultCount.plusOne)}`);
  console.log(`BIGINT 2^53+1       pg default: ${r.defaultBig.type} ${r.defaultBig.value}; Number() of it = ${r.defaultBig.asNumber} (precision lost)`);
  console.log(`DATE '1815-12-10'   pg default: ${r.defaultDob.type}, toISOString() = ${r.defaultDob.iso} → as a date: ${r.defaultDob.dateOnly} (a DOB off by one)`);
  console.log(`DATE '1815-12-10'   src/db pool: ${JSON.stringify(r.honestDob)} (a calendar date has no time zone)`);
  console.log(`COUNT(*) through the Count row schema: ${r.parsedCount} (${typeof r.parsedCount}, converted on purpose)`);
  console.log(`PatientRow.parse    → ${JSON.stringify({ ...r.parsedRow, created_at: '<timestamptz → Date>' })}`);
  console.log(`PatientRow refuses a numeric id + a Date-typed DOB (the default parsers' shape): ${!r.rejected}`);
}
