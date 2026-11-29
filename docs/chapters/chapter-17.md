# Chapter 17: Transactions, ACID, Isolation & Concurrency Anomalies

> **Book source:** `references/handbook/docs/part-4-data-and-storage/ch17-transactions-acid-isolation.md` · **Tag:** `chapter-17`
> **Pulsely stage:** **Booking is correct under concurrency, across instances.** The scheduling aggregate (slots + appointments) moved to Postgres behind an async port (`PULSELY_SCHEDULING_STORE=postgres`). Booking is an atomic conditional `UPDATE` plus the appointment insert in one READ COMMITTED transaction, over a partial-unique-index floor. The double-booking race, a deadlock and write skew are reproduced and fixed with measured trade-offs. ADR-017.

## 1. Learning objectives

- Separate the four ACID letters. A transaction buys atomicity and durability; it
  does **not** buy the isolation a read-check-write needs.
- Name and reproduce the anomalies: lost update and write skew here; dirty read,
  non-repeatable read and phantom by definition.
- Know what each isolation level prevents, **in Postgres** (RR is snapshot isolation).
- MVCC: versions, snapshots taken per statement (RC) or per transaction (RR), and
  row locks for write/write conflicts.
- Choose concurrency control per operation: an atomic conditional write,
  `FOR UPDATE`, an optimistic version, a constraint, or Serializable with retries.
  Operate it: one connection per transaction, bounded jittered retries, lock
  ordering, timeouts.

## 2. Core concepts (in my own words)

- **Two correct executions can interleave into a wrong result.** No line of the naive
  handler is wrong; the defect lives between two copies of it. Measured: 20
  concurrent bookings of one slot produced **20 appointments**.
- **"Wrapped in a transaction" is not "safe".** The naive handler *was* in a
  transaction (READ COMMITTED). Atomicity and durability held; isolation was weak,
  and the default left the race open.
- **Move the check into the write.** `UPDATE … WHERE status = 'open'` lets the row
  lock and the predicate decide together; `rowCount` tells you who won.
- **Lost update and write skew differ.** Lost update is the same row, fixed by a
  lock or an atomic write. Write skew is different rows that together break a rule;
  it needs a constraint, a lock on the counted rows, or Serializable. Measured:
  RC and RR both let two sign-offs leave nobody on call.
- **Correctness lives where the shared state lives.** Two API instances with
  in-memory slots both answered 201 to two different patients. The database is the
  only thing they share.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 16):** the physical model (slots with `status` + `version`, encounters
  with `note_version`), labs and tests on the lab Postgres; the API's scheduling in
  memory (correct per process, per the Ch 10 note in `domain/slots.ts`).
- **This chapter adds:**
  - **Migration 0008:**
    - `appointments`, whose partial unique index (one live booking per slot) is the floor;
    - `api_id` on patients and slots, mapping the v1 contract's handle ids;
    - `providers.on_call`.
  - **`src/db/tx.ts`:** `withTransaction` (one checked-out connection, an allow-listed
    isolation level, a broken connection is destroyed) and `withRetry` (40001/40P01
    only, bounded, full jitter).
  - **`src/db/booking.ts`:** the four strategies.
  - **`src/db/pool.ts`:** `idle_in_transaction_session_timeout` and `statement_timeout`
    on every connection.
  - **The scheduling port:**
    - `SlotStore` with `InMemorySlotStore` and `PostgresSlotStore`;
    - `SchedulingService` is async and judges a lost race against the winner (idempotent PUT);
    - the three transports await it;
    - `PULSELY_SCHEDULING_STORE` / `PULSELY_DB_SCHEMA` env;
    - a boot check that 0008 is applied, and concurrency-safe reference-data loading.
  - **Labs:** `labs/ch17/booking-race.ts` (Ex 1–2), `labs/ch17/deadlock-and-skew.ts`
    (Ex 3–4). **Tests:** `tests/db/ch17-concurrency.test.ts`.
  - **ADR-017;** ADR-016's schedule amended.
- **Stays deferred:**
  - Claims' exactly-once submission, which needs idempotency keys and the outbox
    (Ch 25–26).
  - Patients' and encounters' move (Ch 19).
  - Lock monitoring with `pg_locks` / `pg_stat_activity` and MVCC bloat (Ch 19).
  - `SKIP LOCKED` queues (Ch 26). Hot-provider scaling (Ch 29).

## 4. Implementation details

### Files created or modified

| Area | Files |
|---|---|
| schema | `db/schema/pulsely/0008_appointments_and_on_call.sql` |
| db layer | `src/db/{tx,booking}.ts`, `src/db/pool.ts` (timeouts) |
| scheduling port | `src/modules/scheduling/{slot-store,postgres-slot-store}.ts`, `scheduling.service.ts` (async), `scheduling.module.ts`, `src/modules/compose.ts`, `src/v1/{app,resources,bootstrap,env}.ts`, `src/nest/{core.module,tokens}.ts` |
| labs | `labs/ch17/{booking-race,deadlock-and-skew}.ts` |
| tests | `tests/db/ch17-concurrency.test.ts` (6) |
| docs | `docs/adr/ADR-017-isolation-and-concurrency-control-for-bookings.md`, ADR-016 amended |

