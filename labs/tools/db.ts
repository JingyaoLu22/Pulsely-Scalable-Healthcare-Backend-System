/**
 * Pulsely's schema, applied (Ch 15): `npm run db:migrate` / `npm run db:seed`.
 *
 *   DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely npm run db:migrate
 *   DATABASE_URL=… npm run db:seed          # synthetic billing data, only into an EMPTY schema
 *
 * Target schema: PULSELY_DB_SCHEMA (default `pulsely`). Lab credentials only (Appendix A).
 */
import { migrate } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { SCHEMA_DIR, seedSynthetic } from '../ch15/fixtures.js';

const url = process.env.DATABASE_URL;
const schema = process.env.PULSELY_DB_SCHEMA ?? 'pulsely';
const command = process.argv[2];
if (!url || (command !== 'migrate' && command !== 'seed')) {
  console.error('usage: DATABASE_URL=postgres://… tsx labs/tools/db.ts migrate|seed');
  process.exit(64);
}
const pool = createPool(url, 2, { searchPath: schema });
try {
  if (command === 'migrate') {
    const r = await migrate(pool, { schema, dir: SCHEMA_DIR });
    console.log(`schema ${schema}: applied [${r.applied.join(', ')}] · already applied [${r.skipped.join(', ')}]`);
  } else {
    const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM patients');
    if (rows[0]?.n !== '0') {
      console.log(`schema ${schema} already has ${rows[0]?.n} patients: not seeding again`);
    } else {
      const s = await seedSynthetic(pool);
      console.log(`schema ${schema}: seeded ${s.patients} patients, ${s.claims} claims, ${s.diagnoses} diagnosis lines (synthetic)`);
    }
  }
} finally {
  await pool.end();
}
