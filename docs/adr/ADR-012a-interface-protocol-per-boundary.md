# ADR-012a: Interface protocol per boundary

- **Status:** Accepted (Ch 12)
- **Date:** 2026-11-29
- **Implemented in:** `api/openapi.yaml` (REST, `/v1`), `api/graphql/schema.graphql` + `api/graphql/operations/` (GraphQL, `POST /graphql`), `proto/pulsely/orders/v1/orders.proto` (gRPC, `src/orders/`, `src/v1/orders-client.ts`), `src/v1/webhooks.ts` (inbound webhook, ADR-012b)
- **Guarded by:** `tests/v1/contract.test.ts` (REST ⇄ spec), `tests/v1/ch12-graphql.test.ts`, `tests/v1/ch12-grpc.test.ts` (codegen drift, wire guard), `labs/tools/proto-guard.ts` vs `proto/baseline.json`
- **Evidence:** `docs/chapters/evidence/chapter-12/` (`n-plus-one.txt`, `deadline-drill.txt`, `renumber-drill.txt`, `channel-bench.txt`, `webhook-drill.txt`)

## Context

Pulsely now has three different kinds of caller, and they want different things:

- **The rounding app (north–south, a client we ship).** Its worklist screen needs
  20 encounters, each with its patient and the lab order it reviews, with that
  order's result. Over the REST surface that is one list call plus a patient and an
  order call per encounter: ~40 round trips on hospital wifi. Bespoke
  `/worklist-screen` endpoints rot with every design change and over-fetch for every
  other client.
- **The orders service (east–west, we own both ends).** The worklist needs lab
  results that the orders service owns. A JSON call with no shared schema turns a
  field rename into a silent `undefined` three services downstream (book §1).
- **The clearinghouse (inbound partner, another company).** It decides when a claim
  is paid and must tell us. We can't make it poll us, and we can't put our queue in
  its datacenter.

## Decision

**Protocol is a property of a boundary, not of the system.**

| boundary | protocol | why | rejected |
|---|---|---|---|
| public / partner-readable resources (patients, encounters, slots, claims, orders, search) | **REST, L2, `/v1`** (ADR-010, ADR-011) | uniform interface, HTTP caching where safe, curl-debuggable, problem+json, idempotency keys, rate limits; every intermediary understands it | GraphQL here: loses HTTP caching and per-resource policy for no client gain |
| the rounding app's aggregation-heavy screens | **GraphQL, `POST /graphql`** | the client states the tree it needs (the worklist in one request); request-scoped DataLoaders keep the backend at **2 DB queries + 1 RPC** instead of **21 + 20** for 20 encounters | more bespoke REST endpoints (rot, over-fetch); gRPC (not browser-native) |
| v1 worklist ↔ orders service (internal) | **gRPC, `pulsely.orders.v1.OrderService`** | one IDL, both ends generated; tags are the wire identity (rename freely); absolute deadlines propagate (a 1,500 ms leaf is cut at the 300 ms request budget); one multiplexed HTTP/2 channel | REST/JSON: no shared type contract, the silent-rename bug; per-hop timeouts that don't compose |
| clearinghouse → Pulsely (claim status) | **signed webhook**, `POST /v1/webhooks/claims` (ADR-012b) | the partner initiates; HMAC over raw bytes + timestamp window + event-id dedup make it safe on a public URL | polling (latency, and we can't make them poll us); an internal queue (we don't own their side); plain API key (no integrity, no replay defense) |

### GraphQL operating rules

- **The SDL file is the contract** (design-first, like OpenAPI). The server builds
  its schema from `api/graphql/schema.graphql` and fails at boot if a resolver
  names a field the SDL lacks. Same evolution rules as REST: additive only;
  `@deprecated`, measure, then remove.
- **Production runs registered operations only** (persisted-query allowlist: sha256
  of the committed `api/graphql/operations/*.graphql`). Free-form queries and
  introspection are refused. Development allows both, and returns the backend
  query log in `extensions`.
- **Workload is measured before any resolver runs:** depth ≤ 6 (the schema has a
  Patient ↔ Encounter cycle), complexity ≤ 1000 (every field 1, a list multiplies
  its subtree by `first`; aliases count separately), `first` ≤ 50, parser capped at
  2,000 tokens. Rate limiting charges `ceil(complexity / 50)` tokens from the
  caller's read budget (ADR-011 b: cost is work).
