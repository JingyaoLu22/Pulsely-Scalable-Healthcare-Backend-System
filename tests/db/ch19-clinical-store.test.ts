/**
 * Ch 19: encounters and patient reads on Postgres behind their ports.
 *
 * 1. A CONTRACT test for the port: the same scenario on the in-memory adapter (the
 *    reference behaviour every earlier test pins) and on the Postgres adapter, compared.
 * 2. The API on Postgres across two instances: the If-Match check is enforced by the
 *    store's compare-and-swap, not by run-to-completion (there are awaits, and two processes).
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ensureClinicalReferenceData } from '../../src/db/reference-data.js';
import { createPool } from '../../src/db/pool.js';
import { schemaIdent } from '../../src/db/migrate.js';
import { ENCOUNTER_ORDERS, InMemoryEncounterStore, type EncounterOrder, type EncounterStore } from '../../src/modules/encounters/encounter-store.js';
import { PostgresEncounterStore } from '../../src/modules/encounters/postgres-encounter-store.js';
import { InMemoryPatientDirectory } from '../../src/modules/patients/patient-directory.js';
import { PostgresPatientDirectory } from '../../src/modules/patients/postgres-patient-directory.js';
import { createStore } from '../../src/v0/store.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import type { KeyTuple } from '../../src/v1/cursor.js';
import type { Encounter } from '../../src/v1/domain/encounters.js';
import { EncounterIdSchema, PatientIdSchema, ProviderIdSchema } from '../../src/v1/domain/ids.js';
import { freshSchema, labAvailable, LAB_DATABASE_URL, withLabSchema } from '../../labs/ch15/fixtures.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

const available = await labAvailable();
const schema = (name: string) => `t19_${name}_${process.pid}`;

/** 30 synthetic encounters with deliberate TIES (same createdAt ms, same scheduledFor) so the id tie-break is exercised. */
function fixtures(): Encounter[] {
  const base = Date.parse('2026-11-25T08:00:00Z');
  return Array.from({ length: 30 }, (_, i) => {
    const created = new Date(base + Math.floor(i / 3) * 1000); // three per second: ties on createdAt
    return {
      id: EncounterIdSchema.parse(randomUUID()),
      patientId: PatientIdSchema.parse(['p-1001', 'p-1002', 'p-1003'][i % 3]),
      providerId: ProviderIdSchema.parse(i % 3 === 1 ? 'c-okafor' : 'c-reyes'),
      createdBy: ProviderIdSchema.parse('c-reyes'),
      reason: `Synthetic visit ${i}`,
      durationMinutes: 15,
      scheduledFor: new Date(Date.parse('2026-12-02T09:00:00Z') + (i % 7) * 900_000), // ties on scheduledFor too
      note: i % 4 === 0 ? 'Referred to cardiology for palpitations.' : 'Routine follow-up, nothing new.',
      status: i % 5 === 0 ? 'signed' : 'scheduled',
      createdAt: created,
      updatedAt: created,
      version: 1,
      labOrderId: null,
      signedAt: i % 5 === 0 ? created : null,
    } satisfies Encounter;
  });
}

/** Walk every page of an order with a small limit, as the API's cursor does. */
async function walk(store: EncounterStore, patients: string[], order: EncounterOrder, text?: string): Promise<string[]> {
  const out: string[] = [];
  let after: KeyTuple | undefined;
  for (;;) {
    const p = await store.page({ patients, order, after, limit: 4, text });
    out.push(...p.items.map((e) => e.id));
    const last = p.items.at(-1);
    if (!p.hasMore || !last) return out;
    after = ENCOUNTER_ORDERS[order].key(last);
  }
}

async function scenario(store: EncounterStore, all: readonly Encounter[]) {
  for (const e of all) await store.add(e);
  const team = ['p-1001', 'p-1003'];
  const pages = Object.fromEntries(await Promise.all((['oldest', 'new', 'scheduled'] as const).map(async (o) => [o, await walk(store, team, o)] as const)));
  const one = await walk(store, ['p-1002'], 'new');
  const search = await walk(store, ['p-1001', 'p-1003'], 'new', 'palpitations');
  const target = all[1];
  if (!target) throw new Error('fixtures');
  const stale = await store.replace({ ...target, note: 'lost writer', version: 2 }, 7);
  const fresh = await store.replace({ ...target, note: 'winner', version: 2 }, 1);
  const again = await store.replace({ ...target, note: 'second writer from v1', version: 2 }, 1);
  const after = await store.get(target.id);
  const upcoming = (await store.upcoming(team, 5)).map((e) => e.id);
  const byPatient = [...(await store.upcomingByPatient(['p-1001', 'p-1002', 'p-9999'], 2)).entries()].map(([k, v]) => [k, v.map((e) => e.id)]);
  return { pages, one, search, cas: [stale, fresh, again], after: after && { note: after.note, version: after.version }, upcoming, byPatient, ids: all.map((e) => e.id) };
}

