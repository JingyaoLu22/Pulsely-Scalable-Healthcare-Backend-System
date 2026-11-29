# Chapter 12: Beyond REST: GraphQL, gRPC, Webhooks & Integration Security

> **Book source:** `references/handbook/docs/part-3-apis-as-contracts/ch12-beyond-rest-graphql-grpc-webhooks.md` · **Tag:** `chapter-12`
> **Pulsely stage:** **v1 with three more boundaries.** `POST /graphql` serves the rounding app's worklist in one request (request-scoped DataLoaders, depth/complexity limits, a persisted-query allowlist, cost-priced rate limits). The worklist's lab results come from a separate **orders service over gRPC** (`npm run start:orders`), with the edge's deadline propagated. The clearinghouse posts claim status to a **signed, replay-safe webhook**. ADR-012a, ADR-012b.

## 1. Learning objectives

- See REST as one point in a design space with four axes (who initiates, who
  shapes the response, where the contract lives, the transport), and know which
  axis GraphQL, gRPC and webhooks each move.
- **Protocol is a property of a boundary:** north–south REST/GraphQL, east–west
  gRPC, inbound partner signed webhook.
- GraphQL's **structural N+1** and its only fix (batching with request-scoped
  DataLoaders); why a shared loader is a PHI leak; bounding client-authored workload.
- gRPC's **wire identity** (tags, not names), `reserved`, presence (`optional`),
  **deadline propagation**, channel reuse.
- Integration security: **integrity + authenticity** (HMAC over raw bytes,
  constant-time compare) are not **freshness** (timestamp window + event-id dedup);
  at-least-once delivery makes the **receiver** own idempotency; ack fast.

## 2. Core concepts (in my own words)

- **Each alternative relaxes one REST default.** GraphQL lets the client shape the
  response. gRPC puts a compiled contract on binary HTTP/2. A webhook lets the
  server initiate. Crossing an org boundary means the network stops vouching for
  the caller, so identity must travel inside the message.
- **The N+1 is the default, not a bug.** Independent field resolution over a list
  of M parents is M+1 backend hits. Caching doesn't fix the first load; batching
  every key requested in one tick does.
- **A loader is a request-scoped cache *and* an authorization point.** Shared
  across requests, it hands one clinician's authorized result to another.
- **On the protobuf wire, a field is its number.** Names never travel: rename
  freely, never renumber, `reserved` what you remove. A renumber doesn't fail; it
  decodes the wrong value with full confidence.
- **A deadline is a shared countdown, not a stopwatch per hop.** Set once at the
  edge, decremented by the network, so a slow leaf can only ever cost the request's budget.
- **A signature answers "who wrote these bytes", not "when".** Freshness needs the
  timestamp window, replay-proofing needs the dedup store, and exactly-once is
  something the receiver *builds* from at-least-once delivery.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 11):** v1's REST contract under `/v1` (patients, encounters, slots,
  claims, orders, search), keyset pagination, token buckets, problem+json, an
  in-process orders catalog without results, claims that stop at `submitted`.
- **This chapter adds:**
  - **gRPC orders service** (`src/orders/`, `npm run start:orders`): the IDL
    `proto/pulsely/orders/v1/orders.proto` (`GetOrder`, as in the book, plus
    `BatchGetOrders` for DataLoader); codegen (`npm run gen:proto` → `src/generated/`)
    with a drift test; a wire-compatibility guard (`labs/tools/proto-guard.ts`,
    `proto/baseline.json`); deterministic order ids and synthetic lab **results**
    with reference ranges.
  - **gRPC client in v1** (`src/v1/orders-client.ts`): one channel, keepalive, the
    request's absolute deadline (new: `deadline` in the request context, set at the
    edge), status → problem mapping (504/502/absent).
  - **GraphQL** (`src/v1/graphql/`): SDL-first schema (`api/graphql/schema.graphql`),
    `instanceof`-narrowed resolvers, request-scoped / naive / singleton loaders,
    instrumented repositories (query log), depth/complexity measurement, the
    persisted-query allowlist (`api/graphql/operations/`), error masking,
    complexity-priced rate limiting; a seeded worklist (encounters → lab orders).
  - **Webhook** (`src/v1/webhooks.ts`, `POST /v1/webhooks/claims`): verification,
    dedup inbox, async worker; claim status lifecycle (`accepted`/`paid`/`denied`,
    monotonic) and an idempotent remittance ledger; route-level `anonTier` for partner
    ingress; the operation in `api/openapi.yaml` (1.2.0).
  - **New tech:** `graphql` 17.1.0, `dataloader` 2.2.3, `@grpc/grpc-js` 1.14.7,
    `@grpc/proto-loader` 0.8.1 (runtime); `protobufjs` 7.6.6 pinned as a dev
    dependency for the guard.
