# Pulsely's data model (Ch 16)

> Three altitudes, descended in order. **Conceptual** says what is true in the
> domain. **Logical** gives the normalized structure. **Physical** is
> `db/schema/pulsely/0001…0006`, shaped by `db/schema/pulsely/ACCESS_PATTERNS.md`.
> ADR-016 records the per-aggregate decisions. All data is synthetic.

## 1. Conceptual ER (domain language, no tables)

```
 ┌──────────┐ offers   ┌─────────────────┐ booked by  ┌──────────┐
 │ Provider │1───────N │ AppointmentSlot │N─────────0..1│ Patient  │
 │          │          │ (finite inventory)           │          │
 └────┬─────┘          └─────────────────┘            └──┬──┬──┬─┘
      │1 renders                                          │1 │1 │1
      │N                                      receives N  │  │  │ merged into 0..1 (self)
 ┌────┴───────┐  M  coded with  N ┌───────────┐            │  │  │
 │ Encounter  │──────────────────│ ICD-10 code│  (reference data, external authority)
 │ (lifecycle)│  EncounterDiagnosis└───────────┘           │  │
 └─┬──┬──┬────┘◀──────────────────────────────────────────┘  │ billed to
   │1 │1 │1 has N        ┌────────────┐                        │N
   │  │  └────────────── │ Observation │ M─────1 LOINC code    ┌┴───────┐ owns N ┌──────────────────┐
   │  │                  └────────────┘                         │ Claim  │1──────N│ ClaimLineItem    │ ← WEAK
   │  │ is billed by 0..N ──────────────────────────────────────▶│        │        │ (claim_id,line_no)│
   │  │                                                          └────────┘        └────────┬─────────┘
   │  └ note history N ┌───────────────────┐                                  snapshot of ▼ 0..1
   │                   │ NoteRevision/Audit│                    ┌─────────────────┐ priced N ┌──────────────────┐
   │                   └───────────────────┘                    │ BillableService │1────────│ ServiceCharge    │
   └ viewed N ┌──────────────────┐   (append-only)               │ (fee schedule)  │          │ (valid time)     │
              │ ChartAccess(audit)│                              └────────┬────────┘          └──────────────────┘
              └──────────────────┘                                CPT code ▼ N:1 (reference data)
  Alert (append-only, per provider)    Worklist (DERIVED projection)    Search index (DERIVED, Ch 22)
```

**Entities and attribute kinds** (simple / *composite* / **derived** / multivalued):

