# Chapter 13: Express From First Principles

> **Book source:** `references/handbook/docs/part-3-apis-as-contracts/ch13-express-from-first-principles.md` · **Tag:** `chapter-13`
> **Pulsely stage:** **v1 on Express.** The same v1 handlers, contract, problem registry, rate limiter and ADR-008 lifecycle now also run behind an ordered Express 5 pipeline (`npm run start:express`): request-id → helmet → cors → rate-limit → access log → raw body (capped) → routes (authenticate → negotiate → validate → handle) → 404 → one 4-arg error mapper. The order is pinned by regression tests that catch eight deliberate misorderings. The Ch 6 edge now serves this service over re-encrypted TLS (`pulsely-api.internal`). ADR-013.

## 1. Learning objectives

- Read Express as **an ordered array of functions and an index-driven `next`**: a
  chain of responsibility with two lanes (normal, error), told apart by arity.
- Build `tinyexpress` and port a real Pulsely route onto it, params and all.
- Understand the **async-error gotcha mechanically**: why a rejected Promise
  hangs Express 4 (or crashes the process), and why `asyncHandler` and Express 5
  each fix it.
- Treat **order as semantics and as a security control**: rate-limit →
  authenticate → validate → handle; one error chokepoint, last.
- Turn ordering invariants into tests that fail when someone reorders the stack.

## 2. Core concepts (in my own words)

- **A framework is a loop over a list.** `app.use`/`app.get` push layers;
  dispatch walks them with a pointer. Routing is conditional middleware: a layer
  whose method or path doesn't match is skipped. Nothing else is magic.
- **`next` is a closure over a shared index.** Calling it advances the pointer
  and runs the next matching layer. Not calling it ends the walk (a hang if
  nobody answered). Calling it twice resumes from wherever the pointer is *now*,
  which can mean running the tail again or falling off the end and answering 404
  while the real handler is still working.
- **Two lanes, one list.** `next(err)` scans forward for the first 4-parameter
  layer, and `next()` skips them. Arity is the only type tag: drop the unused
  `next` from an error handler and it silently becomes normal middleware.
- **The engine can only catch what it can see.** A sync throw lands in the
  dispatcher's `try/catch`. An `async` handler *returns* a Promise first and
  rejects later. If the engine doesn't hold that Promise, the rejection goes to
  the process (`unhandledRejection`), not to the error lane.
- **Order is policy.** Each link assumes what ran before it. Validate before
  authenticate and anonymous callers learn your schema. Put the error mapper
  before the routes and errors fall through to the framework's default page.
  Rate-limit after auth and failed logins are free.
- **The framework is the emitter, not the application.** Swapping the dispatch
  loop must not change the contract. The same conformance test runs against both
  transports.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 7–12):** v1 on `node:http` with a hand-written dispatcher
  (`src/v1/app.ts`): contract router with declared query schemas, problem+json
  chokepoint, token buckets, idempotency, GraphQL, the claim webhook, ops routes,
  v0 delegation, ADR-008 lifecycle. The edge (Ch 6) served **v0**, because v1
  had no TLS listener.
- **This chapter adds:**
  - `labs/ch13/tinyexpress.ts` (the engine, about 45 lines of code) and
    `labs/ch13/tiny-encounters.ts` (`GET /encounters/:encounterId` ported onto it).
  - `labs/ch13/async-gotcha.ts`: the hang and the crash, reproduced on
    tinyexpress, Express 4 and Express 5.
  - **The Express service** (`src/express/app.ts`, `src/express/main.ts`,
    `npm run start:express`): the canonical stack as data (`STACK`,
    `ROUTE_CHAIN`), contract routes mounted link by link, `/graphql`, the
    deprecated unversioned alias, ops routes, v0 routes delegated.
  - **Process bootstrap shared by both entry points** (`src/v1/bootstrap.ts`):
    env (exit 78), pools, DB, sweeper, secrets, limiter, gRPC channel, optional
    **TLS** (`PULSELY_TLS_CERT_FILE` / `_KEY_FILE`), lifecycle, signals.
    `src/v1/main.ts` is now one call.
  - **Per-route auth declarations** (`auth: 'clinician' | 'principal'`) and an
    `authenticate` step that runs **before** query validation, in both
    transports. This fixes a Ch 11 leak where anonymous callers got the sort
    allow-list in a 400.
  - **Edge switch:** Envoy's upstream is the Express service as
    `pulsely-api.internal` (new SAN), with v1 env names, a shared cursor secret
    from the shell, the edge owning HSTS, and the request id in the edge's access log.
  - Tests: `tests/labs/ch13-tinyexpress.test.ts`,
    `tests/express/ch13-{pipeline,async-errors,order}.test.ts`, the OpenAPI
    conformance test parameterized over both transports, new env tests.