- **DataLoaders are request-scoped.** Authorization lives in their batch functions
  (care team), so a module-level loader would answer one clinician with another's
  authorization. Reproduced in `n-plus-one.txt`: Dr. Okafor receives a patient not
  on their care team.
- **Errors:** HTTP-level failures (401/403/413/415/429) come from the shared
  problem+json chokepoint. GraphQL request errors (parse, validation, limits,
  persisted queries) are `{ errors }` with 400 and `extensions.code`. Execution
  errors give 200 with partial data and masked errors (a `ProblemError` keeps its
  detail as `extensions.code`; anything else is "internal error", stack in the log).
  Responses are `no-store` (PHI). The content type is
  `application/graphql-response+json` when the client accepts it.

### gRPC operating rules

- **Codegen from the IDL** (`npm run gen:proto` → `src/generated/`), post-processed
  for this repo (ESM `.js` imports, no `any`). CI regenerates it and fails on drift.
- **Wire compatibility is guarded in CI** (`labs/tools/proto-guard.ts` vs
  `proto/baseline.json`): no renumber, no retype, no reuse of a tag, removed fields
  `reserved` by number and name; renames allowed. This is needed because
  `@grpc/proto-loader` parses `reserved` but does **not** enforce it (measured).
- **One shared channel per process**, keepalive 30 s. Measured: a channel per call
  with its own connection costs **400 µs/call and 50 sockets** vs **126 µs and 2**.
  grpc-js's global subchannel pool hides this by default; other stacks don't.
- **Every call carries the request's absolute deadline** (set at the edge:
  arrival + `PULSELY_REQUEST_BUDGET_MS`, default 2 s). Calls outside a request get
  a bounded default. DEADLINE_EXCEEDED → 504 `upstream-timeout`; UNAVAILABLE → 502;
  NOT_FOUND → absent. The orders service stops work on cancellation.
- **`optional` where 0 ≠ absent:** `value_num` is absent until resulted (a lab
  value can legitimately be 0).
- Plaintext HTTP/2 on an internal address only. mTLS is Ch 32.

## Alternatives considered

- **"gRPC everywhere, it's faster."** Rejected (the book's rejected framing). It
  is not browser-native, binary payloads are opaque to every edge tool we have,
  and it needs an L7 balancer. It earns its keep behind the wall only.
- **"GraphQL instead of REST."** Rejected. One client (the rounding app) has the
  aggregation pain; partners, exports and cacheable reference reads don't, and
  GraphQL would cost HTTP caching, per-route rate policy and per-resource
  authorization for them.
- **Apollo Server / GraphQL Yoga.** Not used: Express and NestJS are Ch 13/14, and
  graphql-js over our `node:http` dispatch shows exactly what those servers do (one
  POST route, parse → validate → execute).
- **Apollo-style automatic persisted queries.** Rejected as the *security* control.
  APQ registers any query on first use (a bandwidth optimisation). An allowlist
  must be built from reviewed, committed operations.
- **Dynamic proto loading without codegen.** Rejected for the client and server
  code: the IDL's value is the compile-time contract. The runtime loader is still
  used, with types generated from the same options.
- **`protoc` + ts-proto / `buf`.** Production-grade, but they need native or extra
  binaries. `proto-loader-gen-types` plus our guard covers codegen and
  breaking-change checks with the npm toolchain. Revisit in Ch 38 (CI/CD).

## Consequences

- The worklist is one request and ~3 backend calls; a slow orders service degrades
  it to partial data at the deadline, never a hang.
- Three contracts to keep honest (OpenAPI, SDL, proto), each with its own guard in
  CI. Every GraphQL resolver is an authorization point, a new class of PHI-exposure bug.
- The orders service and v1 share the order domain module and its deterministic seed
  (a shared kernel). v1's REST `/v1/orders` is a read model seeded from the same
  data, not fed by the service. Real data flow between them (events) is Part V;
  real context boundaries are Ch 39.
- No grpc health/reflection services yet (`grpcurl` needs the `.proto`); no
  retry/hedging policy in a service config (Ch 33); L7 load balancing for gRPC is
  Ch 29.

## Status

Accepted and implemented in Ch 12. Revisit: Ch 13–14 (frameworks host these
endpoints), Ch 25–27 (data flow between services), Ch 29 (L7 balancing), Ch 32
(mTLS and per-field authorization), Ch 33 (gRPC retries, hedging, breakers).