| Entity | Identifier (domain) | Notable attributes |
|---|---|---|
| Patient | MRN (within the clinic) | full name, date of birth, status, *contact* (composite, not yet modeled), **age** (derived: never stored) |
| Provider | NPI (10 digits), handle (`c-reyes`) | full name, status |
| AppointmentSlot | (provider, start instant) | duration, status (open → held → booked → cancelled) |
| Encounter | — (surrogate) | reason, scheduled for, status (scheduled → arrived → in-progress → signed → billed), note + version, diagnoses (multivalued → junction), **observation count** (derived, stored on purpose: denormalization #2) |
| Observation | — | LOINC code, value, unit, observed at |
| Claim | — | status (submitted → accepted → paid / denied), clearinghouse ref, paid amount, submission key |
| ClaimLineItem (**weak**) | (claim, line no) | CPT snapshot, description snapshot, charge snapshot, units |
| BillableService | — | CPT code, description, active / retired |
| ServiceCharge | (service, valid from) | charge, valid from, valid to |
| Alert | — | kind, payload, created at, acknowledged at |
| ChartAccess | — | who, when, access type (view / export / break_glass), justification |

## 2. Relationships: cardinality, participation, ON DELETE (with a reason each)

| Relationship | Card. | Participation | ON DELETE | Why |
|---|---|---|---|---|
| Provider offers AppointmentSlot | 1:N | total (slot) | RESTRICT | a provider is deactivated, never deleted; slots keep their history |
| Slot booked by Patient | N:0..1 | partial | RESTRICT | a booking is a clinical fact; cancel by status, not by deleting the patient |
| Patient receives Encounter | 1:N | total (encounter) | RESTRICT | a chart is retained for years (HIPAA retention); merges re-point, they don't delete |
| Provider renders Encounter | 1:N | total | RESTRICT | who saw the patient is permanent |
| Encounter coded with ICD-10 | M:N via `encounter_diagnoses` | partial | CASCADE from encounter · RESTRICT from code | the link is meaningless without the encounter; a code in use is never removed from the catalog (asymmetric, on purpose) |
| Encounter has Observation | 1:N | total | RESTRICT | observations are clinical results: an encounter with results can't be deleted |
| Encounter billed by Claim | 1:N | partial (a claim may predate the link: Ch 15 rows) | RESTRICT | a billed encounter is a financial record |
| Claim owns ClaimLineItem | 1:N (weak) | total | RESTRICT | claims are never deleted (billing retention); RESTRICT makes an attempt fail loudly instead of cascading |
| LineItem snapshot of BillableService | N:0..1 | partial | **SET NULL** | the snapshot carries the facts; the link is provenance only. Retiring (even deleting) a service must not touch billing history (the book's 2 a.m. incident) |
| BillableService priced by ServiceCharge | 1:N | total | RESTRICT | a fee schedule's history is the defense in a payer appeal |
| Patient merged into Patient | N:0..1 (self) | partial | RESTRICT | the surviving chart can't vanish under a merged one |
| Encounter → NoteAudit, Patient → ChartAccess | 1:N | — | **no FK** | audit tables are append-only and must outlive (and never block) changes to the audited rows; integrity comes from the write path |

## 3. Logical model (normalized; engine-neutral)

```
providers(id, handle U, npi U, full_name, status)
patients(id, public_id U, mrn U, full_name, date_of_birth, status, merged_into_id → patients, created_at, updated_at, deleted_at)
appointment_slots(id, provider_ref → providers, starts_at, duration_minutes, status, booked_patient_id → patients, version, deleted_at)   U(provider, starts_at)
encounters(id, public_id U, patient_id → patients, provider_id → providers, reason, scheduled_for, status, note, note_version, signed_at, signed_by → providers, observation_count*)
encounter_diagnoses(encounter_id → encounters, icd10_code → icd10_codes, is_primary, coded_at)   PK(encounter_id, icd10_code)
observations(id, encounter_id → encounters, loinc_code → loinc_codes, value_num, unit, observed_at)
claims(id, public_id U, patient_id → patients, encounter_id → encounters, status, clearinghouse_ref, submission_key U, paid_amount_cents, submitted_at)
claim_line_items(claim_id → claims, line_no, service_id → billable_services, cpt_code_snapshot, description_snapshot, charge_amount_cents_snapshot, units)   PK(claim_id, line_no)
billable_services(id, cpt_code → cpt_codes, description, retired_at)
service_charge_history(service_id → billable_services, charge_cents, valid_from, valid_to)   no overlapping [valid_from, valid_to) per service
cpt_codes(code PK) · icd10_codes(code PK) · loinc_codes(code PK)
alerts(id, provider_id, kind, payload, created_at, acknowledged_at) · chart_access_audit(…) · encounter_note_audit(…)
* derived, stored deliberately (denormalization #2)
```

Every fact lives once, except the two named denormalizations (`observation_count`,
the worklist projection) and the line-item **snapshots**. The snapshots are not
copies that must stay fresh: they are *historical facts* that must **not** follow the
live catalog.

## 4. Where the API's domain meets this schema

Ch 15's teaching schema and the API's in-memory domain (UUIDv7 ids, claim statuses
with `accepted`, units, an encounter link) are reconciled here:

- **public ids:** `public_id UUID` on patients, encounters and claims. The BIGINT
  identity stays internal. Ch 18 (ADR-018): these stay **UUIDv4**. The API's Ch 10 UUIDv7 ids
  are replaced by v4 at each aggregate's move, because a v7 would publish visit and
  registration dates. Collections then page by `(created_at, public_id)`.
- **claim statuses:** `submitted → accepted → paid | denied`, plus `draft` (Ch 15 rows).
- **units:** on line items.
- **encounter link:** `claims.encounter_id`.

The API's scheduling (Ch 17) and encounters + patient reads (Ch 19) run on Postgres behind
their ports when configured (`PULSELY_SCHEDULING_STORE`, `PULSELY_CLINICAL_STORE`); the
rest is still in memory. ADR-016 schedules each aggregate's move.
