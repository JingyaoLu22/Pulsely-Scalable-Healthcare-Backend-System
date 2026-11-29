# Chapter 15: Relational Foundations — the Model, SQL, Keys, Constraints, Joins

> **Book source:** `references/handbook/docs/part-4-data-and-storage/ch15-relational-foundations.md` · **Tag:** `chapter-15`
> **Pulsely stage:** **Pulsely's first SQL schema.** `db/schema/pulsely/0001_patients_claims.sql` + `0002_code_systems_and_diagnoses.sql` are applied by a small migration runner (`npm run db:migrate`, `npm run db:seed`) to the Appendix A lab Postgres. Every invariant is a named constraint. `src/db/` holds parameterized, set-based queries whose rows are validated at the database boundary. Five labs prove the model against the engine. The API's runtime state is still in memory; Ch 16 models it and Ch 17 moves the concurrency-critical writes.

## 1. Learning objectives

- Derive the relational model from set theory: a relation is a subset of a Cartesian
  product, so no duplicates, no order, columns by name.
- Keys as a hierarchy (superkey ⊇ candidate key ⊇ primary key); foreign keys as
  referential integrity; constraints as predicates the engine enforces on **every**
  write from **every** writer.
- NULL and three-valued logic, including when it is a confidentiality bug.
- Normalization derived from the anomaly each form removes.
- The six join shapes; fan-out; set-based instead of row-by-row.
- Parameterized queries; where TypeScript's types stop being true (the driver boundary).

## 2. Core concepts (in my own words)

- **Correctness belongs to the data, not to one writer.** An app-level "check, then
  insert" has a gap between two network trips, and the lab measured how often a
  second writer lands in it (§6). A `UNIQUE` constraint has no gap: the engine
  decides at write time.
- **A table is a set.** Every "the rows came back in a different order today" is
  the engine using a freedom it always had. My own seed code first relied on
  `INSERT … RETURNING` order to pair claims with their diagnoses, and had to be fixed.
- **NULL is "unknown", and SQL keeps only TRUE.** So `= NULL` never matches,
  `!=` silently drops NULL rows, and one NULL turns a `NOT IN` into an empty answer.
  `NOT NULL` by default removes the hazard at the source.
- **Normalize so every fact lives in one place.** Each normal form removes one of
  three anomalies (insert, update, delete); all three are reproduced in the lab.
- **A join is a filtered product.** One-to-many joins multiply rows, so aggregate
  first, or use a semi-join when only existence matters.
- **A value is a claim, never code.** Bind parameters keep values out of the SQL
  text. Identifiers can't be bound, so they are allow-listed and escaped.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed:** Postgres borrowed on credit in Ch 8 (the `lab` schema for the
  streaming export) and Ch 11 (the keyset-pagination benchmark); `pg` as a dependency.
  All of Pulsely's operational state lived in memory (`ClinicalStore`, the v0
  directory), behind Ch 14's ports.
