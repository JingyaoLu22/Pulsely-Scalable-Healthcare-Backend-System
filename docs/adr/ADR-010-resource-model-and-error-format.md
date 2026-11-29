# ADR-010: Resource model & error format

- **Status:** Accepted (Ch 10); amended by [ADR-011](ADR-011-keyset-pagination-and-rate-limit-policy.md) (Ch 11: the contract is now served under `/v1`, the paths below remain as a deprecated alias; cursors are signed; 429 from rate limiting on every operation) and by [ADR-013](ADR-013-express-pipeline-and-middleware-order.md) (Ch 13: a problem keeps the request's and the transport's policy headers (security headers, CORS, `Connection`) while still dropping what a failed handler staged; the contract is also served by the Express pipeline, conformance-tested on both transports) and by [ADR-014](ADR-014-layering-vs-hexagonal-boundary.md) (Ch 14: problem types `encounter-not-signed` and `encounter-signed` (409); claims require a signed encounter; contract 1.3.0)
- **Date:** 2026-11-29
- **Implemented in:** `api/openapi.yaml` (the contract), `.spectral.yaml` (its lint policy), `src/lib/problem.ts` (the error registry), `src/v1/{app,resources,router,http,idempotency,pagination,actor}.ts`, `src/v0/{app,http1,server}.ts`
- **Enforced by:** `tests/v1/contract.test.ts` (server ⇄ spec), `tests/labs/spectral-rules.test.ts`, `tests/labs/no-adhoc-errors.test.ts`, `tests/v1/ch10-*.test.ts`
- **Evidence:** `docs/chapters/evidence/chapter-10/` (`lost-response.txt`, `spectral.txt`, `rename-drill.txt`, `curl-transcript.md`, `ch10-tests.txt`)

## Context

Up to Ch 9, Pulsely's HTTP surface was whatever the handlers happened to do:

- **Errors had no shape.** v0 and v1 sent ad hoc `{ error }` / `{ error, issues }`
  bodies: 400 for both malformed JSON and a semantically invalid claim, 403 for a
  chart the caller may not see (which confirms that the patient exists), a bare
  `400` with no body for framing errors. A client could not write one error handler.
- **Unsafe writes were not retry-safe.** Ch 9's `POST /claims` drafted a claim on
  every call. We reproduced the book's §1 incident (`labs/ch10/lost-response.ts`):
  10 claims submitted through a link that loses the first response (clearinghouse
  300 ms, client timeout 200 ms) became **60 claims and 60 clearinghouse
  submissions**. The client saw 10 successes and had no way to know.
- **Wrong methods were 404s** (`DELETE /claims` "did not exist"), and nothing
  described the surface except the code. A field rename would ship as a one-word diff.
- **Concurrent note edits had no guard.** The encounter had a `version` column
  (since Ch 9) that nothing used.

The book (Ch 10 §5) asks for a design-first contract, a status-code policy table,
an idempotency policy, and one error schema from one chokepoint, with the
rejected alternatives recorded.

## Decision

### (a) Resource-oriented URIs, Richardson **L2**, design-first OpenAPI

- The contract is `api/openapi.yaml` (OpenAPI 3.1), source-controlled and
  reviewed like code, linted by Spectral with `spectral:oas` **all** rules plus
  five Pulsely rules (every operation documents a 4xx; every 4xx/5xx is
  `application/problem+json`; every 201 has `Location`; every response has
  `X-Request-Id`; no credential-looking query parameters). `npm run lint:api`
  fails on any warning. Each Pulsely rule is proven able to fail (`tests/labs/spectral-rules.test.ts`).
- Nouns, not verbs: `patients`, `encounters`, `appointment-slots` (+ the
  `booking` sub-resource), `claims`. A collection and an item URI each; nesting
  stops at two levels (`/appointment-slots/{slotId}/booking`); claims are a
  top-level resource filtered by `?encounterId=`, not `/encounters/{id}/claims/{id}`.
- Methods keep their promises: `GET`/`HEAD` safe; `PUT` and `DELETE` idempotent,
  and **earned** in code (a `PUT` that changes nothing doesn't move the version;
  booking the same patient twice is a 200 no-op; a second `DELETE` is a 404 with
  the same resulting state). `POST` is made replay-safe by (c). No `PATCH`: the
  book's "PATCH that isn't a patch" pitfall is avoided by offering only full
  replacement (`PUT` of the editable representation).
- **L2, not L3.** Our only clients are first-party and already know the URIs;
  hypermedia would add link machinery to every response for no consumer that
  benefits. Revisit only for a long-lived third-party API.
- The server is **checked against the spec in CI**: its route table must equal
  the spec's operations, and every response in a full scenario must have a
  documented status, required headers, media type and a body that validates
  (ajv, JSON Schema 2020-12). Every documented (operation, status) pair (76
  across 14 operations, `contract-size.txt`) must be observed. A renamed field fails the build (`rename-drill.txt`).
