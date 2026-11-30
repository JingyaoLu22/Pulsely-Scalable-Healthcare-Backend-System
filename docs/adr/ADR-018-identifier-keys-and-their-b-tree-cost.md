# ADR-018: Identifier keys and their B-tree cost

- **Status:** Accepted (Ch 18)
- **Date:** 2026-11-30
- **Applies to:** every table in `db/schema/pulsely/`. It confirms the 0001–0008 key
  choices and sets the rule for new tables.
- **Evidence:** `docs/chapters/evidence/chapter-18/page-splits.txt` (5M rows per key type),
  `prediction-drill.txt` (Pulsely's own key indexes after a 1M-encounter load)
- **Guarded by:** `tests/db/ch18-storage.test.ts` (Ex 3: v4 vs monotonic v7, density, locality, REINDEX)

## Context

Since Ch 15/16, every Pulsely table has two identifiers:

- an internal surrogate `id BIGINT GENERATED ALWAYS AS IDENTITY` (the PK, never leaves
  the database);
- where an id is exposed (patients, encounters, claims), a `public_id UUID DEFAULT
  gen_random_uuid()` (UUIDv4) under a `UNIQUE` index. ADR-016 chose it so URLs can't be
  enumerated (§8 IDOR).

The API's in-memory domain does something else: since Ch 10 it mints encounter and claim
ids with Node's `crypto.randomUUIDv7()` (`src/v1/domain/ids.ts`), so that sorting a
collection by id gives creation order for keyset paging. When those aggregates move to
Postgres, the API's ids become the `public_id`s. The two choices have to be reconciled.

Ch 18 §4/§6 says random keys fragment B-trees and recommends time-ordered ids
(UUIDv7, ULID, bigserial). The lab measured what each choice costs on Postgres 16
(8 KB pages, `shared_buffers` 128 MB). The table has 5M rows per run, and the keys are
pre-generated, so only the insert is timed.

| key | rows/s (first → last 10%) | PK size | leaf density | after REINDEX | WAL | leaf pages holding the newest 10k rows |
|---|---|---|---|---|---|---|
| bigserial (8 B) | 1.18M → 1.14M | 107 MB | 90.1% | 107 MB | 844 MB | 29 |
| UUIDv7, ms + random (16 B) | 835k → 744k | 192 MB | 70.6% | 150 MB | 976 MB | 52 |
| UUIDv7, monotonic (16 B) | 989k → 800k | **150 MB** | **90.0%** | 150 MB | 926 MB | 39 |
| UUIDv4 (16 B) | 486k → **203k** | 190 MB | 71.2% | 150 MB | 1,197 MB | **8,163** |

Pulsely's own schema shows the same split after the drill's load:

| index | leaf density | fragmentation |
|---|---|---|
| `encounters_pkey` | 90.1% | 0% |
| `encounters_public_id_key` | 72.0% | 50.1% |
| `patients_public_id_key` | 65.6% | 50.0% |
| `claims_public_id_key` | 72.9% | 49.6% |

What the measurements say:

1. **Order, not width, causes the split cost.** The three UUIDs have the same 16-byte
   key. A REINDEX packs all three to 150 MB; only the insertion order differed.
2. **"Time-ordered" is not enough under a burst.**
   - A UUIDv7 made of a millisecond prefix and random bits is the bare RFC 9562 layout.
     Node's `randomUUIDv7()` is this kind: 50.0% of 100k consecutive ids ascend.
   - At the lab's rate (~1,000 keys per millisecond) it splits as badly as v4 (70.6% vs
     71.2%). Only the monotonic generator (RFC 9562 §6.2 method 3, a sub-millisecond
     fraction) appends cleanly.
   - At an API's rate (a few ids per millisecond at most) the bare layout is nearly
     monotonic. The trap is bulk loads and firehoses.
3. **v4 gets slower as the table grows.** Its insert rate fell from 486k to 203k rows/s
   as the index outgrew `shared_buffers`, and the newest rows sit on 8,163 different leaf
   pages instead of ~40. A monotonic key's rate barely moves.
