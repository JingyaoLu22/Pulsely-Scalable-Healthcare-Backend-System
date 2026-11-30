# Pulsely index predictions (Ch 18 Ex 1)

> Written **before** a single `CREATE INDEX` was run against the drill's data, as the
> chapter asks. Each prediction comes from the access pattern
> (`ACCESS_PATTERNS.md`) and the expected selectivity, stated in **pages**, because
> page count, not row count, is the cost.
>
> Then `labs/ch18/prediction-drill.ts` checks each one against `EXPLAIN (ANALYZE, BUFFERS)`
> on a synthetic load. The **Validation** section at the end records what the
> plans showed, including the predictions that were wrong. This is not the full
> `EXPLAIN` discipline (Ch 19). That chapter turns the surviving predictions into
> migrations and an ADR ("Index choices from EXPLAIN").

## The data the predictions assume

The drill builds this synthetic data in a lab schema. No real patients; generated with a fixed `setseed`.

| Table | Rows | Shape that matters |
|---|---|---|
| providers | 400 | — |
| patients | 200,000 | `status`: 95% `active`, 3% `inactive`, 2% `deceased` |
| encounters | 1,000,000 | inserted in `scheduled_for` order over 2024–2026, so one provider's ~2,500 encounters are spread over the whole heap; 75% signed |
| encounter_diagnoses | ~2,000,000 | 1–3 codes per encounter; `I10` common (~30% of rows), `N18.30` rare (~1%) |
| claims | 500,000 | ~2.5 per patient, plus one heavy patient with 400 (dialysis-like); 15% drafts with no `submitted_at` |

Postgres facts used (8 KB pages):
- the encounters heap is about 1,000,000 / ~60 rows per page ≈ 17k pages;
- `shared_buffers` = 128 MB = 16,384 pages;
- a B-tree over 10⁵–10⁶ keys is 2–3 levels.

## The book's four hot paths, mapped to Pulsely's schema

### P1. "Login by email" → Pulsely's identity lookups (`patients.mrn`)

- **Deviation.** Pulsely has no staff-login table with an `email` yet. Staff accounts and
  credentials arrive with authentication (Ch 32). Adding an `email` column now would
  be a column with no writer. The identical lookup today is ACCESS_PATTERNS #1, "find
  a patient by MRN" (front desk): high cardinality, one row.
- **Prediction:** covered already. `CONSTRAINT patients_mrn_key UNIQUE (mrn)` created a
  B-tree, so **confirm, don't duplicate**. Plan: `Index Scan using patients_mrn_key`,
  ≤ 4 index pages + 1 heap page.
- **Corollary (§6, sargability):** `WHERE lower(mrn) = lower($1)` cannot use that index
  (it is sorted on the raw column). Prediction: a `Seq Scan` over every patient page.
  The fix is to store MRNs normalized (or an expression index, Ch 19), never a second plain index.

### P2. Chart notes by provider, recent first (the clinician's own signed notes)

```sql
SELECT id, signed_at, reason FROM encounters
 WHERE provider_id = $1 AND signed_at IS NOT NULL ORDER BY signed_at DESC LIMIT 20
```

- **Today:** `encounters_provider_schedule_idx (provider_id, scheduled_for)`. Its prefix
  finds the provider, but its order is the *schedule*, not the signature.
- **Prediction (today):** read all of the provider's ~2,500 encounters (≈ 2,000+ heap pages,
  since they are scattered), then a top-N sort. Order of 2,000–2,500 buffers.
- **Prediction (with `(provider_id, signed_at DESC)`):** `Index Scan … Limit`, no sort,
  ~3 index pages + ≤ 20 heap pages ≈ **25 buffers** (≈ 100× fewer).
  The equality column goes first and the sort column second; `(signed_at, provider_id)` would not seek.
- **Correctness prediction:** `DESC` means `NULLS FIRST` in Postgres. Without
  `signed_at IS NOT NULL`, "the 20 most recent notes" would be the 20 **unsigned**
  encounters. The predicate is part of the query, not an optimisation.

### P3. Encounters by diagnosis + date window

- **Deviation forced by the model.** The book's `(icd10_code, started_at)` assumes one
  table. In Pulsely (Ch 15/16 normalization) the code lives in `encounter_diagnoses` and
  the date (`scheduled_for`) in `encounters`. **No single index can span two tables.**