- Collections are keyset-paginated: `limit` (1–100, default 20), opaque
  `cursor`, `{ items, nextCursor }`. Ch 11 signs the cursor and measures offset vs keyset.

### (b) The canonical status-code map

| outcome | status | notes |
|---|---|---|
| read success | 200 | |
| create success | 201 | + `Location` (and `ETag` for encounters) |
| success, nothing to return | 204 | `DELETE /appointment-slots/{id}/booking` |
| your cached copy is current | 304 | `If-None-Match` hit; no body |
| malformed **syntax**: unparseable JSON, a bad/unknown query parameter, a missing or malformed `Idempotency-Key` header | 400 | the request could not even be understood |
| not authenticated | 401 | + `WWW-Authenticate` (lab session stub; `Bearer` from Ch 32) |
| authenticated, the resource is **visible to you**, the action is not allowed | 403 | only one today: billing an encounter you are not the rendering provider of |
| resource doesn't exist **or you may not see it** | 404 | the two are indistinguishable on purpose (below) |
| known path, unsupported method | 405 | + `Allow` (includes `HEAD` wherever `GET` exists) |
| `Accept` excludes JSON | 406 | the server never guesses; not applied to `DELETE` (a 204 has no representation) |
| conflicts with current state | 409 | `slot-unavailable`; `idempotency-in-flight` (+ `Retry-After: 1`) |
| `If-Match` failed | 412 | + the current `ETag`, so the loser knows what to re-read |
| body over the cap | 413 | |
| body is not `application/json` | 415 | |
| well-formed but **semantically** invalid | 422 | schema failures with field-level `issues`; a body field that names something you can't use (`unknown_patient`, `unknown_encounter`); `Idempotency-Key` reused with a different body |
| write to an encounter without `If-Match` | 428 | blind overwrites of a clinical note are refused |
| rate limited / quota | 429 | + `Retry-After` (idempotency-key quota today; the limiter is Ch 11) |
| our bug | 500 | generic; no internals; `instance` is the only useful field |
| dependency unavailable | 503 | e.g. exports without a database (Ch 33 adds `Retry-After` policy for overload) |

**404 vs 403.** For PHI resources, "exists but not yours" is answered **exactly**
like "does not exist": same status, same `type`, same `detail`. The existence of
a patient's encounter is itself disclosure. `403` is used only where the caller
can already see the resource, so it reveals nothing. Policy checks run before
preconditions: an encounter you can't see is a 404 even with a stale or missing
`If-Match` (never 412/428, which would confirm it exists).

**4xx/5xx is the retry contract.** 4xx: fix the request, don't retry
(except 409 in-flight and 429, which say when). 5xx: retry with backoff and
jitter. A 4xx is never produced by our bug, and a 5xx never by the caller's input.

### (c) `Idempotency-Key` for unsafe writes (contract level; theory is Ch 25)

- **Required** on `POST /claims` (missing → 400). Any claim/payment/order-entry
  write added later inherits the rule. Format: 8–255 visible ASCII (a UUID is recommended).
- Dedup record = the book's `idempotency_keys` row: `(principal, key) →
  request_hash, state (in_flight | done), stored response, created_at`.
  - The **fingerprint** is SHA-256 of method + path + canonical JSON of the body
    (key order and whitespace don't matter; values do). The key is bound to one request.
  - miss → run it; same hash + done → **replay the stored response**
    (`Idempotent-Replayed: true`); same hash + in flight → **409** + `Retry-After: 1`;
    different hash → **422** `idempotency-key-reused`.
  - Outcomes < 500 are stored (a retry deserves the same answer, including a 403).
    A 5xx **releases** the key so the retry runs for real.
- **Scoped per principal**: one caller can't replay or collide with another's key.
- **Bounded**: TTL 24 h (`PULSELY_IDEMPOTENCY_TTL_MS`, capped at 48 h), at most
  1,000 live keys per caller (`…_MAX_KEYS`, then 429), and a cleanup sweep every
  5 min (`…_SWEEP_MS`). `/metrics.idempotency` exposes new / replay / inFlight /
  mismatch / quota: the book's "duplicate-key hit rate" dashboard.
- **Deliberately in memory, per process.** The check-and-set is atomic only
  because there is no `await` between lookup and insert on one event loop. Two
  instances would not share it. Ch 25 moves it into a table written in the same
  transaction as the claim.

### (d) One error schema: RFC 9457 `application/problem+json`, one registry, one chokepoint per server

- `src/lib/problem.ts` is the registry: each `type` is a stable URI
  `https://errors.pulsely.health/<slug>` with a constant `title` and status.
  A `type`'s meaning never changes. New failure modes get new slugs.
- Members: `type`, `title`, `status` (echoes the status line), `detail`
  (this occurrence), `instance` (= the request's `X-Request-Id`, which is also
  on every response, success included, and in every log line). Extensions are
  allowed (`issues` for field-level validation) but can never overwrite the five standard members.
