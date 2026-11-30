/**
 * The encounter store on Postgres (Ch 19). The API's handles are mapped at the boundary:
 * encounter id ↔ `encounters.public_id`, patient `p-1001` ↔ `patients.api_id`, clinician
 * `c-reyes` ↔ `providers.handle`; the BIGINT ids never leave the database (ADR-016/018).
 *
 * - Every page is a keyset query in the sort's total order, ending in public_id, so a
 *   (patient_id, <sort column>, public_id) index can serve it as a seek + ordered scan
 *   (the index choices are made from EXPLAIN: ADR-019a).
 * - Timestamps are written with the app clock's millisecond values (never `now()`), so
 *   the cursor's key (epoch ms + id) compares exactly as it does in memory.
 * - `replace` is a single conditional UPDATE on note_version: the check is inside the
 *   write (ADR-017's rule), so two instances can't both apply a PUT against "v3".
 */
import type pg from 'pg';
import { z } from 'zod';
import { insertEncounter } from '../../db/reference-data.js';
import type { KeyTuple } from '../../v1/cursor.js';
import type { Encounter } from '../../v1/domain/encounters.js';
import { EncounterIdSchema, PatientIdSchema, ProviderIdSchema, type EncounterId } from '../../v1/domain/ids.js';
import { OrderIdSchema } from '../../v1/domain/orders.js';
import type { EncounterOrder, EncounterPageQuery, EncounterStore } from './encounter-store.js';

const Row = z.object({
  id: z.string(),
  patient_id: z.string(),
  provider_id: z.string(),
  created_by: z.string(),
  reason: z.string(),
  duration_minutes: z.number().int(),
  scheduled_for: z.date(),
  note: z.string(),
  status: z.enum(['scheduled', 'arrived', 'in-progress', 'signed', 'billed']),
  created_at: z.date(),
  updated_at: z.date(),
  note_version: z.number().int(),
  lab_order_id: z.string().nullable(),
  signed_at: z.date().nullable(),
});
const toEncounter = (raw: unknown): Encounter => {
  const r = Row.parse(raw);
  return {
    id: EncounterIdSchema.parse(r.id),
    patientId: PatientIdSchema.parse(r.patient_id),
    providerId: ProviderIdSchema.parse(r.provider_id),
    createdBy: ProviderIdSchema.parse(r.created_by),
    reason: r.reason,
    durationMinutes: r.duration_minutes,
    scheduledFor: r.scheduled_for,
    note: r.note,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    version: r.note_version,
    labOrderId: r.lab_order_id === null ? null : OrderIdSchema.parse(r.lab_order_id),
    signedAt: r.signed_at,
  };
};

/** Explicit columns, never `SELECT *` (§4: it defeats index-only scans and ships PHI nobody asked for). */
const SELECT = `SELECT e.public_id::text AS id, p.api_id AS patient_id, v.handle AS provider_id, coalesce(cb.handle, v.handle) AS created_by,
       e.reason, e.duration_minutes, e.scheduled_for, e.note, e.status, e.created_at, e.updated_at, e.note_version, e.lab_order_id, e.signed_at
  FROM encounters e
  JOIN patients p ON p.id = e.patient_id
  JOIN providers v ON v.id = e.provider_id
  LEFT JOIN providers cb ON cb.id = e.created_by`;
const OPEN = "e.status IN ('scheduled', 'arrived', 'in-progress')";
/** The note as a search document; ANY index over notes must be built on exactly this expression. */
export const NOTE_TSV = "to_tsvector('english', e.note)";

/** Each allow-listed sort as SQL: the column, the direction, and the keyset comparison that means "after". */
const ORDER_SQL: Record<EncounterOrder, { col: 'created_at' | 'scheduled_for'; dir: 'ASC' | 'DESC'; after: '>' | '<' }> = {
  oldest: { col: 'created_at', dir: 'ASC', after: '>' },
  new: { col: 'created_at', dir: 'DESC', after: '<' },
  scheduled: { col: 'scheduled_for', dir: 'ASC', after: '>' },
};
/** The encounter columns a page needs (no `SELECT *`). */
const ENC_COLS = 'e.public_id, e.provider_id, e.created_by, e.reason, e.duration_minutes, e.scheduled_for, e.note, e.status, e.created_at, e.updated_at, e.note_version, e.lab_order_id, e.signed_at';

/**
 * How a page is fetched (ADR-019a, measured in labs/ch19/index-from-explain.ts):
 * - 'topN' (the default): each listed patient's first n rows THROUGH the (patient_id, <sort>, public_id)
 *   index, merged and LIMITed, and only then joined to providers. An index can't give one order
 *   across an IN-list of patients in Postgres 16, so without this the database sorts them all;
 * - 'joinAll': the first version: join every candidate row, then sort, then LIMIT. Measured at
 *   5,022 page touches per 21-row timeline call before the index. Kept only to measure against.
 */
export type PageShape = 'topN' | 'joinAll';
/** A cursor key is [epoch ms, id] for every encounter sort (the cursor is HMAC-signed; this is shape-checking, not trust). */
const Key = z.tuple([z.number(), z.uuid()]);

/**
 * $1 = the patients' api ids, $2 = n. Each patient's first n rows (an index-ordered scan that stops
 * at n), the n best of those, then the provider joins for just those rows.
 */