- **This chapter adds:**
  - **The `pulsely` schema as reviewed code** (`db/schema/pulsely/`):
    - `patients`: surrogate `BIGINT` identity PK, `UNIQUE (mrn)`, an MRN format
      `CHECK`, `NOT NULL` everywhere.
    - `claims`: FK to patients `ON DELETE RESTRICT`, `CHECK` on charge and status.
    - `appointment_slots`: `UNIQUE (provider_id, starts_at)`.
    - Migration 0002 (the normalization drill's landing): `cpt_codes` and
      `icd10_codes` with natural keys, `claims.cpt_code → cpt_codes`, and a
      `claim_diagnoses` junction (`CASCADE` from claims, `RESTRICT` to codes).
    - All constraints named.
  - **`src/db/`:**
    - `migrate.ts`: ordered, applied-once, one transaction, allow-listed schema identifier.
    - `pool.ts`: honest type parsers, a `search_path` option, SQLSTATE helpers.
    - `rows.ts`: zod row schemas.
    - `patients.ts`: `registerPatient`, where 23505 on `patients_mrn_key` becomes
      `DuplicateMrnError`.
    - `billing-queries.ts`: the query set.
  - **Labs** (`labs/ch15/`): constraint proof, query set, 3VL drill, normalization
    drill, split-chart race, types at the boundary. Plus `labs/tools/db.ts`
    (`npm run db:migrate|db:seed`) and `tests/db/ch15-relational.test.ts`.
- **Stays deferred:**
  - **The API still runs on the in-memory stores.** The book's teaching schema
    (`BIGINT` ids; statuses `draft/submitted/paid/denied`; no encounter link) is not
    the API's claim (UUIDv7 ids; `submitted/accepted/paid/denied`; units, encounter,
    clearinghouse ref). Reconciling them is Ch 16's modeling (conceptual → physical,
    ADR-016).
  - The Postgres adapter behind Ch 14's `ClaimRepository` port comes after that modeling.
  - Concurrency tools (transactions, isolation, `FOR UPDATE`, no-double-booking): Ch 17.
  - How the engine executes (pages, B-trees, plans): Ch 18–19.

## 4. Implementation details

### Files created or modified

| Area | Files |
|---|---|
| schema (code, reviewed) | `db/schema/pulsely/0001_patients_claims.sql`, `0002_code_systems_and_diagnoses.sql` |
| data access | `src/db/{pool,migrate,rows,patients,billing-queries}.ts` |
| labs | `labs/ch15/{fixtures,constraint-proof,query-set,three-valued-logic,normalization,split-chart-race,types-at-the-boundary}.ts`, `labs/tools/db.ts` |
| tests | `tests/db/ch15-relational.test.ts` (8 tests, real Postgres, throwaway schemas, a JS oracle) |
| scripts | `npm run db:migrate`, `npm run db:seed` |

### The schema (as the engine reports it: `schema-as-the-engine-sees-it.txt`)

```
patients (id BIGINT identity PK, mrn UNIQUE + CHECK format, full_name, date_of_birth DATE, created_at)   all NOT NULL
   ▲ FK ON DELETE RESTRICT
claims (id PK, patient_id, cpt_code ─FK─▶ cpt_codes(code), charge_amount_cents CHECK ≥ 0, status CHECK enum, created_at)
   ▲ FK ON DELETE CASCADE
claim_diagnoses (claim_id, icd10_code ─FK RESTRICT─▶ icd10_codes(code), position 1..12)   PK (claim_id, icd10_code), UNIQUE (claim_id, position)
appointment_slots (id PK, provider_id, starts_at, duration_minutes CHECK 5..480)   UNIQUE (provider_id, starts_at)
```

### Code walkthrough (non-obvious decisions)

- **Surrogate PK + natural `UNIQUE`** for patients (an MRN can be corrected or
  merged). **Natural PK** for the code systems: small, immutable reference data,
  the book's §5 exception.
- **Constraint names are explicit**, so every error in the labs names its intent
  (`claims_charge_amount_cents_check`, not an auto-generated name).
- **An index on `claims.patient_id`.** Postgres does not index a foreign key; "this
  patient's claims" and the `RESTRICT` check would scan. Flagged here, explained in Ch 18/19.
- **Migrations run in one transaction.** Postgres DDL is transactional, so a failing
  file leaves nothing half-applied. Versions are recorded in `schema_migrations`.
  The target schema is an identifier (`$1` binds values only), so it is
  allow-listed by pattern and escaped (`pg.escapeIdentifier`). A test proves that
  `pulsely; DROP SCHEMA public` is refused. The same rule applies to a pool's
  `search_path` option.
- **Honest type parsers** (`pool.ts`). `DATE` stays `'YYYY-MM-DD'` text, `BIGINT`
  stays a string, and the row schemas convert counts to numbers deliberately
  (refusing anything beyond 2^53). The measured reasons are in §6.