- **Deferred (by the book):** HMAC and constant-time theory (Ch 31); the dedup store's
  theory and durability (Ch 25); the webhook *sender* side, outbox and durable
  inbox (Ch 26); the general N+1 and tail latency (Ch 30); per-field authorization and
  partner identity, mTLS (Ch 32); gRPC retries/hedging (Ch 33); Express/Nest hosting
  of these endpoints (Ch 13/14).

## 4. Implementation details

### Files created or modified

| File | What |
|---|---|
| `proto/pulsely/orders/v1/orders.proto`, `proto/baseline.json` | the internal contract; its published wire shape |
| `src/generated/**` | generated types (DO NOT EDIT; `npm run gen:proto`) |
| `src/orders/{proto,service,server,main}.ts` | loader options (shared with codegen), handlers (parse inputs, cancel on deadline), server, entry point |
| `src/v1/orders-client.ts` | shared channel, deadline from context, error mapping |
| `src/v1/graphql/{schema,limits,backend,persisted,handler}.ts` | the GraphQL engine pieces |
| `api/graphql/schema.graphql`, `api/graphql/operations/*.graphql` | the GraphQL contract and the allowlist |
| `src/v1/webhooks.ts` | sign/verify, the event schema, `ClaimWebhookInbox` |
| `src/v1/domain/{orders,encounters,claims}.ts` | deterministic UUIDv7 ids + results; `labOrderId`; claim status lifecycle |
| `src/v1/{clinical-store,resources,app,router,context,env,main}.ts` | worklist seed, remittance ledger; webhook route; GraphQL + deadline wiring; `anonTier`; env |
| `src/lib/problem.ts` | `upstream-unavailable` (502), `upstream-timeout` (504) |
| `api/openapi.yaml` | 1.2.0: `/webhooks/claims`, claim statuses and `paidAmountCents` (additive) |
| `labs/tools/{gen-proto,proto-guard}.ts` | codegen + post-process; the wire guard |
| `labs/ch12/*` | N+1, deadline (two processes), renumber, channel, webhook drills; lab protos |
| `tests/v1/ch12-{graphql,grpc,webhook}.test.ts`, `tests/v1/contract.test.ts` | 34 new tests; conformance covers the webhook |

### Architecture

```
 rounding app ─POST /graphql─▶ v1 ─ auth ─ 1 token ─ persisted? ─ parse/validate ─ depth/complexity ─ charge ─ execute
                                │      request deadline = arrival + 2 s (one countdown for the whole tree)
                                │      Query.worklist ─▶ [db] encounters (1 query)
                                │      Encounter.patient ─▶ patient loader ─▶ [db] patients IN (…)   (1 query)
                                │      Encounter.labOrder ─▶ order loader ─▶ gRPC BatchGetOrders ─────────┐
                                │                                              (deadline = what is left) │
 partner/clients ─REST /v1─────▶│                                                                        ▼
                                │                                     orders service (own process, :50051)
 clearinghouse ─POST /v1/webhooks/claims─▶ rate limit ─ header ─ |now−t|≤300 s ─ HMAC(raw) ─ parse ─ dedup ─ 202
                                                                                          └─▶ worker: status (monotonic) + ledger (by event id)
```

### Code walkthrough (non-obvious decisions)

- **`BatchGetOrders` beside the book's `GetOrder`.** A DataLoader batch function
  across a network needs one call for many ids, or the N+1 just moves into RPCs.
  The naive mode still calls `GetOrder` per row, which is how the drill counts it.
- **Codegen post-processing.** `proto-loader-gen-types` emits extensionless
  imports (invalid under `nodenext`) and one `any`; a deterministic post-process
  fixes both, so Ch 9's zero-`any` ratchet holds for generated code. A test
  regenerates and diffs byte for byte.
- **The guard exists because the loader doesn't enforce `reserved`** (measured: a
  field reusing reserved tag 12 loads silently). `protoc`/`buf` would refuse it; this
  toolchain has neither.
- **Resolvers narrow, they don't cast.** The engine passes parents and context as
  `unknown`, so resolvers return small node classes and check `instanceof`.
- **Authorization in the batch function** is what makes the singleton bug a breach
  rather than a stale cache. It is also why the correct design must be per request.