### Code walkthrough (non-obvious decisions)

- **The naive handler runs in a transaction on purpose.** It shows that the bug
  survives `BEGIN … COMMIT` at READ COMMITTED. The second UPDATE waits for the first
  row lock, then proceeds without re-checking.
- **`SELECT … FOR NO KEY UPDATE`, not `FOR UPDATE`** in `bookForUpdate`. The booking
  changes non-key columns, so the weaker lock lets concurrent FK checks against the
  slot (an appointment insert) proceed.
- **A lost race is judged against the winner.** `SchedulingService.book` treats
  `won: false` by looking at who holds the slot: the same patient gets 200 (the PUT
  was idempotent all along), anyone else gets 409. That keeps Ch 10's PUT semantics
  intact under a race.
- **Reference data is loaded at every boot, serialized by an advisory lock.** The
  seed is idempotent, but two instances booting together are concurrent writers like
  any other. The first version failed on an index its `ON CONFLICT` didn't arbitrate.
- **The in-memory adapter stays the default.** The conformance suites and the edge
  drill don't need a database; the Postgres adapter is switched on by config and
  proven by its own tests.

## 5. How to reproduce

```bash
export DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely
npm run db:migrate
npx tsx labs/ch17/booking-race.ts                 # Ex 1 + Ex 2
npx tsx labs/ch17/deadlock-and-skew.ts            # Ex 3 + Ex 4
PULSELY_SCHEDULING_STORE=postgres npm run start:nest   # the API's booking on Postgres
npx vitest run tests/db/ch17-concurrency.test.ts
```

## 6. Verification & results (raw output in `evidence/chapter-17/`)

- `npm test`: **352/352**, three consecutive runs (6 new tests against the lab
  Postgres). The Ch 17 file also passed 6/6 in three runs on its own. Typecheck,
  Spectral and the boundary audit (risk 0) are clean.

### Ex 1: the failing test first (`booking-race.txt`)

```
20 concurrent bookings of ONE open slot (the floor index dropped)
  naive      confirmed to callers: 20   appointments: 20   slot: booked   FAIL (double-booked)
  atomic     confirmed to callers:  1   appointments:  1   slot: booked   PASS
  forUpdate  confirmed to callers:  1   appointments:  1   slot: booked   PASS
  optimistic confirmed to callers:  1   appointments:  1   slot: booked   PASS
the floor restored, the NAIVE handler again: appointments 1, refused by appointments_one_live_per_slot_idx: 19
```

### Ex 2: the three fixes under load (16 workers, 200 slots; two runs agree within ~10%)

| strategy | contention | bookings/s | lost attempts | optimistic retries | double-booked |
|---|---|---|---|---|---|
| naive | high | 2,585 | 337 | 0 | **200** |
| atomic | high | **471** | 1,829 | 0 | 0 |
| forUpdate | high | 436 | 1,585 | 0 | 0 |
| optimistic | high | 387 | 1,831 | **1,481** | 0 |
| atomic | low | **5,884** | 0 | 0 | 0 |
| forUpdate | low | 4,983 | 0 | 0 | 0 |
| optimistic | low | 5,099 | 0 | 0 | 0 |

- *High contention:* every worker chases the next open slot.
- *Low contention:* each worker books its own slots.
- *Lost attempts:* tries on a slot someone else won.

The book's prediction holds. Atomic and `FOR UPDATE` win on the hot row. Optimistic
thrashes there (≈7 retries per booking) and is competitive only when conflicts are
rare. Naive is "fast" because it never waits, and it double-booked every slot.

### Ex 3: deadlock (`deadlock-and-skew.txt`)

```
opposite order (A→B vs B→A):              40P01 / committed   (1111 ms: deadlock_timeout, then a victim)
consistent order (lower id first, both):  committed / committed   (218 ms: the second simply waits)
```

### Ex 4: write skew: both on-call providers sign off at once

```
Read Committed                                     signed off / signed off       →  on call: 0 ✗
Repeatable Read (snapshot)                         signed off / signed off       →  on call: 0 ✗
Serializable, no retry                             aborted 40001 / signed off    →  on call: 1 ✓ (and a 500 for one user)
Serializable + bounded retry                       signed off / refused: …       →  on call: 1 ✓ (retries 1)
Read Committed + FOR UPDATE on the counted rows    signed off / refused: …       →  on call: 1 ✓
Read Committed + materialized counter (CHECK ≥ 1)  signed off / aborted 23514    →  on call: 1 ✓
```