- **Stays deferred:**
  - v0's domain routes (chart, vitals, documents, formulary) are still
    delegated to v0's handler and outside the contract (§10).
  - Real authentication: the `authenticate` link still reads the lab session
    cookie (Ch 32).
  - Structured logs (Ch 34).
  - A shared rate-limit store (Ch 21).
  - DI containers (Ch 14).

## 4. Implementation details

### Files created or modified

| File | What |
|---|---|
| `labs/ch13/tinyexpress.ts` | Ex 1 engine: `compilePath`, layers, index-driven `next`, arity lanes, sync-throw catch, end-of-stack 404/500 |
| `labs/ch13/tiny-encounters.ts` | Ex 1 port: `GET /encounters/:encounterId` (session auth, not-yours ≡ 404, ETag, problem+json mapper) |
| `labs/ch13/async-gotcha.ts`, `labs/ch13/express4.d.ts` | Ex 3 lab (Express 4 installed side by side as the dev alias `express4`) |
| `src/express/app.ts` | the Express service: links, routes, `asyncHandler`, body-parser error mapping, test-only `order`/`routeOrder`/`trace` |
| `src/express/main.ts` | entry point (`npm run start:express`) |
| `src/v1/bootstrap.ts` | the shared process wiring (extracted from `src/v1/main.ts`) |
| `src/v1/server.ts` | optional TLS (`https.createServer`, TLS ≥ 1.2); a caller-supplied listener |
| `src/v1/app.ts` | `createV1` returns `{ handler, services }` (the framework-neutral pieces); auth before validation in the node dispatcher |
| `src/v1/router.ts`, `src/v1/actor.ts`, `src/v1/resources.ts` | `auth` in the route spec, `entries()` with separate `validate`/`run`, `authenticate()`; `auth` declared on every non-public route |
| `src/v1/http.ts` | `presetBody` (bytes drained by the framework), problem writer keeps policy headers |
| `src/v1/env.ts` | `PULSELY_TLS_CERT_FILE`/`_KEY_FILE` (pair), `PULSELY_CORS_ORIGINS` (bare origins) |
| `infrastructure/edge/*` | cluster `pulsely_api`, SNI/SAN/health host `pulsely-api.internal`, `dist/src/express/main.js`, v1 env, HSTS overwrite, `rid=` in the access log |
| `labs/ch13/edge-drill.sh`, `labs/ch13/transport-bench.sh` | the edge verification and the framework-cost benchmark |
| `tests/…` | see §6 |

### Architecture

```
                         ┌──────────────── src/v1/bootstrap.ts (one process wiring) ─────────────────┐
 npm run start:v1  ──▶   │ env → pools, DB, idempotency, cursors, limiter, gRPC, webhooks, TLS, ADR-008 │
 npm run start:express ▶ └───────────────┬──────────────────────────────────────────┬─────────────────┘
                                         │ listener                                  │
                     node:http dispatcher (Ch 7–12)               Express 5 app (Ch 13, src/express/app.ts)
                                         │                 requestContext → helmet → cors → rateLimit → accessLog
                                         │                 → bodyParser(raw, capped, owned routes only)
                                         │                 → routes: /v1/* [authenticate→negotiate→validate→handle]
                                         │                           /graphql · alias /* (deprecated) · ops · v0 routes
                                         │                 → notFound → errorMapper(err, req, res, next)
                                         ▼                                           ▼
                        ┌────────── shared: contract router + controllers (resources.ts), problem registry +
                        │           chokepoint, GraphQL handler, webhook inbox, v0 delegate ──────────────┐
                        └───────────────────────────────────────────────────────────────────────────────┘

 client ─TLS1.3/h2─▶ Envoy :8443 (HSTS, rid minted) ─TLS (SNI pulsely-api.internal)─▶ app1 / app2 :3443 (Express)
```

### Code walkthrough (non-obvious decisions)

- **The stack is data.** `createExpressApp` does `for (const name of x.order ?? STACK) app.use(links[name])`,
  and each route's chain is `[label, ...routeOrder.map(link)]`. That is the seam
  the Ex 4 tests use to build misordered apps. Production never passes `order`.