- **Complexity reads SDL defaults correctly.** In graphql 17 an SDL default is an
  unparsed *literal*; missing it would have priced `worklist` as 1 row instead of 20.
- **Webhook checks are cheapest-first:** the timestamp window is checked before the
  HMAC (a stale flood costs no hashing), and nothing is parsed or touched until the
  signature holds. A verified event for an unknown claim is 422 (the sender stops),
  a duplicate is 200 (the sender stops), and a new event is 202 before any posting.
- **Monotonic claim status plus a ledger keyed by event id:** two independent
  idempotency guarantees, so a late `accepted` after `paid`, or the same event
  twice, changes nothing.
- **`anonTier: 'partner'`** gives partner machines (no session) a bucket that fits
  real delivery rates, still per IP. The route fails closed when the limiter is down,
  because the sender retries.

## 5. How to reproduce

```bash
npm install && npm run typecheck && npm test       # 240 tests
npm run gen:proto                                  # regenerate src/generated (test fails on drift)
npx tsx labs/tools/proto-guard.ts check            # wire compatibility vs proto/baseline.json
npm run start:orders &                             # gRPC on 127.0.0.1:50051
PULSELY_ORDERS_ADDR=127.0.0.1:50051 PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET=$(openssl rand -hex 32) npm run start:v1
npx tsx labs/ch12/n-plus-one.ts                    # Ex 1: counts, query logs, the leak
npx tsx labs/ch12/deadline-drill.ts                # Ex 3: two processes, 300 ms budget vs a 1,500 ms leaf
npx tsx labs/ch12/renumber-drill.ts                # Ex 3: silent corruption, rename vs renumber, the guard
npx tsx labs/ch12/channel-bench.ts                 # §5: shared channel vs channel per call
npx tsx labs/ch12/webhook-drill.ts                 # Ex 4: lossy sender + attacker, exactly-once
```

## 6. Verification & results (raw output in `evidence/chapter-12/`)

**Tests: 240/240, 3× stable** (206 at Ch 11; +34). Typecheck and build are clean;
the audit risk surface is 0 (generated code included); Spectral is clean; the
contract guard and the proto guard are OK. REST contract: **13 paths, 18
operations, 116 documented statuses**, all observed (now including the webhook).

### Ex 1: the N+1, counted (`n-plus-one.txt`; RoundingWorklist, 20 encounters, +2 ms per orders call)

| loaders | DB queries | RPCs | orders-service calls / request | median latency | data |
|---|---:|---:|---:|---:|---|
| none (field by field) | **21** | **20** | 20 | 6.6 ms | — |
| request-scoped DataLoader | **2** | **1** | 1 | 4.6 ms | identical |

The query log (3 rows) shows the same `SELECT … WHERE id = 'p-1001'` three times,
then one `id = ANY($1) -- 1 ids` and one `BatchGetOrders 3 ids`. With RPCs running
concurrently over one channel, latency differs little in one request; the cost is
**20× the backend work per screen**, which is what hurts under load.

**The leak:** request-scoped loaders, Dr. Reyes sees José Muñoz and then Dr. Okafor
sees `null`. Singleton loader, Dr. Okafor sees **José Muñoz** (not on their care team).

### Ex 2: bounding the query (`ch12-graphql.test.ts`)

- **Production:** a free-form query → 400 `PERSISTED_QUERY_REQUIRED`; a registered
  hash → 200; an unknown hash → 400 `PERSISTED_QUERY_NOT_FOUND`.
- **Hostile nesting** over the Patient ↔ Encounter cycle → 400 `depth 8 exceeds 6`,
  before any resolver runs.
- **6 aliased `worklist(first: 50)`** → 400 `QUERY_TOO_COMPLEX`.
- **Introspection** is a validation error in production.
- **Cost:** RoundingWorklist measures depth 4, complexity 361, 8 tokens. A 10-token
  budget pays for one worklist; the second is a 429.

### Ex 3: the gRPC hop (`deadline-drill.txt`, `renumber-drill.txt`, `channel-bench.txt`, `ch12-grpc.test.ts`)

**Deadline, two real processes** (budget 300 ms, orders service slowed to 1,500 ms):

- **Through v1:** HTTP 200 in **325 ms** — 20 encounters, all 20 patients, 20 lab
  orders null with `UPSTREAM_TIMEOUT`.
- **Orders service:** logs `BatchGetOrders cancelled by the caller`.
- **Raw `GetOrder`:** with **no deadline** it returned after **1,530 ms**; with a
  300 ms deadline, `DEADLINE_EXCEEDED` after **313 ms**.