- **Set-based seeding.** Arrays are bound as parameters and `unnest()`ed by the
  engine. Claims are the exception: one INSERT each, because a multi-row
  `INSERT … RETURNING` does not promise insertion order and each claim's id must
  meet *its* diagnoses.

## 5. How to reproduce

```bash
docker compose -f infrastructure/lab/compose.yaml up -d          # Appendix A Postgres on 127.0.0.1:5433
export DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely
npm run db:migrate && npm run db:seed                            # the `pulsely` schema + synthetic billing data
npx tsx labs/ch15/constraint-proof.ts                            # Ex 1
npx tsx labs/ch15/query-set.ts                                   # Ex 2 (+ the fan-out bug)
npx tsx labs/ch15/three-valued-logic.ts                          # Ex 3
npx tsx labs/ch15/normalization.ts                               # Ex 4
npx tsx labs/ch15/split-chart-race.ts                            # §1
npx tsx labs/ch15/types-at-the-boundary.ts                       # §4
npx vitest run tests/db                                          # all of it, asserted (skips if the lab is down)
```

## 6. Verification & results (raw output in `evidence/chapter-15/`)

- `npm test`: **341/341**, three consecutive runs (8 new tests against the lab
  Postgres 16.16). Typecheck, Spectral and the boundary audit (risk 0) are clean.
- The ch15 tests check the engine's answers against a **JavaScript oracle** computed
  from the same synthetic data, so they don't just echo what the engine returned.

### Ex 1: the engine refuses (`constraint-proof.txt`)

Nine invalid writes, nine refusals, none relying on application code:

| attempt | SQLSTATE | constraint |
|---|---|---|
| a second chart for an MRN | 23505 | `patients_mrn_key` |
| a claim for patient 999 | 23503 | `claims_patient_id_fkey` |
| a negative charge | 23514 | `claims_charge_amount_cents_check` |
| `status = 'pending'` | 23514 | `claims_status_check` |
| a patient with no name | 23502 | NOT NULL on `full_name` |
| an unknown CPT code | 23503 | `claims_cpt_code_fkey` |
| deleting a patient who has claims | 23503 | `claims_patient_id_fkey` (RESTRICT) |
| a second 09:00 slot for c-reyes | 23505 | `appointment_slots_provider_id_starts_at_key` |
| an MRN in the wrong shape | 23514 | `patients_mrn_format_check` |

### Ex 2: the query set (`query-set.txt`)

Data: 40 synthetic patients, 139 claims, 219 diagnosis lines.

- **(a)** `GROUP BY … HAVING COUNT(*) > 0`: 27 patients have submitted claims (top: 4, then 3, 3, 3, 3).
- **(b)** Zero-claim patients: `NOT EXISTS` and `LEFT JOIN … WHERE c.id IS NULL`
  both return MRN-000010, 000029, 000035, 000037. **Identical.**
- **(c)** CTE, top procedure codes by submitted claims: 36415 (13), 93000 (11), 80053 (10), 83036 (9), 99214 (9).

**Fan-out (§6), reproduced.** `SUM(charge)` after joining `claim_diagnoses` gives
**$12,695.00**. The true billed total is **$8,219.00**, and the semi-join
(`EXISTS`) agrees with it. The inflation is ×1.54. The test checks it exactly: the
wrong sum equals each claim's charge times its number of diagnosis lines.

### Ex 3: three-valued logic (`three-valued-logic.txt`)

Pulsely's real `claims` refuses the NULL outright (`23502`). On a nullable scratch
table, **8/8 written predictions held**:

- `= NULL` → [];
- `IS NULL` → [3];
- `NOT IN (… a NULL …)` → **[]**, even though 80053 is billed by nobody;
- `NOT EXISTS` → [80053];
- `!= '99213'` → [2] (**row 3 silently dropped**);
- `IS DISTINCT FROM` → [2, 3];
- `COUNT(*)` 3 vs `COUNT(col)` 2.

