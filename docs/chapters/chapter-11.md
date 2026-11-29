# Chapter 11: API Evolution at Scale: Versioning, Pagination, Validation, Rate Limiting

> **Book source:** `references/handbook/docs/part-3-apis-as-contracts/ch11-api-evolution-versioning-pagination.md` · **Tag:** `chapter-11`
> **Pulsely stage:** **v1, versioned and evolving.** The contract is served under `/v1` (the Ch 10 paths are a deprecated alias with `Deprecation`/`Sunset`). Every collection is keyset-paginated with HMAC-signed, scoped cursors over allow-listed sorts. Every route declares a strict query schema parsed before the handler. Per-principal token buckets (tiers, read/write budgets, cost weights, `429` + `Retry-After`, `RateLimit-*` everywhere). New: `/v1/orders`, `/v1/search/patients`. `note` → `noteContent` is in its expand phase, with a usage metric and a CI guard on the contract step. ADR-011.

## 1. Learning objectives

- Keep a published contract honest as **data, clients, input and traffic** grow:
  *additive change, stable cursors, typed boundaries, fair budgets*.
- Know the contract algebra: **append-only** (what you may add, what you may never
  subtract or redefine) and its dual, the **tolerant reader**.
- Paginate a moving set correctly: **stability** and **completeness** need a
  **total order** (a unique tiebreaker), and keyset gets both at flat cost.
- Make cursors **opaque, signed (constant-time compare) and scoped**.
- Validate as a **total function at the boundary**: allow-list, never blacklist;
  strict on what you persist.
- Rate-limit as a **budget**: limit / window / cost / key; token bucket vs sliding
  window vs fixed window; `429` + `Retry-After`; **why a per-instance limiter lies**.
- Evolve fields with **expand/contract**, removal gated on a **metric, not a date**.

## 2. Core concepts (in my own words)

- **A page number is a coordinate in a snapshot that no longer exists.** A cursor
  is a bookmark in the data itself, so inserts and deletes around it don't move
  it. That only works if the order is total: "after (created_at)" is undefined
  when two rows share created_at. Hence `(created_at, id)`.
- **Offset's cost is the storage engine walking and discarding.** In Postgres,
  page 5000 reads 100,000 index rows to return 20. In a JS array the same
  arithmetic is a free `slice`. The lesson is about B-trees, not about the word
  `OFFSET`.
- **A cursor is a capability.** Unsigned, it's an iterator anyone can steer.
  Signed and scoped, it means exactly "the next page of *this* query for *you*".
- **A token bucket states two numbers, burst and rate.** Calling it "100 per minute"
  is wrong. It allows burst + a minute of refill in any minute (199 in the sim).
- **A limiter is only as global as its store.** Behind N instances an in-process
  limiter is N limiters (measured: 1.99× with two).
- **You can't see what clients read.** So you measure what you can: requests that
  *send* an old field (exactly), and responses served to clients not known to have
  migrated (version analytics, conservatively counting the unidentified).

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 10):** the unversioned contract (patients, encounters, slots,
  claims), keyset pages with an *unsigned* `{after: id}` cursor, by id only, zod
  parsing inside each handler, problem+json, no rate limiting.
