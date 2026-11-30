/**
 * Ch 17 Ex 1 + Ex 2: the double-booking race, made to FAIL first, then fixed three ways
 * and measured under high and low contention.
 *
 *   npx tsx labs/ch17/booking-race.ts        (needs the lab Postgres)
 *
 * The constraint floor (appointments_one_live_per_slot_idx) is DROPPED in this lab's
 * schema for the measurements, so each strategy must be correct on its own; it is put
 * back at the end to show what it catches when a handler is wrong.
 */
import type pg from 'pg';
import { STRATEGIES, bookNaive, isFloorRefusal, type BookArgs, type BookingOutcome, type Strategy } from '../../src/db/booking.js';
import { CH17_SCHEMA, withLabSchema } from '../ch15/fixtures.js';

export async function setupSlots(db: pg.Pool, slots: number, patients: number): Promise<{ provider: string; patients: string[] }> {
  const provider = (await db.query<{ id: string }>("INSERT INTO providers (handle, npi, full_name) VALUES ('c-okafor', '1000000002', 'Dr. Synthetic Okafor') RETURNING id")).rows[0]?.id ?? '';
  const ps = await db.query<{ id: string }>(
    "INSERT INTO patients (mrn, full_name, date_of_birth) SELECT 'MRN-' || lpad(g::text, 6, '0'), 'Synthetic Patient ' || g, DATE '1970-01-01' + g FROM generate_series(1, $1) g RETURNING id",
    [patients],
  );
  await db.query(
    "INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes) SELECT 'c-okafor', TIMESTAMPTZ '2026-12-01 09:00Z' + make_interval(mins => 15 * g), 15 FROM generate_series(0, $1 - 1) g",
    [slots],
  );
  return { provider, patients: ps.rows.map((r) => r.id) };
}
const reset = (db: pg.Pool) => db.query("TRUNCATE appointments; UPDATE appointment_slots SET status = 'open', booked_patient_id = NULL, version = 1");
const doubleBooked = async (db: pg.Pool) => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM (SELECT slot_id FROM appointments GROUP BY slot_id HAVING count(*) > 1) d')).rows[0]?.n);
const appointmentsFor = async (db: pg.Pool, slot: string) => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM appointments WHERE slot_id = $1', [slot])).rows[0]?.n);

/** Ex 1: N concurrent bookings of ONE open slot. Correct = exactly one appointment and the slot booked. */
export async function raceOneSlot(db: pg.Pool, s: { provider: string; patients: string[] }, strategy: Strategy, n = 20, gapMs = 20) {
  await reset(db);
  // warm the pool: with cold connections, the 20 transactions start staggered by connection
  // setup and barely overlap (a first version of the "must fail" test passed by accident)
  await Promise.all(Array.from({ length: n }, () => db.query('SELECT 1')));
  const slot = (await db.query<{ id: string }>('SELECT min(id) AS id FROM appointment_slots')).rows[0]?.id ?? '';
  const book = (i: number) => {
    const a: BookArgs = { slotId: slot, patientId: s.patients[i % s.patients.length] ?? '', bookedBy: s.provider };
    return (strategy === 'naive' ? bookNaive(db, a, gapMs) : STRATEGIES[strategy](db, a)).catch((e: unknown) => (isFloorRefusal(e) ? 'floor' : Promise.reject(e)));
  };
  const outcomes = await Promise.all(Array.from({ length: n }, (_, i) => book(i)));
  const status = (await db.query<{ status: string }>('SELECT status FROM appointment_slots WHERE id = $1', [slot])).rows[0]?.status;
  return {
    strategy,
    confirmedToCallers: outcomes.filter((o) => o !== 'floor' && o.kind === 'booked').length,
    appointments: await appointmentsFor(db, slot),
    refusedByFloor: outcomes.filter((o) => o === 'floor').length,
    slotStatus: status,
  };
}

/** Ex 2: `workers` clients book every slot. hot = all chase the lowest open slot; cold = each its own disjoint slots. */
export async function loadRun(db: pg.Pool, s: { provider: string; patients: string[] }, strategy: Strategy, workers: number, hot: boolean) {
  await reset(db);
  const all = (await db.query<{ id: string }>('SELECT id FROM appointment_slots ORDER BY id')).rows.map((r) => r.id);
  let attempts = 0;
  let extraAttempts = 0; // optimistic: retries inside one booking call
  let bookings = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: workers }, async (_, w) => {
      const mine = hot ? null : all.filter((_, i) => i % workers === w);
      for (let k = 0; ; k++) {
        let slot: string | undefined;
        if (mine) slot = mine[k];
        else slot = (await db.query<{ id: string }>("SELECT id FROM appointment_slots WHERE status = 'open' ORDER BY id LIMIT 1")).rows[0]?.id;
        if (!slot) return;
        attempts++;
        const o: BookingOutcome = await STRATEGIES[strategy](db, { slotId: slot, patientId: s.patients[(w * 31 + k) % s.patients.length] ?? '', bookedBy: s.provider });
        extraAttempts += o.attempts - 1;
        if (o.kind === 'booked') bookings++;
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  return {
    strategy,
    contention: hot ? 'high' : 'low',
    slots: all.length,
    bookings,
    bookingsPerSec: Math.round(bookings / seconds),
    lostAttempts: attempts - bookings, // tried a slot someone else won
    optimisticRetries: extraAttempts,
    doubleBooked: await doubleBooked(db),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await withLabSchema(
    'ch17_booking',
    async (db) => {
      const s = await setupSlots(db, 200, 100);
      await db.query('DROP INDEX appointments_one_live_per_slot_idx'); // measure the strategies WITHOUT the floor
      const ex1 = [];
      for (const st of ['naive', 'atomic', 'forUpdate', 'optimistic'] as const) ex1.push(await raceOneSlot(db, s, st));
      const ex2 = [];
      for (const hot of [true, false]) for (const st of ['naive', 'atomic', 'forUpdate', 'optimistic'] as const) ex2.push(await loadRun(db, s, st, 16, hot));
      await db.query("CREATE UNIQUE INDEX appointments_one_live_per_slot_idx ON appointments (slot_id) WHERE status = 'booked'");
      const withFloor = await raceOneSlot(db, s, 'naive');
      return { ex1, ex2, withFloor };
    },
    { max: 24, upTo: CH17_SCHEMA },
  );
  console.log('Ch 17 Ex 1: 20 concurrent bookings of ONE open slot (the floor index dropped)\n');
  for (const r of out.ex1) console.log(`  ${r.strategy.padEnd(10)} confirmed to callers: ${String(r.confirmedToCallers).padStart(2)}   appointments: ${String(r.appointments).padStart(2)}   slot: ${r.slotStatus}   ${r.appointments === 1 ? 'PASS' : 'FAIL (double-booked)'}`);
  console.log(`\nCh 17 Ex 2: 16 workers book 200 slots (high contention: all chase the next open slot; low: disjoint slots)\n`);
  console.log('  strategy    contention  bookings/s  lost attempts  optimistic retries  double-booked slots');
  for (const r of out.ex2)
    console.log(`  ${r.strategy.padEnd(11)} ${r.contention.padEnd(11)} ${String(r.bookingsPerSec).padStart(10)}  ${String(r.lostAttempts).padStart(13)}  ${String(r.optimisticRetries).padStart(18)}  ${String(r.doubleBooked).padStart(19)}`);
  const f = out.withFloor;
  console.log(`\nthe floor restored, the NAIVE handler again: appointments ${f.appointments}, refused by appointments_one_live_per_slot_idx: ${f.refusedByFloor}, confirmed: ${f.confirmedToCallers}`);
}