**Renumber (HbA1c, truth 8.8% vs reference ≤ 5.6%, flag H):**

| server contract → client contract | client reads | flag |
|---|---|---|
| published → published | 8.8 %, ref ≤ 5.6 | **H** |
| **renumbered → published** | **5.6 %, ref ≤ 8.8** | **N** (no error anywhere) |

At the wire, a rename (tag 3 kept) encodes `19 9a99…2140` and the published reader
gets 8.8; the renumber encodes `19 6666…1640` and the reader gets 5.6. `0x19` is
tag 3 / fixed64: the name never travels. The guard passes the published proto and
the rename, and fails the renumber (2 findings) and the reserved-tag reuse, which
`@grpc/proto-loader` loaded without complaint.

**Channel reuse** (500 calls, 50 in flight, loopback, no TLS):

| | µs/call | peak TCP sockets |
|---|---:|---:|
| shared channel | 126 | 2 |
| new channel per call (grpc-js) | 277 | 2 (its global subchannel pool shares the connection anyway) |
| new channel per call, own connection | **400** | **50** |

### Ex 4: the webhook (`ch12-webhook.test.ts`, `webhook-drill.txt`)

- **The book's two tests:** a captured valid payload delivered once and replayed 10×
  concurrently → 202, then 10 × 200 `duplicate` → claim `paid`, **1** remittance.
  One byte changed (11870 → 91870) → **401**, claim untouched.
- **Rejections and acceptances:**
  - missing, malformed or forged signatures → 401;
  - t − 301 s and t + 301 s → 400; t − 290 s → 202;
  - the previous secret → 202 (`rotationPreviousKeyUsed`);
  - a signature over re-serialised JSON → `bad-signature`;
  - unknown claim / `paid` without an amount → 422; unknown extra fields → 202;
    non-JSON → 415; no secret configured → 503.
- **Ordering and timing:** the 202 arrives before the 150 ms posting (the claim is
  still `submitted`). A late `accepted` and a `denied` after `paid` are ignored.
- **The log** holds event ids and verdicts, never a secret or a `v1=` signature.
- **Drill** (20 claims, 30% acks lost):
  - **sender:** 68 deliveries of 45 events, 23 retries;
  - **attacker:** 68 replays (all 200 no-ops), a 6-minute-old capture (400),
    10 tampers (401), a forgery (401);
  - **books:** 20/20 claims correct, 13 remittances for 13 paid claims, ledger
    151,626 = expected. **PASS.**

## 7. Exercise solutions

1. **See the N+1, then kill it.** Counted with instrumented repositories: 21 DB +
   20 RPC → 2 DB + 1 RPC with request-scoped DataLoaders. The singleton loader
   reproduces the cross-clinician leak.
2. **Bound the query.** Depth 6, complexity 1000, `first` ≤ 50, a 2,000-token
   parser cap, a persisted-query allowlist and no introspection in production;
   complexity-priced rate limiting.
3. **Increment A, gRPC.** `order.proto` with `GetOrder` (+ `BatchGetOrders`),
   generated stubs, and the worklist → orders call over gRPC with the edge deadline,
   as two processes. Broken: the renumber shows a high HbA1c as normal with no error.
   Fixed: restore the tags; `reserved` removed numbers and names, enforced by a CI
   guard because the runtime loader doesn't.
4. **Increment B, signed webhook.** Raw-body HMAC-SHA256, `timingSafeEqual`, a 300 s
   window, event-id dedup, a fast 202, an idempotent worker (monotonic status +
   ledger keyed by event id). Replay → exactly once; one-byte tamper → 401.
5. **ADRs.** [ADR-012a](../adr/ADR-012a-interface-protocol-per-boundary.md) (protocol
   per boundary, with each rejection) and [ADR-012b](../adr/ADR-012b-inbound-webhook-signature-scheme.md)
   (the signature scheme, with the API-key and parsed-body rejections).

**Interview lens, answered from this build.**
- *N+1 and DataLoader:* 21+20 → 2+1, and the singleton leak.
- *gRPC vs REST:* gRPC behind the wall (deadlines, IDL, the renumber hazard),
  REST/GraphQL at the edge (browser-native, cacheable).
- *Secure webhook receiver:* the 7-step order in ADR-012b, measured under replay,
  tamper and forgery.
- *Retry-safe claim webhook:* at-least-once plus receiver-side dedup, with 23 lost
  acks in the drill and still exactly one posting per paid claim.

## 8. Common pitfalls (observed)

