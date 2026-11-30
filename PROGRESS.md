# Pulsely: progress tracker

> Update this file at the end of every chapter (and before any session ends).
> It is the authoritative "where are we" record. Git tags are the snapshots.

## Current state

- **Current chapter:** Ch 20 (next)
- **Last verified checkpoint:** `chapter-19`
- **Pulsely stage:** **encounters and patient reads on Postgres, indexed from EXPLAIN, pooled** (Ch 19: the encounter and patient-directory ports have Postgres adapters (`PULSELY_CLINICAL_STORE=postgres`): keyset paging in SQL, a compare-and-swap PUT/sign (412 on a lost race across instances), care-team-scoped note search `?q=` (contract 1.4.0), new encounter ids UUIDv4 (ADR-018); the API's top 5 under a production-shaped load → migration 0010 (no-transaction, CONCURRENTLY: an ESR composite replacing `(patient_id)`, a partial index on open encounters) + a top-N-per-patient query shape + `random_page_cost=1.1` (ADR-019a: timeline 6,383 → 111 pages/call, 1,138 → 1,528 req/s); per-table autovacuum (0011); PgBouncer in transaction mode sized 17 (ADR-019b); migration runner: per-migration transactions, no-transaction files, `lock_timeout`; `src/db/vitals.ts`) on top of **index needs predicted before they are built** (Ch 18: `db/schema/pulsely/INDEX_PREDICTIONS.md` written first, then checked page by page with `EXPLAIN (ANALYZE, BUFFERS)` on a synthetic 1M-encounter load; selectivity on 5M observations, page splits by key order, SQLite's file read as raw pages; ADR-018 on identifier keys; no runtime change, the confirmed indexes become migrations in Ch 19) on top of **booking correct under concurrency, across instances** (Ch 17: the scheduling aggregate (slots + appointments) on Postgres behind an async port, `PULSELY_SCHEDULING_STORE=postgres`; booking = atomic conditional UPDATE + appointment insert in one READ COMMITTED transaction over a partial-unique-index floor; `withTransaction`/`withRetry` (40001/40P01, bounded, jitter), lock ordering, server-side timeouts; ADR-017) on top of the model end to end (Ch 16: conceptual ER + access-pattern inventory written first (`docs/architecture/data-model.md`, `db/schema/pulsely/ACCESS_PATTERNS.md`); migrations 0003-0007 evolve the schema by EXPAND: providers + patient lifecycle/public ids, encounters + diagnoses + observations (trigger-owned counter), claims with snapshot line items + a valid-time fee schedule, slots with explicit state + version, partitioned append-only alerts and audits, a worklist materialized view; two contracts gated on readers; ADR-016 incl. the schedule for leaving memory) on top of the first SQL schema (Ch 15: `db/schema/pulsely/0001…0002` applied by a transactional migration runner (`npm run db:migrate`, `db:seed`) to the lab Postgres: patients (surrogate PK + UNIQUE mrn), claims (FK RESTRICT, CHECKs), appointment_slots (UNIQUE provider+start), cpt/icd10 code systems (natural keys), claim_diagnoses junction; `src/db/` parameterized set-based queries with zod-validated rows and honest type parsers; the API still runs on in-memory stores, Ch 16 models the move) on top of v1 restructured into NestJS modules (Ch 14: use cases moved out of the HTTP handlers into framework-free services (`src/modules/*`) built by the Nest container (`npm run start:nest`, the service behind the edge since Ch 14) and by a hand-wired root for the node:http and Express transports; Claims hexagonal (4 ports with symbol tokens, domain errors, signed-before-billed); encounter signing (`POST /v1/encounters/{id}/signature`, If-Match; signed notes locked; contract 1.3.0); global guards rate-limit → @Roles → negotiation, zod pipes that read bodies after auth, one problem filter; fail-fast ConfigModule (production refuses to boot without secrets); explicit @Inject everywhere (no emitted metadata on this toolchain); architecture fitness tests; ADR-014) on top of v1 on Express (Ch 13: the same v1 handlers, contract, problem registry, limiter and ADR-008 lifecycle behind an ordered Express 5 pipeline, `npm run start:express`: request-id → helmet → cors → rate-limit → access log → raw capped body → routes (authenticate → negotiate → validate → handle) → 404 → one 4-arg mapper; the order is data and regression-tested (8 invariants, 8 misorderings caught); auth before validation in both transports; one shared process bootstrap with optional TLS; the Ch 6 edge now serves the Express service as `pulsely-api.internal`; ADR-013) on top of v1 with three more boundaries (Ch 12: `POST /graphql` for the rounding worklist (request-scoped DataLoaders, depth/complexity limits, persisted-query allowlist, complexity-priced rate limits); a separate **orders service over gRPC** (`npm run start:orders`, `proto/pulsely/orders/v1/orders.proto`, codegen + drift test + wire-compat guard) with the edge deadline propagated; a signed, replay-safe **claim-status webhook** (`POST /v1/webhooks/claims`) with monotonic claim status and an idempotent remittance ledger; ADR-012a/b) on top of v1, versioned and evolving (Ch 11: contract under `/v1`, the Ch 10 paths a deprecated alias with `Deprecation`/`Sunset`/`Link`; keyset pagination on every collection over allow-listed total orders with HMAC-signed, scoped cursors; declared strict query schemas parsed before every handler; per-principal token buckets (anon/user/partner tiers, read/write budgets, cost 1/2/5, `RateLimit-*` everywhere, 429 + Retry-After, fail-open reads / fail-closed claims); `GET /v1/orders` (+ an integration-partner principal) and `GET /v1/search/patients`; `note` → `noteContent` in its expand phase with a usage metric and a CI contract guard; ADR-011) on top of a published contract (Ch 10: `api/openapi.yaml`, OpenAPI 3.1, Spectral-clean, conformance-tested against the running server; patients / encounters (ETag, 304, If-Match 412/428) / appointment slots + booking (409) / claims (`Idempotency-Key`, replay-safe); keyset pagination; ONE problem+json chokepoint (RFC 9457 registry, `X-Request-Id` = `instance`); 405 + Allow, HEAD, 406; /metrics by route template × status family; ADR-010) on top of a typed perimeter (Ch 9: zod parse gate on every edge: bodies, query params, env at boot (exit 78), FHIR payloads; `POST /encounters` + `POST /claims` with request/response DTOs and branded domain types; vitals gated; 0 unaudited `as`/`any`/`!` in src, enforced by a ratchet test) and hardened (`src/v1/`, node:http: streaming audited `/exports/encounters` from a pg cursor with row/time/concurrency caps; AsyncLocalStorage request context; bounded LRU chart cache; piscina CPU pool with zero-copy FHIR bundle hand-off; graceful-shutdown state machine per ADR-008; /panel, /patient/:id, /metrics; delegates all v0 routes to v0's createApp). v0 complete: raw `node:net` server, hand-parsed HTTP/1.1, in-memory store, three-meter stats, readiness-flip drain, TCP backpressure, TLS on the internal hop; behind an Envoy edge (TLS 1.3, h2/h3, L7 round-robin, active readiness checks, re-encryption)
- **Lab services required right now:** Docker (Linux lab containers for OS-level experiments: `labs/ch03/Dockerfile`, `labs/ch04/Dockerfile` with JDK 25 + Node 26); **lab Postgres** (`infrastructure/lab/compose.yaml`, `127.0.0.1:5433`, `shm_size: 512mb` since Ch 18 (parallel index builds), `pg_stat_statements` preloaded + `random_page_cost=1.1` since Ch 19; **PgBouncer** `127.0.0.1:6432` (transaction mode, Ch 19; migrations and tests connect directly), seeded by `db/lab/ch08_*.sql` and `db/lab/ch11_timeline.sql` (1M-row timeline for the pagination benchmark); the host's 5432 is the user's Postgres.app, leave it alone)

## Chapter status

| Ch | Title | Status | Tag | Verification | Notes |
|----|-------|--------|-----|--------------|-------|
| 00 | How to Use This Book & Mindset Shift | ✅ done | `chapter-00` | answers checked against the chapter's invariants (no code by design) | race drill is proven empirically in Ch 17 |
| 01 | What a Backend Is & the Request's Journey | ✅ done | `chapter-01` | availability arithmetic checked (0.99^5 = 0.9510) | spine + charter in `docs/architecture/request-spine.md` |
| 02 | The Server as a Process | ✅ done | `chapter-02` | 33/33 vitest (5× stable); curl/nc/lsof experiments; before/after attack table | ADR-002 |
| 03 | OS & Runtime Fundamentals | ✅ done | `chapter-03` | 40/40 vitest; 5 exercises measured in Linux container (budget ≈10 KB+1 fd/conn; EMFILE; strace; off-heap; 50→0 dropped) | fixed Ch 2 idle-timer bug; added linger close, fd watchdog |
| 04 | I/O & Concurrency Models | ✅ done | `chapter-04` | 40/40 vitest; 4 exercises measured vs a Java blocking server (stall: v0 unaffected, pool-32 → 0 rps at 32 devices; 20/20 frozen by one blocker; 7 vs 5,026 threads; 33 vs 201 rps CPU-bound; pool waves of 4) | labs only, v0 unchanged |
| 05 | Networking I: IP, TCP/UDP, DNS | ✅ done | `chapter-05` | 45/45 vitest; pcaps annotated (handshake, FIN, TIME_WAIT side); mock DNS hierarchy (86/21/1 ms cold/delegated/cached); /22 math verified; backpressure 370 MB vs 66 MB, v0 247 MB → 69 MB | v0 now honours write()===false |
| 06 | Networking II: TLS, HTTP, Proxies | ✅ done | `chapter-06` | 57/57 vitest; edge verified (redirect, h2/h3, RR, XFF, 0 plaintext on internal hop); rolling deploy 1.14 M req / 0 errors; TLS 1.3 1 RTT vs 1.2 2 RTT; HOL 2% loss h1.1 1.3 s / h2 9.0 s / h3 0.66 s; cache leak reproduced and closed | ADR-006 (amends ADR-002) |
| 07 | Node Event Loop & libuv | ✅ done | `chapter-07` | 70/70 vitest (incl. black-box blast-radius); ordering 200× (top-level flip 12.5%); /healthz p50 3.6 ms → 1.5 s under /panel load; fixes: chunk 4.9 rps, worker 18.3, process 18.0; pool 4→8: p50 182→131 ms | v1 on node:http; lag metric corrected for resolution |
| 08 | Streams, Memory, Workers, Shutdown | ✅ done | `chapter-08` | 82/82 vitest (3×); 5M-row export flat at 85–87 MB RSS for 157 s in a 512 MB container, naive OOM exit 133 (V8) / 137 (kernel); SIGTERM under 16 concurrent exports: 0 dropped, `drained N request(s) in M ms`, every export audited; Map leak +14.5 MB/3k req → LRU flat; Buffer leak in external only; transfer: loop p99 208 → 4.3 ms, chart p99 309 → 21 ms, clone trap 622 ms | ADR-008; Postgres borrowed on credit; 2 shutdown bugs found + regression-tested |
| 09 | TypeScript & JVM Contrast | ✅ done | `chapter-09` | 113/113 vitest (3×) + typecheck proofs (`@ts-expect-error` fails if the brand is removed); audit risk surface 38 → 0; ReDoS 29-byte payload: unrelated p99 1,476 ms (naive) / 1,628 ms (length-bounded) → 5.6 ms (bound + linear regex); 10k in flight: pool-200 p50 2.6 s, platform threads 10,029 / 1.17 GB, virtual 40 threads, Node 7 | ADR-009; zod 4.6.7; book erratum `"150.00"*2` is 300 |
| 10 | APIs as Contracts: REST | ✅ done | `chapter-10` | 167/167 vitest (3×); contract test: routes == spec (14 ops), 76/76 (op, status) pairs observed + schema-valid; Spectral clean, all 5 custom rules proven to fire; rename drill fails the build; lost-response drill 60 → 10 claims/submissions; 50 concurrent same-key → 1 claim | ADR-010; Spectral/ajv/yaml dev-only; garbage-cookie 500 → 401 found + fixed |
| 11 | Versioning, Pagination, Validation, Rate Limiting | ✅ done | `chapter-11` | 206/206 vitest (3×); contract 17 ops / 106 statuses all observed; Postgres 300k timeline: OFFSET 0.023 → 29.6 ms, buffers 4 → 17,391 by page 15,000, KEYSET flat 0.007–0.015 ms / 4–7 buffers; offset dup on insert + skip on delete, created_at-only keyset skips ties; fixed window 2.00× at the seam; 2 instances leak 1.99×; contract guard fails on early removal of `note` (80 reads) | ADR-011; `/v1` + deprecated alias; partner tier; Ch 9/10 suites pass unchanged on the alias |
| 12 | GraphQL, gRPC, Webhooks | ✅ done | `chapter-12` | 240/240 vitest (3×); N+1 21 DB + 20 RPC → 2 + 1 (same data), singleton-loader leak reproduced; depth/alias/persisted/introspection refusals; two-process deadline: 300 ms budget vs 1,500 ms leaf → 325 ms partial data, server cancelled (no deadline: 1,530 ms); renumber shows HbA1c 8.8 % H as 5.6 % N, no error; shared channel 126 µs/2 sockets vs own-connection-per-call 400 µs/50; webhook drill 45 events / 68 deliveries / 68 replays / tamper+forge 401 → 20/20 claims, 13/13 postings exactly once | ADR-012a/b; graphql, dataloader, @grpc/grpc-js, @grpc/proto-loader; proto-loader doesn't enforce `reserved` → guard |
| 13 | Express From First Principles | ✅ done | `chapter-13` | 303/303 vitest (3×); OpenAPI conformance on both transports; async gotcha: tinyexpress + Express 4 naked HUNG, wrapper + Express 5 → 502, no listener → process exit 1; 8/8 misorderings caught (schema leak, HTML stack trace, unlimited 401s, uncorrelatable 413, no CSP, unlogged requests, 404 everything, preflight 405); edge: rolling restart 413,131 req / 0 non-200 / 0 dropped, both exit 0; cursor app1 → app2 OK; buckets 16 (2 instances) vs 10 (1); Express costs ~17% rps (14.5k vs 17.5k), ≈12 µs/req | ADR-013; Express 5, helmet, cors, supertest; 4 bugs found (problem writer stripped security/CORS/Connection headers; body-parser mapper swallowed our 4xx; XFO vs CSP; double HSTS) |
| 14 | NestJS & DI | ✅ done | `chapter-14` | 333/333 vitest (3×); OpenAPI conformance on node:http, Express AND Nest; signed-before-billed rule with all 4 ports faked: 1.2–1.4 ms; overposting → 422 before the handler (0 submissions); anonymous unfinished body → Nest 401 at once vs Express waits; production boot without secrets → exit 78 vs dev 503 on the webhook; cycle drill (symbol-token cycle crashes Nest 12.5's own message; forwardRef half-built object; port fix boots); scope: request-scope bubbling 24,167 → 517 rps (47×), stateful singleton 99/200 wrong-clinician answers; per request Nest ≈ Express (14.8k vs 14.7k rps), boot 286 vs 171 ms; edge rolling restart 325,923 req / 0 non-200 / 0 dropped | ADR-014; NestJS 12.5.0, reflect-metadata, rxjs; module-graph checked from the container; 5 architecture fitness tests, mutation-checked |
| 15 | Relational Foundations | ✅ done | `chapter-15` | 341/341 vitest (3×), 8 against the lab Postgres 16.16 with a JS oracle; 9/9 invalid writes refused by named constraints; anti-join two ways identical; fan-out inflates billed charges ×1.54 ($12,695 vs $8,219); 3VL 8/8 predictions (NOT IN with a NULL → empty); normalization: LIKE/split miss real entries, typo 'I1O' only caught by the FK, lossless decomposition (0 diffs); split-chart race: check-then-insert 72–100% split vs UNIQUE 0/200; pg defaults: COUNT "2"+1="21", DATE DOB shifted to the previous day | Postgres + pg officially introduced (borrowed in Ch 8); `npm run db:migrate`/`db:seed` |
| 16 | Data Modeling | ✅ done | `chapter-16` | 346/346 vitest (3×), 13 against the lab Postgres; expand on a SEEDED schema: 139 claims → 139 line items, 0 mismatches; god table 50 cols / 79.1% NULL / 3 anomalies accepted → expand/contract with 4 tested rollbacks, reads agree; snapshot survives service retire+delete (12,900¢) vs naive CASCADE (0 lines); valid-time fee schedule + EXCLUDE no-overlap; my own CHECK leaked via 3VL (break-glass without justification) → fixed in migration 0007; trigger counter 0 drift, hot row ½ throughput (9.8k → ~5k ins/s); worklist MV stale until refresh (16-17 ms) | ADR-016; `migrate({ upTo })` pins each chapter's labs; v0 routes → Ch 40 (strangler fig) |
| 17 | Transactions, ACID, Isolation | ✅ done | `chapter-17` | 352/352 vitest (3×); naive read-check-write in a RC transaction: 20/20 concurrent bookings of one slot confirmed (200/200 slots double-booked under load); atomic 471/s, FOR UPDATE 436/s, optimistic 387/s with 1,481 retries (high contention), atomic 5,884/s (low); unique-index floor: naive → 1 booking, 19 refused; deadlock 40P01 in 1.1 s vs ordered 218 ms; write skew: RC/RR → 0 on call, Serializable+retry / FOR UPDATE / CHECKed counter → 1; API: 2 in-memory instances both 201 for one slot vs Postgres one 201 + idempotent 200s + 409s, 1 appointment | ADR-017; scheduling port on Postgres; ADR-016 schedule amended (patients/encounters → Ch 19) |
| 18 | How Databases Store Bytes | ✅ done | `chapter-18` | 363/363 vitest (3×), 11 new; predictions written first, 27 checks: 20 held, 3 partly, 4 wrong (recorded); drill on 1M encounters: notes by provider 2,395 → 22 pages, diagnosis + month 29,895 → 289 (denormalized composite; no index can span the two tables), heavy patient's claims 403 → 23, 95% status ignored (Seq Scan) / 2% used; forced uncorrelated range 197,071 vs 3,077 pages; 5M observations: HbA1c 46,558 → 4,754 pages, eq+range 46,558 → 1,044, cast 48,244 vs sargable 153; 6 extra indexes: 630k → 120k rows/s, WAL 82 → 307 MB; UUIDv4 vs monotonic v7 (same width): 71.2% vs 90.0% leaf density, 486k → 203k rows/s vs flat, newest 10k rows on 8,163 vs 39 leaves; naive ms+random v7 bloats like v4; SQLite reader = dbstat on every page, lookups 3 (+3 via index) pages | ADR-018; better-sqlite3 (dev, inspection); pgstattuple/pageinspect; Docker /dev/shm 64 MB broke a parallel CREATE INDEX (fixed); a Ch 14 wall-clock assertion flaked under the bigger suite (min of 5) |
| 19 | PostgreSQL Deep Dive | ✅ done | `chapter-19` | 377/377 vitest (3×), 14 new; port contract: Postgres adapter (both query shapes) == in-memory reference; 10 concurrent PUTs over 2 instances → one 200, nine 412; Ex 1 (1M encounters, 30 s load per phase): top-5 2,400–11,400 pages/call → timeline 6,383 → 111, care-team 11,354 → 138, worklist 3,125 → 132, 1,138 → 1,528 req/s; indexes alone changed nothing for the timeline (needed the top-N shape + rpc 1.1); GIN scanned 0 times (not adopted; 79 ms vs 2.6 s whole-table); Ex 2: 240 direct connections → 5,548 × 53300 vs PgBouncer 0 errors on 17 server connections at the same throughput; named statements 425/500 untracked vs 500/500; a session SET leaked across clients; Ex 3: naive retype froze reads/writes 2.7 s vs expand-contract worst read 46 ms, 2,000,534 rows backfilled, 0 mismatches; no lock_timeout → a chart read waited 2.8 s; Ex 4: est 1 vs actual 919 → mcv stats 970, duplicate-billing self-join 656 → 58 ms (a LIMIT query got 7× slower); MVCC: 3.9× bloat, one open snapshot kept 200,000 dead tuples | ADR-019a/b; PgBouncer 1.25.2; GIN not adopted (flagged); `idx_scan` counts planner probes; CONCURRENTLY waits for every older transaction (labs/tests now pin schema versions) |
| 20 | NoSQL & MongoDB | pending | | | |
| 21 | Redis Beyond Caching | pending | | | |
| 22 | Search Infrastructure | pending | | | |
| 23 | Distributed Systems Theory I | pending | | | |
| 24 | Distributed Systems Theory II | pending | | | |
| 25 | Idempotency & Delivery Semantics | pending | | | |
| 26 | Queues & Background Processing | pending | | | |
| 27 | Kafka & EDA | pending | | | |
| 28 | Realtime: WebSockets/SSE | pending | | | |
| 29 | Scalability Building Blocks | pending | | | |
| 30 | Performance & Tail Latency | pending | | | |
| 31 | Security & Cryptography | pending | | | |
| 32 | AuthN & AuthZ | pending | | | |
| 33 | Reliability Engineering | pending | | | |
| 34 | Observability & Debugging | pending | | | |
| 35 | Testing & Quality Strategy | pending | | | |
| 36 | Containers & 12-Factor | pending | | | |
| 37 | Cloud & AWS | pending | | | |
| 38 | CI/CD, IaC, Deployment | pending | | | |
| 39 | Architecture & Boundaries | pending | | | |
| 40 | Brownfield Systems | pending | | | |
| 41 | System Design Mastery | pending | | | |
| 42 | Backend for AI Features | pending | | | |
| 43 | Capstone | pending | | | |
| 44 | Interview Readiness | pending | | | |

## How to run what exists

```bash
npm install
npm test                 # all tests
npm run typecheck
npm run start:v0         # Pulsely v0 on 0.0.0.0:3000 (env: PORT, HOST, PULSELY_*_TIMEOUT_MS, PULSELY_MAX_BODY_BYTES, PULSELY_QUIET=1,
                         #   PULSELY_GRACEFUL=0, PULSELY_DRAIN_TIMEOUT_MS, PULSELY_STATS_INTERVAL_MS; kill -USR2 <pid> for stats)
npm run start:v1         # Pulsely v1 on 0.0.0.0:3100 (node:http; env list at the top of src/v1/main.ts)
npm run start:express    # the same service behind the Express pipeline (Ch 13; same env + PULSELY_TLS_CERT_FILE/_KEY_FILE, PULSELY_CORS_ORIGINS)
npm run start:nest       # Ch 14: the NestJS service (the one behind the edge); NODE_ENV=production refuses to boot without the secrets
npm run lint:api         # Spectral on api/openapi.yaml (the contract, Ch 10); fails on any warning
npx tsx labs/tools/contract-guard.ts               # Ch 11: deprecated fields vs api/field-usage.json (also run by the tests)
npx tsx labs/ch10/lost-response.ts                 # the §1 double-claim incident: naive vs Idempotency-Key
PULSELY_CURSOR_SECRET=$(openssl rand -hex 32) npm run start:v1   # Ch 11: a SHARED cursor secret (else per-process + warning)
npm run start:orders                                             # Ch 12: the orders service (gRPC, 127.0.0.1:50051)
PULSELY_ORDERS_ADDR=127.0.0.1:50051 PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET=$(openssl rand -hex 32) npm run start:v1   # + GraphQL worklist results + webhook
npm run gen:proto && npx tsx labs/tools/proto-guard.ts check     # Ch 12: regenerate gRPC types; wire-compatibility vs proto/baseline.json
DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely npm run start:v1   # + /exports/encounters
npm run build            # plain JS in dist/ (runs on bare node, e.g. in the Linux lab container)
node dist/labs/tools/loadgen.js <hold|load|upload|stream> ...   # raw-socket load generator
curl -s localhost:3000/patients/p-1001
curl -si localhost:3100/v1/encounters -H 'Cookie: pulsely_session=sess-reyes'  # the contract is under /v1 (Ch 11); /encounters is a deprecated alias
```

The edge (Ch 6; upstream = the NestJS service since Ch 14, Express in Ch 13):

```bash
sh infrastructure/edge/certs/make-certs.sh      # once (re-run after Ch 13: SAN pulsely-api.internal); gitignored
npm run build
export PULSELY_CURSOR_SECRET=$(openssl rand -hex 32)            # shared by app1/app2; never committed
docker compose -f infrastructure/edge/compose.yaml up -d        # add --profile lab for the lab client
curl --cacert infrastructure/edge/certs/out/ca.pem --resolve api.pulsely.local:8443:127.0.0.1 https://api.pulsely.local:8443/v1/appointment-slots
bash labs/ch13/edge-drill.sh                                    # Ch 13 verification incl. rolling restart under load
docker compose -f infrastructure/edge/compose.yaml --profile lab down
```

The lab Postgres (Ch 8, Appendix A credentials, local only):

```bash
docker compose -f infrastructure/lab/compose.yaml up -d
PGPASSWORD=devpassword psql -h 127.0.0.1 -p 5433 -U pulsely -d pulsely -f db/lab/ch08_schema.sql -f db/lab/ch08_seed.sql
curl -H 'Cookie: pulsely_session=sess-okafor' localhost:3100/exports/encounters | wc -l     # 20000
```

Chapter labs live in `labs/chNN/` (see each chapter doc for commands). Ch 18's storage labs: `npx tsx labs/ch18/{prediction-drill,selectivity,page-splits,sqlite-btree}.ts`. Ch 19: `labs/ch19/{index-from-explain,pooling,expand-contract,misestimate,mvcc-ops}.ts` (run `pooling.ts` alone: it exhausts max_connections); the API on Postgres via PgBouncer: `DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:6432/pulsely PULSELY_DB_POOLER=pgbouncer PULSELY_CLINICAL_STORE=postgres PULSELY_SCHEDULING_STORE=postgres npm run start:v1` (after `npm run db:migrate` on :5433).

## Open issues / known limitations (carried forward)

Deliberate v0 limitations, each with the chapter that resolves it:
- ~~No TLS~~ edge + re-encrypted hop in Ch 6 (ADR-006). ~~Graceful drain previews~~ full policy + ADR-008 in Ch 8 (v1); its platform wiring (`preStop`, probes, `terminationGracePeriodSeconds ≥ 45 s`) → Ch 36. No mTLS on the internal hop → Ch 32.
- The edge is a single Envoy (SPOF) → redundant edge / managed LB in Ch 29/37. Lab certs are a local CA, no ACME → Ch 37/38.
- `/patients/:id/chart` uses a lab session STUB (not auth) → Ch 32. Ch 13 placed authentication correctly; Ch 14 made it a guard reading `@Roles` (deny by default), still over the lab cookie (two kinds: clinician, partner).
- In-memory state diverges across instances (demonstrated in Ch 6 through the edge) → fixed in Part IV. The physical model exists (Ch 15-16, ADR-016); scheduling (slots + appointments) moved in Ch 17 behind `PULSELY_SCHEDULING_STORE=postgres`, encounters + patient reads in Ch 19 behind `PULSELY_CLINICAL_STORE=postgres` (memory is still the default for both, so the Ch 6 edge's two instances diverge unless switched; the edge can't reach the lab DB until Ch 36); claims + line items → Ch 25-26; alerts → Ch 28. Two expands are open in the schema (claims' legacy cpt/charge pair; slots' provider_id handle), contract gated on their last reader/writer.
- No real authN/authZ/audit/tenancy → Ch 32, 34 (the guard slot exists since Ch 14). Credentialed CORS + cookie sessions: CSRF defences not designed yet → Ch 31/32. Vital field types unchecked → Ch 9.
- ~~Ad-hoc `{error}` bodies~~ problem+json everywhere in Ch 10 (ADR-010). `Transfer-Encoding: chunked` → 501 until Ch 7 (`node:http`).
- ~~Output backpressure ignored~~ fixed in Ch 5. No max-connections cap (fd limit is the cap; fd watchdog warns at 80%) → Ch 4/29.
- v1's env is parsed at boot: unknown `PULSELY_*` names are fatal (exit 78). v0 keeps its own lenient env helpers (Part I artifact).
- v0 bodies are buffered with `Buffer.concat` per chunk (O(n²)); kept as the Part I artifact. v1 collects chunks once and streams exports (Ch 8).
- ~~v1's offload pools are minimal~~ piscina (bounded queue) in Ch 8; task timeouts / load shedding → Ch 30/33.
- ~~The Ch 6 edge still routes to v0~~ switched to the Express service in Ch 13 (TLS listener, `pulsely-api.internal`, ADR-013). The Ch 6 lab scripts assume v0 behind the edge: reproduce them at tag `chapter-06`. The edge's 1 MiB buffer filter makes the FHIR route's 64 MiB cap unreachable through it; Envoy exposes `x-envoy-upstream-service-time` → Ch 29/31.
- Export audit is best-effort (logged, not retried) → outbox, Ch 34. Exports > 1M rows / 25 s are refused/truncated → async jobs, Ch 26. Export concurrency cap is per process → Ch 21.
- **Rate limiting is per instance** (in-process buckets: measured 1.99× behind 2 instances) → shared atomic Redis/Lua store, Ch 21; login limits when /login exists (Ch 21/32); edge per-IP flood limits → Ch 29/33.
- Cursor secret has no rotation grace; cursors don't expire → Ch 31. The in-memory stores page in O(n log n); keyset's flat cost is shown in the lab Postgres only → Part IV.
- Integration partners use the lab cookie stub (`sess-acme-labs`) → client credentials / mTLS, Ch 32. `Pulsely-Client` is self-declared (affects only the deprecation estimate).
- Ch 12: the webhook inbox/dedup is in memory (an acked event can be lost to a crash) → durable store-then-ack, Ch 26; dedup theory Ch 25. Internal gRPC is plaintext → mTLS Ch 32; no gRPC health/reflection, retries/hedging → Ch 33; gRPC L7 balancing → Ch 29. v1's REST orders read model and the orders service share a deterministic seed, not a data flow → Part V; the order domain is a shared kernel → Ch 39. GraphQL: queries only; per-field authZ is the loaders' care-team check → Ch 32; no SDL breaking-change check yet.
- Expand/contract in progress: `note` (deprecated) + `noteContent`; remove `note` only when `api/field-usage.json` shows 0 uses (CI guard). The unversioned alias sunsets no earlier than 2027-05-31 and only when `/metrics.apiVersions.unversioned` ≈ 0.
- ~~ADR-008 assumes `Idempotency-Key`~~ `POST /claims` requires one since Ch 10. The dedup store is in memory, per process, and not transactional with the claim → Ch 25. A clearinghouse failure after submission releases the key and can double-submit on retry → outbox, Ch 26. `POST /encounters` is not keyed.
- ~~Ad hoc errors, 404 for wrong methods~~ fixed in Ch 10 (problem+json chokepoint, 405 + Allow).
- Encounters/claims/slots are in memory per process (Part IV); claims not yet limited to signed encounters (no status transitions) → Ch 16+.
- ~~Unsigned cursors, no offset-vs-keyset measurement, no versioning policy~~ done in Ch 11 (ADR-011).
- v0's own routes (vitals, chart, documents, formulary) are outside `api/openapi.yaml` and still delegated to v0's handler (behind Express/Nest since Ch 13/14), and `Accept` is only negotiated on contract routes. Their DATA is modeled (Ch 16: observations); re-exposing them is a strangler-fig migration → Ch 40 (Brownfield). Decided in Ch 16 after two deferrals.
- Three transports (node:http, Express, Nest) share the use cases (`src/modules/*`) and the conformance test; node:http and Express are FROZEN (new HTTP features land in Nest first) → revisit in Ch 15. The access-log link is one line per request, including `/readyz` probes → Ch 34.
- Ch 14: encounters can be signed straight from `scheduled` (arrived/in-progress unmodelled); signed notes are locked with no addenda; the charge amount is client-supplied → Ch 16. The Nest pipe's 422 on POST /claims is not stored under the idempotency key (node's is). The Claims repository is in memory → Postgres adapter in Part IV. Nest 12.5.0 misreports cycles between symbol-token providers (TypeError from its own message).
- `WWW-Authenticate: Cookie …` is a lab stand-in (not a registered scheme) → `Bearer`, Ch 32. Per-tenant idempotency-key quotas need tenancy → Ch 32.
- Route metrics are a JSON counter map on /metrics, not Prometheus series → Ch 34.
- The boundary audit is lexical: library `any` (pg rows, `piscina.run<T>`, `JSON.parse` before assignment) is invisible; typescript-eslint doesn't support TS 7 yet → revisit when it does (Ch 35 testing/quality).
- `SIGUSR2` heap snapshots are always enabled (owner-only files, outside the repo) → gate in Ch 31/34.
- Ch 19: note search recomputes `to_tsvector` per note (~6 ms, the top statement) → Ch 22 (stored tsvector via expand-contract, or a search engine; the GIN measured unused at care-team scope). The top-N-per-patient page shape is O(care-team size): large panels → Ch 29. The encounter keyset assumes millisecond timestamps (written by the app; not a CHECK). `encounters_provider_schedule_idx` shows `idx_scan` only from planner probes: decide with the worklist MV. Slots of different lengths can overlap per provider (no EXCLUDE; needs an `ends_at` column) → Ch 29. One PgBouncer is a SPOF → Ch 29; its lab userlist holds only the Appendix A credentials.
- Ch 18: the predicted indexes were NOT migrated in Ch 19: no API statement issues those queries yet (ADR-019a: index from evidence); each waits for its feature. The 40% bitmap choice on the cached lab was measured at random_page_cost 4 (now 1.1). The `*_public_id_key` UUIDv4 indexes run at ~65–73% leaf density by design (ADR-018): bloat alerts must expect it. Encounters mint UUIDv4 since Ch 19; claims still mint UUIDv7 (Ch 10, Node's non-monotonic `randomUUIDv7()`) until they move (Ch 25–26). No cold-disk measurements (no root to drop the VM's page cache). `tests/v1/boundary-types.test.ts` keeps a 20 ms wall-clock bar (wide margin; watch it).

## ADR index

| ADR | Title | Chapter | Status |
|-----|-------|---------|--------|
| [ADR-002](docs/adr/ADR-002-terminate-tls-at-reverse-proxy.md) | Terminate TLS at a reverse proxy | 2 | Accepted, amended by ADR-006 |
| [ADR-006](docs/adr/ADR-006-edge-tls-termination-with-re-encryption.md) | Edge TLS termination with re-encryption to upstream | 6 | Accepted (implemented) |
| [ADR-008](docs/adr/ADR-008-graceful-shutdown-and-connection-draining.md) | Graceful-shutdown & connection-draining policy | 8 | Accepted (process side implemented + validated; platform wiring Ch 36) |
| [ADR-009](docs/adr/ADR-009-type-the-api-boundary-and-validate-at-runtime.md) | Type the API boundary, validate at runtime | 9 | Accepted (implemented; ratchet-enforced) |
| [ADR-010](docs/adr/ADR-010-resource-model-and-error-format.md) | Resource model & error format | 10 | Accepted (implemented; conformance-tested); amended by ADR-011 |
| [ADR-011](docs/adr/ADR-011-keyset-pagination-and-rate-limit-policy.md) | Keyset pagination, rate-limit policy, versioning & evolution | 11 | Accepted (implemented; distributed limiter Ch 21) |
| [ADR-012a](docs/adr/ADR-012a-interface-protocol-per-boundary.md) | Interface protocol per boundary | 12 | Accepted (implemented) |
| [ADR-012b](docs/adr/ADR-012b-inbound-webhook-signature-scheme.md) | Inbound webhook signature scheme | 12 | Accepted (implemented; durable inbox Ch 26) |
| [ADR-013](docs/adr/ADR-013-express-pipeline-and-middleware-order.md) | The Express service and its middleware order | 13 | Accepted (implemented; order regression-tested; amends ADR-006/010; amended by ADR-014) |
| [ADR-014](docs/adr/ADR-014-layering-vs-hexagonal-boundary.md) | Layering vs hexagonal boundary for Pulsely | 14 | Accepted (implemented; fitness-tested; amends ADR-010/013) |
| [ADR-016](docs/adr/ADR-016-per-aggregate-storage-and-normalization.md) | Per-aggregate storage & normalization choices | 16 | Accepted (schema implemented; schedule amended by ADR-017) |
| [ADR-017](docs/adr/ADR-017-isolation-and-concurrency-control-for-bookings.md) | Isolation level & concurrency control for bookings | 17 | Accepted (scheduling on Postgres; amends ADR-016) |
| [ADR-018](docs/adr/ADR-018-identifier-keys-and-their-b-tree-cost.md) | Identifier keys and their B-tree cost | 18 | Accepted (confirms the 0001–0008 keys; encounters mint v4 since Ch 19) |
| [ADR-019a](docs/adr/ADR-019a-index-choices-from-explain.md) | Index choices from EXPLAIN | 19 | Accepted (0010/0011, top-N shape, rpc 1.1; GIN not adopted) |
| [ADR-019b](docs/adr/ADR-019b-connection-pooling-and-pool-sizing.md) | Connection pooling and pool sizing | 19 | Accepted (PgBouncer transaction mode, 17) |

## Session log

- **2026-11-25:** Found the book (Markdown source zip + PDF in `~/Downloads`).
  Extracted the Markdown into `references/handbook/`. Read the TOC, intro,
  Ch 0, the Pulsely brief, Appendix A, and every chapter's exercises section.
  Wrote `CLAUDE.md`, `ROADMAP.md`, and `PROGRESS.md`.
- **2026-11-25 (Ch 8):** Lab Postgres added (Appendix A creds, `127.0.0.1:5433`;
  Postgres borrowed on credit). The Ex 2 hammer found two shutdown bugs
  (listener order crash; audit row lost on forced kill), both fixed with
  regression tests. Decision: the edge stays on v0 until the Ch 13 Express
  service. Heap snapshots are kept out of the repo.
- **2026-11-25 (Ch 9):** zod added (schema-first gate). typescript-eslint
  can't run on TS 7, so the book's lint ban became `labs/tools/boundary-audit.ts`
  plus a ratchet test. The audit tool had a false negative (fixed, tested,
  baseline regenerated from `git archive chapter-08`). Book erratum found:
  `"150.00" * 2` is 300, not NaN. Ex 3 measured in the ch04 container (JDK 25).
- **2026-11-29 (Ch 10):** Resumed from `chapter-09` with uncommitted Ch 10 work
  from the previous session (contract, registry, resources, v0 conversion) that
  did not compile (`app.ts` still used Ch 9's `Gate`). Reviewed it against the
  chapter, then wired the chokepoint and router and wrote the tests. The
  conformance test found an undocumented 406 on `DELETE`; the transcript found
  405/406 mislabelled in /metrics; a garbage session cookie was a 500 (prototype
  lookup), now 401. Spectral rules are proven able to fail. Two unmeasured
  numbers in the ADR draft were corrected before commit (76 pairs, not 105).
- **2026-11-29 (Ch 11):** Versioned the contract (`/v1`, deprecated alias), keyset
  everywhere with signed scoped cursors, declarative query validation, token-bucket
  limits with a partner tier, `/v1/orders` + patient search, and the `note` →
  `noteContent` expand phase with a CI contract guard. Benchmarked offset vs keyset
  on a 1M-row lab Postgres timeline. Honest findings recorded: a "100/min" token
  bucket allows 199 in one minute (burst + refill), and two own measurement bugs
  (a drill that stopped paging early; a seed whose ties weren't ties) were caught
  before they reached the docs.
- **2026-11-29 (Ch 12):** GraphQL worklist (graphql-js on node:http), a separate
  gRPC orders service with codegen and propagated deadlines, and the signed claim
  webhook. Findings recorded: @grpc/proto-loader parses but does not enforce
  `reserved` (guard added); grpc-js's global subchannel pool masks channel-per-call;
  graphql 17 stores SDL defaults as literals; a CJS/ESM double copy of graphql breaks
  `instanceof` type guards. Three of my own test counts were wrong and corrected
  against the receiver's actual behaviour.
- **2026-11-29 (Ch 13):** tinyexpress + a ported route; the async gotcha
  reproduced (Express 4 hangs with a listener and crashes without one); the
  Express 5 service over the shared v1 handlers with the canonical order as data,
  regression-tested by 8 invariants × 8 misorderings; the process wiring extracted
  into `src/v1/bootstrap.ts` with optional TLS; the edge switched to the Express
  service and drilled (0 errors over a rolling restart). Findings: our own
  problem writer stripped helmet/CORS/`Connection` headers from every error; a
  body-parser classifier matched our `ProblemError`s; Ch 11 validated before
  authenticating (schema leak), fixed in both transports. v0 routes' contract
  entry deferred again to Ch 14.
- **2026-11-29 (Ch 14):** Use cases extracted into framework-free services shared by
  three transports; the NestJS service (container, guards, pipes, filter, fail-fast
  config) now runs behind the edge; Claims hexagonal with the book's fast test;
  encounter signing (contract 1.3.0). Toolchain finding: tsx/esbuild/vitest emit no
  `design:paramtypes` while TS 7's emit does, so injection by type would work in
  `dist/` and inject `undefined` in dev/tests (the app still boots); every injection
  is explicit. Other findings: Nest 12 swallows a zod schema passed to a param
  decorator (taken for a pipe, then for Standard-Schema options); Nest 12.5.0's cycle
  message crashes on symbol tokens; request scope cost 47× on a hot singleton; a
  stateful singleton leaked identity on 99/200 requests. v0 routes deferred again (Ch 16).
- **2026-11-29 (Ch 15):** Pulsely's first SQL schema as versioned DDL with a small
  transactional migration runner; parameterized set-based queries with zod rows; five
  labs against the lab Postgres. Findings: pg returns COUNT/BIGINT as text and turns a
  DATE into a local-midnight Date (an 1815 DOB serialises as the previous day in
  Europe/Amsterdam), so `src/db/pool.ts` keeps DATE as text; a multi-row INSERT …
  RETURNING has no order guarantee (my own seed relied on it); TEMP objects vanish
  across pooled connections. Three of my own lab/test mistakes caught by the oracle
  and reruns (a 2^53 literal, a lossless check run after a delete, the RETURNING order).
- **2026-11-29 (Ch 16):** The model came first (ER, 16 access patterns), then
  migrations 0003-0007 evolved Ch 15's schema by expand (tested on the seeded lab
  schema: 139/139 claims backfilled). Labs: god-table expand/contract with tested
  rollbacks; snapshot vs the 2 a.m. CASCADE orphan; valid-time fee schedule;
  denormalization owners measured (hot row halves insert throughput). Findings: my
  own break-glass CHECK passed on UNKNOWN (fixed by a new migration, never by editing
  an applied one); a rolled-back backfill re-run with a stale max id lost a row (the
  read comparison caught it). Decision: v0 routes → Ch 40 (strangler fig).
- **2026-11-29 (Ch 17):** The race made to fail first (20/20 double-booked), then
  fixed three ways and measured; deadlock and write skew reproduced; the scheduling
  aggregate moved to Postgres behind an async port, proven across two API instances.
  Findings: a cold pool hid the race (the first "failing" test passed by accident);
  two instances booting together raced on an "idempotent" seed (fixed with an
  advisory lock); tsx ran a lab with a type error and produced wrong numbers.
- **2026-11-30 (Ch 18):** The prediction drill came first (`INDEX_PREDICTIONS.md`), then
  four labs checked it page by page. Findings recorded where the predictions were wrong:
  Postgres ≥ 12 keeps B-tree duplicates in heap order (an equality on a 95% value forced
  through its index touches 3,238 pages, not ~190k; a 98% range on an uncorrelated column
  does touch 197,071); at 40% the planner picked a bitmap scan, the slowest of the three
  plans here; a bare ms+random UUIDv7 bloats like v4 (only a monotonic v7 appends); SQLite's
  sibling rebalancing keeps random-key leaves ~90% full (locality is what it loses). Lab
  infra: Docker's 64 MB /dev/shm failed a parallel CREATE INDEX. Own mistakes caught: the
  generator timed with the insert, a test parameter valid only at full scale, a cluster-wide
  WAL measurement, one 3.5 s outlier taken as a result; a Ch 14 wall-clock test hardened.
- **2026-11-30 (Ch 19):** Encounters and patient reads moved to Postgres behind async ports (a
  port contract test proves the Postgres adapter equals the in-memory reference). The API's
  top 5 under a production-shaped load were explained and fixed. The indexes alone changed
  nothing for the timeline; the fix also needed a top-N query shape and random_page_cost 1.1
  (6,383 → 111 pages/call). PgBouncer, expand-contract under traffic, the misestimate and the
  MVCC labs measured. Findings: the book's GIN was never scanned (not adopted, flagged);
  `idx_scan` counts the planner's min/max probes; CONCURRENTLY waits for every older
  transaction (a Ch 16 test timed out: labs/tests now pin schema versions); `dependencies`
  stats miss soft correlations (mcv needed) and a corrected estimate made a LIMIT query 7×
  slower. Own mistakes caught: a recorder that explained its own EXPLAINs (3.5 GB heap),
  64-bit query ids rounded by JSON, rolled-back inserts and load-created rows confounding the
  phases, a dual-write with one parameter typed two ways, an unawaited canReference that a
  type-check couldn't see.
