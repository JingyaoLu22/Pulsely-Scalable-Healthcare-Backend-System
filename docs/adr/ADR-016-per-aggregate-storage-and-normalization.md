# ADR-016: Per-aggregate storage and normalization choices (Pulsely)

- **Status:** Accepted (Ch 16)
- **Date:** 2026-11-29
- **Implemented in:** `db/schema/pulsely/0001…0007` (the physical model), `docs/architecture/data-model.md` (conceptual + logical), `db/schema/pulsely/ACCESS_PATTERNS.md` (the design input)
- **Guarded by:** `tests/db/ch16-model.test.ts`, `tests/db/ch15-relational.test.ts` (legacy writers and readers on the full schema)
- **Evidence:** `docs/chapters/evidence/chapter-16/` (`god-table.txt`, `time-modeling.txt`, `denormalization.txt`)
- **Amended by:** [ADR-017](ADR-017-isolation-and-concurrency-control-for-bookings.md) (Ch 17): the schedule below changed. Ch 17 moved SCHEDULING (slots + appointments, `PULSELY_SCHEDULING_STORE=postgres`); patients and encounters move in Ch 19.
- **Amended by:** [ADR-019a](ADR-019a-index-choices-from-explain.md) (Ch 19): encounters and patient reads moved; their index set and autovacuum settings.
- **See also:** [ADR-018](ADR-018-identifier-keys-and-their-b-tree-cost.md) (Ch 18): the key types measured. Public ids stay UUIDv4, and the API's v7 ids are replaced at each move.

## Context

Pulsely's aggregates have divergent access shapes (ACCESS_PATTERNS.md):

- the worklist is read thousands of times per write;
- the chart access audit is written on every read and queried rarely;
- slot booking and claim submission are strong-consistency writes on finite or
  exactly-once resources;
- the fee schedule must answer "what was true on date D".

One storage shape serves none of them well, and PHI raises the cost of every mistake.

The API still keeps its state in memory (Ch 7–14, behind Ch 14's ports). Ch 15's
teaching schema (`BIGINT` ids; `draft/submitted/paid/denied`; one CPT per claim)
had to be reconciled with the API's claim (public UUIDs, an `accepted` state,
units, an encounter link, a clearinghouse reference).

## Decision

### Per aggregate

| Aggregate | Store | Embed / reference | Normalization | Copies, and the owner that keeps each fresh |
|---|---|---|---|---|
| Patients | Postgres | referenced by everything; never embeds | normalized; lifecycle `status` + `merged_into_id`; soft delete | none (source of truth). `public_id` UUID is the only id that leaves the database |
| Providers | Postgres | referenced | normalized | none |
| Encounters | Postgres | reference patients (never embed in a patient: unbounded, read independently) | normalized + **`observation_count`** | `observation_count` ← trigger `observations_count_trg`, synchronous (0 staleness; a hot row under device load, measured) |
| Encounter diagnoses | Postgres junction | — | M:N → junction with attributes (`is_primary`, `coded_at`) | none |
| Observations | Postgres (clinical results) | reference the encounter | normalized | none. The RPM device firehose is NOT this table: Ch 20 (document store, bucket pattern) |
| Worklist | Postgres **materialized view** | derived | denormalized read model | `refresh_provider_worklist()` (`REFRESH … CONCURRENTLY`), ≤ 60 s. Never a source of truth |
| Appointment slots | Postgres | reference provider and patient | normalized; explicit `status` + `version` | none (finite inventory: `UNIQUE (provider, start)`, booking consistency check) |
| Claims + line items | Postgres | **line items are a weak entity** `(claim_id, line_no)`, part of the claim aggregate | normalized, **+ CPT / description / charge snapshot** | the snapshot is immutable by design, so nothing syncs it. Provenance link `service_id … ON DELETE SET NULL` |
| Fee schedule | Postgres | — | **valid time** `[valid_from, valid_to)`, no overlaps (`EXCLUDE … gist`), + `recorded_at` (transaction time) | none |
| Alerts | Postgres, append-only, **monthly partitions** | self-contained | denormalized payload (JSONB, ids only, documented per kind) | write-once. Realtime delivery is Ch 28 |
| Chart access audit | Postgres, append-only, monthly partitions, **no FK** | — | — | write-once. Break-glass requires a justification |
| Note history | Postgres, append-only | — | transaction time (edit, sign, amendment, co-sign) | write-once |
| Search | external index (Ch 22) + Redis eligibility cache (Ch 21) | derived | denormalized | reindex from Postgres; Postgres wins on conflict; access-scoped |

### Standards on every table