### Ex 4: normalization (`normalization.txt`)

The flat `claims_with_patient_and_dx`; "which claims carry I10?" (truth: claims 1–4):

| step | measured |
|---|---|
| 1NF, `LIKE '%I10%'` | 1, 2, 3: misses `'i10;E11.9'` (case) |
| 1NF, `'I10' = ANY(string_to_array(dx_csv, ','))` | 1, 2: misses `'E78.5, I10'` (space) and the `;` |
| 1NF, a typo `'I1O'` (letter O) | accepted: no constraint reaches inside a cell |
| 3NF update anomaly | rename Ada on one claim → her MRN carries 2 names |
| deletion anomaly | void Dmitri's only claim → MRN-000104 is gone entirely |
| insertion anomaly | register a patient with no claim → `23502` (`claim_id`) |

**After decomposing** into patients · claims · icd10_codes · claim_diagnoses:

- a data-quality gate flagged the MRN with conflicting names;
- the typo was quarantined (`7:I1O`), and the FK refuses it outright
  (`23503 claim_diagnoses_icd10_code_fkey`);
- claims carrying I10 come from a join: **1, 2, 3, 4 = truth**;
- renaming Ada once fixes every claim;
- voiding Dmitri's claim keeps Dmitri;
- a patient with no claims registers fine;
- **lossless**: 0 re-joined diagnosis lists differ from the cleaned original. (My
  first run said 1, because I had run the check after deleting a claim; fixed by
  checking before any mutation.)

### §1: the split-chart race (`split-chart-race.txt`; 200 MRNs × 2 simultaneous registrations, pool of 20)

```
A. check-then-insert, NO UNIQUE, simultaneous         gap 0 ms → split charts: 200/200   {"inserted":400}
A. check-then-insert, NO UNIQUE, simultaneous         gap 2 ms → split charts: 200/200   {"inserted":400}
A. check-then-insert, NO UNIQUE, desks 0-10 ms apart  gap 0 ms → split charts: 144/200   {"inserted":344,"refused-by-check":56}
A. check-then-insert, NO UNIQUE, desks 0-10 ms apart  gap 2 ms → split charts: 165/200   {"inserted":365,"refused-by-check":35}
B. check-then-insert, UNIQUE (mrn), simultaneous      gap 2 ms → split charts:   0/200   {"refused-by-engine":200,"inserted":200}
C. INSERT only, constraint decides, simultaneous      gap 0 ms → split charts:   0/200   {"inserted":200,"duplicate-mrn":200}
```

With 400 registrations in flight on 20 connections, every check ran before any
insert. Even with the desks 0–10 ms apart (one run; the staggered numbers vary run
to run), the app-level check let **72–83%** of pairs split. The constraint let **none**.

### §4: types at the boundary (`types-at-the-boundary.txt`, TZ = Europe/Amsterdam)

```
COUNT(*)            pg default: string "2"; typed as number, n + 1 = "21"
BIGINT 2^53+1       pg default: string 9007199254740993; Number() of it = 9007199254740992 (precision lost)
DATE '1815-12-10'   pg default: Date, toISOString() = 1815-12-09T23:42:30.000Z → as a date: 1815-12-09 (a DOB off by one)
DATE '1815-12-10'   src/db pool: "1815-12-10" (a calendar date has no time zone)
```

The 17.5-minute offset is Amsterdam's 1815 *local mean time*: pg built the Date at
local midnight and the ISO string moved it into the previous UTC day. Every type
annotation on those rows would have compiled.

## 7. Exercise solutions

1. **Schema and constraint proof**: `0001` exactly as §4 (plus an MRN format check
   and explicit names); nine refusals read back (§6).
2. **Query set**: `src/db/billing-queries.ts`, each one statement, parameterized,
   explicit `ORDER BY`, rows parsed; the two anti-join spellings compared row for row.