- **Body parsing without losing the bytes.** The request is a one-shot stream:
  once `express.raw` drained it, the handler's own `readBody` would wait forever
  for bytes that already went by. `presetBody(req, buf)` records the drained
  buffer in a WeakMap, and `readBody` returns it (and still enforces its own
  cap). Only contract templates and `/graphql` are parsed by Express. The FHIR
  ops route keeps streaming its own body under a 64 MiB cap.
- **`bodyParserProblem` must not touch our own errors.** Its first version
  checked "has a string `type`", which `ProblemError` also has. Every 401, 406
  and 400 became "the request body could not be read". The Express conformance
  run caught it. It now maps only body-parser's exact error types and returns
  early for `instanceof ProblemError`.
- **Error responses keep transport policy.** Since Ch 10 the problem writer
  drops headers a handler staged before throwing (an `ETag` for a write that
  didn't happen). With middleware in front, that also dropped helmet's headers
  and CORS. A 401 then had no CSP or `nosniff`, and an SPA couldn't read it
  cross-origin. Found by a curl smoke test. The allow-list now names request and
  policy headers, including the lifecycle's `Connection: close` during a drain.
- **`asyncHandler` on Express 5 too.** Express 5 forwards rejections natively
  (Ex 3 proves it), but the wrapper keeps the code correct if a handler is ever
  mounted on something that doesn't, and it documents intent at each mount.
- **`HEAD` is explicit.** Express answers `HEAD` with the `GET` route. Contract
  GETs are cheap, so that's fine, and `Allow` advertises it. For ops GETs (a
  whole DB export) `HEAD` is a 405, mounted before the GET.
- **Auth before validation needs the route's identity, not its handler.** The
  old dispatcher could only authenticate *inside* the handler, after
  `parseQuery`. The route spec now declares `auth`, so both transports can
  authenticate between matching and validating.
- **Express settings:** `x-powered-by` off; `etag` off (validators are resource
  versions); `query parser` off (handlers parse the URL with strict schemas, so
  `qs` would only add attack surface); strict, case-sensitive routers.

## 5. How to reproduce

```bash
npm install
npx tsx labs/ch13/tiny-encounters.ts                       # Ex 1: the ported route on tinyexpress
npx tsx labs/ch13/async-gotcha.ts                          # Ex 3: hang ×2, fixed ×2, crash without a listener
npx vitest run tests/labs/ch13-tinyexpress.test.ts tests/express   # Ex 1–4 as tests
npm run start:express                                      # the Express service on :3100 (same env as start:v1)

# the edge on the Express service (Docker)
sh infrastructure/edge/certs/make-certs.sh && npm run build
bash labs/ch13/edge-drill.sh                               # probes, cursor across instances, buckets, rolling restart
bash labs/ch13/transport-bench.sh                          # node:http vs Express, same handlers
```

## 6. Verification & results (raw output in `evidence/chapter-13/`)

- `npm test`: 303/303, three consecutive runs (2026-11-29).
  Typecheck, build, Spectral, contract guard, proto guard and the boundary-audit
  ratchet (risk surface 0) are clean.
- The OpenAPI conformance test runs against **both** transports: every route ==
  the spec, every (operation, status) pair observed and schema-valid.

### Ex 1: tinyexpress (`tiny-encounters.txt`, `ch13-tinyexpress.test.ts`, 9 tests)

```
an encounter on the care team    GET /encounters/:id  → 200 {"id":"01a1f82f-…","patientId":"p-1001",…
the same id, another care team   GET /encounters/:id  → 404 problem+json (not yours ≡ absent)
no session                       GET /encounters/:id  → 401 problem+json
not a uuid                       GET /encounters/123  → 404 problem+json
no such route                    GET /nope            → 404 Not Found   (the engine's own end-of-stack answer)
```

The engine tests cover:

- registration order;
- the 404 fallthrough;
- `next(err)` skipping an *earlier* 4-arg layer and landing on the first later one;
- a 3-parameter "error handler" being skipped (engine 500);
- sync throws forwarded;
- a double `next()` answering **404 before the real async route could**, whose late write is refused;
- an async rejection producing **no status at all** (`TimeoutError`) and one `unhandledRejection`.

### Ex 3: the async-error gotcha (`async-gotcha.txt`, `ch13-async-errors.test.ts`)

