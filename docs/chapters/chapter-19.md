# Chapter 19: PostgreSQL Deep Dive (Planner, Indexes, MVCC Ops, Production Tuning)

> **Book source:** `references/handbook/docs/part-4-data-and-storage/ch19-postgresql-deep-dive.md` · **Tag:** `chapter-19`
> **Pulsely stage:** **Encounters and patient reads on Postgres, indexed from EXPLAIN, pooled.** The encounter and patient-directory ports have Postgres adapters (`PULSELY_CLINICAL_STORE=postgres`): keyset pages in SQL, a compare-and-swap PUT, a care-team-scoped note search (contract 1.4.0). A production-shaped load ranked the API's statements in `pg_stat_statements`; `EXPLAIN` chose an ESR composite, a partial index and a query shape, shipped as a no-transaction `CREATE INDEX CONCURRENTLY` migration. PgBouncer runs in transaction mode in front of Postgres. A TEXT → numeric retype is done by expand-contract under live traffic. ADR-019a/b.

## 1. Learning objectives

- Run the diagnostic loop:
  1. `pg_stat_statements` by total time;
  2. `EXPLAIN (ANALYZE, BUFFERS)` with real parameters;
  3. find the dominant node, and estimated vs actual rows;
  4. fix the right thing;
  5. re-measure.
- Order composite indexes by ESR. Know when partial, expression and GIN indexes apply, and
  that **an index alone may not change the plan**.
- Find and fix a misestimate from correlated columns (`CREATE STATISTICS`), and know which
  kind of statistic fits which correlation.
- Operate MVCC:
  - dead tuples and bloat;
  - VACUUM vs VACUUM FULL;
  - the long-transaction invariant;
  - autovacuum per table;
  - the XID clock;
  - who blocks whom.
- Ration connections: transaction-mode PgBouncer, sized from cores, and what it forbids.
- Change schema without downtime: expand → dual-write → batched backfill → switch reads →
  contract, all under `lock_timeout`.

## 2. Core concepts (in my own words)

- **The plan is the truth, not the SQL.** The same 20-row timeline cost 6,383 page touches
  or 111, decided by an index, a query shape and one cost setting.
- **An index you add may not be the index the plan uses.**
  - The ESR composite alone (phase B) changed nothing for the timeline: the planner still
    joined all 500 of the patient's rows before the LIMIT.
  - The fix needed the query to take each patient's top n through the index first.
  - It also needed `random_page_cost` that matches an SSD.
- **Most "misestimates" here weren't stale statistics.**
  - **Join parameters.** The planner estimates rows per patient from `n_distinct` when the
    patient arrives through a join parameter, so chronic-care patients look like average
    ones (×25).
  - **Correlated columns.** Correlated columns multiply into ×919 underestimates.
  - **Which statistic.** `dependencies` statistics only capture *exact* dependencies; a 90%
    correlation needs a multivariate MCV list.
- **A correct estimate isn't automatically a faster plan.** After the MCV fix, a LIMIT query
  got 7× slower (0.4 → 2.8 ms). The planner, now believing 900 matches, walked an index
  hoping to find 20 early. Step 5 of the loop, re-measure, is not optional.
- **MVCC leaves corpses, and anyone's snapshot can keep them.**
  - **Bloat.** Three lifecycle UPDATEs grew a table 3.9×.
  - **The invariant.** One idle REPEATABLE READ transaction kept 200,000 dead tuples
    unremovable. In the parallel test suite, another file's transaction did the same to mine.
- **Connections are processes.** 17 server connections through PgBouncer did the work of
  99 direct ones (±3%) and refused nobody; direct, 5,548 requests were refused.
- **Safe DDL is about locks.**
  - **Naive.** A single `ALTER COLUMN TYPE` stalled every read and write for 2.7 s.
  - **Lock queues.** An `ADD COLUMN` waiting behind a report made a chart read wait 2.8 s
    (it queued behind the queued DDL).
  - **The safe way.** With `lock_timeout` it failed fast instead. The expand-contract path's
    worst read stall was 46 ms.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed:**
  - the physical model (0001–0008) and scheduling on Postgres (Ch 17);
  - Ch 18's index predictions;
  - the in-memory `ClinicalStore` and v0 `Store` behind the encounter and patient use cases.