- **This chapter adds:**
  - **Versioning**: `/v1` mount, OpenAPI 1.1.0 with `servers: …/v1`. The Ch 10
    paths are a deprecated alias (RFC 9745 `Deprecation`, RFC 8594 `Sunset`,
    `Link` successor), byte-compatible (even `Location`). `/metrics.apiVersions`.
  - **Pagination** (`src/v1/pagination.ts`, `src/v1/cursor.ts`): sort specs ending in
    the id; allow-listed `sort` per collection; HMAC-SHA256 cursors scoped to
    (sort, resource + filters, principal), compared with `timingSafeEqual`;
    `page`/`offset` refused with a hint; `limit` ≤ 100; failures counted.
  - **Validation layer** (`src/v1/router.ts`): every route *declares* its query
    schema (strict on the contract, tolerant on ops routes). It is parsed before
    the handler runs, and the handler gets a typed `query`.
  - **Rate limiting** (`src/v1/rate-limit.ts`): token buckets per (principal,
    budget), tiers anon/user/partner, costs 1/2/5, `RateLimit-*` on every contract
    response, `429` + `Retry-After`, per-route fail-open/closed, LRU-bounded store,
    monotonic clock, `/metrics.rateLimit`.
  - **New resources**: `GET /v1/orders[/{orderId}]` (seeded synthetic lab orders,
    prescriptions, referrals; clinicians by care team, an integration **partner**
    by routing) and `GET /v1/search/patients` (accent-insensitive name, exact MRN; cost 5).
  - **A partner principal** (`sess-acme-labs`, tier `partner`): only its routed
    orders; any clinical route is a 403.
  - **Expand/contract** (`src/v1/deprecations.ts`, `labs/tools/contract-guard.ts`,
    `api/field-usage.json`): `note` + `noteContent` dual-emitted, PUT accepts
    either, usage measured, the contract step gated in CI.
  - **Spectral**: a 6th Pulsely rule, "a 429 has `Retry-After`", proven able to fire.
  - **Labs**: Postgres offset-vs-keyset benchmark and correctness drills; limiter
    algorithm simulation; two-instance leak drill; field-usage export; curl transcript.
- **Deferred (by the book):** the Redis-backed atomic limiter and login limits
  (Ch 21); B-tree internals and why index direction must match (Ch 19); HMAC and
  constant-time theory, secret rotation (Ch 31); real partner credentials (Ch 32);
  load shedding and tail latency (Ch 30/33); Prometheus series (Ch 34). Pulsely's
  stores stay in memory until Part IV, so keyset's *flat cost* is shown in the lab
  Postgres, while the HTTP layer gets its *correctness* now.

## 4. Implementation details

### Files created or modified

| File | What |
|---|---|
| `src/v1/cursor.ts` | `CursorCodec` (HMAC sign/verify, constant-time, schema, scope), `queryFingerprint` |
| `src/v1/pagination.ts` | `PageQuery` (limit 1-100, cursor, refused page/offset), `SortSpec`, `compareTuples`, `keysetPage` |
| `src/v1/rate-limit.ts` | `DEFAULT_RATE_POLICY`, `InProcessBuckets` (atomic per process, LRU), `RateLimiter` (stats), `rateLimitHeaders` |
| `src/v1/router.ts` | route **specs**: query schema parsed before the handler, cost, budget, fail mode; `routes()` |
| `src/v1/resources.ts` | every route with a spec; sort allow-lists; `pageOf` (scoped cursors); `/orders`, `/orders/{id}`, `/search/patients`; version-relative `Location`; deprecated-field counting |
| `src/v1/app.ts` | `/v1` mount + deprecated alias headers; limiter before negotiation and validation; ops routes with tolerant schemas; `/metrics` gains `apiVersions`, `rateLimit`, `cursors`, `deprecations` |
| `src/v1/deprecations.ts` | `DEPRECATED_FIELDS` registry, `Pulsely-Client` parsing, semver compare, `DeprecationTracker` (served / received) |
| `src/v1/domain/orders.ts`, `contracts/orders.ts` | the order entity, seeded deterministically (order sets share a millisecond), DTO |
| `src/v1/contracts/encounters.ts` | `noteContent` (EXPAND): dual-emitted; PUT accepts either, both must agree |
| `src/v1/actor.ts`, `src/v0/lab-sessions.ts` | partner principal; `requireClinicianOrPartner`; partner on a clinical route → 403 |
| `src/v1/clinical-store.ts` | seeded orders |
| `src/v1/http.ts` | problem responses keep `RateLimit-*`, `Deprecation`, `Sunset`, `Link` |
| `src/v1/env.ts`, `src/v1/main.ts` | `PULSELY_CURSOR_SECRET` (≥ 32 chars, warning if absent), `PULSELY_RATE_LIMIT=0` lab switch |
| `api/openapi.yaml` | 1.1.0: `/v1` server, policy text, sort/filter params, `noteContent` + deprecated `note`, orders, search, `RateLimit-*` on every response, `429` on every operation, `503` fail-closed on claims, `Pulsely-Client` |
| `api/field-usage.json` | the committed usage snapshot (synthetic fleet) |
| `.spectral.yaml` | `pulsely-429-has-retry-after` |
| `labs/tools/contract-guard.ts` | the contract-step guard |
| `db/lab/ch11_timeline.sql`, `labs/ch11/*` | 1M-row timeline; pagination bench; limiter sim; leak drill; field-usage export; curl transcript |
| `tests/v1/ch11-{pagination,rate-limit,evolution}.test.ts` | Ex 1–4 |
| `tests/v1/contract.test.ts`, `tests/labs/spectral-rules.test.ts`, `tests/helpers/v1-server.ts` | `/v1`, new operations, 429 on every op, 503; 6th rule; roomy default limiter for non-limit tests |
| `tests/v1/{ch10-problems,boundary-types}.test.ts` | router spec signature; `noteContent` in the DTO keys |

