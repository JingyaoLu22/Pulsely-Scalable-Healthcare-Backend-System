# ADR-019a: Index choices from EXPLAIN

- **Status:** Accepted (Ch 19)
- **Date:** 2026-11-30
- **Implemented in:**
  - `db/schema/pulsely/0010_index_choices_from_explain.sql` (no-transaction, `CREATE INDEX CONCURRENTLY`) and `0011_autovacuum_for_churning_tables.sql`;
  - `src/modules/encounters/postgres-encounter-store.ts` (the top-N query shape);
  - `infrastructure/lab/compose.yaml` (`random_page_cost=1.1`);
  - `src/db/migrate.ts` (no-transaction migrations, `lock_timeout`).
- **Evidence:** `docs/chapters/evidence/chapter-19/index-from-explain.txt` (five phases, 1M encounters, 30 s of production-shaped load each), `misestimate.txt`, `mvcc-ops.txt`
- **Guarded by:**
  - `tests/db/ch19-clinical-store.test.ts`: the Postgres adapter, in both query shapes, equals the in-memory reference;
  - `tests/db/ch19-postgres-ops.test.ts`: 0010 applies outside a transaction and leaves only valid indexes.
- **Settles:** Ch 18's `INDEX_PREDICTIONS.md` ("Ch 19 turns the confirmed predictions into migrations").

## Context

Ch 19 moved encounters and patient reads to Postgres behind their ports, so the API's own
statements now reach the database. A synthetic but production-shaped database (1,000,000
encounters, 50,000 patients, chronic-care patients with 500+ visits) took 30 s of the
API's request mix: timelines, care-team lists, point reads, note search, the GraphQL
worklist and writes. `pg_stat_statements` ranked the statements by total time.

Before any change, the top 5 (phase A):

| # | statement | mean | pages/call | dominant node | worst est/actual |
|---|---|---|---|---|---|
| 1 | patient timeline (`sort=new`, 20 rows) | 3.0 ms | 6,383 | every one of the patient's rows joined to providers ×2, then sorted | ×25 |
| 2 | note search (`q=`) | 11.8 ms | 3,272 | bitmap heap scan + `to_tsvector` on every note of the patients | ×136 |
| 3 | care-team list (2 patients, `sort=oldest`) | 5.1 ms | 11,354 | as #1, for 2,213 rows | ×136 |
| 4 | timeline page 2 (keyset) | 4.1 ms | 8,794 | as #1 | ×248 |
| 5 | GraphQL worklist (open encounters) | 1.8 ms | 3,125 | all of both patients' rows read to find ~40 open ones | ×136 |

The estimate gaps are not stale statistics. The planner reaches encounters through
`patients.api_id → id` (a join parameter), so it estimates "rows per patient" from
`n_distinct` (1M / 50k = 20). The patient's frequency in the MCV list never comes into it.
Chronic-care patients are 25× that.

## Decision

1. **One ESR composite, replacing a prefix:** `encounters (patient_id, created_at, public_id)`.
   - Equality on the patient, then the sort and its tie-break, scanned in either direction.
   - It **replaces** `encounters_patient_id_idx`, which is now a prefix: the same lookups
     (FK checks included), one less index to maintain.
2. **One partial index** for the worklist: `(patient_id, scheduled_for, public_id) WHERE status IN ('scheduled', 'arrived', 'in-progress')`.
   - It covers ~3% of the rows.
   - The store's predicate states exactly that IN-list, so the planner can prove the index applies.
3. **A query shape, because an index alone did not fix it:**
   - **The problem.** With the indexes but the original shape (phase B), the timeline and
     care-team list didn't change: still 6,366 and 11,324 pages per call. Postgres 16 can't
     give one order across an IN-list of patients from an index, and it joined every
     candidate row before the LIMIT.
   - **The fix.** The store (`PageShape 'topN'`) takes each patient's first n rows through
     the index, merges them, LIMITs, and only then joins providers.
   - **Proof.** Both shapes are proven equal to the in-memory reference.
4. **`random_page_cost = 1.1` on the lab's SSD-backed Postgres.**
   - **What it fixed.** With the default 4.0, the planner still preferred "bitmap all 500 of
     the patient's rows, then sort" over an index-ordered scan that stops at 21 (phase C:
     1,642 pages per timeline). At 1.1 it takes the ordered scan (phase D: 111).
   - **Why a cost setting and not statistics.** The estimate problem behind it can't be fixed
     with statistics: the per-patient count is hidden behind the join parameter.
5. **Per-table autovacuum for the churning tables** (0011): `encounters`, `claims` at a 0.02
   scale factor. The default (0.2) lets 200,050 dead versions build up on 1M encounters;
   measured: three lifecycle UPDATEs grew a claims table 3.9×.