- `created_at` / `updated_at`; `TIMESTAMPTZ` only.
- Money in integer minor units, never float.
- Enums as `CHECK`; code systems as FKs to natural-key reference tables.
- Explicit constraint names.
- A state is a `status` column, and any timestamp or pointer that describes it must agree
  (`(status = 'merged') = (merged_into_id IS NOT NULL)`): no nullable-as-state-machine.
- Every trigger function `SET search_path FROM CURRENT`.
- An applied migration is never edited: a fix is a new migration (0007 is one).

### Schema evolution

Expand → backfill → migrate reads → contract, with each step's rollback written and
tested (`labs/ch16/god-table.ts`). Two expands are in flight in Pulsely's own schema:

- **claims:** the legacy `cpt_code`/`charge_amount_cents` pair is kept in sync with
  line 1 by `claims_legacy_line_sync_trg`. **Contract** (drop the pair; tighten to
  `(status = 'paid') = (paid_amount_cents IS NOT NULL)`) once no reader uses
  `claims.cpt_code`; `src/db/billing-queries.ts` is the remaining reader.
- **appointment_slots:** `provider_ref` is filled from the legacy `provider_id` handle
  by `appointment_slots_provider_sync_trg`. **Contract** (`provider_ref NOT NULL`,
  drop `provider_id`) once every writer sends `provider_ref`.

### When each aggregate leaves memory

| Aggregate | Moves to Postgres in | Why there |
|---|---|---|
| ~~patients, providers, slots, encounters~~ → slots + appointments (+ the reference providers/patients they need) | Ch 17 (done, ADR-017) | the chapter's own exercise is slot booking on Postgres |
| ~~patients (all reads), encounters~~ | Ch 19 (done: `PULSELY_CLINICAL_STORE=postgres`, ADR-019a) | their queries got index decisions from EXPLAIN there |
| claims + line items | Ch 25–26 | exactly-once submission (idempotency keys in the database, the outbox) is those chapters' subject |
| alerts | Ch 28 | realtime delivery |

Until a move, the Ch 14 port's in-memory adapter remains the API's store, and the
schema is exercised by labs and tests.

## Alternatives considered

- **One paradigm for everything** (all relational, or all documents). Rejected: the
  worklist, the audit stream and the device firehose have opposite shapes. The
  per-aggregate table above is what makes the polyglot answer accountable.
- **Embedding encounters in the patient.** Rejected: unbounded growth over a care
  lifetime, every visit rewrites the patient, and a read for a name drags the
  clinical history along (a minimum-necessary violation).
- **A live FK from claim lines to the service catalog, `ON DELETE CASCADE`.**
  Rejected. Measured (`time-modeling.txt`): deleting the service took the claim from
  1 line / 12,900 ¢ to **0 lines / 0 ¢**. With snapshots, the same deletion leaves
  the claim at 12,900 ¢.
- **Counting observations on read** instead of a counter. Rejected for the encounter
  view (O(n) per render on the hottest page). The counter's price, a hot row, was
  measured at about half the insert throughput when all writers hit one encounter.
  That is acceptable for clinical results and the reason the RPM firehose goes elsewhere.
- **An application-maintained worklist table** instead of a materialized view.
  Deferred: the MV refreshes 2,025 rows in ~16 ms with readers unblocked; revisit
  when the refresh cost or the 60 s staleness stops being acceptable (Ch 26's event
  stream can feed an incremental projection).
- **Full temporal (bitemporal) tables everywhere.** Rejected: valid time where a
  payer appeal needs it (the fee schedule), transaction-time audit for notes and
  access, soft delete for patients. Each is the weakest sufficient mechanism.

## Consequences

- Claims are immune to catalog changes; a fee-schedule edit can't rewrite billed history.
- Pulsely owns two derived copies (`observation_count`, the worklist). Each has a
  named owner and a staleness budget, and the tests prove the owner keeps it correct.
- Partitioned append-only tables need a job that creates future months
  (`ensure_month_partitions`; scheduled in Ch 36). The default partition catches
  anything outside the range, so writes never fail.
- Soft delete and merge keep PHI present. A real erasure path (purge or crypto-shred,
  with the audit and billing records kept separable) is still to design (Ch 31/32).
- The API and the schema disagree until each aggregate moves (above). The tests run
  Ch 15's legacy writers against the full schema to prove the expand phase keeps them working.

## Status

Accepted. Revisit in Ch 17 (the first aggregates move; booking and charting
concurrency use `status` and `version`), Ch 19 (expand/contract mechanics under
load, index choices from `EXPLAIN`), Ch 20 (the RPM firehose in a document store),
Ch 22 (search), Ch 25–26 (claims move; outbox), Ch 31–32 (erasure, RLS).