```
tinyexpress, naked async   → HUNG: no response after 1.5 s   [unhandledRejection ×1]
Express 4, naked async     → HUNG: no response after 1.5 s   [unhandledRejection ×1]
Express 4 + asyncHandler   → 502 {"type":"https://errors.pulsely.health/upstream-unavailable",…
Express 5, naked async     → 502 {"type":"https://errors.pulsely.health/upstream-unavailable",…
Express 4, naked, NO listener → other side closed; the process EXITED with code 1 (unhandled rejection)
```

The supertest suite turns the same thing into a red-then-green build:

- RED: Express 4 naked times out at 500 ms;
- GREEN ×2: the wrapper, then Express 5;
- the crash child exits 1;
- on Pulsely itself, a clearinghouse rejection after an `await` inside
  `POST /v1/claims` is a **500 problem+json**, with the cause in the log and not
  in the body, and `instance` = `X-Request-Id`.

### Ex 2: the pipeline (`ch13-pipeline.test.ts`, 23 tests)

- **Security headers and request id on every kind of response:** 200, 401,
  404, 405, the body parser's 413, a delegated v0 route, an ops route.
  Well-formed inbound ids are adopted (and become the problem `instance`); a
  `<script>` id is replaced.
- **CORS:** an allowed-origin preflight gets 204 with methods/headers, a 600 s
  max-age and **no rate-limit charge**. Another origin gets no ACAO. A 401 to
  the allowed origin is still readable (ACAO, `Vary: Origin`, exposed headers).
- **Body:**
  - a 70 KB JSON body is a 413 (64 KiB cap in tests);
  - normal POSTs still work (`Location` under `/v1`);
  - `text/plain` is a 415 and broken JSON a 400;
  - a 200 KB FHIR bundle passes the ops route (its own cap), while 1.2 MB is a 413.
- **Ch 12 surfaces:**
  - the webhook HMAC verifies over the raw bytes (202) and one flipped bit is a 401;
  - a persisted GraphQL operation runs, and `GET /graphql` is a 405 with `Allow: POST`.
- **Routing edges:**
  - an unknown path is a 404 problem, and `PATCH /v1/encounters` is a 405 with `Allow: GET, POST, HEAD`;
  - HEAD on a contract GET is fine, while HEAD on `/exports/encounters` is a 405;
  - the unversioned alias is flagged deprecated;
  - metrics are labelled by template, not id.
- **ADR-008 on Express:** an in-flight claim (300 ms clearinghouse) completes
  201 during a drain, readiness flips to 503, exit 0, and the listener closes.

### Ex 4: ordering invariants (`misorder-drill.txt`, `ch13-order.test.ts`, 18 tests)

The canonical order passes all eight invariants. Each misordering is caught, and
the violation says what it would ship:

```
[auth AFTER validation]            anonymous GET /v1/encounters?sort=bogus → 400: …"sort must be one of: oldest, new, scheduled"…
[error mapper BEFORE the routes]   401 came back as text/html; charset=utf-8 WITH A STACK TRACE
[rate limit AFTER the routes]      a 401 carried no RateLimit-* headers: the limiter never saw it
[request id AFTER the body parser] the body parser's 413 has X-Request-Id=undefined and instance=unknown: not correlatable
[security headers AFTER the routes] a 401 went out without CSP/nosniff
[access log AFTER the routes]      no access-log line for "GET /v1/appointment-slots → 200" (got 1 line(s))
[404 fallthrough BEFORE the routes] GET /v1/appointment-slots → 404
[cors AFTER the routes]            preflight → 405 (ACAO undefined)
```

The "validation never ran" half of the book's example is asserted directly: the
test-only `trace` hook records which route links ran, and for anonymous callers
`validate` and `handle` never appear. The node:http dispatcher has the same
invariant (anonymous `?sort=bogus` → 401, no allow-list in the body).

### The edge on Express (`edge-drill.txt`)