- **This chapter adds:**
  - **Ports and adapters:**
    - `EncounterStore` (async; keyset `page`, compare-and-swap `replace`, `upcoming` /
      `upcomingByPatient`) with in-memory and Postgres adapters;
    - `PatientDirectory` with in-memory and Postgres adapters;
    - `EncountersService`, `PatientsService`, `SearchService` and the GraphQL repos are now async;
    - every transport (node:http, Express, Nest) awaits them.
  - **Paging in the store:** `pageVia`, so the database does the keyset seek. A lost race
    on PUT or sign is a **412**, enforced by the store's CAS, not by run-to-completion.
  - **Contract 1.4.0:** `GET /v1/encounters?q=` (note search, scoped to what the list would show).
  - **ADR-018 applied to encounters:** newly scheduled encounters get UUIDv4 ids (seeds keep
    their deterministic ids); paging was already `(createdAt, id)`.
  - **Migrations:**
    - **0009:** `lab_order_id`, `created_by` (FK `NOT VALID`).
    - **0010:** no-transaction: VALIDATE the FK; the ESR composite and the partial index
      built CONCURRENTLY; the redundant `(patient_id)` index dropped.
    - **0011:** per-table autovacuum on `encounters` and `claims`.
  - **Migration runner:**
    - one transaction per migration;
    - `-- pulsely:no-transaction` files run statement by statement;
    - `lock_timeout` 5 s and `statement_timeout` 15 min;
    - a session advisory lock so only one runner works at a time.
  - **`src/db/reference-data.ts`:** shared, serialized boot seeding, plus the worklist seed
    for Postgres.
  - **`src/db/vitals.ts`:** long transactions, blocked sessions, table health, XID age (the
    Ch 17 carry-in).
  - **Lab infrastructure:**
    - `pg_stat_statements` preloaded, `track_io_timing` on;
    - `random_page_cost=1.1`;
    - **PgBouncer 1.25.2** (new tech, per ROADMAP) with a mounted config.
  - **Config:**
    - `PULSELY_CLINICAL_STORE` and `PULSELY_DB_POOLER`;
    - one application pool per instance;
    - `createPool({ pooler: 'pgbouncer' })` sends no startup options.
  - **Labs:** `labs/ch19/{workload,index-from-explain,misestimate,pooling,expand-contract,mvcc-ops}.ts`.
  - **Tests:** `tests/db/ch19-{clinical-store,postgres-ops,pooling}.test.ts` (14).
  - **Every chapter's labs and tests now pin their schema version** (`CH16_SCHEMA`…`CH18_SCHEMA`), see §8.
  - **ADR-019a, ADR-019b.**
- **Stays deferred:**
  - claims on Postgres, with their indexes (Ch 25–26);
  - the GIN / stored `tsvector` for note search (Ch 22);
  - read replicas and failover (Ch 23–24);
  - Little's law (Ch 30);
  - metrics and alerts for the vitals (Ch 34);
  - PgBouncer in deployment (Ch 36);
  - large care-team panels (Ch 29).

## 4. Implementation details

### Files created or modified

| Area | Files |
|---|---|
| ports | `src/modules/encounters/{encounter-store,postgres-encounter-store}.ts`, `src/modules/patients/{patient-directory,postgres-patient-directory}.ts` |
| services | `encounters.service.ts`, `patients.service.ts`, `search.service.ts`, `scheduling.service.ts` (await), `claims/infra/adapters.ts` (await) |
| transports | `src/v1/resources.ts`, `src/modules/{encounters,patients,search,claims}/*.module.ts`, `src/v1/graphql/{backend,schema,handler}.ts`, `src/modules/shared/paging.ts` (`pageVia`) |
| wiring | `src/v1/{app,bootstrap,env}.ts`, `src/modules/compose.ts`, `src/nest/{core.module,tokens}.ts`, `src/v1/domain/ids.ts` (v4) |
| db | `src/db/{migrate,pool,reference-data,vitals}.ts`, `db/schema/pulsely/0009…0011` |
| contract | `api/openapi.yaml` 1.4.0 (`q`) |
| lab infra | `infrastructure/lab/compose.yaml`, `infrastructure/lab/pgbouncer/{pgbouncer.ini,userlist.txt}` |
| labs | `labs/ch19/*.ts`; Ch 16–18 labs pinned to their schema |
| tests | `tests/db/ch19-*.test.ts`; Ch 16–18 DB tests pinned; Ch 14 hexagonal test unchanged |
| docs | `docs/adr/ADR-019a-…`, `ADR-019b-…`, this file, `evidence/chapter-19/` |