3. **3VL drill**: predictions written into the lab *before* the query runs; 8/8
   held. `NOT IN` with a NULL is empty, while `NOT EXISTS` is right.
4. **Normalization**: the flat table → 1NF (a junction table instead of a CSV cell)
   → 3NF (the patient's name lives with the patient), each anomaly shown first.
   It lands on `patients`, `claims`, `icd10_codes`, `claim_diagnoses` (+ `cpt_codes`
   for 2NF), which became Pulsely's migration 0002.

## 8. Common pitfalls (observed)

- **The check-then-insert race**, at rates of 72–100% under this load (§6).
- **`INSERT … RETURNING` order isn't guaranteed.** My seed first paired returned
  claim ids with diagnoses by position; it now inserts claims one at a time.
- **`SELECT * FROM unnest(…) WITH ORDINALITY`** includes the ordinality column, so
  the INSERT got "more expressions than target columns".
- **Session state behind a pool.** A `TEMP VIEW` created on one connection was
  invisible to the next query, which the pool sent to another connection. Use
  schema objects, or one client for the whole unit of work.
- **pg's defaults:** COUNT and BIGINT as text; DATE shifted by the local time zone (§6).
- **A JavaScript literal can't hold 2^53+1:** my first assertion compared
  `9007199254740992` with itself. It now compares as BigInt.
- **Order of a check vs a mutation:** the lossless check reported a false
  difference when run after a deliberate delete.

## 9. Engineering trade-offs

- **Surrogate vs natural keys:** surrogate for patients and claims (identity must
  survive corrections and merges); natural for code systems (the code *is* the
  identity and never changes).
- **`CHECK` in the engine and messages in the app:** the database holds the hard
  rule for every writer; the zod input schema (`NewPatient`) produces the friendly
  error for the one writer that is the API.
- **`RESTRICT` by default, one `CASCADE`:** diagnosis lines can't outlive their
  claim, so they cascade. Nothing else does: PHI is retained, and a deep cascade is
  a lock storm (§8 of the book).
- **A hand-written migration runner vs a migration tool:** ~55 lines of code that make "the
  schema is code" true today. Expand/contract and zero-downtime changes are Ch 16/38.

## 10. Known limitations

- The API does not read or write Postgres yet. The schema and queries are
  exercised by labs and tests, not by an endpoint (§3).
- `appointment_slots` here guarantees no double-*created* slot. Holding a slot
  while a booking runs needs locking (Ch 17).
- The MRN format `CHECK` encodes a synthetic convention (`MRN-` + 6 digits). Real
  MRNs vary by facility; Ch 16 models identifiers properly.
- In the normalization drill, the flat table carries no date of birth, so the
  decomposed patients get a synthetic placeholder. The conflicting-name policy
  ("latest correction wins") is the lab's, not a clinical rule.
- No row-level security or per-clinician visibility in SQL yet (Ch 32).

## 11. ADRs

None new: the book names no ADR for this chapter. The decisions above (surrogate vs
natural keys, named constraints, transactional migrations, honest type parsers) are
recorded here and feed ADR-016 (data model, Ch 16).

## 12. Differences from the book

- **Additions to §4's schema:** an MRN format `CHECK`, explicit constraint names, an
  index on the FK, `appointment_slots` (named in §1), and migration 0002 (the
  normalization drill's landing).
- **CPT descriptions are paraphrased** (AMA-licensed); ICD-10-CM titles are public
  domain. All patient data is synthetic.
- **The 3VL drill runs on a nullable scratch table**, because the §4 schema (rightly)
  makes `cpt_code NOT NULL`.
- **The 1NF over-match example:** the book's `I100`/`I101` aren't real ICD-10-CM codes,
  so the lab shows the real-world failure modes of a CSV cell instead (case,
  spacing, separators, an un-constrainable typo).
- **No Java/JDBC lab:** the book's Java contrast is illustrative (bind variables are
  a protocol property); Node's parameterization is tested, including an injection
  attempt.