describe.skipIf(!available)('Ch 19: the encounter port on Postgres', () => {
  it('the Postgres adapter behaves exactly like the in-memory reference: keyset pages in all three orders (with ties), compare-and-swap, the worklist queries', async () => {
    await withLabSchema(
      schema('port'),
      async (db) => {
        await ensureClinicalReferenceData(db, createStore());
        const all = fixtures(); // the SAME encounters (ids included) on both sides: ties break by id
        const memory = await scenario(new InMemoryEncounterStore(createClinicalStore()), all);
        const pgResult = await scenario(new PostgresEncounterStore(db), all);
        expect(pgResult).toEqual(memory);
        expect(memory.search.length).toBeGreaterThan(0);
        // the first version's query shape (kept to measure against, ADR-019a) answers the same, too
        await db.query('TRUNCATE encounters CASCADE');
        expect(await scenario(new PostgresEncounterStore(db, Promise.resolve(), 'joinAll'), all)).toEqual(memory);
        expect(memory.pages.oldest).toHaveLength(20); // two of three patients
        expect(memory.cas).toEqual([false, true, false]); // stale version refused; first writer wins; the second v1 writer loses
        expect(memory.after).toEqual({ note: 'winner', version: 2 });
        // the patient directory: same answers, soft-deleted charts invisible
        const dir = new PostgresPatientDirectory(db);
        expect(await dir.many(['p-1003', 'p-1001', 'p-9999'])).toEqual(await new InMemoryPatientDirectory(createStore()).many(['p-1003', 'p-1001', 'p-9999']));
        await db.query("UPDATE patients SET deleted_at = now() WHERE api_id = 'p-1003'");
        expect(await dir.get('p-1003')).toBeUndefined();
      },
      { max: 4 },
    );
  }, 60_000);
});

async function twoInstances(): Promise<{ a: V1Harness; b: V1Harness; close: () => Promise<void> }> {
  const s = schema(`api_${randomUUID().slice(0, 6)}`);
  const admin = createPool(LAB_DATABASE_URL, 1);
  await freshSchema(admin, s);
  const pools = [createPool(LAB_DATABASE_URL, 6, { searchPath: s }), createPool(LAB_DATABASE_URL, 6, { searchPath: s })];
  const [a, b] = await Promise.all(
    pools.map(async (p) => {
      const ready = ensureClinicalReferenceData(p, createStore());
      await ready;
      return startV1({ encounterStore: new PostgresEncounterStore(p, ready), patientDirectory: new PostgresPatientDirectory(p, ready) });
    }),
  );
  if (!a || !b) throw new Error('instances');
  return {
    a,
    b,
    close: async () => {
      await Promise.all([a.close(), b.close()]);
      await Promise.all(pools.map((p) => p.end()));
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaIdent(s)} CASCADE`);
      await admin.end();
    },
  };
}

describe.skipIf(!available)('Ch 19: the API on Postgres across two instances', () => {
  it('10 concurrent PUTs carrying the same If-Match, spread over both instances: exactly one 200 ("v2"), nine 412; then a stale signature is refused too', async () => {
    const t = await twoInstances();
    try {
      const created = await fetch(`${t.a.base}/v1/encounters`, { method: 'POST', headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json' }, body: JSON.stringify(ENCOUNTER) });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      expect(id[14]).toBe('4'); // ADR-018: a random UUIDv4 now (the version nibble)
      const put = (h: V1Harness, i: number) =>
        fetch(`${h.base}/v1/encounters/${id}`, {
          method: 'PUT',
          headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json', 'if-match': '"v1"' },
          body: JSON.stringify({ reason: ENCOUNTER.reason, durationMinutes: ENCOUNTER.durationMinutes, scheduledFor: ENCOUNTER.scheduledFor, noteContent: `writer ${i}` }),
        }).then((r) => ({ status: r.status, etag: r.headers.get('etag') }));
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => put(i % 2 ? t.a : t.b, i)));
      expect(results.filter((r) => r.status === 200)).toEqual([{ status: 200, etag: '"v2"' }]);
      expect(results.filter((r) => r.status === 412)).toHaveLength(9);
      // both instances read the same truth
      const seen = await Promise.all([t.a, t.b].map((h) => fetch(`${h.base}/v1/encounters/${id}`, { headers: { cookie: SESSIONS.reyes } }).then((r) => r.headers.get('etag'))));
      expect(seen).toEqual(['"v2"', '"v2"']);
      const stale = await fetch(`${t.b.base}/v1/encounters/${id}/signature`, { method: 'POST', headers: { cookie: SESSIONS.reyes, 'if-match': '"v1"' } });
      expect(stale.status).toBe(412);
      const signed = await fetch(`${t.b.base}/v1/encounters/${id}/signature`, { method: 'POST', headers: { cookie: SESSIONS.reyes, 'if-match': '"v2"' } });
      expect([signed.status, signed.headers.get('etag')]).toEqual([200, '"v3"']);
    } finally {
      await t.close();
    }
  }, 30_000);
});