4. **A time-ordered id discloses its creation time** to anyone who sees it: URLs, logs,
   referrers, partner payloads, support tickets.
   - An encounter's `public_id` would carry the visit's date and time.
   - A patient's would carry the registration date.
   - These are dates directly related to an individual, the kind of date element HIPAA's
     Safe Harbor de-identification removes.

## Decision

1. **Internal primary keys stay `BIGINT GENERATED ALWAYS AS IDENTITY`.**
   - They are monotonic, 8 bytes, and append-only in their B-tree.
   - Every foreign key and join uses them, so the hot structures (PKs, FK indexes) stay at ~90% density.
2. **Patient-linked public ids stay random (UUIDv4)** for patients, encounters and
   claims, and any future id that names a clinical event or a person.
   - Their `UNIQUE` index's measured cost is accepted: ~70% density, ~1.3× the packed
     size, scattered inserts.
   - That index serves point lookups only (ACCESS_PATTERNS #2, #9), never ranges or joins.
   - **This supersedes Ch 10's UUIDv7 for encounter and claim ids, at each aggregate's
     move to Postgres:** encounters in Ch 19, claims in Ch 25–26, orders in Part V.
     - The adapter mints v4 (`crypto.randomUUID()` or the column default).
     - Collections page by an explicit `(created_at, public_id)` order instead of by id
       (ADR-011's allow-listed total orders).
     - Until a move, the in-memory adapters keep v7. Their ids never outlive the process
       (synthetic, seeded data), so no issued id has to change.
3. **Where a time-ordered UUID is acceptable** (ids that reveal nothing about a person
   and must sort by time, e.g. event or message ids in Ch 26–27), it must be
   **monotonic within the millisecond**, using RFC 9562 method 1 or 3, or the
   database's own generator. Never the bare millisecond prefix followed by random bits.
4. **No UUID is ever a clustering or join key in Pulsely.** If a table ever needs a
   UUID as its only key, the choice is reviewed against this ADR first.

## Alternatives considered

- **UUIDv7 public ids everywhere** (the book's §6 fix).
  - Measured: tidy B-trees and ~4× v4's insert rate at the end of the run.
  - Rejected for patient-linked ids: the id would publish an encounter's date and a
    patient's registration date. The fragmentation it removes is on one secondary
    index per table.
- **bigserial / identity as the public id.** Rejected in Ch 16: enumerable (IDOR), and it
  reveals volumes (how many patients a clinic has).
- **Encrypting a monotonic id into an opaque token** (a format-preserving or keyed
  permutation of the BIGINT). This is tidy storage *and* opaque ids, at the cost of key
  management and rotation. Deferred to Ch 31 (cryptography). If the `public_id`
  indexes' cost ever matters, this is the path, not v7.
- **Periodic `REINDEX CONCURRENTLY`** to repack the v4 indexes. Available when bloat is
  measured to matter (Ch 19 measures bloat). It doesn't fix insert locality.

## Consequences

- The schema keeps its current key shape. No migration.
- **Done in Ch 19:** encounters mint v4 (`newEncounterId`), and the Postgres adapter pages by
  `(created_at, public_id)` (ADR-019a). The v1 contract is unaffected: ids are `format: uuid`
  strings, and the documented order is creation order.
- Each patient-linked table carries one deliberately "fragmented" index. Ch 19's bloat
  monitoring should expect ~65–75% leaf density on `*_public_id_key` and ~90% elsewhere.
  An alert threshold must not treat the former as a fault.
- Insert-heavy patient-linked tables (the RPM firehose) pay v4's locality cost on their
  public id. Ch 20 decides the firehose's store; if it needs exposed ids, this ADR applies.
- Lab finding to remember: on Postgres 16 there is no `uuidv7()`. A hand-written one
  must be monotonic, and the lab's `uuidv7_mono_lab()` shows how.

## Status

Accepted. Revisit:
- in Ch 19, with bloat measured on real indexes;
- in Ch 20, for the RPM firehose's ids;
- in Ch 26–27, for event ids, where a time-ordered id is fine;
- in Ch 31, for opaque tokens over monotonic ids.
