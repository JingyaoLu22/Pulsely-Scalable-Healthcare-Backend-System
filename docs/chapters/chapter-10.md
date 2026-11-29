# Chapter 10: APIs as Contracts: REST, HTTP Semantics, Status Codes, Idempotency, Structured Errors

> **Book source:** `references/handbook/docs/part-3-apis-as-contracts/ch10-apis-as-contracts-rest.md` · **Tag:** `chapter-10`
> **Pulsely stage:** **v1 with a published contract.** `api/openapi.yaml` (OpenAPI 3.1, Spectral-clean) describes patients, encounters, appointment slots and claims, and a CI test holds the running server to it. Every error is an RFC 9457 problem document from one chokepoint. `POST /claims` is replay-safe (`Idempotency-Key`). Encounters carry ETags (`304`/`412`/`428`). ADR-010.

## 1. Learning objectives

- Treat an HTTP API as a **contract between strangers**: everything a caller may
  rely on must be visible in the wire format (URIs, methods, schemas, statuses,
  headers, error types), and everything else is free to change.
- Keep **resources / representations / transfer semantics** apart, and use
  methods as **promises** (safe, idempotent) that intermediaries rely on without
  reading our code.
- Use the **status code as a typed return channel**. The 4xx/5xx split is a
  **retry contract**.
- Make an unsafe write **replay-safe**: `Idempotency-Key` + dedup store +
  fingerprint, scoped per caller (theory borrowed on credit from Ch 25).
- Get two wins from one validator: `ETag` + `If-None-Match` → `304`, `If-Match` → `412`.
- One error schema (`application/problem+json`), one place that emits it.
- **Design-first**: write the contract, lint it, and make CI fail when the code drifts from it.

## 2. Core concepts (in my own words)

- **The contract is the product.** The code behind it is an implementation
  detail we may rewrite at 2 am. The contract is not, because deployed clients
  we can't redeploy depend on it (the *evolution asymmetry*). So a field rename
  is a breaking change, however small the diff.
- **A method is a promise, and the server has to keep it.** HTTP *declares*
  `PUT` idempotent; only our handler can make it so. In Pulsely this became
  concrete: a `PUT` that bumped the version even when nothing changed would give
  N identical `PUT`s N different ETags. That breaks the promise in a way HTTP
  cannot see.
- **A lost response looks exactly like a lost request.** From the client's side
  both are a timeout, so the client must retry and the server must make the
  retry harmless. Without that, a flaky link is a money bug (measured below:
  10 intended claims → 60).
- **Status, then `type`.** The status family tells every machine what to do
  next (fix it / retry it). The problem's `type` tells our own clients exactly
  which failure it was. The `instance` tells a human which log lines to read.
- **"Safe" is not "unobserved", and "not yours" is not "forbidden".** A chart
  read changes nothing (safe), but in healthcare it must be logged, so PHI is
  `no-store`. For PHI, a resource you may not see must look exactly like one that
  does not exist. Otherwise the status code itself discloses a patient.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 7–9):** v1 on `node:http` with `POST /encounters` and
  `POST /claims` behind a zod parse gate, ad hoc `{ error, issues }` bodies,
  wrong methods falling through to 404, and every other route delegated to v0
  (ad hoc `{ error }`, 403 for an off-team chart).
