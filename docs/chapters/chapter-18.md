# Chapter 18: How Databases Store Bytes (Pages, WAL, B-tree vs LSM, OLTP vs OLAP)

> **Book source:** `references/handbook/docs/part-4-data-and-storage/ch18-how-databases-store-bytes.md` · **Tag:** `chapter-18`
> **Pulsely stage:** **Index needs predicted before any index is built, then checked page by page.** No runtime change. The chapter's increment is the prediction drill: `db/schema/pulsely/INDEX_PREDICTIONS.md` was written first, then checked against `EXPLAIN (ANALYZE, BUFFERS)` on a synthetic 1M-encounter load. Three more labs measure selectivity on 5M observations, page splits by key order, and SQLite's file read as raw pages. ADR-018 decides Pulsely's identifier keys. Ch 19 adopts the confirmed indexes as migrations.

## 1. Learning objectives

- Count cost in **pages**, not rows, and read it from `Buffers: shared hit / read`.
- Know the machinery:
  - the page layout (header, slot array, tuples from the end);
  - the buffer pool and its hit ratio;
  - the write-ahead rule;
  - why a B-tree is three or four page reads deep;
  - clustered vs secondary indexes (the bookmark lookup);
  - the LSM bet and its three amplifications.
- Decide whether an index helps from **selectivity**, and order a composite's
  columns: equality first, then sort or range.
- See the write tax of an index and the fragmentation cost of a random key.
- **Predict first, then check.** The skill is the hypothesis, not the `CREATE INDEX`.

## 2. Core concepts (in my own words)

- **A query is a number of page touches.** The same 20 notes cost 2,395 page
  touches through the wrong index and 22 through the right one. The rows were the
  same; the pages weren't.
- **`read` means "not in shared_buffers", not "from disk".** On this lab the 5M-row
  table is 364 MB against a 128 MB pool, so a full scan always shows ~30–40k `read`.
  Those reads were mostly served by the Docker VM's page cache; Postgres relies on
  that second cache by design (§5).
- **Selectivity is a property of the value, not of the column.**
  - The same `(status)` index is ignored for `active` (95%) and used for `deceased` (2%).
  - The same `(loinc_code)` index serves HbA1c (0.1%) in 4,754 pages; for heart rate
    (40%) it saves nothing.
- **A composite index can only seek on a contiguous prefix of its order.**
  - `(loinc_code, observed_at)` serves "code + last week" in about 1,000 pages.
  - It does nothing for "last week" alone (a scan).
  - A cast on `observed_at` keeps only the code half: 48,244 pages instead of 153.
- **No index spans two tables.** Pulsely normalized the diagnosis away from the
  encounter date (Ch 15/16), so the book's `(icd10_code, started_at)` can't exist.
  The work then grows with the code's rows, unless a copy of the date with an owner
  brings the two together (a Ch 16-style denormalization).
- **Key order is a storage decision.** Random keys split pages all over the tree
  and scatter the newest rows across most of the leaves. "Time-ordered" is not enough
  either: a millisecond prefix followed by random bits split as badly as v4.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed:**
  - the physical model (migrations 0001–0008) and its access-pattern inventory;
  - the lab Postgres 16.16;
  - the Ch 15 fixtures (`withLabSchema`).