### Architecture

```
 request ─▶ X-Request-Id ─▶ /v1/…? ──yes──▶ contract router ─┐
                │              no                             │
                │               └─▶ contract router on the raw path (the Ch 10 ALIAS)
                │                     + Deprecation, Sunset, Link: </v1/…>; rel="successor-version"
                │                                             │
                │            path known, method not ─────────┼──▶ 405 + Allow
                │                                             ▼
                │      rate limit: key = user:<id> | partner:<org> | ip:<addr> (cookie read, pre-auth)
                │                  bucket = (key, read|write), cost = route spec (1 / 2 / 5)
                │                  → RateLimit-Limit/Remaining/Reset ; empty → 429 + Retry-After
                │                  store down → fail open (reads) | 503 (POST /claims)
                │      Accept without JSON (not DELETE) ───────────▶ 406
                │      declared query schema (strict) ─────────────▶ 400 + issues  (limit, sort, page…)
                │      handler: auth → body gate → policy → domain → keyset page + signed cursor
                │
                ├─ ops routes (/panel, /metrics, …: tolerant schemas, not rate limited)
                └─ v0 delegate
 every error ─▶ ONE chokepoint (problem+json), keeping X-Request-Id, RateLimit-*, Deprecation/Sunset/Link
```

```
 EXPAND (now)                          MIGRATE                              CONTRACT (gated)
 note + noteContent, identical         new apps read noteContent;           remove `note` only when
 PUT accepts either (must agree)       /metrics.deprecations counts         api/field-usage.json says 0
 spec: note deprecated: true           possible readers + exact senders     (contract-guard fails CI otherwise)
```

### Code walkthrough (non-obvious decisions)

- **The limiter runs before validation and authentication.** A fuzzer sending
  garbage, or a prober guessing session ids, pays for each attempt from its own
  budget (per IP when it has no valid session). Identity for the *key* comes from
  a cheap cookie lookup, not from the handler's authorization.
- **`RateLimit-*` survive into problem responses.** The chokepoint clears staged
  headers (Ch 10), except those that describe the *request* rather than the
  outcome: request id, budget, deprecation notice.
- **Cursors are scoped by resource path without the `/v1` prefix**, so the alias
  and `/v1` are one resource to a cursor (they *are* one resource).
- **`Location` follows the request's version.** The alias stays byte-identical to
  Ch 10, and `/v1` callers get `/v1/…`.
- **Default sorts didn't change.** Changing a default is a semantic change to a
  published field. That is the book's "cruelest break", because nothing fails loudly.
- **Partners exist so the tiers mean something.** The book's §1 "buggy partner sync
  loop" polls `/orders`. A lab is the realistic partner, with its own (bigger)
  budget and no clinical access.
- **The deprecated field is counted in both directions.** PUT bodies that use `note`
  are counted exactly (`ReplaceEncounter.note`). Response reads are estimated per
  client release, and unidentified clients count (conservative).