- **Query:**

  ```sql
  SELECT e.id FROM encounter_diagnoses d JOIN encounters e ON e.id = d.encounter_id
   WHERE d.icd10_code = $1 AND e.scheduled_for >= $2 AND e.scheduled_for < $3
  ```

  The window is one month (≈ 2.8% of encounters).
- **Prediction (today: `(icd10_code)` on the junction):** work grows with the *code's* rows,
  not the answer's.
  - Rare code: ~20k junction rows, each probing an encounter.
  - Common code: ~600k rows, so a hash join over a full encounters scan.
  - Both are ≥ ~17k pages (the size of the encounters heap), for an answer of ~560 (rare)
    or ~17k (common) rows.
- **Prediction (+ `encounters (scheduled_for)`):** the planner can start from the date
  side (the month is ~470 contiguous heap pages, because encounters are in time order)
  and probe the junction's PK `(encounter_id, icd10_code)`. Better for the common code.
  For the rare code it is still ~28k probes.
- **Prediction (denormalize the encounter date into the junction + `(icd10_code, encounter_at)`):**
  this is the book's composite, made possible by a copy with an owner (Ch 16
  discipline). The seek lands on code + window, so the work grows with the answer:
  ~600 buffers for the rare code. **The best plan, at the price of a denormalization;
  decided in Ch 19, not here.**

### P4. Claims by patient, newest first (ACCESS_PATTERNS #10)

```sql
SELECT id, status, submitted_at FROM claims WHERE patient_id = $1 ORDER BY submitted_at DESC LIMIT 20
```

- **Today:** `claims_patient_id_idx (patient_id)`.
- **Prediction (typical patient, ~2.5 claims):** the book's composite
  `(patient_id, submitted_at DESC)` is the right *shape* but buys ~nothing. Sorting 3
  rows is free; both plans touch ~5 buffers.
- **Prediction (heavy patient, 400 claims):** today, 400 heap fetches + sort
  (~400 buffers). The composite reads 20 rows already in order (~25 buffers).
- **Rule:** if built, it **replaces** `claims_patient_id_idx` (its prefix serves every
  `patient_id = $1` lookup). Two overlapping indexes is a double write tax.
- **Correctness prediction:** drafts have no `submitted_at`, so `DESC` lists them **first**.
  That is acceptable here (unsent work on top); say so explicitly.

### P5. The deliberate NON-index: `patients WHERE status = 'active'` (95%)

The book's example is `is_active`; Pulsely's lifecycle is a `status` column.

- **Prediction:** don't build it. Selectivity ≈ 0.95 means bookmark lookups for nearly the
  whole table.
- If someone builds it anyway, the planner ignores it (`Seq Scan`, ~1.8k pages).
- Forced through it:
  - as a bitmap scan, it reads every heap page *plus* the index;
  - as a plain index scan, it does ~190k heap fetches, two orders of magnitude more page touches.
- **Same index, other value:** `status = 'deceased'` (2%, ~4k rows) **is** selective, so
  the planner *uses* the index. The value's selectivity, not the column, decides. A
  partial index for the rare states is Ch 19's tool.

## Ex 2–4 predictions (selectivity, page splits, SQLite B-tree)

### Ex 2: 5M observations, `EXPLAIN (ANALYZE, BUFFERS)`

- **No index:** heart rate (`8867-4`, 40%) and HbA1c (`4548-4`, 0.1%) both `Seq Scan` the
  whole heap (~50k pages ≈ 400 MB). The heap is bigger than `shared_buffers`, so even a
  repeat run shows mostly `read`, not `hit`. A table larger than the pool can't be warm.
- **+ `(loinc_code)`:**
  - HbA1c (5k rows, scattered) becomes a bitmap/index scan of ~5k pages, ~10× fewer.
    A repeat run is all `hit` (the working set fits).
  - Heart rate stays a `Seq Scan`: the index is ignored at 40%.
- **Equality + range** (`8867-4` in the last 7 days, ≈ 38k rows on ≈ 1k contiguous pages):
  - `(loinc_code)` alone has no way to seek on time: tens of thousands of pages;
  - `(loinc_code, observed_at)` seeks straight to the range: ~1.1k buffers.
- **Order:** `WHERE observed_at > …` alone cannot use `(loinc_code, observed_at)` (time isn't
  the leading column). Postgres 16 has no skip scan, so the plan is a `Seq Scan`.
