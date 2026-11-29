# Chapter 16: Data Modeling as a Discipline

> **Book source:** `references/handbook/docs/part-4-data-and-storage/ch16-data-modeling-as-a-discipline.md` · **Tag:** `chapter-16`
> **Pulsely stage:** **Pulsely modeled end to end.** The conceptual ER model and the access-pattern inventory came first; then migrations 0003–0007 evolved Ch 15's teaching schema into the physical model by expand, not replacement: providers and patient lifecycle, encounters with diagnoses and observations, claims with snapshot line items and a valid-time fee schedule, slots with explicit state, partitioned append-only alerts and audits, and a worklist projection. ADR-016 records every per-aggregate choice and when each aggregate leaves memory.

## 1. Learning objectives

- Model at three altitudes (conceptual → logical → physical), and never start at
  the bottom.
- Write the access-pattern inventory *before* the DDL, and derive the physical
  shape (and every denormalization) from it.
- Use the aggregate as the unit of design: embed what is owned, bounded,
  read-together and written-together; reference the rest.
- Treat every copy as an obligation with a named owner and a staleness budget.
- Model the whole lifecycle, including time: soft delete, audit (transaction time),
  valid time, and snapshots of facts that must not follow the live catalog.
- Evolve a schema with expand/contract, each step reversible.

## 2. Core concepts (in my own words)

- **The schema outlives the code.** In this repo, three transports already sit on
  the same use cases, and the data model is what all three will eventually share.
  So it gets designed, not accreted.
- **Shape follows access.** The inventory is the input. Pattern 3 (the worklist:
  very frequent, stale-OK) justified a materialized view. Pattern 4 justified a
  counter. Pattern 1 needed only an index. Patterns 8 and 11 are strong writes the
  model must leave room for (`status`, `version`, `submission_key`).
- **An aggregate is a consistency boundary.** A claim and its lines change together,
  so the lines are a weak entity inside it. A patient's encounters don't, so they
  are referenced and never embedded.
- **Historical facts are snapshots.** A claim records the CPT, description and charge
  in effect on the service date. The catalog can retire, re-price or even delete a
  service and the bill does not move. The naive design lost the whole claim line
  (§6).
- **Two clocks.** Valid time (when a price was true) and transaction time (when the
  database learned it) are separate columns, and a back-dated correction shows the
  difference.
- **Evolution is routine.** Expand (additive), backfill, switch reads, contract
  (destructive, last). Pulsely's own schema now has two expands in flight, with their
  contract gates written down.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 15):** migrations 0001–0002 (patients, claims, appointment_slots,
  code systems, claim_diagnoses), `src/db`, the lab Postgres. The API's state was
  still in memory.
- **This chapter adds:**
  - **Design artifacts, written first:**
    - `docs/architecture/data-model.md`: conceptual ER, entities and attribute kinds,
      every relationship's cardinality, participation and ON DELETE with a reason, and
      the logical model.
    - `db/schema/pulsely/ACCESS_PATTERNS.md`: 16 patterns, and the two
      denormalizations they justify.
  - **The physical model** (`db/schema/pulsely/`):
    - **0003:** providers; patient `public_id`, lifecycle `status` + `merged_into_id`, soft delete.
    - **0004:** encounters (lifecycle, signature consistency, note version, a
      trigger-owned `observation_count`), `encounter_diagnoses` (one primary), LOINC,
      observations.
    - **0005:**
      - fee schedule: `billable_services` + `service_charge_history` (valid time,
        `EXCLUDE` no overlaps);
      - claims **expand**: public id, encounter link, `accepted`, clearinghouse ref,
        `submission_key`;
      - `claim_line_items` (weak entity, snapshots, provenance `SET NULL`);
      - backfill + legacy sync trigger.
    - **0006:**
      - slots **expand** (`provider_ref`, `status`, booking consistency, `version`,
        soft delete, partial index);
      - `alerts` and `chart_access_audit` partitioned by month;
      - `encounter_note_audit`;
      - the `provider_worklist` materialized view and its refresh function.
    - **0007:** a fix for my own 3VL bug (§8).
  - **`migrate({ upTo })`:** a chapter's labs pin the schema version they teach (Ch 15's
    drills now run on 0001–0002).
  - **Labs:** `god-table.ts` (Ex 4), `time-modeling.ts` (Ex 5 + the 2 a.m. orphan),
    `denormalization.ts`. **Tests:** `tests/db/ch16-model.test.ts`.
  - **ADR-016.**