- **Tests that aren't about limits run with a roomy limiter.** Ch 10's 50-concurrent
  claim test would otherwise hit the 30-token write burst, which is correct
  behaviour but not what that test is about. The Ch 9/10 suites that build servers
  directly still use the real policy and the unversioned alias, and pass unchanged.

## 5. How to reproduce

```bash
npm install && npm run typecheck && npm test          # 206 tests
npm run lint:api                                      # Spectral: clean (6 Pulsely rules)
npx tsx labs/tools/contract-guard.ts                  # contract vs field-usage snapshot
# Ex 1 benchmark (lab Postgres, Appendix A credentials, 127.0.0.1:5433)
docker compose -f infrastructure/lab/compose.yaml up -d
PGPASSWORD=devpassword psql -h 127.0.0.1 -p 5433 -U pulsely -d pulsely -f db/lab/ch11_timeline.sql
npx tsx labs/ch11/pagination-bench.ts                 # table + EXPLAIN + SVG chart into evidence/chapter-11
npx tsx labs/ch11/limiter-sim.ts                      # fixed vs sliding vs token bucket at the seam
npx tsx labs/ch11/limiter-leak.ts                     # 1 vs 2 instances behind a round-robin proxy
npx tsx labs/ch11/export-field-usage.ts               # regenerate api/field-usage.json
PULSELY_CURSOR_SECRET=$(openssl rand -hex 32) PORT=3199 HOST=127.0.0.1 PULSELY_QUIET=1 npm run start:v1 &
bash labs/ch11/curl-transcript.sh http://127.0.0.1:3199
```

## 6. Verification & results (raw output in `evidence/chapter-11/`)

**Tests: 206/206, 3× stable** (167 at Ch 10; +39). Typecheck and build are clean,
the audit risk surface is 0, Spectral is clean, and the contract guard is OK. The
contract is **12 paths, 17 operations, 106 documented (operation, status)
pairs**, all observed and schema-validated by `contract.test.ts`. **The Ch 9 and
Ch 10 suites pass unchanged against the deprecated alias.**

### Ex 1: offset vs keyset, Postgres 16, 300,000-entry timeline, warm cache (`pagination-bench.txt`, `.svg`)

