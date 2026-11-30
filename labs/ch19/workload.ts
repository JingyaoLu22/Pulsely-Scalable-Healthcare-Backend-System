/**
 * Ch 19: a production-SHAPED Pulsely database and workload, so pg_stat_statements has real
 * statements to rank ("plans on a 5,000-row dev table are fiction", §5).
 *
 * Data (synthetic, `setseed`): 50,000 patients, 400 clinicians + the 3 lab ones, 1,000,000
 * encounters in time order over 2023–2026 (millisecond timestamps: the API's keyset invariant),
 * ~3% still open (scheduled in the future). The three API patients (p-1001…p-1003) are
 * chronic-care patients with ~500 visits each. Notes are built from phrases; "productive
 * cough" appears in ~4% of them.
 *
 * Load: the REAL API (node:http + the Postgres ports) driven by a weighted request mix.
 */
import type pg from 'pg';
import { ensureClinicalReferenceData } from '../../src/db/reference-data.js';
import { PostgresEncounterStore, type PageShape } from '../../src/modules/encounters/postgres-encounter-store.js';
import { PostgresPatientDirectory } from '../../src/modules/patients/postgres-patient-directory.js';
import { createStore } from '../../src/v0/store.js';
import { SESSIONS, startV1, type V1Harness } from '../../tests/helpers/v1-server.js';
import { bulkSession } from '../ch18/prediction-drill.js';

export interface Scale {
  patients: number;
  encounters: number;
}
export const FULL: Scale = { patients: 50_000, encounters: 1_000_000 };

const PHRASES = [
  'Blood pressure reviewed, home readings stable.',
  'Medication reconciliation completed.',
  'Diabetes follow-up: A1c trending down.',
  'Headache resolved with hydration.',
  'Discussed diet and exercise plan.',
  'Wound healing well, no signs of infection.',
  'Referred to cardiology for palpitations.',
  'Annual wellness visit, vaccines up to date.',
  'Knee pain after running, ice and rest advised.',
  'Sleep hygiene counselling given.',
  'Thyroid labs ordered.',
  'Asthma well controlled on current inhaler.',
  'Patient reports productive cough and low-grade fever.', // the rare one: 1 slot in 25
  'Lipid panel reviewed, statin continued.',
  'Anxiety symptoms improving with therapy.',
  'Back pain, physical therapy referral.',
  'Rash on forearm, topical steroid prescribed.',
  'Follow-up of urinary symptoms, culture negative.',
  'Weight stable, appetite good.',
  'Smoking cessation discussed.',
  'Allergic rhinitis, antihistamine as needed.',
  'Vitamin D low, supplement started.',
  'Chest pain ruled out as cardiac in clinic.',
  'Dizziness on standing, fluids advised.',
  'Results reviewed with the patient.',
];
const phrase = (r: string) => `(ARRAY[${PHRASES.map((p) => `'${p.replace(/'/g, "''")}'`).join(', ')}])[1 + floor(${r} * ${PHRASES.length})::int]`;