- **Stays deferred:**
  - **The API still runs on the in-memory stores.** ADR-016 schedules the moves:
    Ch 17 for patients, providers, slots and encounters; Ch 25–26 for claims; Ch 28
    for alerts.
  - The two contracts (gated on readers/writers).
  - Erasure (crypto-shred) design: Ch 31/32.
  - Partition maintenance scheduling: Ch 36.
  - **v0's legacy routes** (chart, vitals, documents, formulary): their data is
    modeled here (observations), but re-exposing them under the contract is a
    strangler-fig migration, so it moves to Ch 40 (Brownfield).

## 4. Implementation details

### Files created or modified

| Area | Files |
|---|---|
| design | `docs/architecture/data-model.md`, `db/schema/pulsely/ACCESS_PATTERNS.md`, `docs/adr/ADR-016-per-aggregate-storage-and-normalization.md` |
| schema | `db/schema/pulsely/0003_identity_and_lifecycle.sql`, `0004_encounters_and_observations.sql`, `0005_billing_line_items_fee_schedule.sql`, `0006_scheduling_alerts_audit_worklist.sql`, `0007_fix_break_glass_check.sql` |
| code | `src/db/migrate.ts` (`upTo`) |
| labs | `labs/ch16/{god-table,time-modeling,denormalization}.ts`; Ch 15 labs pinned to `CH15_SCHEMA` |
| tests | `tests/db/ch16-model.test.ts` (5), `tests/db/ch15-relational.test.ts` (pins + migration-series test) |

### Code walkthrough (non-obvious decisions)

- **Expand, not replace.** 0003–0006 only add, relax, backfill and sync; nothing
  Ch 15 wrote stops working. The proof is the test that migrates a *seeded* Ch 15
  schema forward: 139 claims → 139 line items, 0 mismatches. A legacy single-line
  write afterwards still updates line 1.
- **Constraints that would break legacy writers wait for CONTRACT.** For example,
  `(status = 'paid') = (paid_amount_cents IS NOT NULL)` would reject every Ch 15-style
  paid claim. During expand the weaker `paid_amount_cents IS NULL OR status = 'paid'`
  holds. Adding a strict CHECK in an expand migration breaks a still-running writer.
- **Every trigger function `SET search_path FROM CURRENT`.** Without it, a trigger
  resolves `encounters` through the *caller's* search_path; in a database with
  per-test schemas, that is another schema's table.
- **`btree_gist` lives in `public`.** The `EXCLUDE` constraint needs it, and the
  extension belongs to one schema. Installing it into a throwaway test schema would
  tie it to that schema's lifetime.
- **Partitioned tables put the partition key into the primary key** (`(id, created_at)`),
  and a `DEFAULT` partition means a write never fails for want of a month
  (tested: a 2031 row lands in `chart_access_audit_default`).