6. **Every index change ships as a no-transaction migration.**
   - `DROP INDEX CONCURRENTLY IF EXISTS` precedes each `CREATE INDEX CONCURRENTLY` (a
     failed build leaves an INVALID index).
   - Every migration runs under `lock_timeout = 5s`.

## Results (phase D vs A, same data, same load)

| statement | mean A → D | pages/call A → D |
|---|---|---|
| patient timeline | 3.04 → **0.11 ms** | 6,383 → **111** |
| care-team list | 5.07 → **0.14 ms** | 11,354 → **138** |
| GraphQL worklist | 1.85 → **0.14 ms** | 3,125 → **132** |
| note search | 11.8 → 6.1 ms | 3,272 → 565 (now the top statement by total time) |
| API throughput (8 clients) | 1,138 → **1,528 req/s** | timeline p95 at the client 10.7 → 5.9 ms |

Write cost: 20,000 encounter inserts took 354 → 428 ms (+21%), with WAL 11.3 → 12.3 MB (+9%).
Both are measured in a rolled-back transaction.

## Alternatives considered

- **The book's third index, a GIN on `to_tsvector('english', note)`: built, measured, NOT
  adopted.**
  - **Unused.** Over a full 30 s load it was scanned **0 times** (`idx_scan +0`). For a search
    scoped to a care team, walking those patients' notes through the composite is cheaper.
  - **Costly.** It nearly doubled insert time (428 → 801 ms per 20k rows) and added 52% WAL.
  - **Where it wins.** A population-wide search: 79 ms with it vs 2.6 s without.
  - **Adopt it with that search.** Ch 22 decides between Postgres FTS and a search engine
    (ADR-022).
  - **Note search's remaining cost.** It is now the top statement (~6 ms): `to_tsvector` is
    recomputed per note. A stored `tsvector` column would remove that, but adding a STORED
    generated column rewrites the table; it needs the expand-contract path and is deferred to Ch 22.
- **Ch 18's other predictions** (`(provider_id, signed_at DESC)`, `(patient_id, submitted_at DESC)`
  on claims, the diagnosis-date denormalization, MRN normalization, a partial index for rare
  statuses): **not adopted**. No API statement runs those queries yet. Claims and the
  diagnosis search aren't in the API; `pg_stat_statements` has nothing to rank. Each is
  revisited with the feature that issues the query.
- **Statistics instead of a cost setting.**
  - **Why not.** The inner side of a parameterized join is estimated from `n_distinct`, not
    from the parameter's value. A bigger MCV list (`SET STATISTICS`) or extended statistics
    therefore don't reach this estimate.
  - **Not measured.** I did not test raising the statistics target. What the evidence shows
    is the gap persisting (×20–×25) in every phase, at default statistics.
  - **The setting is robust anyway.** The cost setting makes the plan right whatever the
    per-patient count: an index-ordered scan with LIMIT is never much worse for a small patient.
- **Leaving `encounters_provider_schedule_idx` (Ch 16) alone.**
  - **Planner probes, not plans.** It shows 214,924 `idx_scan`, but **no plan uses it**. Each
    planning of a join on `e.provider_id` reads that column's min/max through it (measured:
    a bare `EXPLAIN` adds 2 scans).
  - **What that means for hygiene.** `idx_scan = 0` finds unused indexes, but `idx_scan > 0`
    doesn't prove use: confirm with plans (`auto_explain`) before keeping an index on the
    counter alone.
  - **Why it stays for now.** Kept until the provider worklist MV refresh (its original reader,
    Ch 16) is measured.

## Consequences

- **Every new encounter query must be explained** against `encounters_patient_created_idx` /
  `encounters_open_idx`. A new sort order (e.g. `scheduled` for a single patient) is a new
  index decision, not a free addition.
- **Top-N per patient is O(care-team size).** That is right for the lab's 2–3 patient teams
  and for a chart. A 2,000-patient panel list is a different access pattern (Ch 16's
  provider worklist MV), to be measured before it uses this path.
- **The keyset invariant holds by construction.** Encounter timestamps are written with the
  app clock's milliseconds (cursor keys are epoch ms). Rows written with microsecond
  timestamps (e.g. `now()` defaults in a lab) page incorrectly through the API.
- **A concurrent index build waits for every older transaction in the database**, not just
  those on its table. Measured in the parallel test suite: a fresh-schema migration through
  0010 outlasted a 5 s test timeout behind other tests' long transactions. Every chapter's
  labs and tests now pin their schema version (`CH16_SCHEMA`…`CH18_SCHEMA`).
- **The Ch 18 evidence was measured at `random_page_cost = 4`;** later reruns use 1.1.

## Status

Accepted. Revisit:
- in Ch 20, if the RPM firehose stays relational;
- in Ch 22, for search: the GIN, or a stored `tsvector` via expand-contract;
- in Ch 25–26, for the claims indexes from their queries;
- in Ch 29, for large panels;
- in Ch 34, with `pg_stat_statements` regression alerting.