/** Bulk-load the scale data into a migrated schema that already has the reference rows (clinicians, p-1001…p-1003). */
export async function loadScale(db: pg.Pool, n: Scale = FULL): Promise<void> {
  await bulkSession(db, async (c) => {
    await c.query('SELECT setseed(0.19)');
    await c.query("INSERT INTO providers (handle, npi, full_name) SELECT 'c-synth' || chr(97 + (g / 26) % 26) || chr(97 + g % 26) || chr(97 + (g / 676) % 26), (2000000000 + g)::text, 'Dr. Synthetic ' || g FROM generate_series(1, 400) g");
    await c.query(
      "INSERT INTO patients (mrn, full_name, date_of_birth) SELECT 'MRN-' || lpad((100000 + g)::text, 6, '0'), 'Synthetic Patient ' || g, DATE '1940-01-01' + (random() * 25000)::int FROM generate_series(1, $1) g",
      [n.patients],
    );
    const span = 4 * 365 * 86_400_000; // 2023-01-01 → end of 2026, in ms
    await c.query(
      `WITH api AS (SELECT array_agg(p.id ORDER BY p.api_id) AS ids FROM patients p WHERE p.api_id IN ('p-1001', 'p-1002', 'p-1003')),
            doc AS (SELECT array_agg(v.id ORDER BY v.handle) AS ids FROM providers v WHERE v.handle IN ('c-okafor', 'c-reyes')),
            syn AS (SELECT min(id) AS lo, max(id) AS hi FROM patients WHERE api_id IS NULL),
            prov AS (SELECT min(id) AS lo, max(id) AS hi FROM providers WHERE handle LIKE 'c-synth%'),
            g AS (
              SELECT g,
                     date_trunc('milliseconds', TIMESTAMPTZ '2023-01-01 00:00Z' + make_interval(secs => (g::float8 / $1 * ${span}) / 1000)) AS created,
                     random() AS r1, random() AS r2, random() AS r3, random() AS r4
                FROM generate_series(1, $1) g)
       INSERT INTO encounters (patient_id, provider_id, created_by, reason, duration_minutes, scheduled_for, status, note, note_version, signed_at, signed_by, created_at, updated_at)
       SELECT pid, vid, vid, 'Synthetic follow-up visit', 15, sched,
              st, CASE WHEN st IN ('signed', 'billed') THEN ${phrase('r3')} || ' ' || ${phrase('r4')} ELSE '' END,
              CASE WHEN st IN ('signed', 'billed') THEN 2 ELSE 1 END,
              CASE WHEN st IN ('signed', 'billed') THEN sched + interval '2 hours' END,
              CASE WHEN st IN ('signed', 'billed') THEN vid END,
              created, created
         FROM (
           SELECT g.*, sched,
                  CASE WHEN sched > TIMESTAMPTZ '2026-11-30 00:00Z' THEN 'scheduled' WHEN r2 < 0.1 THEN 'billed' ELSE 'signed' END AS st,
                  CASE WHEN g % 2000 < 3 THEN (SELECT ids[1 + g % 2000] FROM api) ELSE (SELECT lo FROM syn) + floor(r1 * ((SELECT hi FROM syn) - (SELECT lo FROM syn) + 1))::bigint END AS pid,
                  CASE WHEN g % 2000 < 3 THEN (SELECT ids[CASE WHEN g % 2000 = 1 THEN 1 ELSE 2 END] FROM doc)
                       ELSE (SELECT lo FROM prov) + floor(r2 * 400)::bigint END AS vid
             FROM g, LATERAL (SELECT date_trunc('milliseconds', created + make_interval(days => floor(r1 * 60)::int)) AS sched) s
         ) x
        ORDER BY g`,
      [n.encounters],
    );
    for (const t of ['patients', 'providers', 'encounters']) await c.query(`VACUUM ANALYZE ${t}`);
  });
}

/** The three API patients' encounter ids (for the point reads in the mix). */
export async function apiEncounterIds(db: pg.Pool): Promise<string[]> {
  const r = await db.query<{ id: string }>("SELECT e.public_id::text AS id FROM encounters e JOIN patients p ON p.id = e.patient_id WHERE p.api_id IN ('p-1001', 'p-1003') ORDER BY e.id");
  return r.rows.map((x) => x.id);
}

/** The API over the Postgres ports on `db`'s schema (GraphQL in development mode: free-form queries). */
export async function apiOn(db: pg.Pool, shape: PageShape = 'topN'): Promise<V1Harness> {
  const ready = ensureClinicalReferenceData(db, createStore());
  await ready;
  return startV1({ encounterStore: new PostgresEncounterStore(db, ready, shape), patientDirectory: new PostgresPatientDirectory(db, ready), graphql: { mode: 'development', loaders: 'request' } });
}

export interface LoadResult {
  seconds: number;
  requests: number;
  errors: Record<string, number>;
  byRoute: Record<string, { n: number; p50: number; p95: number }>;
}