- **The worklist MV has a unique index**, which `REFRESH … CONCURRENTLY` requires
  (readers aren't blocked during a refresh).
- **Audit tables have no FKs, on purpose.** They must outlive, and never block,
  changes to what they audit. Integrity comes from the write path.

## 5. How to reproduce

```bash
export DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely
npm run db:migrate                                   # applies 0003…0007 on top of the Ch 15 schema (and its rows)
npx tsx labs/ch16/god-table.ts                       # Ex 4
npx tsx labs/ch16/time-modeling.ts                   # Ex 5 + the 2 a.m. orphan
npx tsx labs/ch16/denormalization.ts                 # the two denormalizations, checked and measured
npx vitest run tests/db
```

## 6. Verification & results (raw output in `evidence/chapter-16/`)

- `npm test`: **346/346**, three consecutive runs (13 against the lab Postgres:
  8 for Ch 15, 5 for Ch 16). Typecheck, Spectral and the boundary audit (risk 0)
  are clean.
- **The expand ran against live data.** The lab's seeded `pulsely` schema
  (Ch 15's 139 claims, 40 patients) migrated forward: 139 line items, 0 claims
  without a line, 40 distinct public ids.

### Ex 1–3: the model artifacts

`data-model.md` and `ACCESS_PATTERNS.md` were written before the DDL. The
inventory's two denormalizations are worklist pattern 3 and the
`observation_count` pattern 4; pattern 1 is served by an index instead. Each has a
source of truth, an owner and a staleness budget, and ADR-016's table names the
owner for every copied field.

### Ex 4: the god table (`god-table.txt`)

```
columns in clinical_items                                                      50
NULL cells (share of all cells)                                                79.1%
anomaly: a claim with NO charge                                                ACCEPTED
anomaly: an appointment with a CPT code and a paid amount                      ACCEPTED
anomaly: a second 09:00 slot for c-reyes (no per-type UNIQUE possible)         ACCEPTED
1 expand → tables / rollback → tables                                          + gt_* / clinical_items only
2 backfilled + dual-written rows (patients/encounters/claims/appointments)     ["2","3","2","3"]   rollback → 0
3 reads agree (old shape vs new shape)                                         true
4 after: a claim with NO charge                                                23502
4 after: a paid claim with no paid amount                                      23514 gt_claims_paid_check
4 after: a second 09:00 slot for c-reyes                                       23505 gt_appointments_provider_handle_starts_at_key
4 after: an appointment can't carry a CPT code                                 42703 (no such column)
4 rollback → clinical_items back, old writers dual-write again                 ✓ (4 appointments)
```

Step 3 earned its place: the first version of the lab re-ran the backfill after a
rollback with a stale `max(id)` and missed a row written during the migration, and
"reads agree" came back **false**. The comparison is the check that catches it.

### Ex 5: time and lifecycle (`time-modeling.txt`)

```
charge for 99213 on 2026-02-15 (service date)                    12500
charge for 99213 on 2026-06-01                                   13500
an overlapping price period                                      23P01 service_charge_history_no_overlap
after a back-dated correction, the charge on 2026-02-25          12900   (valid 2026-02-20 vs recorded 2026-11-29)
claim total at submission                                        12900 cents, line 1: 99213 (service link: 1)
the same claim after the service is retired AND deleted          12900 cents, line 1: 99213 (service link: NULL)
naive: the same claim after "keeping things tidy" (CASCADE)      0 line(s), 0 cents        ← the 2 a.m. orphan
merge without a pointer / into itself                            23514 patients_merge_consistency_check / …_not_merged_into_self_check
deleting the surviving chart a duplicate points at               23503 patients_merged_into_fkey
note history of the encounter                                    edit v2 → sign v3 → amendment v4 → cosign v4
break-glass access with no justification                         23514 chart_access_audit_break_glass_check   (after 0007)
"who viewed this chart in December?"                             c-reyes view 12-01 09:01, c-okafor view 12-01 11:30, c-okafor break_glass 12-01 23:50
```

The weakest sufficient mechanism for each:

- **Fee schedule:** valid time (a payer appeal asks "what was the price that day").
- **Patient merge/deletion:** a lifecycle state plus soft delete (history and
  retention need the row).
- **Note amendments and co-signs:** an append-only transaction-time log (who changed
  what, when).
- **Chart views:** a read audit.

Full bitemporal tables would be over-engineering for the last three.

### Denormalizations (`denormalization.txt`, two runs)

| measure | run 1 | run 2 |
|---|---|---|
| `observation_count` drift after inserts, deletes and moves | 0 | 0 |
| inserts/s, 8 writers × 300, trigger on, each its own encounter | 9,820 | 9,819 |
| inserts/s, trigger on, **all on one encounter (hot row)** | **5,065** | **4,848** |
| inserts/s, trigger off, one encounter | 11,456 | 11,453 |
| worklist rows before / after 25 new encounters, no refresh / after refresh | 2000 / 2000 / 2025 | same |
| `REFRESH MATERIALIZED VIEW CONCURRENTLY`, 2,025 rows | 17.4 ms | 15.9 ms |

The counter's owner keeps it exact; switching the owner off drifts it immediately.
The hot row costs about half the insert throughput, which is §8's warning measured,
and why the RPM firehose won't use this table (Ch 20).

## 7. Exercise solutions

1. **Conceptual ER:** `docs/architecture/data-model.md` §1–2.
   - All entities, with weak entities boxed and every M:N resolved to a junction.
   - An ON DELETE choice with one sentence of *why* for every relationship (two
     CASCADEs, one SET NULL, the rest RESTRICT; audit tables deliberately FK-free).
2. **Access-pattern inventory:** 16 patterns with entry key, cardinality, frequency,
   p99 and consistency. Two denormalizations are justified by pointing at rows 3
   and 4, and pattern 1 is shown *not* to need one.
3. **Per-aggregate decisions + ADR-016:** the DDL is migrations 0003–0007. The ADR's
   table names, for every copied field, the source of truth and the owner (the
   acceptance test the book sets).
4. **God-table refactor:** expand/contract with four forward steps, four tested
   rollbacks, and the anomaly each split removes (§6).
5. **Time modeling:** fee schedule (valid time), patient merge/deletion (lifecycle +
   soft delete), note amendment/co-sign (transaction-time audit), and chart views
   (read audit), each the weakest sufficient mechanism.

## 8. Common pitfalls (observed)

- **My own CHECK leaked through three-valued logic.**
  `access_type <> 'break_glass' OR length(justification) >= 10` accepted a break-glass
  row with no justification: `length(NULL)` is NULL, and a CHECK passes on UNKNOWN.
  Fixed by a *new* migration (0007), because 0006 was already applied to the lab
  database. Ch 15's lesson, relearned on my own schema.
- **A god table hides its emptiness:** 79.1% of the cells were NULL, and no
  per-type constraint was possible.
- **A rolled-back backfill must be re-run up to the *current* max id.** Rows written
  during the first attempt are otherwise lost; step 3's comparison caught it.
- **A confounded demo:** "delete the merge survivor" first hit the *claims* FK. The
  demo now uses a survivor without claims, so the merge FK is what answers.
- **`num_nulls(row.*)`** counts the row as one argument (0.0%). Per-column needs
  `jsonb_each(to_jsonb(row))`, and comparing `json` needs `jsonb`.
- **The expand phase changes the earlier chapter's semantics.**
  - `claims.cpt_code` became nullable (a multi-line claim has no single CPT), so
    Ch 15's "NOT NULL removes the hazard" no longer holds on that column; a pair
    CHECK guards it instead.
  - Claims can no longer be deleted while lines exist.
  - Ch 15's drills therefore pin their schema version.

## 9. Engineering trade-offs

- **Materialized view vs an app-maintained projection:** the MV is one statement and
  refreshes in ~16 ms at this size without blocking readers. It refreshes wholesale,
  so it is revisited when that cost or the 60 s budget stops fitting (an incremental
  projection fed by events, Ch 26).
- **Synchronous trigger vs async counter:** zero staleness, paid for with a hot row
  (½ throughput when concentrated). Right for clinical results, wrong for a device firehose.
- **Snapshot vs live reference:** a snapshot costs storage and can't be retroactively
  "fixed", which is exactly the property billing history needs.
- **No FKs on audit tables:** they can't be corrupted by, or block, changes to what
  they audit. The price is integrity enforced by the write path rather than the
  engine.
- **Partition from day one:** a function and a default partition today, instead of
  a mass delete and a lock storm later.

## 10. Known limitations

- The API is not yet on Postgres (ADR-016's schedule).
- Two contracts are open: claims' legacy pair and the slots' `provider_id` handle.
- No erasure path for soft-deleted or merged PHI yet (Ch 31/32). No row-level
  security yet (Ch 32).
- Partition creation is a function, not a schedule (Ch 36).
- `org_id` (multi-tenant MRN uniqueness, the book's `UNIQUE (org_id, mrn)`) is not
  modeled: Pulsely is single-tenant until Ch 32.
- Composite attributes (address, contact) are named in the ER model, not yet tabled.

## 11. ADRs

- **ADR-016 (new):** per-aggregate storage and normalization choices, the two
  in-flight expands with their contract gates, and the schedule for leaving memory.

## 12. Differences from the book

- **Expand on top of Ch 15** rather than a fresh DDL: the book presents §5's tables
  standalone; Pulsely already had a schema and data, so the model arrives as
  migrations that keep the old writers working (the book's Step 4, applied to
  ourselves).
- **`service_charge_history` references `billable_services`** with `recorded_at`
  added (transaction time next to valid time), and an `EXCLUDE` constraint enforces
  non-overlap. The book's sketch leaves overlap unconstrained.
- **The provenance link from a line to its service is `ON DELETE SET NULL`** (the
  book: a nullable reference). The snapshot carries the facts, so even a hard delete
  of the service is safe.
- **No `org_id`, no CITEXT email:** single-tenant, and contact data isn't modeled yet.
- **The RPM vitals firehose is not modeled in Postgres:** it is named and
  deferred to Ch 20, as the book itself does.