Postgres RR is snapshot isolation. It blocks phantoms, as the vendor note says,
and still lets write skew through.

### The API across two instances (`ch17-concurrency.test.ts`)

- **In memory:** two instances, `slot-0001`, patients p-1001 and p-1003 → **201 and 201**.
- **On Postgres:** 12 concurrent PUTs split across both instances gave **one 201**;
  p-1001's other PUTs got 200 (idempotent), p-1003's got 409, and there is exactly
  **one appointment** row. Both instances read the same booking. Concurrent DELETEs
  from both gave **204 and 404**.

The real service (`npm run start:nest`, `PULSELY_SCHEDULING_STORE=postgres`) books
(201), refuses another patient (409), lists the slot as unavailable, and cancels (204).

## 7. Exercise solutions

1. **The failing test** (`raceOneSlot('naive')`): asserted to double-book before any
   fix is trusted.
2. **Three fixes:** `bookAtomic`, `bookForUpdate`, `bookOptimistic` (bounded retry),
   each passing the same race, measured at high and low contention (§6).
3. **Deadlock:** opposite lock orders → 40P01; ascending-id order → none. The rule is
   in ADR-017.
4. **Write skew:** RR breaks the rule; Serializable aborts one (40001) and the
   retried transaction refuses. The same invariant also holds with `FOR UPDATE` on
   the counted rows and with a materialized counter row whose `CHECK` the engine
   enforces.
5. **ADR-017:**
   - **Decision:** Read Committed + atomic conditional `UPDATE`; `FOR UPDATE` for
     multi-column decisions; a unique-index floor.
   - **Rejected:** global Serializable, an in-app mutex, optimistic for the hot path.
   - **Operations:** bounded retries for 40001/40P01, lock ordering, timeouts, and
     the serialization-failure rate as a metric.

## 8. Common pitfalls (observed)

- **A cold pool hid the race.** The first "must fail" test booked once: twenty
  transactions on freshly opened connections started staggered and barely
  overlapped. Warming the pool and a realistic gap made all 20 overlap (and all 20
  double-book). A concurrency test must be adversarial about timing.
- **Idempotent isn't concurrency-safe.** Two instances seeding at boot raced
  (`providers_npi_key`), because `ON CONFLICT (handle)` arbitrates only its own index.
  Fixed with an advisory transaction lock and target-less `ON CONFLICT DO NOTHING`.
- **tsx runs code with type errors.** A missing argument (TS2554) made every
  no-retry write-skew run "abort", and the first output was wrong. Lab numbers count
  only after a clean typecheck.
- **The book's pitfalls, reproduced:** read-then-write lost update; Serializable
  without retries (the 40001); inconsistent lock order (the 40P01); RR ≠
  Serializable (write skew).

## 9. Engineering trade-offs

- **Atomic `UPDATE` vs `FOR UPDATE`:** equivalent correctness, measured within
  ~10–15%. The atomic form can't be split apart by a refactor; `FOR UPDATE` allows
  arbitrary logic under the lock.
- **Pessimistic vs optimistic:** decided by measured contention per operation, so
  slots are pessimistic and charting is optimistic.
- **Constraint vs isolation:** the unique-index floor costs nothing per booking and
  catches handler bugs; isolation levels are for invariants no constraint can state.
- **Per-process memory vs a shared database:** the memory adapter is fast and
  dependency-free, and wrong as soon as there are two instances. It stays only as the
  test and single-instance default.

## 10. Known limitations

- Two contracts remain open from Ch 16 (claims' legacy pair; slots' `provider_id`
  handle). The scheduling port writes both `provider_id` and `provider_ref` via the
  Ch 16 sync trigger.
- **The memory adapter is still the default**, so the Ch 6 edge's two instances
  still double-book unless started with `PULSELY_SCHEDULING_STORE=postgres`. The edge
  doesn't reach the lab database yet (Ch 36 puts both on one network).
- Claims are still submitted from memory (Ch 25–26).
- No metric export for serialization failures yet (Ch 34).
- A hot provider's slots serialize on one row each. Batch reservation or sharding is Ch 29.

## 11. ADRs

- **ADR-017 (new):** isolation and concurrency control for bookings.
- **ADR-016 amended:** scheduling moved in Ch 17; patients and encounters move in Ch 19.

## 12. Differences from the book

- **`status` instead of `capacity`:** a Pulsely slot has one seat, so `status = 'open'`
  is the book's `capacity >= 1`, and the appointment row is the book's `appointments`
  insert.
- **The constraint floor is added** (a partial unique index); the book recommends
  "constraint first" in §7 and the ADR keeps both layers.
- **Write skew uses `providers.on_call`** (the book's Mara/Nils example), and the
  materialized-constraint alternative is implemented as a trigger-maintained counter
  row with a `CHECK`.
- **The API move** (the scheduling port on Postgres, two instances) goes beyond the
  book's exercises; it is the Pulsely increment the chapter header names.