### Code walkthrough (non-obvious decisions)

- **The port contract test compares adapters, not expectations.** The same 30 encounters,
  with deliberate ties on `createdAt` and `scheduledFor`, go through the in-memory adapter
  (the reference every earlier test pins) and through Postgres in both query shapes.
  - **What is compared:** every page of every order, the search, the CAS outcomes and the
    worklist queries.
  - **How strictly:** `toEqual` on the whole result.
- **The CAS lives in the store; the If-Match check stays in the adapter.**
  - **The adapter** still answers 412/428 early, from the version it read.
  - **The store's** `UPDATE … WHERE note_version = $expected` is what guarantees it when
    another request or instance wrote in between.
  - **Measured:** 10 concurrent PUTs with the same If-Match over two instances gave one 200
    and nine 412.
- **Millisecond timestamps by construction.**
  - **The invariant:** cursor keys are epoch ms, so the adapter writes the app clock's values,
    never `now()`.
  - **Where it bit:** the scale loader also truncates to ms. A µs timestamp would page wrong
    at the boundary row.
- **Recording real statements for EXPLAIN.**
  - **Why:** `pg_stat_statements` normalizes literals into parameters (even `'english'` and
    the status IN-list), so its text can't be explained with the app's values.
  - **How:** the lab wraps the pool's `query`, records each distinct raw statement with its
    first parameters, and matches them by query identifier (`EXPLAIN (VERBOSE)`).
  - **Two bugs fixed along the way:**
    - the identifier must be read from TEXT output, because JSON rounds a 64-bit id past 2^53;
    - recording must stop before explaining, because the first version recorded its own
      EXPLAINs and grew the heap to 3.5 GB.
- **Phases start equal.**
  - **The confound:** the load creates encounters for p-1001, and the write-cost probe rolls
    back 20,000 inserts. An early run let both accumulate; the "after" phases looked worse
    than the "before" (a bitmap returned 20,500 TIDs for 500 live rows).
  - **The fix:** every phase now deletes load-created rows and VACUUMs first.
- **Pinned planner settings per phase.** Each phase's pool sets `random_page_cost` on
  connect, so the comparison doesn't depend on the server's configured value.

## 5. How to reproduce

```bash
docker compose -f infrastructure/lab/compose.yaml up -d      # Postgres (pg_stat_statements, rpc 1.1) + PgBouncer :6432
DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely npm run db:migrate   # direct, never through PgBouncer
npx tsx labs/ch19/index-from-explain.ts    # Ex 1 (~6 min; CH19_SECONDS=10 for a quick run)
npx tsx labs/ch19/pooling.ts               # Ex 2 (run ALONE: exhausts max_connections on purpose)
npx tsx labs/ch19/expand-contract.ts       # Ex 3
npx tsx labs/ch19/misestimate.ts           # Ex 4
npx tsx labs/ch19/mvcc-ops.ts              # bloat, the long-transaction invariant, blocking, XID age
# the API on Postgres, through PgBouncer:
DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:6432/pulsely PULSELY_DB_POOLER=pgbouncer \
  PULSELY_CLINICAL_STORE=postgres PULSELY_SCHEDULING_STORE=postgres npm run start:v1
npx vitest run tests/db/ch19-*.test.ts
```

## 6. Verification & results (raw output in `evidence/chapter-19/`)

- **`npm test`: 377/377** (14 new).
  - **Run history:** 8 consecutive green full runs after the last code change (5, then the
    final 3× verification). Earlier runs surfaced two intermittent failures, both fixed (§8):
    - the MVCC test's own horizon assumption;
    - a Ch 16 test timing out behind 0010's CONCURRENTLY.
  - **Checks:** typecheck, build, Spectral (contract 1.4.0) and the boundary audit (src risk 0) are clean.
- **Environment:**
  - Postgres 16.16 in Docker on an M3 (8 CPUs and 8 GB to the VM), `shared_buffers` 128 MB;
  - PgBouncer 1.25.2;
  - load from Node 26 on the host, through the real API (node:http, Postgres ports).