```
GET /v1/appointment-slots (public)           2 200 application/json
GET /v1/patients (no session)                2 401 application/problem+json
GET /v1/encounters?sort=bogus (no session)   2 401 application/problem+json
OPTIONS /v1/encounters (preflight, allowed)  2 204
GET /healthz (v0 route, delegated)           2 200 application/json
one correlation id, minted by the EDGE (the client's 'client-chosen' is not trusted), adopted by the app:
  [edge] … HTTP/2 GET /v1/patients -> 401 flags=- upstream=10.60.0.11:3443 tls=TLSv1.3 rid=71ab0e03-… 1ms
  app1: [req] GET /v1/patients → 401 0.3ms requestId=71ab0e03-…

app1 GET /v1/encounters?limit=5            → 200: 5 items, first …-000000000000, nextCursor yes
app2 GET /v1/encounters?limit=5&cursor=…   → 200: 5 items, first …-000000000005, nextCursor yes
app2 same cursor, last character changed   → 400: invalid cursor

30 anonymous list reads in a burst: through the edge (2 instances) 16 × 200 / 14 × 429; straight at app1: 10 × 200 / 20 × 429

rolling restart, 32 TLS clients, 24 s:
  completed=413131 rps=17210.94 p50=1.59ms p99=8.31ms max=66.03ms
  statuses={"200":413131} non-200=0  dropped=0 requestTimeouts=0 refused=0
  app1: [shutdown] drained 3217 request(s) in 3008 ms (4 in flight at the signal, 3213 accepted during the readiness window); exit 0
  app2: [shutdown] drained 2744 request(s) in 3002 ms (0 in flight at the signal, 2744 accepted during the readiness window); exit 0
```

Across the four full drill runs made while building this, the rolling restart
served 365k–413k requests each time with 0 non-200 and 0 dropped.

### What the framework costs (`transport-bench.txt`)

Same handlers, `GET /v1/appointment-slots`, loopback, 16 connections × 8 s,
limiter off, after a warm-up, alternating 3 rounds:

| transport | rps | p50 | p99 |
|---|---|---|---|
| node:http dispatcher | 17,331 / 17,780 / 17,433 | 0.82–0.83 ms | 1.75–1.87 ms |
| Express pipeline | 14,786 / 14,598 / 14,263 | 0.97–0.99 ms | 2.23–2.37 ms |

About 17% fewer requests per second, ≈ 12 µs more CPU per request at
saturation (1/14.5k − 1/17.5k). That is not all "framework": the Express path
also sets ~13 more response headers (helmet, CORS) on every response.

## 7. Exercise solutions

1. **tinyexpress** (`labs/ch13/tinyexpress.ts`, ~45 lines of code): `compilePath`
   turns `:params` into one-segment captures. `next` is a closure over `i`; a
   layer with a non-matching method/path is skipped in the current lane;
   `isErrorLayer = h.length === 4`. The `try/catch` around the call catches only
   sync throws. Walking off the end answers 404 (normal lane) or 500 (error
   lane). The route port (`labs/ch13/tiny-encounters.ts`) reuses Pulsely's auth,
   id schema, response mapper, ETag and problem writer: everything that isn't the
   engine.
2. **The full ordered stack** (`src/express/app.ts`): §5's order, with `/v1` in
   place of `/api` (§12). Every async handler is wrapped. Every error, including
   body-parser and 404, goes through the one mapper (the Ch 10
   no-ad-hoc-errors ratchet covers `src/express/` too). The surface is patients,
   encounters, appointment slots (+ booking), claims, orders, search and the
   webhook under `/v1`, plus the worklist at `POST /graphql`.
3. **Async errors, fixed twice.** *Why the wrapper works:* `asyncHandler` keeps
   the Promise the handler returns and attaches `.catch(next)`, so a later
   rejection is handed to the error lane like a sync throw. *Why Express 5
   works:* its router checks whether a handler returned a thenable and does that
   `.catch(next)` itself.
4. **Ordering invariants:** eight probes, eight misorderings, each caught
   (`ch13-order.test.ts`). The executable form of §3.

## 8. Common pitfalls (observed)

- **Our own error writer undid the security headers** (§4). The order was right;
  a downstream "clean up the response" step removed what the early links had set.
- **An over-eager error classifier.** "Looks like a body-parser error" (`type`
  is a string) matched our own `ProblemError`s and rewrote every 4xx detail.
  The conformance test against the second transport caught it.
- **`Connection: close` lost on error responses during a drain**, same cause as
  the first pitfall. Fixed with it.
- **Two HSTS headers** (helmet and Envoy). Browsers honour the first. The edge
  owns the policy now and overwrites.
- **helmet's `X-Frame-Options: SAMEORIGIN` contradicted our CSP
  `frame-ancestors 'none'`.** Set to `DENY`.
- **zod 4 runs `.refine` even after the preceding `.url()` check failed**, so
  `new URL('*')` threw out of the schema. The refinement now guards with
  `URL.canParse`.
- **Test-side:**
  - superagent JSON-serializes a `Buffer` body under `application/json`
    (`{"type":"Buffer","data":[…]}`), so a signed webhook "failed" HMAC. Send the
    exact string;
  - vitest fails a run on any unhandled rejection, so the deliberate-hang tests
    swap the process listeners for their duration;
  - a curl-per-request loop through Envoy does not alternate instances
    (round-robin state is per worker thread), so cross-instance checks go
    straight to each instance;
  - Envoy replaces an external client's `X-Request-Id`, which is correct at an
    edge but broke a grep-by-id until the drill read the id back from the response.