| page | OFFSET rows skipped | OFFSET server exec | OFFSET buffers | KEYSET server exec | KEYSET buffers |
|---:|---:|---:|---:|---:|---:|
| 1 | 0 | 0.023 ms | 4 | 0.010 ms | 4 |
| 100 | 1,980 | 0.187 ms | 119 | 0.013 ms | 4 |
| 1,000 | 19,980 | 1.514 ms | 1,161 | 0.008 ms | 5 |
| 4,200 (the book's §1) | 83,980 | 7.109 ms | 4,871 | 0.011 ms | 5 |
| 5,000 | 99,980 | 9.409 ms | 5,797 | 0.008 ms | 4 |
| 10,000 | 199,980 | 18.329 ms | 11,594 | 0.009 ms | 4 |
| 15,000 (last) | 299,980 | 29.622 ms | 17,391 | 0.007 ms | 7 |

Both methods return the same 20 rows at every depth. Client round trips (median)
are 0.40 → 27.49 ms for OFFSET and 0.32–0.51 ms for KEYSET. EXPLAIN at page 5000:
OFFSET `Index Scan … (actual rows=100000)`, KEYSET `Index Cond: … ROW(created_at, id) < ROW(…) (actual rows=20)`.
(The book's "eight seconds" is a colder, bigger table. The *shape* is what
reproduces: linear vs flat. A second run gave 28.6–30.0 ms at page 15,000.)

**Correctness drills (SQL, 10 entries, pages of 5, walked to the end):**

| mutation between page 1 and page 2 | OFFSET | KEYSET |
|---|---|---|
| a newer entry inserted | `[10..6] [6..2] [1]`, **6 repeated** | `[10..6] [5..1]`, clean |
| entry 9 retracted | `[10..6] [4..1]`, **5 never shown** | `[10..6] [5..1]`, clean |
| entries 4, 5, 6 share one instant across the boundary | keyset on `created_at` alone: **5 and 4 skipped** | `(created_at, id)`: clean |

Over HTTP (`ch11-pagination.test.ts`): all orders walked exactly once in strict
`(createdAt, id)` descending order across same-millisecond order sets (limit 7).
An encounter created between pages repeats nothing and skips nothing.

### Cursors

Round-trip; an edited payload, edited signature, unsigned payload, Ch 10-style
cursor or garbage → `400 invalid cursor`. The same cursor with another principal,
sort, filters or secret → 400. Decode failures are counted on `/metrics`.

### Ex 2: the boundary

`?limit=99999` → 400 `limit: too_big` (≤ 100). `?sort=ssn` → 400 `sort must be one
of: oldest, new, scheduled`. `?page=4200` → 400 "this API uses cursor pagination".
`GET /v1/patients/p-1001?expand=all` → 400 (a point read takes no parameters).
`POST /v1/encounters {…, "status": "signed"}` → 422 `unrecognized_keys` (mass assignment).

### Ex 3: rate limiting (`ch11-rate-limit.test.ts`, `limiter-sim.txt`, `limiter-leak.txt`)

Unit tests (fake monotonic clock) cover:
- burst-then-429, refill at the rate, capped at capacity;
- a search (5) drains 5× faster than a read (1), so `Retry-After` is 5 s at 1/s;
- separate read/write buckets, independent keys, a partner with 5× capacity;
- `Reset` math, a backwards clock that mints nothing, LRU bound at 100 keys after 1,000 IPs.

Over HTTP:
- `RateLimit-*` on a 404 and on a 429;
- the 429 is a problem document with `Retry-After`;
- another clinician is unaffected;
- 10 invalid-session requests from one IP empty the anonymous bucket for that IP;
- `/healthz` carries no budget.

With the limiter store failing, reads → 200 without headers and `POST /claims` →
503 (`Retry-After: 5`); no clearinghouse submission happens.

| seam / load (limit 100 per 60 s) | fixed window | sliding-window counter | token bucket |
|---|---:|---:|---:|
| 100 at 01:59.9 + 100 at 02:00.0 | **200** (2.00×) | 101 | **100** |
| 5 req/s for 5 min: max in any 60 s | 100 | 100 | **199** (burst + refill) |
| a quiet client fires 150 at once | 100 | 100 | 100 |

| v1 instances behind a round-robin proxy (100 req/s for 10 s, one clinician, configured 120 + 20/s = 320) | allowed | sustained (2nd half) |
|---|---:|---:|
| 1 | 319 (1.00×) | 20.0 req/s |
| 2 | **638 (1.99×)** | **40.0 req/s** |

### Ex 4: expand/contract (`ch11-evolution.test.ts`, `field-usage-export.txt`, `contract-guard.txt`)

- Both fields are emitted, identical.
- PUT works with `note` (old writer), `noteContent`, or both when equal. Both
  unequal → 422 on `note`; neither → 422.
- Counted as possible readers: `portal-ios/4.2.0` yes; `4.3.0` and `10.0.0` no
  (semver, not string comparison); unidentified and malformed headers yes; a PUT by
  `clinician-web/2.0.3` counts once as a read and once as a send.
- Synthetic fleet snapshot: **`Encounter.note` 80 possible reads**
  (portal-ios 4.2.0: 30, portal-android 4.1.7: 20, clinician-web 2.0.3: 20,
  unidentified: 10), **`ReplaceEncounter.note` 5 sends**.
- The guard passes on the real spec. On a copy with `note` removed: `✖ Encounter.note
  was REMOVED from the contract while 80 responses still reach possible readers`, exit 1.

### Versioning

`/v1/…` has no deprecation headers. The alias carries `Deprecation: @1795910400`,
`Sunset: Mon, 31 May 2027 23:59:59 GMT` and `Link: </v1/…>; rel="successor-version", …; rel="deprecation"`,
404s included. `Location` follows the version. `/metrics.apiVersions` counts both.
`/v1/metrics` is a 404 (no fall-through).

## 7. Exercise solutions

1. **Keyset on `/encounters`, `/orders`, `/search`.** All five collections
   (patients, encounters, slots, claims, orders) plus patient search page by
   keyset over allow-listed total orders, with signed cursors and `{ items,
   nextCursor }`. The composite index `(patient_id, created_at DESC, id DESC)` and
   the depth benchmark are in the lab Postgres, charted in `pagination-bench.svg`:
   offset's line climbs linearly while keyset's stays flat. That chart is ADR-011's evidence.
2. **Validation middleware on every route.** Declarative strict query schemas in
   the route table (typed `query` in handlers), `.strict()` write bodies,
   allow-listed sort and filter names, `limit` ≤ 100, RFC 9457 errors with
   field-level `issues`. The required tests (`limit=99999`, `sort=ssn`, an unknown
   body key) all pass. In Part IV each allow-listed sort name maps to an indexed
   column. Today it maps to a key function.
3. **Token-bucket limiting.** Tiers anon/user/partner, search 5 / read 1 / list 2,
   `429` + `Retry-After` + `RateLimit-*`, correct on one instance (unit + HTTP). The
   leak is demonstrated: two instances, 1.99×. Fail-open on reads and clinical
   writes, fail-closed on claim submission (there is no `/login` yet).
4. **Expand/contract drill.** Dual-emit, read metric, and a guard that fails the
   build when the old field is removed with a non-zero metric (§6). The field is
   still read by the synthetic portal 4.2 fleet, so it stays.
5. **ADR-011.** (a) keyset over offset, (b) the rate-limit policy, each with the
   rejected alternatives (offset's admin-table niche, fixed window, per-IP only,
   per-instance counter as a final answer), plus (c) the versioning and evolution policy.

**Interview lens, answered from this build.**
- *Pagination for a chart timeline with constant inserts:* keyset on `(created_at, id)`
  with a matching composite index (measured flat at 4–7 buffers to page 15,000),
  signed scoped cursors, no total count. Name stability and completeness, and show
  offset breaking both.
- *Renaming a field read by un-upgradable apps:* the `note` drill.
- *Token bucket vs sliding window:* bursts-as-feature vs bursts-as-threat, and the
  199-in-60 s caveat.
- *Per-IP vs per-user:* layered; anonymous-only per IP here, per-key for every
  authenticated principal.

## 8. Common pitfalls (observed)

- **A token bucket isn't "N per minute".** The first reading of the policy table
  suggested it was. The simulation showed 199 in one 60 s span for a "100/min"
  bucket, so ADR-011 states burst + rate explicitly.
- **My own drill reported a fake skip.** The first offset drill only fetched two
  pages, so after an insert, row 1 was "skipped" (it was just on page 3). Walking
  to the end fixed the measurement. A correctness check that stops early lies.
- **Seeded ties that weren't ties.** The first timeline seed gave the tied row its
  *predecessor's* timestamp, but the predecessor belonged to another patient, so
  `p-long` had 0 ties. `count(*) − count(DISTINCT created_at)` caught it before
  the benchmark ran.
- **A regex that rejected the valid header.** Writing the `Pulsely-Client`
  pattern through Python into YAML doubled the backslashes, so `\\.` matched a
  backslash and `portal-ios/4.3.0` failed. Checked by compiling the spec's own
  pattern against a valid and an invalid value.
- **zod's `{ error: … }` option tripped Ch 10's ad-hoc-error ratchet** (a lexical
  false positive). Using zod's string-message form kept the ratchet strict.
- **`limit=99999` said "must be an integer".** The 3-digit regex ran before the
  range check. Bounding the length at 9 digits lets the error say "≤ 100".
- **A keyset test expected the inserted row on page 2.** With `sort=new` the new
  row is *before* the bookmark. Completeness covers rows that existed before and
  after the scan, not new ones.
- **The limiter would have broken Ch 10's own tests** (50 concurrent claim POSTs >
  a 30-token write burst). That is correct behaviour, so tests about other things
  now opt out explicitly.