- **Sargability:** `observed_at::date = '2026-12-31'` loses the range half of the composite;
  `observed_at >= '2026-12-31' AND < '2027-01-01'` keeps it.

### Ex 3: random UUIDv4 vs time-ordered keys (5M rows each)

- **Index size:**
  - bigserial PK ≈ 110 MB;
  - UUIDv7 PK ≈ 150 MB (a 16-byte key, appended at the right edge, leaves ~90% full);
  - UUIDv4 PK ≈ **210–230 MB**: same key width as v7, but random splits leave leaves
    ~70% full (the classic ln 2 steady state).
- **The control:** v4 vs v7 isolates *order* from *key width*. A `REINDEX` of the v4 index
  shrinks it back to ≈ v7's size, which proves the extra space was splits, not data.
- **Throughput:** v4 inserts slow down once its index outgrows `shared_buffers`
  (~3M rows). v4 also writes several times the WAL: after each checkpoint, the first
  touch of every page logs a full-page image, and random keys touch far more pages.
- **The most recent 10k keys** (the hot working set): v4 needs ~10k distinct leaf pages to
  hold them; v7/bigserial need tens.

### Ex 4: SQLite's file is the B-tree

- **Depth at 100k rows, page size 4,096:**
  - the rowid table is 3 levels (root → interior → ~1,200 leaves);
  - at 1,024 bytes it is 4 levels;
  - at 65,536 it is 2 levels.
- **Fill:** appending by rowid fills leaves almost completely; an index on a random key
  leaves them ~⅔ full.
- **One lookup:** one page per level, plus, through a secondary index, a second walk of
  the table tree (the bookmark lookup).

## Validation

Recorded after the predictions above were written, from the runs in
`docs/chapters/evidence/chapter-18/`. Each figure is a warm second run;
**pages** = shared hit + read. Full tables are in `docs/chapters/chapter-18.md`.