- **Book pitfalls reproduced:** the async hang (and its worse sibling, the
  crash), the 3-arg error handler, double `next()`, and misordered
  auth/validation leaking the schema.

## 9. Engineering trade-offs

- **Express vs the hand-written dispatcher.** Express buys a standard
  composition model, ecosystem middleware (helmet, cors) and a pipeline other
  engineers can read. It costs ~17% throughput on a cheap route, and its own
  defaults (ETag, `X-Powered-By`, `qs`, HEAD-runs-GET) had to be turned off or
  overridden.
- **One order for everything vs per-route stacks.** A single global stack is
  easy to reason about and test. Per-route differences (no body parsing for the
  FHIR route, public vs clinician routes) are declared on the route (`auth`) or
  decided by one predicate (`ownsBody`), not by ad-hoc middleware lists.
- **Raw body + handler-side parsing vs `express.json()`.** It keeps ADR-010's
  semantics and the webhook's signed bytes, at the cost of not using the most
  familiar Express idiom.
- **Two transports for now.** They let the conformance test prove "the framework
  is just the emitter". The cost is double maintenance of the cross-cutting
  steps, which Ch 14 must resolve (Nest runs on Express).

## 10. Known limitations (deliberate and accidental)

- **v0 routes stay delegated and outside the contract.** Ch 10 said they would
  join the contract "when Express replaces the v0 delegation". **Deferred
  again.** Ch 13's increment is the transport. Re-modelling chart, vitals,
  documents and formulary as contract resources is resource design (shapes,
  auth, the 64 MiB document upload), and it belongs with the Patients feature
  module in Ch 14.
- Authentication is still the lab session-cookie stub, now in a properly placed
  link (Ch 32). With credentialed CORS and cookie sessions, CSRF defences
  (SameSite, Origin checks on writes) are not yet designed (Ch 31/32).
- The access-log link is a plain line per request, including Envoy's `/readyz`
  probe every second per instance (Ch 34: structured logs, sampling).
- Rate limiting is per instance; the edge drill measured it again (16 vs 10
  admitted). Shared store: Ch 21.
- The edge's buffer filter caps requests at 1 MiB, so the FHIR route's 64 MiB
  limit is unreachable through the edge (unchanged since Ch 6).
- Envoy adds `x-envoy-upstream-service-time` to responses (a small timing leak) → Ch 29/31.
- The Ch 6 lab scripts assume v0 behind the edge (e.g. anonymous
  `/patients/p-1001`, now the v1 alias and a 401). Reproduce Ch 6 at tag `chapter-06`.

## 11. ADRs

- **ADR-013 (new):** the Express service and its middleware order (canonical
  stack as data and tests; raw capped bodies; one mapper; policy headers survive
  errors; CORS allow-list; edge-minted request ids; edge upstream switched).
- **ADR-006 amended:** the upstream is `pulsely-api.internal` (the Express service).
- **ADR-010 amended:** the problem writer's surviving-header list.

## 12. Differences from the book

- **`/v1` instead of `/api`**: the contract was versioned in Ch 11. The
  "worklist" is the Ch 12 GraphQL operation, served through the same pipeline.
- **Express 5**, with `asyncHandler` kept on every handler. Express 4 is
  installed only as a dev alias to reproduce the bug.
- **helmet and cors** implement the book's "security headers" and "cors" links.
  They are the standard Express middlewares, recorded here as a decision, not
  borrowed from a later chapter.
- **Logger:** a 10-line access-log link, not morgan/pino (Ch 34).
  **Rate limit:** the Ch 11 token bucket, not `express-rate-limit` (ADR-011).
- **Body parsing:** `express.raw` with a limit, not `express.json` (§9).
- **Graceful shutdown:** the book's `server.close()` + hard-exit timer is the
  minimum. Pulsely keeps ADR-008's state machine (readiness window, tracked
  handlers, drain deadline), now proven on the Express server.
- **Dependency wiring by hand:** `bootstrap.ts` + `createExpressApp(o)` *is* the
  book's composition root by closure, and it already has the growing options
  object §5 warns about. That pain is the input to Ch 14.
- **tinyexpress** is about 45 lines of code, not ~60. Same mechanics: no
  `router.route()`, no mounting.
