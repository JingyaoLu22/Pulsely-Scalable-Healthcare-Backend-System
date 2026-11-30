# Pulsely access-pattern inventory (Ch 16 Ex 2)

> The design INPUT for the physical model (`db/schema/pulsely/0003…0006`), written
> before the DDL and kept next to it. A schema change that serves a pattern not
> listed here starts by adding the pattern. Frequencies are relative (a 4-clinic
> deployment at a morning rush). Budgets are server-side p99. Consistency: *strong* =
> read-your-writes from the source of truth; *stale-OK* = a projection may lag by
> the stated budget.

| # | Access pattern | Entry key | Rows | Freq | p99 | Consistency | Served by (physical) |
|---|---|---|---|---|---|---|---|
| 1 | Find a patient by MRN (front desk) | `mrn` | 1 | high | 20 ms | strong | `patients_mrn_key` (UNIQUE ⇒ index) |
| 2 | Open a patient by public id (API, every chart read) | `public_id` | 1 | very high | 20 ms | strong | `patients_public_id_key`; PK never leaves the database (§8 IDOR) |
| 3 | Provider worklist: today's encounters, patient name, open-lab counts | `provider_id`, day | ~30 | **very high** | 50 ms | stale-OK (≤ 60 s) | **`provider_worklist` materialized view** (denormalization #1) |
| 4 | Encounter detail with observation count | `encounter_id` | 1 | high | 30 ms | stale-OK for the count | `encounters.observation_count` (**denormalization #2**, trigger-maintained) |
| 5 | Observations of one encounter (chart flowsheet) | `encounter_id` | ~20 | high | 40 ms | strong | `observations_encounter_id_idx` |
| 6 | Diagnoses of an encounter / encounters with a diagnosis | `encounter_id` / `icd10_code` | ~3 / ~1k | medium | 40 / 200 ms | strong | `encounter_diagnoses` PK + `(icd10_code)` index |
| 7 | Open slots for a provider on a date | `provider_ref`, date | ~50 | high | 100 ms | stale-OK (s) | partial index `appointment_slots_open_idx … WHERE deleted_at IS NULL AND status = 'open'` |
| 8 | **Book a slot** (finite inventory) | `slot_id` | 1 write | medium | 200 ms | **strong** | `status` + `version` columns (Ch 17: atomic UPDATE / FOR UPDATE / optimistic) |
| 9 | Claim detail with line items | `claim public_id` | 1 + ~3 | medium | 40 ms | strong | `claims_public_id_key` + `claim_line_items` PK `(claim_id, line_no)` |
| 10 | A patient's billing history | `patient_id` | ~50 | medium | 80 ms | strong | `claims_patient_id_idx` |
| 11 | **Submit a claim exactly once** | `submission_key` | 1 write | medium | 300 ms | **strong** | `claims_submission_key_key` (UNIQUE; Ch 17/25/26: outbox) |
| 12 | Charge for a service *on the service date* | `service_id`, date | 1 | medium | 20 ms | strong | `service_charge_history` (valid time; EXCLUDE no overlaps) |
| 13 | Record a chart view (every PHI read) | `patient_id` | 1 append | **very high** | 5 ms | strong | `chart_access_audit` (append-only, monthly partitions) |
| 14 | "Who viewed this patient's chart?" (compliance) | `patient_id`, period | ~100s | rare | 2 s | strong | `chart_access_audit (patient_id, accessed_at)` per partition |
| 15 | Provider's unacknowledged alerts | `provider_id` | ~20 | high | 50 ms | strong | `alerts` partial index `WHERE acknowledged_at IS NULL` |
| 16 | Note history: edits, amendments, co-signs of an encounter | `encounter_id` | ~5 | rare | 500 ms | strong | `encounter_note_audit (encounter_id, changed_at)` |
| 19 | A patient's chart timeline, newest first, keyset-paged (Ch 19: the API's #1 statement by total time) | `patient_id` | 20 | **very high** | 50 ms | strong | `encounters_patient_created_idx (patient_id, created_at, public_id)` + the store's top-N shape (ADR-019a): 111 pages/call |
| 20 | Open encounters of the care team, by schedule (the GraphQL worklist) | `patient_id` | 20 | high | 50 ms | strong | partial `encounters_open_idx … WHERE status IN (open)` (ADR-019a) |
| 21 | Note search within the care team (`GET /v1/encounters?q=`, contract 1.4.0) | `patient_id`, terms | ≤ 20 | medium | 200 ms | strong | the timeline index + a `to_tsvector` filter; a GIN was measured and NOT adopted (unused at care-team scope, ADR-019a) |
| 17 | A clinician's signed notes, newest first (Ch 18 drill P2) | `provider_id` | 20 | high | 50 ms | strong | **predicted** `(provider_id, signed_at DESC)`; today `(provider_id, scheduled_for)` + a sort (`INDEX_PREDICTIONS.md`; adopted in Ch 19) |
| 18 | Encounters with a diagnosis in a date window (Ch 18 drill P3; extends #6) | `icd10_code`, period | ~500–15k | medium | 200 ms | strong | code and date are in two tables: **predicted** a denormalized `encounter_at` on the junction + `(icd10_code, encounter_at)`; decided in Ch 19 |

Index needs for these patterns were **predicted before any index was built** in
`INDEX_PREDICTIONS.md` (Ch 18) and checked against `EXPLAIN (ANALYZE, BUFFERS)`;
Ch 19 turns the confirmed predictions into migrations.

## The two denormalizations this inventory justifies

1. **`provider_worklist` (pattern 3)** is the most frequent read in the system and it
   tolerates staleness. Served from the normalized tables it is a join of encounters,
   patients, observations and orders for each of ~30 rows, recomputed on every page
   load. A materialized view makes the read a single indexed scan.
   - **Source of truth:** `encounters`, `patients`, `observations`.
   - **Owner of the copy:** `refresh_provider_worklist()`
     (`REFRESH MATERIALIZED VIEW CONCURRENTLY`), on a ≤ 60 s schedule.
   - **Staleness budget:** 60 s.
   - **Measured** in `docs/chapters/evidence/chapter-16/denormalization.txt`.
2. **`encounters.observation_count` (pattern 4)** is read on every encounter render,
   while observations arrive one at a time. Counting on read is O(observations);
   the counter is O(1).
   - **Source of truth:** `observations`.
   - **Owner of the copy:** trigger `observations_count_trg`, synchronous, so zero
     staleness.
   - **Cost:** every observation insert also updates one encounter row, a **hot row**
     for a high-frequency device. The cost is measured in the same evidence file.
     The RPM firehose therefore does not use this table (Ch 20).

Pattern 1 is **not** a denormalization: an index (the UNIQUE constraint's) serves it.
Patterns 8 and 11 are the strong-consistency writes the model must leave room for.
`version`, `status` and `submission_key` exist so Ch 17 can solve them.
