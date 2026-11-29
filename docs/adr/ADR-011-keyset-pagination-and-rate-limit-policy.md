# ADR-011: Keyset pagination, the rate-limit policy, and how the contract evolves

- **Status:** Accepted (Ch 11)
- **Date:** 2026-11-29
- **Implemented in:** `src/v1/{pagination,cursor,rate-limit,router,deprecations,resources,app}.ts`, `api/openapi.yaml` (1.1.0, served under `/v1`), `api/field-usage.json`, `labs/tools/contract-guard.ts`
- **Evidence:** `docs/chapters/evidence/chapter-11/` (`pagination-bench.{txt,svg,json}`, `pagination-explain-page5000.txt`, `limiter-sim.txt`, `limiter-leak.txt`, `contract-guard.txt`, `field-usage-export.txt`, `curl-transcript.md`)
- **Amends:** ADR-010 (a) left versioning undecided; (c) below decides it.

The book asks for two decisions, (a) and (b). The Pulsely increment also says "version the surface", so (c) records how.

## Context

Ch 10 froze a contract. Three things now grow underneath it, independently:

- **The data.** A long-history patient's chart timeline has hundreds of thousands
  of entries. In the lab Postgres (300,000 entries for one patient), `LIMIT 20 OFFSET n`
  costs grow linearly with depth: server execution **0.023 ms at page 1 → 29.6 ms
  at page 15,000**, buffers touched **4 → 17,391**. At page 5000 the plan reads
  100,000 index rows to return 20. Under mutation, offset is also *wrong*: an entry
  inserted between pages repeats a row; a retracted one makes a row silently vanish
  (both reproduced in SQL).
- **The fleet.** Patient-portal apps on phones nobody updates read `note` today. A
  rename ships as a blank visit summary.
- **The traffic.** Pulsely had no limiter. One integration partner's sync loop, or
  one script, could consume what every clinician shares. An unbounded `limit` or
  a free-text `sort` would let a single request trigger a table scan or order by a
  sensitive column.

## Decision

### (a) Keyset pagination for every collection, with opaque signed cursors

- **Total order, always.** Every collection pages over an allow-listed sort whose
  key ends in the unique id: encounters `oldest` (default) / `new` / `scheduled`;
  claims `oldest` / `new`; orders `new` (default) / `oldest`; patients and slots
  by id; search by (folded name, id). The cursor is the key tuple of the last row
  served, and a page is "strictly after it in that order". In Part IV each sort
  maps to a composite index in the same column order **and direction**, e.g.
  `(patient_id, created_at DESC, id DESC)`.