- **`@grpc/proto-loader` does not enforce `reserved`.** The book's safety net is a
  compile-time check; without `protoc`/`buf` it silently isn't there. Hence the guard.
- **grpc-js masks the channel-per-call anti-pattern** with a global subchannel pool:
  the first benchmark showed 2 sockets either way. Only a local pool exposed the 50
  connections and the 3× per-call cost. Other stacks give no such safety net.
- **The dual-package hazard.** A smoke test built the GraphQL schema with
  `require('graphql')` and measured it with the ESM copy: `isObjectType` was false
  across copies and every query "cost" 1. The app is pure ESM (one copy).
- **graphql 17 stores SDL defaults as literals**, not values: missing that would
  have under-priced every defaulted list 20×.
- **protobufjs `fromObject` silently ignores unknown keys:** snake_case keys
  encoded nothing in the first wire drill.
- **A deadline is absolute:** a lab that built its `Date` before a slow call
  "timed out" after 8 ms. Compute it when the call is made.
- **My own test assertions** got three counts wrong (remittances, signature
  failures, a freshness "sanity" line that assumed HMAC is checked before the
  timestamp). The receiver was right each time; the tests now pin exact numbers.
- **npm's allow-scripts blocked protobufjs's postinstall** (a version notice only);
  nothing needed it.

## 9. Engineering trade-offs

- **GraphQL for one client's screens, not the whole API.** It gives aggregation and
  exact shapes; it costs HTTP caching, per-resource policy and a per-resolver
  authorization surface. The REST surface stays the default.
- **Allowlist vs flexibility:** production clients can't run new queries without a
  deploy of the operation file, which is the point, and also friction.
- **Batch RPC in the IDL:** a wider contract than the book's, so DataLoader can work
  across the network.
- **Plaintext internal gRPC:** simple now, and acceptable only on a trusted internal
  network (mTLS in Ch 32).
- **HMAC (symmetric):** simple and fast, weak non-repudiation. mTLS or asymmetric
  signatures when a partner dispute needs proof of origin.
- **An in-memory inbox:** a fast ack, but an acked event dies with the process. That
  is the explicit debt to Ch 26.

## 10. Known limitations

- **Not durable:** webhook inbox and dedup, idempotency keys, ledgers and stores are
  in memory, per process (Ch 25/26, Part IV).
- **Shared order data:** the orders service and v1's REST orders read model share a
  deterministic seed, not a data flow (Part V); the order domain module is a shared
  kernel (Ch 39).
- **gRPC operations:** no health/reflection services (`grpcurl` needs the `.proto`);
  no retry/hedging config (Ch 33); no L7 balancing across order instances (Ch 29);
  plaintext (Ch 32).
- **GraphQL scope:** queries only (no mutations or subscriptions); per-field
  authorization is the care-team check in loaders (Ch 32); no schema-registry
  breaking-change check for the SDL yet (the REST and proto contracts have one).
- **Webhook secrets:** one partner, env-configured; secret rotation is manual
  (previous/current); no mTLS layer.
- **Single-machine measurements:** the channel benchmark is loopback without TLS, so
  real per-connection costs are higher.

## 11. ADRs

- **[ADR-012a](../adr/ADR-012a-interface-protocol-per-boundary.md)**: interface protocol per boundary (new).
- **[ADR-012b](../adr/ADR-012b-inbound-webhook-signature-scheme.md)**: inbound webhook signature scheme (new).

## 12. Differences from the book

- **`value_num` is `optional double`**, not `int64`: lab values have decimals, and the
  book itself flags proto3's 0-vs-unset hazard for a value that can read 0.
- **`BatchGetOrders` added to the IDL** so DataLoader batches across the network.
- **No Apollo/Yoga or Express:** graphql-js on our `node:http` dispatch (Express is
  Ch 13). The raw-body capture is the router's raw `Buffer`, not `express.raw`.
- **Stale timestamps are 400, bad signatures 401** (as in the book's code). Failures
  are problem+json; a duplicate is 200, a new event 202.
- **The HMAC input is `"<t>." ‖ raw bytes`**, without decoding the body to a string first.
- **Added beyond the exercises:**
  - the proto wire guard and the codegen-drift test, because the toolchain doesn't
    enforce `reserved`;
  - complexity-priced rate limiting (tying Ch 11 to GraphQL);
  - monotonic claim status, because webhooks arrive out of order.
- **Borrowed on credit (named by the book):** idempotency/dedup theory (Ch 25), HMAC
  and constant-time comparison (Ch 31), the general N+1 (Ch 30), the sender side (Ch 26).