- **zsh vs bash in evidence scripts** (`PIPESTATUS` is bash-only; zsh-only
  expansions were refused by a tool safety check). Lab scripts are written for bash.

## 9. Engineering trade-offs

- **Keyset vs offset:** no "jump to page 47", in exchange for flat cost and
  correctness under mutation. Pulsely has no admin table that needs random
  access yet.
- **Unchanged envelope vs the book's:** `{ items, nextCursor }` stays because
  renaming a published envelope is breaking; `has_next` is `nextCursor !== null`.
- **Strict query parameters:** unknown parameters are 400, so typos are loud. A
  client can't send a parameter before we support it (cache-buster `?_=` breaks).
  Ops routes stay tolerant.
- **Token bucket:** friendly to bursts, at the cost of ~2× in a worst-case
  minute. Strict caps would need a sliding window.
- **Conservative usage counting:** unidentified clients block the contraction of
  `note`. That is safe for patients on old apps, and may keep a dead field around
  until clients identify themselves.
- **Fail open vs closed:** a limiter outage lets reads through unbudgeted
  (stampede risk) but refuses claim submission (revenue delay). We chose blast
  radius over uniformity.
- **Cursor secret per process vs shared:** zero config vs cursors that survive
  restarts and cross instances. Production must set `PULSELY_CURSOR_SECRET`.