/** `clients` concurrent loops for `seconds`, each picking a request from the weighted mix. */
export async function driveLoad(h: V1Harness, ids: readonly string[], o: { seconds: number; clients: number; seed?: number }): Promise<LoadResult> {
  let s = (o.seed ?? 19) >>> 0;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T; // boundary-ok: non-empty constant arrays
  const cookie = SESSIONS.reyes;
  const lat = new Map<string, number[]>();
  const errors: Record<string, number> = {};
  const get = async (route: string, url: string, init: RequestInit = {}) => {
    const t0 = performance.now();
    const r = await fetch(`${h.base}${url}`, { ...init, headers: { cookie, ...(init.headers ?? {}) } });
    const body = await r.text();
    const ms = performance.now() - t0;
    (lat.get(route) ?? lat.set(route, []).get(route))?.push(ms);
    if (r.status >= 400) errors[`${route} ${r.status}`] = (errors[`${route} ${r.status}`] ?? 0) + 1;
    return { status: r.status, body, etag: r.headers.get('etag') };
  };
  const MIX: Array<[weight: number, run: () => Promise<unknown>]> = [
    [40, () => get('timeline (patient, new)', `/v1/encounters?patientId=${pick(['p-1001', 'p-1003'])}&sort=new&limit=20`)],
    [
      10,
      async () => {
        const first = await get('timeline (patient, new)', `/v1/encounters?patientId=p-1001&sort=new&limit=20`);
        const next = (JSON.parse(first.body) as { nextCursor: string | null }).nextCursor;
        if (next) await get('timeline page 2', `/v1/encounters?patientId=p-1001&sort=new&limit=20&cursor=${encodeURIComponent(next)}`);
      },
    ],
    [15, () => get('encounter by id', `/v1/encounters/${pick(ids)}`)],
    [10, () => get('care-team list (oldest)', '/v1/encounters?sort=oldest&limit=20')],
    [5, () => get('note search', `/v1/encounters?q=${encodeURIComponent(pick(['productive cough', 'palpitations', 'statin']))}&limit=20`)],
    [8, () => get('graphql worklist', '/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ worklist(first: 20) { id scheduledFor patient { name } } }' }) })],
    [5, () => get('patients', pick(['/v1/patients', '/v1/patients/p-1001']))],
    [2, () => get('patient search', '/v1/search/patients?q=jose')],
    [
      5,
      async () => {
        const created = await get('create encounter', '/v1/encounters', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ patientId: 'p-1001', reason: 'Synthetic load visit', durationMinutes: 20, scheduledFor: '2026-12-15T15:00:00Z' }),
        });
        if (created.status !== 201) return;
        const id = (JSON.parse(created.body) as { id: string }).id;
        const put = await get('update note', `/v1/encounters/${id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'if-match': created.etag ?? '' },
          body: JSON.stringify({ reason: 'Synthetic load visit', durationMinutes: 20, scheduledFor: '2026-12-15T15:00:00Z', noteContent: 'Synthetic note: blood pressure reviewed.' }),
        });
        if (put.status === 200) await get('sign', `/v1/encounters/${id}/signature`, { method: 'POST', headers: { 'if-match': put.etag ?? '' } });
      },
    ],
  ];
  const total = MIX.reduce((a, [w]) => a + w, 0);
  const choose = () => {
    let x = rand() * total;
    for (const [w, run] of MIX) if ((x -= w) < 0) return run;
    return MIX[0]?.[1] ?? (async () => undefined);
  };
  let requests = 0;
  const until = performance.now() + o.seconds * 1000;
  await Promise.all(
    Array.from({ length: o.clients }, async () => {
      while (performance.now() < until) {
        await choose()();
        requests++;
      }
    }),
  );
  const pct = (xs: number[], p: number) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return Math.round((sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0) * 100) / 100;
  };
  return {
    seconds: o.seconds,
    requests,
    errors,
    byRoute: Object.fromEntries([...lat.entries()].sort().map(([k, v]) => [k, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95) }])),
  };
}