### Ex 1: index from EXPLAIN (`index-from-explain.txt`; 1M encounters, 8 clients × 30 s per phase)

| phase | req/s | timeline mean / pages | care-team list | worklist | note search |
|---|---|---|---|---|---|
| A. 0009, first shape, rpc 4 | 1,138 | 3.04 ms / 6,383 | 5.07 ms / 11,354 | 1.85 ms / 3,125 | 11.8 ms |
| B. + 0010 indexes, same shape | 1,133 | 3.24 ms / 6,366 | 5.42 ms / 11,324 | **0.15 ms / 216** | 12.4 ms |
| C. + top-N shape | 1,158 | 1.89 ms / 1,642 | 3.05 ms / 2,865 | — | 15.6 ms |
| D. + random_page_cost 1.1 (shipped) | **1,528** | **0.11 ms / 111** | **0.14 ms / 138** | 0.14 ms / 132 | 6.1 ms |
| E. D + GIN on to_tsvector(note) | 1,532 | 0.11 ms / 111 | 0.15 ms / 138 | | GIN **scanned 0 times** |

- **Ranking:** the top 5 in A, and their plans, are in ADR-019a. In A every one of them made
  2,400–11,400 page touches per call to return ~20 rows.
- **Migration 0010** applied in 1.0 s on the loaded table (CONCURRENTLY, no-transaction).
- **Write cost** (20k encounter inserts, rolled back): 354 ms / 11.3 MB WAL (A) → 428 ms / 12.3 MB (D).
  With the GIN: 801 ms / 18.7 MB.