function topN(where: string[], order: (alias: string) => string): string {
  return `SELECT x.public_id::text AS id, x.api_id AS patient_id, v.handle AS provider_id, coalesce(cb.handle, v.handle) AS created_by,
         x.reason, x.duration_minutes, x.scheduled_for, x.note, x.status, x.created_at, x.updated_at, x.note_version, x.lab_order_id, x.signed_at
    FROM (SELECT p.api_id, e.*
            FROM patients p
            CROSS JOIN LATERAL (SELECT ${ENC_COLS} FROM encounters e WHERE ${where.join(' AND ')} ORDER BY ${order('e')} LIMIT $2) e
           WHERE p.api_id = ANY($1::text[])
           ORDER BY ${order('e')} LIMIT $2) x
    JOIN providers v ON v.id = x.provider_id
    LEFT JOIN providers cb ON cb.id = x.created_by
   ORDER BY ${order('x')}`;
}

export class PostgresEncounterStore implements EncounterStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly ready: Promise<void> = Promise.resolve(),
    private readonly shape: PageShape = 'topN',
  ) {}

  async page(q: EncounterPageQuery): Promise<{ items: Encounter[]; hasMore: boolean }> {
    await this.ready;
    if (q.patients.length === 0) return { items: [], hasMore: false };
    const o = ORDER_SQL[q.order];
    const params: unknown[] = [[...q.patients], q.limit + 1];
    const filters: string[] = [];
    const bind = (v: unknown) => `$${params.push(v)}`; // the next placeholder, bound to v
    if (q.after !== undefined) {
      const [ms, id] = Key.parse(q.after satisfies KeyTuple);
      filters.push(`(e.${o.col}, e.public_id) ${o.after} (${bind(new Date(ms).toISOString())}::timestamptz, ${bind(id)}::uuid)`);
    }
    // the EXACT expression of the GIN index (an expression index is used only for the same expression)
    if (q.text !== undefined) filters.push(`${NOTE_TSV} @@ plainto_tsquery('english', ${bind(q.text)})`);
    const order = (alias: string) => `${alias}.${o.col} ${o.dir}, ${alias}.public_id ${o.dir}`;
    const sql =
      this.shape === 'joinAll'
        ? `${SELECT} WHERE ${['p.api_id = ANY($1::text[])', ...filters].join(' AND ')} ORDER BY ${order('e')} LIMIT $2`
        : topN(['e.patient_id = p.id', ...filters], order);
    const rows = (await this.pool.query(sql, params)).rows.map(toEncounter);
    return { items: rows.slice(0, q.limit), hasMore: rows.length > q.limit };
  }

  async get(id: EncounterId): Promise<Encounter | undefined> {
    await this.ready;
    const r = await this.pool.query(`${SELECT} WHERE e.public_id = $1::uuid`, [id]);
    return r.rows[0] === undefined ? undefined : toEncounter(r.rows[0]);
  }

  async add(e: Encounter): Promise<void> {
    await this.ready;
    // the service checked the patient against the directory; a missing provider is reference data not loaded
    if ((await insertEncounter(this.pool, e)) !== 1) throw new Error(`encounter ${e.id}: patient ${e.patientId} or provider ${e.providerId} is not in the database`);
  }

  async replace(next: Encounter, expectedVersion: number): Promise<boolean> {
    await this.ready;
    const r = await this.pool.query(
      `UPDATE encounters e
          SET reason = $3, duration_minutes = $4, scheduled_for = $5, note = $6, status = $7, note_version = $8,
              signed_at = $9::timestamptz, signed_by = CASE WHEN $9::timestamptz IS NULL THEN NULL ELSE e.provider_id END, updated_at = $10
        WHERE e.public_id = $1::uuid AND e.note_version = $2`,
      [next.id, expectedVersion, next.reason, next.durationMinutes, next.scheduledFor, next.note, next.status, next.version, next.signedAt, next.updatedAt],
    );
    return r.rowCount === 1;
  }

  async upcoming(patients: readonly string[], first: number): Promise<Encounter[]> {
    await this.ready;
    if (patients.length === 0 || first === 0) return [];
    const order = (alias: string) => `${alias}.scheduled_for ASC, ${alias}.public_id ASC`;
    const sql =
      this.shape === 'joinAll'
        ? `${SELECT} WHERE p.api_id = ANY($1::text[]) AND ${OPEN} ORDER BY ${order('e')} LIMIT $2`
        : topN(['e.patient_id = p.id', OPEN], order); // per patient through the partial index of open encounters
    return (await this.pool.query(sql, [[...patients], first])).rows.map(toEncounter);
  }

  async upcomingByPatient(patients: readonly string[], firstEach: number): Promise<Map<string, Encounter[]>> {
    await this.ready;
    const out = new Map<string, Encounter[]>(patients.map((id) => [id, []]));
    if (patients.length === 0 || firstEach === 0) return out;
    const r = await this.pool.query(
      `SELECT x.* FROM unnest($1::text[]) AS want(api_id)
         CROSS JOIN LATERAL (${SELECT} WHERE p.api_id = want.api_id AND ${OPEN} ORDER BY e.scheduled_for, e.public_id LIMIT $2) x`,
      [[...patients], firstEach],
    );
    for (const e of r.rows.map(toEncounter)) out.get(e.patientId)?.push(e);
    return out;
  }
}