- **This chapter adds:**
  - **`db/schema/pulsely/INDEX_PREDICTIONS.md`:** the predictions (written before the
    runs) and their validation. `ACCESS_PATTERNS.md` gains patterns #17 and #18.
  - **Labs:**
    - `labs/ch18/explain.ts`: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`, zod-parsed,
      summarized to scans and pages;
    - `prediction-drill.ts` (Ex 1);
    - `selectivity.ts` (Ex 2, plus the billing-report and write-tax measurements);
    - `page-splits.ts` (Ex 3);
    - `sqlite-pages.ts` and `sqlite-btree.ts` (Ex 4).
  - **Tests:** `tests/db/ch18-storage.test.ts` (4) and
    `tests/labs/ch18-sqlite-btree.test.ts` (7).
  - **New tech:** `better-sqlite3` 13.2.0 + `@types/better-sqlite3`, dev-only and
    inspection-only, as ROADMAP planned. It installed from its bundled N-API prebuild,
    with no install script.
  - **Contrib extensions** in the lab database's `public` schema: `pgstattuple`
    (`pgstatindex`) and `pageinspect` (`bt_page_items`). They ship with Postgres; Ch 16
    created `btree_gist` the same way.
  - **Lab infrastructure:** `shm_size: 512mb` on the lab Postgres (see §8).
  - **ADR-018:** identifier keys.
- **Deliberately not changed:** no migration, no API change. The drill's indexes exist
  only in throwaway lab schemas. Turning them into migrations is Ch 19's "Index
  choices from EXPLAIN" ADR, after `pg_stat_statements` shows what production-like
  traffic actually runs.
- **Stays deferred:**
  - **Ch 19:**
    - reading the whole plan (estimates vs actuals, join choice);
    - partial, expression and covering indexes;
    - VACUUM and bloat;
    - WAL and checkpoint knobs.
  - **Ch 20 / Ch 27:** LSM engines in practice. This chapter has no LSM exercise;
    §7's amplification triangle is theory here.
  - **Ch 22:** the inverted index.
  - **Later (OLAP):** a separate analytics store.

## 4. Implementation details

### Files created or modified

| Area | Files |
|---|---|
| predictions | `db/schema/pulsely/INDEX_PREDICTIONS.md` (new), `db/schema/pulsely/ACCESS_PATTERNS.md` (#17, #18) |
| labs | `labs/ch18/{explain,prediction-drill,selectivity,page-splits,sqlite-pages,sqlite-btree}.ts` |
| tests | `tests/db/ch18-storage.test.ts`, `tests/labs/ch18-sqlite-btree.test.ts` |
| lab infra | `infrastructure/lab/compose.yaml` (`shm_size`) |
| deps | `package.json`: `better-sqlite3`, `@types/better-sqlite3` (dev) |
| docs | `docs/adr/ADR-018-identifier-keys-and-their-b-tree-cost.md`, this file, `evidence/chapter-18/` |

### Code walkthrough (non-obvious decisions)

- **Every plan is read twice and the second run is recorded.**
  - On a warm pool, `pages` (hit + read) is what the query *needs*; the hit/read split
    is the cache's state.
  - The first run is kept where the split is the lesson: Ex 2, where a table bigger
    than the pool never warms.
- **Synthetic data with a fixed `setseed`.**
  - The drill (`loadDrill`) generates server-side, in one session, so the shapes the
    predictions assumed are reproducible:
    - 95/3/2% patient statuses;
    - I10 ~28% and N18.30 ~1% of diagnoses;
    - one dialysis-like patient with 400 claims;
    - encounters inserted in time order.
  - The test runs the same loader at 1/10 scale.
- **The 5M-observation load follows Postgres' bulk-load advice.**
  - Drop the secondary index and both FKs, insert in one statement, then rebuild and
    re-validate in one pass each.
  - The trigger-owned `observation_count` (Ch 16) is recomputed by one set-based
    `UPDATE` while its trigger is off, then checked: drift 0.
- **The page-split lab generates keys before it times anything.**
  - Postgres 16 has no `uuidv7()`; the lab's SQL-language versions cost 2–6× `gen_random_uuid()`.
  - The first version timed generation and insertion together. The keys now go into
    an unlogged staging table first; the timed `INSERT … SELECT` copies them in
    insertion order.
- **Two UUIDv7 generators, because the first result was surprising.**
  - `uuidv7_lab()` is the bare RFC 9562 layout: a 48-bit ms timestamp, then random bits.
  - `uuidv7_mono_lab()` puts a 12-bit sub-millisecond fraction in `rand_a` (RFC 9562
    §6.2 method 3).
  - The lab also reports the share of adjacent keys that ascend in insert order, so
    the ordering claim is measured, not assumed.
- **`recentLeafPages` reads the index pages themselves.**
  - It runs `pageinspect.bt_page_items` over every leaf and counts the distinct leaves
    whose heap TID points into the table's last heap pages (the newest ~10k rows).
  - That is the index's share of the hot working set. Buffer counters can't show it
    on Postgres 16, which re-descends the tree for every `= ANY` element.
- **The SQLite reader shares no code with SQLite.**
  - `sqlite-pages.ts` implements varints, records, the four b-tree page types, overflow
    thresholds and freeblocks from the published file format.
  - `crossCheck` compares every page's type, cell count and unused bytes with
    SQLite's `dbstat`.
  - A lookup is checked against a plain `SELECT`.

## 5. How to reproduce

```bash
docker compose -f infrastructure/lab/compose.yaml up -d    # recreate once for shm_size
npx tsx labs/ch18/prediction-drill.ts      # Ex 1   (~1 min)
npx tsx labs/ch18/selectivity.ts           # Ex 2   (~3 min; CH18_OBSERVATIONS=500000 for a quick run)
npx tsx labs/ch18/page-splits.ts           # Ex 3   (~4 min; CH18_SPLIT_ROWS=1000000)
npx tsx labs/ch18/sqlite-btree.ts          # Ex 4   (no services)
npx vitest run tests/db/ch18-storage.test.ts tests/labs/ch18-sqlite-btree.test.ts
```

## 6. Verification & results (raw output in `evidence/chapter-18/`)

- `npm test`: **363/363** (11 new).
  - The suite ran 25 times during the chapter and failed twice.
    - The first failure wasn't captured, and eight reruns didn't reproduce it.
    - The second was an *earlier* test: Ch 14's "rule in < 10 ms" wall-clock assertion
      measured 12.3 ms while Ch 18's database tests ran in parallel. That test now takes
      the minimum of five refused calls (§8).
  - Two of my own new assertions also depended on state shared with parallel test files:
    a 100%-cached check, and a cluster-wide WAL difference. Both were hardened.
  - After those fixes: 6/6 consecutive full runs green, then the final 3× verification.
- Typecheck, build, Spectral, and the boundary audit (src risk 0) are clean.
- **Environment:** Postgres 16.16 in Docker on an M3 (8 CPUs and 8 GB to the VM),
  `shared_buffers` 128 MB, 8 KB pages, SSD.
  - `read` = a miss in `shared_buffers`, mostly served by the VM's page cache, not the disk.
  - There are no cold-disk numbers here (that needs a cache drop the lab can't do without root).

### Ex 1: the prediction drill (`prediction-drill.txt`)

The load is 1,000,000 encounters (156 MB, 20,001 pages; bigger than the pool), 1.86M
diagnoses, 500k claims and 200k patients. It loads in 39 s.

| hot path | variant | pages | ms |
|---|---|---|---|
| P1 MRN | `mrn = $1` (UNIQUE's index) | **4** | 0.01 |
| | `lower(mrn) = lower($1)` | 3,077 | 18.6 |
| P2 notes by provider | existing `(provider_id, scheduled_for)` + sort | 2,395 | 4.88 |
| | **+ `(provider_id, signed_at DESC)`** | **22** | 0.02 |
| P3 N18.30 (1%) + month | existing junction `(icd10_code)` | 29,895 | 35.7 |
| | + `encounters (scheduled_for)` | 10,418 | 13.0 |
| | **denormalized date + `(icd10_code, encounter_at)`** | **289** | 0.18 |
| P3 I10 (28%) + month | existing | 102,197 | 36.8 |
| | + `encounters (scheduled_for)` | 13,224 | 43.3 |
| | **denormalized + composite** | **448** | 1.93 |
| P4 typical patient (3 claims) | `(patient_id)` → composite | 6 → 6 | 0.01 |
| P4 heavy patient (400 claims) | `(patient_id)` → **`(patient_id, submitted_at DESC)`** | 403 → **23** | 0.22 → 0.01 |
| P5 `status = 'active'` (95%) | planner, index present | 3,077 (Seq Scan) | 19.6 |
| | forced plain Index Scan | 3,238 | 16.7 |
| P5 `status = 'deceased'` (2%) | planner | 2,259 (Index Scan) | 0.77 |
| P5b DOB range (98%) | planner | 3,077 (Seq Scan) | 16.9 |
| | forced plain Index Scan | **197,071** | 53.7 |

Other drill results:
- P2 correctness: "newest 20" without `signed_at IS NOT NULL` returned **20 unsigned
  encounters**.
- Redundant-index check:
  - migrated schema: none;
  - after the drill's indexes: `claims_patient_id_idx ⊂ claims_patient_submitted_idx` and
    `encounter_diagnoses_icd10_code_idx ⊂ encounter_diagnoses_code_at_idx`.
- Pulsely's own keys after the load:

  | index | leaf density | fragmentation |
  |---|---|---|
  | PKs (BIGINT identity) | 90.0–90.1% | 0% |
  | `*_public_id_key` (UUIDv4) | 65.6–72.9% | ~50% |

  This is ADR-018's input.

The prediction-vs-measurement verdicts, one per prediction, are in
`db/schema/pulsely/INDEX_PREDICTIONS.md` ("Validation").

### Ex 2: watch selectivity decide (`selectivity.txt`)

The table is 5,000,000 observations: 364 MB, 46,558 pages, 2.8× the buffer pool. It
loads in 10 s, then 4 s to rebuild the index, re-validate the FKs and recompute the
counter (drift 0).

| step | query | pages (2nd run) | hit / read | ms |
|---|---|---|---|---|
| A. no index | HbA1c (0.1%) | 46,558 | 5,752 / 40,806 | 72.8 |
| B. + `(loinc_code)` | HbA1c | **4,754** | **4,754 / 0** | 2.9 |
| B. | heart rate (40%), planner's choice: Bitmap Heap Scan | 48,244 | 0 / 48,244 | 341 |
| B. | heart rate, forced Seq Scan / forced Index Scan | 46,558 / 48,244 | | 289 / 273 |
| C. `(loinc_code)` only | heart rate AND last 7 days | 46,558 (Seq Scan) | 15,664 / 30,894 | 77.5 |
| D. + `(loinc_code, observed_at)` | heart rate AND last 7 days | **1,044** | 1,044 / 0 | 4.3 |
| D. | last 7 days only (not the leading column) | 46,558 (Seq Scan) | | 74.2 |
| D. | heart rate AND `observed_at::date = '2026-12-31'` | 48,244 | | 137 |
| D. | heart rate AND `observed_at` in [12-31, +1 day) | **153** | | 0.77 |
| E. `(loinc_code)` dropped | HbA1c via the composite's prefix | 4,769 | 4,769 / 0 | 2.7 |

- **Index sizes:**
  - `(loinc_code)` is 33 MB: 2M duplicates per code, deduplicated.
  - `(loinc_code, observed_at)` is **150 MB**, about 41% of the table it indexes.
- **F. The billing report vs the charting working set** (the HbA1c lookup, 4,769 pages warm):

  | report | its pages | working-set pages re-read afterwards |
  |---|---|---|
  | full-table `GROUP BY` (Seq Scan) | 46,576 | **0** |
  | six months of heart rate walked through the index | 30,968 | **250** (5%) |

- **G. The write tax** (500,000 rows, median of 3):

  | secondary indexes | rows/s | WAL | index bytes |
  |---|---|---|---|
  | 0 | 630k | 82 MB | 11 MB |
  | 1 | 408k | 117 MB | 18 MB |
  | 3 | 250k | 185 MB | 45 MB |
  | 6 | **120k** | **307 MB** | **101 MB** (vs a 36 MB table) |

### Ex 3: page splits (`page-splits.txt`; 5M rows per key, keys generated before timing)

| key | rows/s | first → last 10% | WAL | PK MB | leaf density | after REINDEX | newest 10k rows on |
|---|---|---|---|---|---|---|---|
| bigserial | 1,195,576 | 1.18M → 1.14M | 844 MB | 107.1 | 90.1% | 107.1 | 29 leaves |
| UUIDv7 ms + random | 846,890 | 835k → 744k | 976 MB | 192.1 | 70.6% | 150.4 | 52 |
| UUIDv7 monotonic | 964,496 | 989k → 800k | 926 MB | **150.4** | **90.0%** | 150.4 | 39 |
| UUIDv4 | **334,285** | 486k → **203k** | 1,197 MB | 190.4 | 71.2% | 150.4 | **8,163** |

- Key generation alone, 1M keys: `gen_random_uuid()` 482 ms, `uuidv7_lab()` 986 ms,
  `uuidv7_mono_lab()` 2,659 ms. Excluded from the table above.
- Keys ascending in insert order:

  | key | adjacent pairs ascending |
  |---|---|
  | bigserial | 100% |
  | UUIDv7 monotonic | 100% |
  | UUIDv7 ms + random | 50.06% |
  | UUIDv4 | 50.01% |

### Ex 4: SQLite's file is the B-tree (`sqlite-btree.txt`; SQLite 3.54.1, 100k rows per table)

- **Agreement with SQLite:** `dbstat` agrees with our reader on **every page** (20,595 /
  5,034 / 320 pages at 1 KB / 4 KB / 64 KB).

- **Shape:**

  | page size | table depth (pages per level) | index depth | table interior fan-out |
  |---|---|---|---|
  | 1,024 | 3 [1, 49, 4,967] | 4 | 100 |
  | 4,096 | 3 [1, 3, 1,213] | 3 | 304 (index: 78; interior table cells carry only a rowid) |
  | 65,536 | 2 [1, 76] | 2 | 76 |

- **A page, literally** (4 KB, page 8, a table leaf):
  - an 8-byte header, then a slot array of 86 two-byte pointers `[4051, 4006, …, 206]`;
  - 26 free bytes;
  - cells from offset 206 to the end.
  - Slot 0 (rowid 1) sits at the **end** of the page: rows fill inward.
- **One lookup:**
  - rowid 77,777 is pages `2 → 3849 → 3896`, **3 reads**. The row decoded from raw bytes
    equals SQLite's `SELECT`.
  - Through `observations_code_time`: `3 → 441 → 10` gives entry
    `["4548-4", "2026-07-05T01:03:25.920Z", 50698]`, then table pages `2 → 1962 → 2528`:
    **3 + 3 reads** (the bookmark lookup).
- **Random vs sequential keys** (same 16-char width), 4 KB:

  | key order | leaf fill | pages holding the newest 1,000 entries |
  |---|---|---|
  | sequential | 87.5% | **8** of 692 |
  | random | 90.0% | **510** of 672 |

## 7. Exercise solutions

1. **Prediction drill:**
   - The predictions came first: `INDEX_PREDICTIONS.md`, written before the drill ran.
   - The check is `labs/ch18/prediction-drill.ts`.
   - The verdict table is in the same file. Of 27 checks across the four exercises,
     20 held, 3 were partly wrong and 4 were wrong.
   - The deliberate non-index is P5. The planner refused it for 95% and used it for 2%.
2. **Selectivity on 5M observations:** `labs/ch18/selectivity.ts`. Steps A–E are the book's
   sequence. F (the billing-report blast radius) and G (the write tax) measure the §1
   stories.
3. **Page splits:** `labs/ch18/page-splits.ts`. The book's pair (UUIDv4 vs bigserial), plus
   two UUIDv7 variants that separate order from width and expose the naive-v7 trap.
4. **SQLite B-tree on disk:** `labs/ch18/sqlite-pages.ts` (a reader written from the file
   format) and `labs/ch18/sqlite-btree.ts`. Tested against `dbstat` and SQL in
   `tests/labs/ch18-sqlite-btree.test.ts`.

## 8. Common pitfalls (observed here)

- **Docker's 64 MB `/dev/shm` breaks parallel index builds.**
  - `CREATE INDEX` on 5M rows failed with *could not resize shared memory segment … No
    space left on device* (SQLSTATE 53100): a parallel build's 64 MB DSM segment.
  - Fixed in the lab compose (`shm_size: 512mb`). Production containers need the same
    care.
- **`ORDER BY x DESC` puts NULLs first in Postgres.** "The 20 newest signed notes" without
  `signed_at IS NOT NULL` returned 20 unsigned encounters.
- **A "UUIDv7" is not automatically index-friendly.** The bare layout (ms + random) bloats
  like v4 under a burst. Use a monotonic generator.
- **Timing the generator with the insert.** The first page-split run charged the
  SQL-language v7 function's cost (5.5× `gen_random_uuid()`) to the B-tree. The fix was
  pre-generated keys.
- **One wall-clock sample is not a measurement.**
  - One write-tax run measured 3.5 s for a configuration whose repeats take 1.2–1.3 s.
    The lab now reports the median of three, with the range.
  - Likewise, the cluster-wide WAL LSN counts every concurrent writer, so the lab reads
    the statement's own WAL from `EXPLAIN (WAL)`.
- **A wall-clock assertion in an old test flaked under a bigger suite.**
  - Ch 14's "< 10 ms" measured 12.3 ms once, with Ch 18's DB tests in parallel.
  - The fix measures the minimum of five calls. The bar was not raised.
- **A test parameter that only worked at one scale.** The drill picked provider
  `min(id) + 200`, which doesn't exist when the test loads 50 providers. The plan then
  "proved" a 3-page query. It now picks the middle provider, and the test asserts the
  query returned 20 rows.
- **"Indexes make queries fast."** Six secondary indexes cut insert throughput 5.3× and
  added 2.8× the table's size in index bytes (G).

## 9. Engineering trade-offs

- **Index per access pattern, never per column.**
  - The drill added three indexes that each removed 1–2 orders of magnitude of page
    touches, and showed two that don't help at all: `(status)` and P4's composite for
    typical patients.
  - Every one of them costs writes (G).
- **Composite vs denormalization (P3).**
  - The 100–230× win needs the encounter date copied into the junction, a second copy
    with an owner (trigger) and a staleness budget of 0.
  - The alternative, `encounters (scheduled_for)`, is a plain index with a 3–8× win
    (2.9× for the rare code, 7.7× for the common one).
  - Ch 19 decides, with the pattern's real frequency from `pg_stat_statements`.
- **Random vs ordered keys (ADR-018).** Tidy B-trees vs not publishing creation dates.
  Pulsely keeps v4 where the id names a person or a clinical event, and confines the cost
  to one point-lookup index per table.
- **Bitmap vs plain index vs seq scan.** Postgres has a middle option that reads heap
  pages in physical order. At 40% selectivity all three cost the same pages within 4%;
  the decision is CPU and the cost model, not I/O shape.
- **The buffer pool defends itself, partially.**
  - A big sequential scan uses a small ring, so it evicted **nothing** of the working set.
  - An index walk over 31k pages evicted 5%. Clock-sweep usage counts protected the
    rest.
  - §1's blast radius is still real: the OS page cache, the I/O bandwidth, and repeated
    or concurrent reports. It is weaker for one sequential report than the book implies.

## 10. Known limitations (deliberate and accidental)

- **No cold-disk numbers.** `read` here is mostly the VM's page cache. The drop from
  "hit" to "read" is shown; the drop from "page cache" to "SSD" is not.
- **Single-machine, single-client measurements.** Each lab ran on an otherwise idle lab
  database. The drill's evidence is the third full run, with identical page counts
  across runs (the data is seeded).
- **The P3 denormalization and P2/P4 indexes exist only in lab schemas.** The real
  migrations are Ch 19's, as is the MRN normalization / expression index.
- **The LSM half of the chapter is not exercised.** The book's exercises don't ask for
  it, and no LSM engine is in the stack before the chapters that bring one in.
- **The API still mints UUIDv7 ids** for encounters and claims (Ch 10). They aren't in
  Postgres yet, so nothing fragments today; ADR-018 schedules the switch to v4 at each
  move.
- **The SQLite reader** decodes only what this chapter needs: no overflow-chain
  following, no WAL-mode files, BINARY collation only in `lookupIndex`.

## 11. ADRs

- **ADR-018 (new):** identifier keys and their B-tree cost. Internal BIGINT identity PKs;
  patient-linked public ids stay UUIDv4 (no embedded dates); any time-ordered UUID must be
  monotonic.

## 12. Differences from the book

- **"Login by email" → MRN lookup.** Pulsely has no staff-credential table until Ch 32
  (authentication). The same lesson (UNIQUE ⇒ index; confirm, don't duplicate; a function
  on the column defeats it) is shown on `patients.mrn`.
- **`is_active` → `status`.** Pulsely's lifecycle is an enum (Ch 16). The non-index lesson
  is the same, plus the same index serving the rare value.
- **`(icd10_code, started_at)` can't exist in Pulsely.** The code and the date are in two
  tables after normalization. Measured: the three alternatives, and the denormalization
  that makes the book's composite possible.
- **"Bookmark lookups one row at a time in random order"** is true for a range on an
  uncorrelated column (measured 64× the scan's page touches). It is *not* true for an
  equality on a low-cardinality column in Postgres ≥ 12, where duplicates are kept in
  heap order.
- **"The planner will ignore the index"** held at 95% but not at 40%: Postgres used a
  bitmap scan, a plan between the two the chapter describes.
- **"Random keys fragment B-trees"** held for Postgres (71% density, 8,163 leaves for the
  newest rows). In SQLite only the locality part holds: sibling rebalancing keeps random
  leaves ~90% full.
- **"Use time-ordered identifiers"** needs two qualifiers.
  - It must be monotonic under bursts (measured).
  - For patient-linked ids it is overridden by §8's own "storage leaks information"
    (ADR-018).
  - This also catches Pulsely's own Ch 10 choice: the API mints encounter and claim ids
    with Node's `randomUUIDv7()`, measured non-monotonic (50.0% of consecutive ids
    ascend). ADR-018 replaces them with v4 at each aggregate's move (encounters in Ch 19).
- **The analytics blast radius** was measured weaker than §1 implies for one sequential
  report (ring buffer). Recorded as a nuance, not a contradiction.
- **Borrowed:** `better-sqlite3` (planned for this chapter, dev-only); Postgres contrib
  `pgstattuple` and `pageinspect` (ship with Postgres; used for measurement only).