- **Cursor = `base64url(payload).HMAC-SHA256`**, payload `{v, s: sort, k: key tuple,
  q: fingerprint of resource + filters, u: principal}`. It is verified with
  `timingSafeEqual`, then parsed with a schema, then scope-checked. Any failure is
  the same `400 invalid cursor` (no oracle), counted on `/metrics.cursors`. The
  secret (`PULSELY_CURSOR_SECRET`, ≥ 32 chars) is shared by all instances and
  never committed. Without it each process makes its own (cursors then die on
  restart and don't cross instances; a warning is printed at boot).
- **Envelope unchanged:** `{ items, nextCursor }` (Ch 10), with `nextCursor: null`
  on the last page. The book's `{ data, page_info: { next_cursor, has_next } }`
  carries the same information. Renaming a published envelope would be the very
  breaking change this chapter forbids.
- **No `total_count`** on any collection. `page` / `offset` are refused with a
  message pointing at `cursor`. `limit` is 1–100 (default 20).
- **Defaults are part of the contract.** Encounters and claims were documented
  "oldest first" in Ch 10, so `oldest` stays the default and `new` was *added*.

**Measured:** the same 20 rows at every depth (checked) with keyset at **0.007–0.015 ms**
and **4–7 buffers** from page 1 to page 15,000; insert/delete between pages and
ties straddling a page boundary all clean (`pagination-bench.txt`). The
in-memory v1 store gets the *correctness* (stability, completeness, ties) now,
tested over HTTP. The *flat cost* arrives with the Postgres store in Part IV.

### (b) The rate-limit policy

| | decision |
|---|---|
| **Algorithm** | Token bucket: capacity C (burst) + refill r tokens/s (sustained). Bursts are a *feature* for our clients (a portal app waking up fires several requests at once). |
| **Key** | After the session is identified (cheap, before authentication): `user:<clinician>`, `partner:<org>`, else `ip:<client ip>` (resolved through trusted proxies only, Ch 6). Unauthenticated and invalid-session traffic spends the anonymous per-IP budget, so probing costs the prober. |
| **Tiers** (C / r per second) | anon read 20 / 2, write 5 / 0.2 · user read 120 / 20, write 30 / 2 · partner read 600 / 100, write 120 / 20 |
| **Budgets** | Separate read and write buckets per key: cheap reads can't spend what protects writes. |
| **Cost** | Point read 1, list 2, patient search 5 (the scan). Writes 1 from the write bucket. |
| **Signals** | `RateLimit-Limit` / `-Remaining` / `-Reset` (delta-seconds) on **every** contract response, errors included. `429` problem + `Retry-After`. Clients back off with jitter. `/metrics.rateLimit` has allowed / limited / storeErrors and the top limited keys. |
| **Scope** | The public contract (`/v1/*` and its alias). Not health probes, ops routes or v0 routes. |
| **Storage** | In-process (`InProcessBuckets`, LRU-bounded at 10,000 keys) **now**. One shared atomic store (Redis + Lua, same `BucketStore` interface) in **Ch 21**. |
| **Limiter down** | Per endpoint, by blast radius: reads and clinical writes **fail open** (served, no budget headers, logged); claim submission **fails closed** (`503` + `Retry-After: 5`). There is no `/login` yet. When Ch 32 adds one, it fails closed too. |

**Measured:**
- Fixed window lets **200 through within 0.2 s** at the seam (2.00× the limit).
  The token bucket lets 100 (`limiter-sim.txt`).
- On one instance the configured 320 in 10 s allowed **319**, with 20.0/s
  sustained. Behind a round-robin proxy with **two** instances it allowed **638
  (1.99×)**, with 40.0/s sustained. Each instance's own metrics believed it was
  enforcing the limit (`limiter-leak.txt`).

**Read the policy as "burst C, then r/s"**, never as "C per minute". The simulation
shows a bucket sized C = 100, r = 100/60 s allowing **199 in one 60 s span** under
sustained load: the full burst, plus a minute of refill. Where a strict per-window
cap is the requirement (bursts are a *threat*), the right tool is a sliding-window
counter. That is the book's criterion, and the reason login throttling may use one in Ch 21/32.

### (c) Versioning and the evolution policy

- **URI versioning.** The contract is served under `/v1` (OpenAPI `servers: …/v1`,
  `info.version` 1.1.0). Within v1 the contract is **append-only**: add fields,
  endpoints, optional parameters, sort options. Never remove, rename, retype or
  re-mean. Clients must be **tolerant readers** (stated in the spec).
- **The Ch 10 unversioned paths are a deprecated alias** of `/v1`: same handlers,
  same bytes (even `Location`), plus `Deprecation: @1795910400` (RFC 9745, the
  announcement date 2026-11-29), `Sunset: Mon, 31 May 2027 23:59:59 GMT`
  (RFC 8594) and `Link: </v1/…>; rel="successor-version", <docs>; rel="deprecation"`,
  on errors too. `/metrics.apiVersions` counts both. The alias is removed **when
  `unversioned` traffic is ~0, and not before the sunset date**: a metric, not a date alone.
- **Renames go through expand/contract.** Ex 4's `note` → `noteContent` is in
  EXPAND. Responses carry both (identical). Requests accept either (both must
  agree). The old fields are `deprecated: true` in the spec.
- **Usage is measured, in both directions.** Requests that SEND `note` are counted
  exactly. For responses, a server can't see reads, so clients identify themselves
  (`Pulsely-Client: name/x.y.z`). A registry records the release in which each
  client switched. Every response carrying `note` to a client not known to have
  migrated, **including unidentified ones**, counts as a possible read.
- **The CONTRACT step is gated in CI.** `api/field-usage.json` (exported from
  `/metrics.deprecations`) is committed. `labs/tools/contract-guard.ts`, run by
  the test suite, fails the build if a deprecated field is removed from the spec
  while its snapshot shows uses, or if a field is deprecated without being
  measured. Today: `Encounter.note` 80 possible reads, `ReplaceEncounter.note` 5
  sends, so `note` stays (`contract-guard.txt` shows the failure on a contracted copy).

## Alternatives considered

- **Offset pagination (`?page=`), the rejected default.** Simple, and the only
  way to "jump to page 47". It is O(depth): 1,288× slower at page 15,000 here,
  with buffers 4 → 17,391. It is also inconsistent under mutation (duplicate on
  insert, silent skip on delete). It remains the right tool for small, mostly
  static admin tables with random page access. Pulsely has none yet.
- **`total_count` on every page.** Rejected. It is the full scan keyset exists to
  avoid. If a count is ever needed it will be a separate, cached or estimated endpoint.
- **Raw (unsigned) cursors, e.g. Ch 10's base64 `{after}`.** Rejected. Clients
  could hand-craft positions and iterate slices, and the format would become a
  contract. **Encrypted cursors**: not needed. Nothing in the key tuple is secret
  from its own requester, and integrity (HMAC) is the property that matters.
- **Fixed-window limiter.** Rejected: 2× at the seam (measured).
- **Sliding-window counter for everything.** Smoother, a strict cap, but it
  punishes the legitimate bursts our clients make. Kept in reserve for endpoints
  where bursts are a threat (login, Ch 21/32).
- **Per-IP only.** Rejected. Hospital networks and mobile carriers put thousands
  of users behind one egress IP, and IP says nothing about which tenant is noisy.
  Per-IP is kept only for anonymous traffic. Edge per-IP flood protection belongs
  at the proxy (Ch 29/33).
- **A global in-process counter, called "the limit".** Rejected as a *final*
  answer: it is N× the limit behind N instances (measured 1.99× with 2). Accepted
  as the *Ch 11 implementation* because the book assigns the shared store to Ch 21.
- **Header or media-type versioning** (`Accept-Version`, `application/vnd.pulsely.v2+json`).
  Rejected. Invisible in logs and URLs, and cache-poisoning if `Vary` is
  mishandled. URI versions are visible at 3 a.m.
- **Big-bang rename (`note` → `noteContent` in one deploy) or "bump to v2 to
  rename a field".** Rejected. The first breaks every un-updated app. The second
  multiplies the versions we operate (a tax per version) for an additive change.
- **Deleting the alias on the sunset date regardless of traffic.** Rejected: "you
  delete a version because the dashboard says no one is using it".

## Consequences

- Deep pages cost the same as page 1 (once the store is Postgres). Clinicians
  never see a repeated or missing chart entry while scrolling.
- A cursor is useless to anyone but its requester, with that query, and is
  refused if edited. Rotating `PULSELY_CURSOR_SECRET` invalidates in-flight
  cursors: clients restart from page 1. (Key rotation with a grace key is Ch 31.)
- One noisy principal is shed with a cheap 429 instead of draining shared
  capacity. Every client can see its remaining budget before hitting the wall.
- **Until Ch 21 the limit is per instance.** Behind the edge's N upstreams, a
  principal gets N× its budget.
- The contract grew additively (12 paths, 17 operations, 106 documented
  statuses). The Ch 9/10 test suites still pass unchanged against the
  unversioned alias: the backward-compatibility proof.
- Costs: every contract change is now spec + code + (for removals) a usage
  snapshot. Unidentified clients block the contraction of `note` until they
  identify themselves or disappear.

## Status

Accepted and implemented in Ch 11. Revisit: Ch 15–19 (the composite indexes that
make keyset flat in the real store), Ch 21 (Redis-backed atomic limiter, login
limits), Ch 29 (edge per-IP limits, multi-instance), Ch 31 (cursor-secret
rotation), Ch 34 (these counters become Prometheus series and alerts).