- **Whole-table note search:** 78.7 ms with the GIN vs 2,606 ms with a sequential scan.
- **`idx_scan` lies:** `encounters_provider_schedule_idx` showed 214,924 scans but appears
  in no plan. A bare `EXPLAIN` of a join on `provider_id` adds 2 (the planner's min/max probes).

### Ex 2: pool and prove it (`pooling.txt`; 12 pods × a 20-connection pool)

| | tx/s | errors | p50 / p99 | server connections |
|---|---|---|---|---|
| A. direct (240 wanted, `max_connections` 100) | 3,491 | **5,548 × 53300** | 19.3 / 125.7 ms | 99 |
| B. PgBouncer, transaction mode, pool 17 | 3,497 | **0** | 66.9 / 115.7 ms | **17** (`cl_waiting` 223) |
| B2. direct, 80 connections | 3,386 | 0 | 17.5 / 95.8 ms | 80 |

- **Named prepared statements:** 425/500 with `max_prepared_statements = 0` (75 ×
  `prepared statement … already exists`), 500/500 with 200.
- **Session leak:** client A's `SET statement_timeout = '7ms'` → client B saw `7ms`, and its
  `pg_sleep(0.05)` was cancelled.

### Ex 3: expand-contract retype (`expand-contract.txt`; 2,000,000 readings, concurrent reader + writer)

- **Baseline:** read p50 0.8 ms, read max 3.8 ms, write max 44.3 ms.
- **The single step:**
  - first try: failed after 10 ms (23502, NOT NULL vs unparseable values), and rolled back;
  - with `DROP NOT NULL`: **2,716 ms under ACCESS EXCLUSIVE**;
  - reader and writer stalled up to **2,700 ms**.
- **DDL behind a 3 s report:**
  - without `lock_timeout`: applied after 3,016 ms, and an ordinary chart read **waited 2,816 ms**;
  - with `lock_timeout = 500ms`: failed after 509 ms, and the read took 308 ms.
- **Expand → contract, all under traffic:**
  - EXPAND 1 ms (rollback by DROP 1 ms, re-expand 1 ms);
  - dual-write deployed / rolled back / redeployed;
  - **2,000,534 rows backfilled in 201 batches** (slowest 194 ms);
  - **0 mismatches**; 14,041 non-readings kept NULL and listed (`"n/a"` ×3,954, `""` ×2,046, `"67 bpm"` ×185, …);
  - ~2M dead tuples left for VACUUM;
  - reads switched / rolled back / switched;
  - contract: `DROP NOT NULL` 1 ms, `DROP COLUMN` 2 ms.
  - **Worst read during all of it: 46 ms, writes 112 ms, 0 errors.**

### Ex 4: the misestimate (`misestimate.txt`; 1M synthetic claims, 1,000 payers × 1,000 procedure codes, ~90% one signature code each)

| statistics | estimated / actual rows | duplicate-billing self-join | the LIMIT query |
|---|---|---|---|
| per-column only | 1 / 919 | **656 ms** (nested loop re-runs a BitmapAnd 919×) | 0.4 ms |
| `dependencies, ndistinct` | 51 / 919 (learned degree 0.05) | 58.7 ms (adds `Materialize`) | 0.4 ms |
| `mcv`, `SET STATISTICS 1000` | **970 / 919** | 58.5 ms | **2.8 ms** (now walks the `billed_on` index) |

Pulsely's own case: `observations (loinc_code, unit)`. The unit is determined by the code,
an exact dependency, so `dependencies` fixes it: 79,096 → 201,433 estimated, vs 200,175 actual.

### MVCC operations (`mvcc-ops.txt`; 200,000 synthetic claims)

| step | result |
|---|---|
| 3 lifecycle UPDATEs | 13 → 50.5 MB (3.9×) |
| VACUUM | 50.5 MB stays (space reusable); the next UPDATE reused it |
| VACUUM FULL | 11.5 MB in 132 ms under ACCESS EXCLUSIVE |
| an idle REPEATABLE READ snapshot | `200000 are dead but not yet removable` → after COMMIT, `200000 removed` |
| a row-lock wait | `blockedSessions()` names the waiting pid, 416 ms, and the blocker's statement |
| autovacuum trigger on 200k rows | 40,050 dead tuples at scale 0.2; 4,050 at 0.02 |
| `age(datfrozenxid)` | 179,944 (warn at 200,000,000) |

## 7. Exercise solutions

1. **Index from EXPLAIN (ADR-019a):** `labs/ch19/index-from-explain.ts`, `workload.ts`, migration 0010.
   - **Adopted:** the composite (ESR) and the partial index, both justified. The GIN was
     measured and **not adopted** (§12).
2. **Pool and prove it (ADR-019b):** PgBouncer in `infrastructure/lab`, `labs/ch19/pooling.ts`,
   `createPool({ pooler })` and the env rule.
3. **Expand-contract for real:** `labs/ch19/expand-contract.ts`. The retype is done on a copy
   with each step's rollback exercised. The small-scale version is asserted in `tests/db/ch19-postgres-ops.test.ts`.
4. **Induce and fix a misestimate:** `labs/ch19/misestimate.ts`, asserted at small scale in the same test file.

## 8. Common pitfalls (observed here)

- **Startup options through PgBouncer are refused,** including `search_path` (Postgres 16
  doesn't report it, so PgBouncer can't track it). The schema becomes the role's; the guards
  come from `connect_query`.
- **A session `SET` leaks to the next client** in transaction mode (measured).
- **"Wrong" numbers from my own lab, twice:**
  - rolled-back inserts left 20,000 dead index entries that every later phase scanned;
  - load-created rows grew the measured patient between phases.
  - Every phase now starts from the same, vacuumed state.
- **64-bit query ids through JSON lose precision,** so they matched nothing until read from TEXT output.
- **Recording statements while explaining them** recorded the EXPLAINs too: an unbounded loop and a 3.5 GB heap.
- **`CREATE INDEX CONCURRENTLY` waits for every older transaction in the database.**
  - **Where it showed:** in the parallel test suite, a Ch 16 test's fresh-schema setup through
    0010 outlasted its 5 s timeout.
  - **The fix:** the Ch 15 convention extended: Ch 16, 17 and 18 labs and tests pin the schema
    version they teach (`CH16_SCHEMA` etc.).
- **The cluster-wide horizon, in the suite.**
  - **What happened:** my MVCC test asserted "removed after COMMIT", and another file's
    transaction held the horizon ("0 removed … 20000 dead but not yet removable").
  - **The fix:** the test now re-vacuums for up to 10 s, which is the invariant itself, observed.
- **A naive ALTER that fails at the end** (or after one bad row, here at 10 ms) still took
  ACCESS EXCLUSIVE, and rolls back everything.
- **Dual-write SQL with one parameter used as text and numeric** ("inconsistent types deduced
  for parameter $2"). My lab's writer was silently dropping writes until the error list was read.

## 9. Engineering trade-offs

- **Index + query shape + cost setting, not "add an index".** Each was necessary; none alone
  was enough. Measured phase by phase (B, C, D).
- **Top-N per patient vs a global ordered scan.** Right for a chart and small care teams; it
  scales with the number of patients in the list. A clinic-wide panel needs a different access
  pattern (the Ch 16 worklist MV, Ch 29).
- **GIN: the read it would speed up isn't one Pulsely runs yet.** It doubles insert time and
  adds 52% WAL for a search the planner answers better another way.
- **`random_page_cost` 1.1 is a global dial.** It helped every paging query here. It changes
  plans everywhere, so the Ch 18 evidence (measured at 4.0) is labelled.
- **PgBouncer adds queueing instead of refusals.** p50 66.9 ms with 223 clients waiting, vs
  5,548 refused connections. Sized from the cores, not from the clients.
- **Expand-contract costs time and dead tuples** (2M from the backfill) to avoid a 2.7 s
  freeze. Batches of 10,000 kept each lock and snapshot short.

## 10. Known limitations

- **One machine, in-process clients.** Load, API and database share the host and its VM, and
  absolute latencies include that. The comparisons are within one run, on the same data.
- **Synthetic distributions.** The chronic-care skew, note phrases and payer correlation are
  designed to exercise the mechanisms, not to model a real clinic.
- **Encounter ids from Ch 10 seeds stay UUIDv7** (deterministic fixtures). New ones are v4
  (ADR-018). Claims are still v7 and in memory (Ch 25–26).
- **The `PostgresEncounterStore` keyset assumes millisecond timestamps,** stated in the code,
  not enforced by a CHECK: Ch 16/18 labs insert microsecond values into the same table.
- **`encounters_provider_schedule_idx` is kept on inconclusive evidence** (planner probes
  only); revisit with the worklist MV.

## 11. ADRs

- **ADR-019a (new):** index choices from EXPLAIN. The composite, the partial index, the top-N
  shape, `random_page_cost`, autovacuum per table, CONCURRENTLY migrations; GIN not adopted.
- **ADR-019b (new):** PgBouncer in transaction mode, sized (8 × 2) + 1 = 17; the rules for
  clients behind it.
- **Amended:**
  - ADR-016: the schedule; encounters and patient reads moved.
  - ADR-018: encounters now mint v4.

## 12. Differences from the book

- **No GIN index shipped.** The exercise asks for "one GIN (clinical-note full-text search)".
  - **Built and measured:** under the API's care-team-scoped search it was **never scanned**,
    while doubling insert time.
  - **By the chapter's own rules,** "move toward more [indexes] only with a plan showing the
    index is actually used", it is not adopted until a population-wide search exists
    (79 ms vs 2.6 s, measured).
  - **Flagged** in the chapter report as a decision the user can overrule.
- **The partial index is on open encounters, not "open clinical orders".** Pulsely's orders
  live in the gRPC orders service (in memory until Part V). Open encounters are the
  working-set equivalent the API queries.
- **No GiST exclusion constraint added.**
  - Pulsely's no-double-booking is the Ch 17 partial unique index on appointments, plus
    `UNIQUE (provider, start)` on slots.
  - Slots of different lengths could still overlap per provider. An EXCLUDE would need an
    `ends_at` column (timestamptz + interval isn't immutable), so it would be its own expand
    step: noted for the scheduling work in Ch 29.
  - Ch 16 already uses EXCLUDE … gist on the fee schedule.
- **"Retype `observations.value`"** was done on a copy shaped like the legacy device feed.
  Pulsely's `observations` was designed numeric in Ch 16, and the book itself says "do it on a copy first".
- **The book's prepared-statement error** (`… does not exist`) appeared here as `… already
  exists`, from the same cause. PgBouncer ≥ 1.21 tracks named statements (`max_prepared_statements`).
- **Correlated statistics need the right kind.** The book's `dependencies, ndistinct` captured
  only an exact dependency. The 90%-correlated payer/procedure pair needed `mcv` with a raised
  statistics target.
- **Borrowed:** none beyond the ROADMAP (PgBouncer is this chapter's).