## 10. Known limitations

- **The rate limit is per instance** (N× behind N instances) until Ch 21.
- The in-memory stores sort and filter the whole collection per page (O(n log n)).
  Keyset's flat cost exists in the lab Postgres only, until Part IV.
- Cursors don't expire and the secret has no rotation grace (Ch 31). Rotating
  invalidates in-flight cursors.
- Partners authenticate with the lab cookie stub. Real client credentials are Ch 32.
- Edge-level per-IP flood protection (before the app) is not configured (Ch 29/33).
- `Pulsely-Client` is self-declared. A client can lie about its version (it only
  affects the deprecation estimate, never access).
- v0 routes (vitals, chart, documents) still accept unknown query parameters and
  are outside `/v1`. They join the contract with the Express service (Ch 13).
- The field-usage snapshot comes from a synthetic fleet. In production it would
  be a scheduled export of a real metrics window.
- The idempotency store, the stores and the limiter are all per process.
  Multi-instance correctness is Part IV/V.

## 11. ADRs

- **[ADR-011](../adr/ADR-011-keyset-pagination-and-rate-limit-policy.md)**: keyset
  pagination, the rate-limit policy, the versioning and evolution policy (new; amends ADR-010).

## 12. Differences from the book

- **Envelope:** kept Ch 10's `{ items, nextCursor }` instead of `{ data, page_info }`
  (renaming it would be a breaking change). This is a deliberate deviation.
- **Validation "middleware":** route-table query schemas on `node:http` (Express
  is Ch 13). Bodies are parsed right after authentication, not before it, so a
  401 never leaks validation detail. `PUT /encounters` still evaluates `If-Match`
  before parsing the body (RFC 9110 §13.2.2).
- **The rename:** the book renames `note.body` → `note.content`. Our Ch 10
  contract had flattened the note into `encounter.note`, so the drill is
  `note` → `noteContent` (the flattened `note.content`). The mechanics are identical.
- **Reads of the old field are measured by client-version analytics** (the book's
  "or proxy it via version analytics"), plus exact counts of requests that send it.
- **Unknown body keys → 422**, not the book's 400 (ADR-010: 400 is syntax, 422 is
  semantics). Query problems are 400 as in the book.
- **`RateLimit-Reset` is delta-seconds** (IETF draft), not the book's epoch.
  **`Deprecation: @epoch`** follows RFC 9745 (the book shows the older `true`).
- **New endpoints the exercises assume:** `/orders` and `/search`. They are
  seeded/read-only here; order entry is Ch 12+.
- **Borrowed on credit:** Postgres for the benchmark (as in Ch 8, data only, `lab`
  schema). The distributed limiter is named and motivated, not built (Ch 21).