- **One place emits it per transport.** v1: handlers `throw ProblemError`; the
  single `.catch` in `app.ts` writes the document (known error → its status;
  anything else → generic 500, stack to the log under the request id). v0:
  `problemResponse()` is the only way a handler reports an error. Framing errors
  that never reach a handler (v0's framer, v1's `clientError`) use the same registry.
  `tests/labs/no-adhoc-errors.test.ts` fails the build on any other way of putting
  a 4xx/5xx on the wire.
- Every problem response is `Cache-Control: no-store` (an error answers one
  caller's request; a shared cache must never replay it to another), and headers
  a handler staged before throwing (an `ETag`, a `Location`) are cleared.
- **One exception:** `/readyz`'s 503 is a health document for the load
  balancer's status check, not an API error, so it isn't a problem document
  (marked `problem-exempt:` in code).

## Alternatives considered

- **RPC-style endpoints (`POST /submitClaim`, `POST /voidClaim`).** Rejected.
  Each new verb is a bespoke endpoint that no intermediary understands; retries,
  caching and method-based policy all need per-endpoint knowledge.
- **Full L3 / HATEOAS.** Rejected for now. The cost is real (links in every
  response, clients written to traverse them); the payback for first-party
  clients is nil.
- **Code-first spec (generate OpenAPI from handlers).** Rejected. The code would
  become the contract by accident; that is how a rename ships unnoticed.
  Design-first plus a conformance test gets the same "can't drift" property in the
  other direction. (Generating typed clients from the spec is still open, Ch 35.)
- **200 with `{ success: false }`.** Rejected. It throws away the one typed
  channel every retry library, load balancer, breaker and dashboard reads.
- **One code per family (400 for everything).** Rejected. 400/422/409 tell the
  client different things: fix the syntax, fix the content, or re-read the state.
- **403 for "exists but not yours" (more honest, more debuggable).** Rejected for
  PHI resources, where existence is the sensitive fact. Kept for "visible but not
  permitted", where it leaks nothing.
- **Check-then-create for claim dedup ("does a claim for this encounter already
  exist?").** Rejected. It races (two requests both see "no"), and it conflates
  "retry of the same submission" with "a legitimate second claim for the same
  encounter". Only a client-generated key can tell them apart.
- **Global (unscoped) idempotency keys.** Rejected: one client could replay or
  block another's.
- **Key optional on `POST /claims`.** Rejected. The book's policy is that the
  server *rejects* an unsafe claim write without one; optional keys mean the
  money bug is one forgotten header away.
- **A 412 for the lost-response retry of a `PUT`.** Rejected. RFC 9110 §13.1.1
  allows a 2xx when the requested change "appears to have already been applied".
  A clinician whose response was lost would otherwise be told someone else
  changed the note when it was their own edit.
- **Weak ETags / hashing the body.** Rejected. The version column gives a strong
  validator for free. Byte-equality holds because the representation is a pure
  function of the versioned state (`updatedAt` is part of it and moves with the version).
- **Header/media-type versioning.** Not decided here (Ch 11). Nothing is
  versioned yet; `/v1` would be premature with one client and no breaking change.
  (Decided in ADR-011 c: URI versioning, `/v1`, with these paths as a deprecated alias.)

## Consequences

- Clients can branch on status, then on `type`, with one handler for every error.
  The screenshot of any error contains the key to its log lines.
- A double-submitted claim is now a replay: 10 logical submissions through the
  same lossy link → **10 claims, 10 clearinghouse submissions** (was 60).
- Two clinicians editing one note can't silently clobber each other (412). A
  re-sent identical edit is harmless (200, same ETag).
- Breaking the contract fails CI: an undocumented status, header or field, a
  route missing from the spec, or a spec operation without a route.
- **Contract changes made deliberately in Ch 10** (tests updated, noted in the
  chapter doc): validation 400 → 422; off-team chart 403 → 404; off-team
  `POST /encounters` 403 → 422 `unknown_patient`; `POST /claims` requires a key and
  returns `status: "submitted"` + `clearinghouseRef` (was `draft`); v1's
  `/patients/{id}` now requires a session (PHI); `PUT /encounters/{id}` is new.
- **Costs:** an extra in-memory write per claim, a spec to keep in step
  (enforced, so a contract change is now a two-file change), and more statuses for
  client authors to learn.
- **Open (owned by later chapters):** the idempotency store is per process and
  not transactional with the claim (Ch 25). A clearinghouse failure *after*
  submission still releases the key and can double-submit on retry (outbox, Ch 26).
  Pagination cursors are unsigned (Ch 11). Per-tenant key quotas need tenancy (Ch 32).
  v0's own routes (vitals, chart, documents) are not yet in `openapi.yaml`;
  they move into the contract when Express replaces the v0 delegation (Ch 13).

## Status

Accepted and implemented in Ch 10. Revisit: Ch 11 (versioning/deprecation,
signed cursors, rate limits), Ch 13–14 (the chokepoint becomes Express error
middleware / a NestJS `ExceptionFilter`), Ch 25 (durable, transactional dedup
store), Ch 32 (`Bearer` challenge, tenancy-scoped keys).
