# ADR-017: Isolation level and concurrency control for bookings

- **Status:** Accepted (Ch 17)
- **Date:** 2026-11-29
- **Implemented in:** `src/db/tx.ts` (`withTransaction`, `withRetry`), `src/db/booking.ts` (the strategies), `src/modules/scheduling/postgres-slot-store.ts` (the API's booking on Postgres), `db/schema/pulsely/0008_appointments_and_on_call.sql` (the constraint floor), `src/db/pool.ts` (server-side timeouts)
- **Guarded by:** `tests/db/ch17-concurrency.test.ts`
- **Evidence:** `docs/chapters/evidence/chapter-17/` (`booking-race.txt`, `deadlock-and-skew.txt`)
- **Amends:** ADR-016 (the schedule for leaving memory)

## Context

"Book a slot" is one clinical act and two writes: the slot's state and the
appointment row. Until Ch 17 the API booked in one process's memory. That is
atomic per process (run-to-completion) and **wrong across instances**: measured,
two API instances each told a different patient **201** for `slot-0001`. Behind the
Ch 6 edge Pulsely runs two instances.

On Postgres, the naive read → check → write in a READ COMMITTED transaction
double-booked one slot **20 times out of 20 concurrent requests**, and **200 of 200
slots** under load. A transaction gives atomicity and durability; it does not give
the isolation this needs.

## Decision

**1. Read Committed (Postgres' default) plus an atomic conditional `UPDATE`:**

```sql
UPDATE appointment_slots SET status = 'booked', booked_patient_id = …, version = version + 1
 WHERE api_id = $1 AND status = 'open' AND deleted_at IS NULL
 RETURNING id;        -- 1 row: we won; 0 rows: taken
-- then, in the same transaction:
INSERT INTO appointments (slot_id, patient_id, booked_by, booked_at) VALUES (…);
```

The check lives inside the write, so two copies cannot both pass it.
`SELECT … FOR NO KEY UPDATE` is reserved for booking paths whose decision needs
several columns and real logic before the write (`bookForUpdate`).

**2. A constraint floor beneath every strategy:** the partial unique index
`appointments_one_live_per_slot_idx ON appointments (slot_id) WHERE status = 'booked'`.
Measured, it holds even under the naive handler: 1 appointment, 19 refusals (23505).

**3. Optimistic `version` checks are for low-contention edits,** such as concurrent
charting (encounters' `note_version`; the API's `If-Match`). They are not used for
a hot slot. Measured at high contention: 1,481–1,517 retries per 200 bookings, and
the lowest throughput.

**4. Write skew is handled per invariant:**

- If the invariant can be expressed as a constraint or a materialized counter row
  with a `CHECK`, do that.
- Otherwise lock the counted rows (`FOR UPDATE`).
- Otherwise escalate *that* transaction to **SERIALIZABLE** with the bounded retry.

Never raise the global default.

**5. Operating rules:**

- **One connection per transaction.** `withTransaction` checks out the client; a
  transaction never runs on `pool.query`.
- **Bounded retry** of the *whole* transaction for `40001` and `40P01` only: max 5
  attempts, full-jitter exponential backoff (`withRetry`).
- **Lock ordering.** When a transaction locks several rows of one table, it locks
  them in ascending id order. Measured: opposite orders deadlock (40P01 after
  `deadlock_timeout`, ~1.1 s); a consistent order queues in ~218 ms.
- **Server-side guards on every pool:** `idle_in_transaction_session_timeout = 5 s`,
  `statement_timeout = 30 s`.
- **No external side effects inside a transaction.** The clearinghouse call stays
  outside it (Ch 25–26: the outbox).
- **The serialization-failure rate is a monitored metric** (Ch 34). A rising rate
  means a hotspot to redesign, not a reason to retry harder.
- **Shared startup work is serialized** with a transaction-scoped advisory lock.
  Measured: two instances booting together raced on the reference-data seed (a
  conflict on an index the `ON CONFLICT` didn't arbitrate).

## Alternatives considered

- **Global SERIALIZABLE.** Rejected: SSI tracking and aborts on every transaction,
  when only specific multi-row invariants need it. Measured where it helps: the on-call
  write skew.
- **An in-process mutex around the booking endpoint.** Rejected: it is the in-memory
  store's behaviour, correct in one process and double-booking across two (measured).
- **Optimistic `version` for bookings.** Rejected for the hot path: the most retries
  and the lowest throughput at high contention. Kept for charting.
- **`SELECT … FOR UPDATE` as the default.** Equivalent in correctness and close in
  throughput (436 vs 471 bookings/s high-contention; 4,983 vs 5,884 low). It costs one
  more round trip, and the atomic `UPDATE` keeps the check impossible to separate
  from the write. Kept for complex decision paths.
- **Only the constraint floor** (naive handler + unique index). Rejected as the
  *strategy*: it turns 19 of 20 attempts into errors to interpret. It stays as the
  floor that catches a wrong handler.

## Consequences

- With `PULSELY_SCHEDULING_STORE=postgres`, booking is correct across any number of
  instances. Measured: 12 concurrent PUTs across two instances gave one 201, same-patient
  retries 200, the other patient 409, one appointment; concurrent cancels gave one 204
  and one 404.
- The scheduling port is async. All three transports await it; the in-memory adapter
  remains the default for tests and single-instance labs.
- The v1 contract's handle ids (`slot-0001`, `p-1001`) are mapped by `api_id`
  columns. Opaque patient ids wait for a v2 contract (ADR-016, IDOR note).
- **ADR-016's schedule changes.** Ch 17 moved the *scheduling* aggregate (slots and
  appointments), the one whose concurrency this chapter solves. Patients (beyond the
  reference rows the scheduling port loads) and encounters move in Ch 19, where their
  queries get index decisions from `EXPLAIN`. Claims stay with Ch 25–26.

## Status

Accepted. Revisit in Ch 19 (lock monitoring with `pg_locks`/`pg_stat_activity`;
encounters move), Ch 25–26 (claims' exactly-once with idempotency keys and the
outbox), Ch 29 (a hot provider's slots: batch reservation or sharding), Ch 34 (the
serialization-failure metric).