| # | Prediction | Measured | Verdict |
|---|---|---|---|
| P1 | MRN lookup already covered by `patients_mrn_key`, ≤ 5 pages | `Index Scan using patients_mrn_key`, **4 pages**, 0.01 ms | ✅ held. Confirmed, not duplicated |
| P1 | `lower(mrn)` can't use it: Seq Scan | Parallel Seq Scan, **3,077 pages** (every patient page), 18.6 ms | ✅ held |
| P2 | today ≈ 2,000–2,500 pages + sort; composite ≈ 25 | **2,395 → 22 pages**, 4.9 → 0.02 ms | ✅ held |
| P2 | without `signed_at IS NOT NULL`, DESC returns unsigned first | **20 of 20** rows were unsigned encounters | ✅ held (a correctness bug avoided) |
| P3 | today: work ∝ the code or the table, ≥ ~17k pages | rare: **29,895 pages** (hash join over a full encounters scan); common: **102,197** (27k PK probes) | ✅ held; common worse than predicted |
| P3 | + `encounters (scheduled_for)`: planner starts from the date side and probes the junction's PK | rare **10,418**, common **13,224** pages, but via a **hash join** of both sides: the code side still reads ~9.8k–12.5k junction pages | ⚠️ partly wrong: it hashed instead of probing; same order of magnitude |
| P3 | denormalized date + `(icd10_code, encounter_at)` ∝ the answer (~600 for the rare code) | rare **289**, common **448** pages (100× and 230× fewer than today) | ✅ held, better than predicted |
| P4 | typical patient: no gain | **6 → 6 pages** | ✅ held |
| P4 | heavy patient: ~400 → ~25 | **403 → 23 pages** | ✅ held |
| P4 | the composite makes `claims_patient_id_idx` redundant | redundant-index check: `claims_patient_id_idx ⊂ claims_patient_submitted_idx` | ✅ held |
| P5 | 95% `active`: planner ignores the index | `Seq Scan`, 3,077 pages, with the index present | ✅ held |
| P5 | forced plain index scan ≈ 190k page touches | **3,238** pages (17 ms vs the scan's 20 ms) | ❌ **wrong.** Since Postgres 12, B-tree duplicates are stored in heap-TID order, so an *equality* scan of a low-cardinality value visits the heap in physical order. The index still buys nothing (+161 index pages) and taxes every write |
| P5b | (added to test the book's claim) a 98% *range* on an uncorrelated column, forced through its index | **197,071 page touches** vs 3,077 for the scan (64×), 53.7 vs 16.9 ms | ✅ the book's "one row at a time in random order" cost, where it really applies |
| P5 | 2% `deceased`: the same index is used | `Index Scan using patients_status_idx`, 2,259 pages | ✅ held |
| Ex 2 | no index: Seq Scan for both codes; repeat runs still mostly `read` | **46,558 pages** both; 2nd run ~5.7k hit / ~40.9k read | ✅ held. 364 MB heap vs 128 MB pool |
| Ex 2 | `(loinc_code)`: HbA1c ~5k pages, ~10× fewer; fully cached on repeat | **4,754 pages** (9.8× fewer), 2nd run 100% hit, 2.9 vs 72.8 ms | ✅ held |
| Ex 2 | heart rate (40%) stays a Seq Scan | planner chose a **Bitmap Heap Scan** (48,244 pages, 341 ms); forced Seq Scan 289 ms, forced Index Scan 273 ms | ❌ **wrong.** At 40% the planner used the index in bitmap mode, which reads heap pages in physical order. All three plans read every heap page; the planner's pick was the slowest by ~15–25% on this cached lab (a cost-model question for Ch 19) |
| Ex 2 | equality + range: `(loinc_code)` → tens of thousands; composite ~1.1k | **46,558 → 1,044 pages**, 77 → 4.3 ms | ✅ held |
| Ex 2 | `observed_at > …` alone can't use `(loinc_code, observed_at)` | Seq Scan, 46,558 pages | ✅ held |
| Ex 2 | `observed_at::date = …` loses the range half | **48,244 pages** (137 ms) vs the sargable range **153 pages** (0.77 ms) | ✅ held |
| Ex 3 | v4 PK ≈ 210–230 MB, v7 ≈ 150 MB; REINDEX shrinks v4 to ≈ v7 | v4 **190 MB**, REINDEX → 150 MB; **monotonic** v7 150 MB | ✅ held (a little less bloat than predicted) |
| Ex 3 | a time-ordered UUIDv7 stays compact | the bare **ms + random** v7 bloated to **192 MB / 70.6%**, as bad as v4 | ❌ **wrong for the naive generator.** ~1,000 keys share each millisecond in random order. A monotonic v7 (RFC 9562 method 3) is needed (ADR-018) |
| Ex 3 | v4 slows past ~3M rows; several × the WAL | v4 **486k → 203k rows/s**; WAL **1.29×** monotonic v7 | ✅ throughput held; ⚠️ WAL ratio much smaller than "several ×": only 1–2 checkpoints fell inside a 5–15 s run |
| Ex 3 | newest 10k rows: v4 ~10k leaves, ordered keys tens | v4 **8,163**, v7 monotonic **39**, bigserial **29** | ✅ held |
| Ex 4 | SQLite rowid table: 3 levels at 4 KB, 4 at 1 KB, 2 at 64 KB | **3 / 3 / 2**: 1 KB pages still hold ~100 rowid dividers, so the table stayed at 3 (its index went to 4) | ⚠️ 1 KB was wrong for the table |
| Ex 4 | random-key index leaves ≈ ⅔ full | **88–90% vs 87.5%** sequential | ❌ **wrong for SQLite.** It rebalances an overflowing page with up to two siblings instead of splitting 50/50. The cost that remains is locality: the newest 1,000 entries sit on **510 of 672 pages** vs **8** |
| Ex 4 | a lookup = one page per level; via an index, two walks | **3** page reads; through the index **3 + 3** | ✅ held |

**Outcome in Ch 19 (ADR-019a): only what the API's own statements needed.** Ch 19 ranked the
API's real statements under load (`pg_stat_statements`). None of P2, P3, P4 or the MRN and
status ideas is a query the API runs yet, so none was migrated: each waits for the feature
that issues it. The indexes Ch 19 did ship came from its own top 5:
- `encounters (patient_id, created_at, public_id)`, replacing `(patient_id)`;
- a partial index on open encounters.

**What carried to Ch 19** (migrations + the "Index choices from EXPLAIN" ADR):
- P2's `(provider_id, signed_at DESC)`;
- P4's `(patient_id, submitted_at DESC)` **replacing** `claims_patient_id_idx`;
- P3's denormalization (a copy with an owner trigger, Ch 16 discipline) vs a cheaper plan;
- MRN normalization or an expression index instead of `lower(mrn)`;
- a partial index for rare patient statuses instead of `(status)`.