- **This chapter adds:**
  - **The contract**: `api/openapi.yaml` (9 paths, 14 operations, 76 documented
    (operation, status) pairs) and `.spectral.yaml` (`spectral:oas` all rules + 5 Pulsely rules).
  - **Resources** (`src/v1/resources.ts`): patients, encounters (+ `PUT` with
    `If-Match`), appointment slots + `booking` sub-resource (`PUT`/`DELETE`,
    `409 slot-unavailable`), claims (+ list/read), keyset pagination on every collection.
  - **Replay-safe claims**: `src/v1/idempotency.ts` (dedup store, TTL, quota,
    sweep, hit-rate counters) and a stub clearinghouse that takes real time, so
    a retry can land mid-flight.
  - **One error format**: `src/lib/problem.ts` (registry), v1's chokepoint in
    `app.ts`, v0's `problemResponse()`, and problem documents from both framing layers.
  - **HTTP mechanics by hand** (`src/v1/http.ts`, `src/v1/router.ts`): 405 +
    `Allow`, HEAD, 406, ETag comparison rules, `X-Request-Id` on every response,
    and `/metrics` by route template × status family.
  - **Guards in CI**: contract conformance (ajv), Spectral rules proven able to
    fail, an ad-hoc-error ratchet.
  - **New tech (dev-only):** `@stoplight/spectral-cli` 6.17.1 (the book's linter),
    `ajv` 8.20.0 + `ajv-formats` 3.0.1 (validating responses against the spec),
    `yaml` 2.9.1 (reading the spec in tests). No new runtime dependency.
- **Deferred (by the book):** versioning, deprecation, signed cursors,
  offset-vs-keyset benchmark, rate limiting (Ch 11); Express error middleware /
  NestJS `ExceptionFilter` versions of the chokepoint (Ch 13–14); a durable,
  transactional dedup store and the delivery theory (Ch 25); outbox for the
  clearinghouse call (Ch 26); real authN/Z and `Bearer` (Ch 32); route metrics
  as Prometheus series (Ch 34); edge caching math (Ch 30).

## 4. Implementation details

### Files created or modified

| File | What |
|---|---|
| `api/openapi.yaml` | **the contract** (design-first; source of truth for URIs, methods, schemas, statuses, headers, error types) |
| `.spectral.yaml`, `package.json` (`lint:api`) | Spectral ruleset; fails on any warning |
| `src/lib/problem.ts` | RFC 9457 registry (21 types), `problemDocument`, `ProblemError` |
| `src/v1/app.ts` | rewritten dispatch: contract router → ops router → v0; **the chokepoint**; `X-Request-Id`; route-template metrics |
| `src/v1/resources.ts` | the 14 contract operations |
| `src/v1/router.ts` | (method, OpenAPI template) table; 405 + `Allow`; HEAD; `routes()`, `templateFor()` |
| `src/v1/http.ts` | `sendJson` (explicit Content-Length), `writeProblem`, `acceptsJson`, ETag helpers, bounded `readBody` (413 → chokepoint) |
| `src/v1/idempotency.ts` | dedup store: begin/complete/release, TTL, per-principal quota, `sweepExpired`, `stats`; canonical fingerprint |
| `src/v1/pagination.ts` | `limit`/`cursor` → `{ items, nextCursor }` (keyset) |
| `src/v1/actor.ts` | `requireActor` (401 + `WWW-Authenticate`), names the actor in the request context |
| `src/v1/clearinghouse.ts` | stub with latency + a submission log ("what the payer sees") |
| `src/v1/domain/{slots,encounters,claims,ids}.ts` | slots + booking; `replaceEncounter` (no-op keeps version), `isNoOpReplacement`; `ClaimDraft` → `Claim` (`submitted`, `clearinghouseRef`); UUIDv7 ids (time-ordered keyset) |
| `src/v1/contracts/{scheduling,encounters,claims}.ts` | slot/booking/patient DTOs; `replaceEncounterRequest`; `note`, `updatedAt`, `clearinghouseRef` in responses |
| `src/v1/clinical-store.ts` | save/list for encounters, claims, slots (sorted by id) |
| `src/v1/boundary.ts` | throws `ProblemError` (415 / 400 syntax / 422 semantics) |
| `src/v1/server.ts` | `clientError` answers with a problem document (400/408/431) |
| `src/v1/env.ts`, `src/v1/main.ts` | `PULSELY_IDEMPOTENCY_{TTL_MS,MAX_KEYS,SWEEP_MS}`, `PULSELY_CLEARINGHOUSE_LATENCY_MS`; sweeper + shutdown closer |
| `src/v0/{app,http1,server,lab-sessions,store}.ts` | `problemResponse` everywhere; off-team chart 403 → 404; `X-Request-Id`; sessions in a `Map`; `sess-nakamura` (covering clinician); `listPatients` |
| `tests/v1/contract.test.ts` | spec ⇄ server conformance (routes, every response, 76/76 coverage, examples) |
| `tests/v1/ch10-{idempotency,conditional,problems}.test.ts` | Ex 2, Ex 3, Ex 4 |
| `tests/labs/{spectral-rules,no-adhoc-errors}.test.ts` | the lint can fail; the ad-hoc shapes stay deleted |
| `tests/helpers/v1-server.ts` | real v1 on an ephemeral port, with the collaborators exposed |
| `tests/v0/*`, `tests/v1/{ch09-gate,v1,boundary-types}.test.ts` | updated for the deliberate contract changes (§12) |
| `labs/ch10/*` | lost-response drill, Spectral break drill, curl transcript, contract counter |
| `docs/adr/ADR-010-…`, `docs/architecture/api-contract.md` | the decisions; the four diagrams |

### Architecture

```
 request ──▶ v1 handler (app.ts) ─ X-Request-Id: adopt a well-formed upstream id, else mint; set on EVERY response
               │
               ├─ contract router (resources.ts; templates == api/openapi.yaml paths)
               │     path known, method not ─────────────────────────────▶ throw 405 + Allow
               │     Accept excludes JSON (not DELETE) ──────────────────▶ throw 406
               │     handler: requireActor → readBody → gate → policy → domain → sendJson
               │                    401          413/415/400/422   404/403/409/412/428   (all THROWN)
               ├─ ops router (/panel, /patient/{id}, /metrics, /exports/…, /fhir/…, lab routes)
               └─ v0 createApp (healthz, readyz, vitals, chart, documents, formulary) ─ problemResponse()
               │
               ▼  .catch ── THE CHOKEPOINT ──────────────────────────────────────────────────────────
                    ProblemError → registry type/title/status, detail, instance = request id, no-store,
                                   staged headers cleared, its own headers (Allow, ETag, Retry-After…)
                    anything else → generic 500; stack → log line keyed by the same request id
               .finally ── count[`${method} ${template}`][status family]   (→ /metrics.responses)
```

### Code walkthrough (non-obvious decisions)

- **Templates are the spec's paths.** `Router.on('GET', '/encounters/{encounterId}', …)`
  uses OpenAPI syntax. So `contract.test.ts` can assert the server's route set
  *equals* the spec's operation set, and the metrics label is the template
  (one series per route, never per id).
- **Atomicity without locks, for now.** Every write handler reads the body
  *first* (the only `await`), then checks and saves synchronously. One event
  loop cannot interleave two requests between check and set, so a slot can't be
  double-booked and an idempotency key can't be claimed twice. With several
  instances or a database this breaks: Ch 17/25.
- **`PUT` earns idempotency twice.** (1) Replacing a state with itself returns
  the same entity, so the version and `updatedAt` don't move. (2) A stale
  `If-Match` whose body equals the current state is answered **200**, not 412
  (RFC 9110 §13.1.1's "already applied"). That is the lost-response retry of a
  note edit. A *different* edit with the stale ETag is still 412, and the
  precondition is evaluated before the body (a stale ETag + invalid body → 412).
- **Policy before preconditions.** An encounter you can't see is 404 even with
  no `If-Match`; a 428 would confirm it exists.
- **Body references are 422, path references are 404.** `POST /claims` naming an
  encounter you can't see is `422 unknown_encounter` (the URI `/claims` exists;
  the *content* is invalid). `GET /encounters/{id}` for the same encounter is 404.
- **Stored 4xx are replayed.** A claim refused with 403 is refused again on
  retry with the *original* problem document (its `instance` names the original
  occurrence), and nothing re-runs. Only a 5xx releases the key.
- **Errors are `no-store`** and the chokepoint clears staged headers: a `Location`
  set before a throw must not describe a resource that was never created.
- **`HEAD` gets an explicit `Content-Length`.** node:http omits it on HEAD
  (RFC-legal), which defeats HEAD as the book's "existence/size probe".
- **Negotiation skips `DELETE`.** Its success is a 204 with no representation.
  The conformance test found that a 406 there would be an *undocumented* status.

## 5. How to reproduce

```bash
npm install
npm run typecheck && npm test                       # 167 tests
npm run lint:api                                    # Spectral: no warnings
npx tsx labs/ch10/break-spec.ts /tmp/broken.yaml && npx spectral lint /tmp/broken.yaml -r .spectral.yaml   # the rules can fail
npx tsx labs/ch10/lost-response.ts                  # §1 incident: naive vs keyed
npx tsx labs/ch10/count-contract.ts                 # 9 paths, 14 operations, 76 pairs
PORT=3199 HOST=127.0.0.1 PULSELY_QUIET=1 npm run start:v1 &
bash labs/ch10/curl-transcript.sh http://127.0.0.1:3199      # the contract end to end
```

## 6. Verification & results (raw output in `evidence/chapter-10/`)

**Tests: 167/167 passing, 3× stable** (113 at Ch 9; +54 new). 13 existing tests
were updated: 12 asserted the old statuses/shapes changed on purpose in §12, and
1 listed the DTO keys (now with `note`, `updatedAt`, `clearinghouseRef`). `npm run
typecheck` and `npm run build` are clean. Boundary-audit risk surface is still
**0** (`boundary-audit.js src`).

### The §1 incident, reproduced and fixed (`lost-response.txt`)

10 logical claim submissions; clearinghouse 300 ms; client timeout 200 ms (every
first response is lost); client retries per the 4xx/5xx contract with
full-jitter backoff, honouring `Retry-After`:

| endpoint | client saw success | claims recorded | **clearinghouse submissions** | trail of claim #1 |
|---|---:|---:|---:|---|
| naive `/lab/claims/naive` (Ch 9 shape) | 10/10 | 60 | **60** | timeout ×5 → 201 |
| `POST /claims` + `Idempotency-Key` | 10/10 | 10 | **10** | timeout → 409 → 201 (replay) |

The client could not tell the two runs apart. Both "succeeded" 10 times. Only
the payer could.

### Idempotency under concurrency (`ch10-idempotency.test.ts`)

- 2 identical requests, same key → 1 claim, 1 submission, identical bodies, the
  second marked `Idempotent-Replayed: true`.
- **50 concurrent requests, one key** → exactly 1 request ran
  (`/metrics.idempotency.new = 1`, `inFlight + replay = 49`), 1 claim, 1
  submission, and every 201 carries the same claim id.
- A retry landing mid-flight → 409 + `Retry-After: 1`, then the replay.
- Reordered keys and whitespace → still a replay. A changed `units` → 422
  `idempotency-key-reused`.
- Same key from another principal → independent (it ran, as that caller: 403).
- A clearinghouse failure (500) releases the key. The retry runs and succeeds once.
- Unit: TTL reuse, per-principal quota (429), `sweepExpired`, canonical fingerprint.

### Conditional requests (`ch10-conditional.test.ts`, `curl-transcript.md`)

`POST` → `ETag: "v1"`. `If-None-Match: "v1"` → **304**, empty body (`W/"v1"`
too). Two clinicians on `"v1"`: first PUT → 200 `"v2"`; second → **412** +
`ETag: "v2"`, and the first note survives. Re-read and `If-Match: "v2"` → 200
`"v3"`. No `If-Match` → **428**. `W/"v1"` in `If-Match` → 412 (strong
comparison). `*` → 200. Identical re-PUT → 200, same ETag, same `updatedAt`.
Lost-response retry → 200 (already applied). HEAD → ETag + Content-Length, no body.

### One error format (`ch10-problems.test.ts`)

Exact wire shapes for `not-found`, `forbidden`, `validation` (with `issues`),
and `slot-unavailable`, plus 400/401/405/406/413/415. Every one is
`application/problem+json`, `Cache-Control: no-store`, `status` = status line,
and `instance` = `X-Request-Id`. A thrown driver-style error
(`relation "appointment_slots" does not exist (at /srv/…, host db-primary.internal)`)
→ generic 500 whose body contains none of `relation`, `/srv/`, `db-primary`,
`slots.ts`. The log line has all of it under the same id. Framing errors (v1
`clientError`, v0's 431) are problem documents too.

### The contract holds the code (`contract.test.ts`, `rename-drill.txt`, `spectral.txt`)

- Route set == spec operations (14). **76/76** documented (operation, status)
  pairs observed in one scenario, each validated (status, required headers incl.
  `Location`/`ETag`/`Retry-After`/`X-Request-Id`, media type, body schema).
- **Rename drill:** renaming `patientId` → `subjectId` in the encounter DTO
  fails the build: `POST /encounters → 201 body: data must have required
  property 'patientId', data must NOT have additional properties`.
- **Spectral:** the contract is clean; a copy broken five ways triggers all five
  Pulsely rules (`✖ 5 problems (5 errors…)`). The test re-checks this on every run.

## 7. Exercise solutions

1. **Author Pulsely's contract.** `api/openapi.yaml`. Collection + item URIs for
   all four resources (slots also have the `booking` sub-resource), the method ×
   status matrix per operation (76 pairs), `limit`/`cursor` on every collection,
   shared problem responses, examples. Spectral `spectral:oas` all + 5 custom
   rules, clean at `--fail-severity=warn`.
2. **Make claim submission replay-safe.** `POST /claims` requires
   `Idempotency-Key`. The dedup record follows the book's table (principal, key,
   request hash, state, stored response, created_at), with replay, 409
   in-flight, 422 reuse, 429 quota, TTL + sweep. The acceptance test ("two
   identical requests, same key → exactly one claim") passes, and so does the
   50-way concurrent version. Measured end to end: 60 → 10.
3. **Conditional requests on encounters.** Strong ETag from `version`;
   `If-None-Match` → 304; `PUT` + `If-Match` → 412 (428 if absent). Tests assert
   the 304 on an unchanged GET and the 412 on a version someone else changed.
4. **One error chokepoint.** v1: one `.catch` in `app.ts`; v0: `problemResponse()`.
   Registry under `https://errors.pulsely.health/` (21 types). Exact-shape
   assertions for `not-found`, `forbidden`, `validation`, `slot-unavailable`. The grep:
   every ad-hoc `{ error }` in `src/` is gone, and `no-adhoc-errors.test.ts`
   fails the build if one comes back (one documented exemption: `/readyz`'s
   health document).
5. **The four diagrams.** [`docs/architecture/api-contract.md`](../architecture/api-contract.md):
   (a) the truth table with the Pulsely endpoint and its *enforcement* in each
   row; (b) the Richardson ladder with a claim at each rung; (c) the
   idempotency sequence, drawn from the measured trail `timeout → 409 → 201
   (replay)`; (d) `If-None-Match` → 304 and `If-Match` → 412/200 side by side.
6. **ADR "Resource model & error format".** [ADR-010](../adr/ADR-010-resource-model-and-error-format.md):
   (a) resource URIs at L2, design-first, conformance-tested; (b) the status
   map, including the 404-vs-403 and 400/422/409 rules; (c) the idempotency
   mechanism (header, store, fingerprint, TTL, quota, per-principal scope);
   (d) problem+json with a stable registry and one chokepoint. Each with its
   rejected alternatives.

**Interview lens, answered from this build.** *Safe vs idempotent:* `GET
/appointment-slots` is both; `PUT /encounters/{id}` is idempotent only because
the handler makes a no-op a no-op; `POST /claims` is neither until the key makes
it replay-safe. *The timed-out claim:* the client can't distinguish a lost
response from a lost request, so it retries with the **same** key; check-then-create
on "claim exists for encounter?" races and can't tell a retry from a second
legitimate claim. *400/422/409, 404/403:* see ADR-010 (b), and the off-team
chart that moved from 403 to 404.

## 8. Common pitfalls (observed)

- **A client's garbage became our 500.** v0's session table was a plain object,
  so `pulsely_session=constructor` found `Object.prototype.constructor` and
  `careTeam.includes` threw. That is a 4xx/5xx violation: a retry-worthy status
  for a request that can never succeed. Fixed with a `Map`. The new test fails
  on the old code (`constructor: expected 500 to be 401`, checked by stashing the fix).
- **A clean lint proves nothing until a rule fails.** A Spectral rule with a
  wrong JSONPath is silently green forever, so each rule is shown to fire on a
  deliberately broken copy.
- **Metrics mislabelled the 4xx we care about.** 405/406 were thrown *before*
  dispatch set the route label and were counted as "(no route)". The transcript
  showed it; the label is now resolved before matching (and tested).
- **The conformance test found an undocumented status:** `DELETE` + `Accept:
  text/html` would have been a 406 the spec doesn't list (and can't meaningfully: a 204 has no body).
- **node:http drops Content-Length on HEAD** (legal, but useless for a size probe).
- **Validation layers report the first failure:** `limit=1000` fails the
  digit-string regex (`invalid_format`) before the range check (`too_big`). My
  own test assumed the latter.
- **Numbers in a design doc need a source.** My first ADR draft said "105
  documented pairs" (actual: 76, `contract-size.txt`) and quoted an ajv cost I
  had never measured. Both were corrected before commit.
- **Replayed problem documents keep their original `instance`** while the
  response's `X-Request-Id` is the retry's. That is intended (it is a replay of
  that occurrence), but surprising in a log search. Search for both ids.

## 9. Engineering trade-offs

- **Strict input vs evolution.** Writes stay strict (unknown fields → 422);
  unknown *query* parameters are also rejected (400). This catches typos like
  `?patientid=` that would otherwise silently return everything. The price: we
  can't add a query parameter that old clients send before we support it. Ch 11
  revisits tolerant reads.
- **404 hides existence, at a debugging cost.** A clinician who mistypes an id
  and one who lacks access see the same thing. Support has to use the request id.
- **Key required vs optional.** Required keys break naive clients on day one
  (400). That is the point: optional keys leave the money bug one forgotten header away.
- **In-memory dedup store.** Zero infrastructure, and correct on one instance.
  It is wrong with two (Ch 6 showed per-instance state diverging behind the
  edge). Accepted until Ch 25.
- **Design-first ceremony.** Every contract change is now two files (spec +
  code) and fails CI until both agree. That slowed this chapter and is exactly
  what prevents the `author_id` incident.
- **Short public caching on slots (`max-age=5`)** absorbs read spikes, at the
  cost of a booked slot appearing free for up to 5 s at an edge. The booking PUT
  is the authority (409), so a stale read costs a retry, not a double booking.

## 10. Known limitations

- **Per-process state:** idempotency keys, slots, encounters and claims are in
  memory. Two v1 instances would each accept the "same" key once (Ch 25 makes the
  store durable and transactional; Part IV persists the rest).
- **Dual write remains:** if the clearinghouse accepted a claim and *then*
  Pulsely crashed, or the call failed after submission, the key is released and
  a retry can submit again. Fixing that needs an outbox (Ch 26) or a
  clearinghouse-side idempotency key.
- `POST /encounters` is not keyed. A retried create can schedule a duplicate visit.
- Pagination cursors are unsigned base64 (opaque, not tamper-proof). The order is
  UUIDv7 creation order at millisecond resolution (Ch 11 signs cursors and benchmarks keyset vs offset).
- v0's own routes (vitals, chart, documents, formulary) are not in
  `openapi.yaml` yet; their errors are problem documents, but their shapes are
  undocumented. They join the contract when Express replaces the v0 delegation (Ch 13).
  **Ch 13 update:** deferred again to the Ch 14 Patients module; Ch 13 replaced the
  transport, not the resource design (see chapter-13 §10).
- Content negotiation applies to contract routes only. v0 and ops routes ignore `Accept`.
- `WWW-Authenticate: Cookie …` is not a registered scheme (lab stub; `Bearer` in Ch 32).
- No 500 is documented per operation (a global note in `info.description` instead).
- A well-formed `X-Request-Id` is adopted from **any** client, not only from
  trusted proxies. It grants nothing (unlike `X-Forwarded-For`, Ch 6), and Envoy
  replaces external ids at the edge by default. Still, a client talking to v1
  directly could reuse another request's id and muddy a log search. Trust
  scoping is revisited with tracing in Ch 34.
- The ad-hoc-error ratchet is lexical, like Ch 9's audit. A status computed at
  run time (`res.statusCode = n`) would slip past it. The conformance test
  covers the contract routes regardless.

## 11. ADRs

- **[ADR-010](../adr/ADR-010-resource-model-and-error-format.md)**: Resource model & error format (new).
- ADR-008's assumption that non-idempotent writes carry an `Idempotency-Key`
  now holds for `POST /claims` (its only one so far).

## 12. Differences from the book

- **Contract changes made on purpose** (old tests updated, each with a comment):
  schema failures 400 → **422** (400 is now syntax only); off-team chart
  403 → **404**; off-team `POST /encounters` 403 → **422 `unknown_patient`**;
  `POST /claims` requires a key, and its claim is `submitted` with a
  `clearinghouseRef` (Ch 9: `draft`); v1's `GET /patients/{id}` now requires a
  session; encounter responses gained `note` and `updatedAt` (additive).
- **The chokepoint is hand-written for `node:http`**, not the book's Express
  middleware or NestJS filter (no forward-borrowing: Express is Ch 13). Same rule:
  one place emits, handlers throw.
- **Spectral + ajv + yaml** are dev tools only. The book names Spectral; ajv and
  yaml are our addition for the conformance test the book recommends in §5.
- **The clearinghouse is a stub** with latency and a submission log. That is
  enough to reproduce the double-submission, and the real 837 flow is Part V.
- **`PUT` "already applied" → 200** (RFC 9110 §13.1.1) goes slightly beyond the
  book's 412 rule, to keep the lost-response retry of a note edit honest.
- **`428` for a missing `If-Match`** isn't in the book's table; it closes the
  "just omit the header" hole in the optimistic-concurrency guard.
- **Borrowed on credit (named by the book):** idempotency theory and the
  durable dedup store (Ch 25); our version is the contract-level pattern only.
