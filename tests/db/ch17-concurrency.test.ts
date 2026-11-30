/**
 * Ch 17 against the lab Postgres. The book's rule: a concurrency fix you can't first make
 * FAIL is a fix you can't trust. So the naive handler is asserted to double-book, and
 * each fix to not. Then the API itself: two instances racing for one slot.
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createPool } from '../../src/db/pool.js';
import { schemaIdent } from '../../src/db/migrate.js';
import { withRetry } from '../../src/db/tx.js';
import { ensureSchedulingReferenceData, PostgresSlotStore } from '../../src/modules/scheduling/postgres-slot-store.js';
import { createStore } from '../../src/v0/store.js';
import { CH17_SCHEMA, freshSchema, labAvailable, LAB_DATABASE_URL, withLabSchema } from '../../labs/ch15/fixtures.js';
import { raceOneSlot, setupSlots } from '../../labs/ch17/booking-race.js';
import { deadlockDrill, writeSkewDrill } from '../../labs/ch17/deadlock-and-skew.js';
import { SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

const available = await labAvailable();
const schema = (name: string) => `t17_${name}_${process.pid}`;

describe.skipIf(!available)('Ch 17 on the lab Postgres', () => {
  it('Ex 1: the naive read-check-write DOUBLE-BOOKS (the failing test first); atomic, FOR UPDATE and optimistic book exactly once', async () => {
    await withLabSchema(
      schema('race'),
      async (db) => {
        const s = await setupSlots(db, 4, 20);
        await db.query('DROP INDEX appointments_one_live_per_slot_idx'); // the strategies alone, no floor
        expect((await raceOneSlot(db, s, 'naive')).appointments).toBeGreaterThan(1);
        for (const st of ['atomic', 'forUpdate', 'optimistic'] as const) {
          const r = await raceOneSlot(db, s, st);
          expect([r.strategy, r.appointments, r.confirmedToCallers, r.slotStatus]).toEqual([st, 1, 1, 'booked']);
        }
        await db.query("CREATE UNIQUE INDEX appointments_one_live_per_slot_idx ON appointments (slot_id) WHERE status = 'booked'");
        const floor = await raceOneSlot(db, s, 'naive');
        expect(floor.appointments).toBe(1); // the constraint floor catches even the wrong handler
        expect(floor.refusedByFloor).toBeGreaterThan(0);
      },
      { max: 24, upTo: CH17_SCHEMA },
    );
  }, 60_000);

  it('Ex 3: opposite lock order deadlocks (40P01, one victim); a consistent order does not', async () => {
    const r = await withLabSchema(schema('dl'), deadlockDrill, { max: 4, upTo: CH17_SCHEMA });
    expect([...r.opposite].sort()).toEqual(['40P01', 'committed']);
    expect(r.consistent).toEqual(['committed', 'committed']);
  }, 30_000);

  it('Ex 4: write skew breaks the rule under Read Committed and Repeatable Read; Serializable (+retry), FOR UPDATE and a CHECKed counter hold it', async () => {
    const r = new Map((await withLabSchema(schema('skew'), writeSkewDrill, { max: 6, upTo: CH17_SCHEMA })).map((x) => [x.approach, x]));
    expect(r.get('Read Committed')?.onCall).toBe(0);
    expect(r.get('Repeatable Read (snapshot)')?.onCall).toBe(0);
    expect(r.get('Serializable, no retry')?.outcomes).toContain('aborted 40001');
    expect(r.get('Serializable + bounded retry')?.onCall).toBe(1);
    expect(r.get('Serializable + bounded retry')?.retries).toBeGreaterThan(0);
    expect(r.get('Read Committed + FOR UPDATE on the counted rows')?.onCall).toBe(1);
    expect(r.get('Read Committed + materialized counter (CHECK ≥ 1)')?.outcomes.join(' ')).toMatch(/23514 duty_roster_on_call_count_check/);
  }, 30_000);

  it('withRetry: retries 40001/40P01 only, a bounded number of times', async () => {
    let n = 0;
    const serialization = Object.assign(new Error('could not serialize access'), { code: '40001' });
    await expect(withRetry(async () => (n++ < 2 ? Promise.reject(serialization) : 'ok'), { baseMs: 1 })).resolves.toBe('ok');
    expect(n).toBe(3);
    let m = 0;
    const unique = Object.assign(new Error('duplicate key'), { code: '23505' });
    await expect(withRetry(async () => (m++, Promise.reject(unique)))).rejects.toBe(unique);
    expect(m).toBe(1); // not retryable: thrown at once
    let k = 0;
    await expect(withRetry(async () => (k++, Promise.reject(serialization)), { max: 4, baseMs: 1 })).rejects.toBe(serialization);
    expect(k).toBe(4);
  });
});

/** Two API instances (as two processes would be): their own pools, stores and in-memory state. */
async function twoInstances(kind: 'postgres' | 'memory'): Promise<{ a: V1Harness; b: V1Harness; appointments: () => Promise<number>; close: () => Promise<void> }> {
  if (kind === 'memory') {
    const a = await startV1();
    const b = await startV1();
    return { a, b, appointments: async () => NaN, close: async () => void (await Promise.all([a.close(), b.close()])) };
  }
  const s = schema(`api_${randomUUID().slice(0, 6)}`);
  const admin = createPool(LAB_DATABASE_URL, 1);
  await freshSchema(admin, s, CH17_SCHEMA);
  const pools = [createPool(LAB_DATABASE_URL, 8, { searchPath: s }), createPool(LAB_DATABASE_URL, 8, { searchPath: s })];
  const [a, b] = await Promise.all(
    pools.map(async (p) => {
      const ready = ensureSchedulingReferenceData(p, createStore());
      await ready;
      return startV1({ slotStore: new PostgresSlotStore(p, ready) });
    }),
  );
  if (!a || !b) throw new Error('instances');
  return {
    a,
    b,
    appointments: async () => Number((await admin.query<{ n: string }>(`SELECT count(*) AS n FROM ${schemaIdent(s)}.appointments a JOIN ${schemaIdent(s)}.appointment_slots s ON s.id = a.slot_id WHERE s.api_id = 'slot-0001' AND a.status = 'booked'`)).rows[0]?.n),
    close: async () => {
      await Promise.all([a.close(), b.close()]);
      await Promise.all(pools.map((p) => p.end()));
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaIdent(s)} CASCADE`);
      await admin.end();
    },
  };
}
const put = (h: V1Harness, patientId: string) =>
  fetch(`${h.base}/v1/appointment-slots/slot-0001/booking`, { method: 'PUT', headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json' }, body: JSON.stringify({ patientId }) }).then(async (r) => ({
    status: r.status,
    patient: r.status < 300 ? ((await r.json()) as { patientId: string }).patientId : (await r.text(), undefined),
  }));

describe.skipIf(!available)('Ch 17: the API across two instances (the in-process "lock" the book rejects, measured)', () => {
  it('memory: each instance has its own slot-0001: two different patients are BOTH told 201', async () => {
    const t = await twoInstances('memory');
    try {
      const [x, y] = await Promise.all([put(t.a, 'p-1001'), put(t.b, 'p-1003')]);
      expect([x.status, y.status]).toEqual([201, 201]); // a double booking no single process can see
    } finally {
      await t.close();
    }
  });

  it('postgres: 12 concurrent PUTs for slot-0001 across both instances (two patients) → one 201, the same patient’s others 200, the other patient 409; one appointment', async () => {
    const t = await twoInstances('postgres');
    try {
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => put(i % 2 ? t.a : t.b, i % 3 ? 'p-1001' : 'p-1003')));
      const created = results.filter((r) => r.status === 201);
      expect(created).toHaveLength(1);
      const winner = created[0]?.patient;
      for (const r of results) {
        if (r.status === 201) continue;
        expect(r.status).toBe(r.patient === undefined ? 409 : 200);
        if (r.status === 200) expect(r.patient).toBe(winner);
      }
      expect(results.filter((r) => r.status === 409).length).toBe(results.filter((r) => r.status !== 201 && r.patient === undefined).length);
      expect(await t.appointments()).toBe(1);
      // both instances read the same truth
      const seen = await Promise.all([t.a, t.b].map((h) => fetch(`${h.base}/v1/appointment-slots/slot-0001/booking`, { headers: { cookie: SESSIONS.reyes } }).then((r) => r.json() as Promise<{ patientId: string }>)));
      expect(seen.map((g) => g.patientId)).toEqual([winner, winner]);
      // concurrent cancels from both instances: one 204, one 404
      const del = await Promise.all([t.a, t.b].map((h) => fetch(`${h.base}/v1/appointment-slots/slot-0001/booking`, { method: 'DELETE', headers: { cookie: SESSIONS.reyes } }).then((r) => r.status)));
      expect(del.sort()).toEqual([204, 404]);
      expect(await t.appointments()).toBe(0);
    } finally {
      await t.close();
    }
  }, 30_000);
});
