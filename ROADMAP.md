# Pulsely implementation roadmap (Chapters 0 to 44)

The book's own increments, chapter by chapter, with the deliverables this repo
produces for each one. Every entry comes from the chapter's *Exercises & the
Pulsely increment* section. When a chapter is read in full, its entry is refined
and any change is noted in that chapter's doc.

**Legend.** **Book**: what the book asks for. **Deliver**: what lands in the
repo. **New tech**: what first appears in this chapter. **Env**: how a
macOS/no-sudo constraint is handled. Tag = `chapter-NN`.

Pulsely's stages (from `projects/pulsely/README.md`):
v0 raw socket (Part I) → v1 runtime and framework (II–III) → persistence (IV) →
distributed (V) → secured and operable (VI) → shipped (VII) → capstone (VIII).

---

## Front matter

### Ch 0: How to Use This Book & the Frontend→Backend Mindset Shift
- **Book:** (1) Meet Pulsely: for each of the 7 surfaces, the shared state it owns, one invisible failure, and the surface you would least want to be paged for. (2) A paper drawing of the race that double-books a slot. (3) Mindset audit across the 7 shifts. (4) Reading plan.
- **Deliver:** `docs/chapters/chapter-00.md` with all four exercises; the race timeline as a diagram. Repo scaffolding (this file, `PROGRESS.md`, `CLAUDE.md`, `references/`).
- **New tech:** none (the book says not to install anything yet).

## Part I: Foundations (v0, raw socket)

### Ch 1: What a Backend Is & the Request's Journey
- **Book:** the `GET /worklist` request spine from memory (latency and failure per hop); Pulsely responsibility charter; first request path coloured by ownership with the trust boundary marked; `POST /claims` trust-boundary attack drill (3 abuses → 3 server-side rules).
- **Deliver:** design docs and diagrams in `docs/chapters/chapter-01.md` + `docs/architecture/request-spine.md`.
- **New tech:** none (theory chapter).

### Ch 2: The Server as a Process: Sockets, Ports & the Accept Loop
- **Book:** (1) raw TCP echo server; (2) hand-parsed HTTP/1.1 (split head/body on CRLFCRLF, case-insensitive headers, exact Content-Length, tolerant of split `data` events); (3) **Pulsely v0**: hand-written JSON responses, byte-accurate Content-Length, keep-alive, pipelining; (4) break it (short body, slowloris, UTF-8 `José Muñoz` length bug) then add a **max body cap** and a **header-read timeout**; **ADR-002** (TLS at the proxy).
- **Deliver:** `src/` TS project; `net`-based echo server and v0 server; parser unit tests; break-it scripts; ADR-002.
- **New tech:** TypeScript toolchain (typescript, tsx, @types/node, vitest) from Appendix A. **No HTTP framework, no `http` module.**

### Ch 3: OS & Runtime Fundamentals
- **Book:** per-connection budget (ΔRSS, Δfd at 1/100/1000 idle keep-alive connections); reproduce `EMFILE`; `strace -c`; off-heap Buffer growth and how the body cap bounds it; a SIGTERM drain that drops no requests.
- **Deliver:** measurement scripts + evidence; SIGTERM handler in v0.
- **Env:** `/proc` → `ps`/`lsof` on macOS; `strace` → run v0 in a Linux container.

### Ch 4: I/O & Concurrency Models
- **Book:** the slow-client (slowloris RPM device) stall analysis with no fix allowed; one blocking handler poisons the loop; thread-per-connection vs event loop benchmark (idle conns vs CPU-bound); saturate the libuv pool with `pbkdf2`.
- **Deliver:** load-generator script, experiments, a one-page stall write-up, benchmark evidence (Java thread-per-connection server as the contrast).

### Ch 5: Networking I: IP, TCP/UDP, Sockets, DNS
- **Book:** capture the TCP handshake/teardown and TIME_WAIT; DNS trace, round-robin, TTL; subnet arithmetic; TCP backpressure (`write()` → false / `drain`) and the unbounded-buffer pitfall.
- **Deliver:** pcap annotations, DNS experiments, subnet worksheet, backpressure demo.
- **Env:** tcpdump inside a container (no sudo); a mock DNS zone served from a container or a small Node `dgram` server.

### Ch 6: Networking II: TLS, HTTP/1.1–3, Proxies, LBs, CDNs
- **Book:** **stand up the edge**: Nginx TLS-terminating reverse proxy, local CA, HTTP→HTTPS redirect, HTTP/2 to clients, two v0 instances, L7 round-robin, `/healthz` checks, `X-Forwarded-*`, draining; TLS handshake archaeology (1.3 vs 1.2); HOL-blocking demo with netem; cache-safety drill (`Cache-Control: private`, leak then fix).
- **Deliver:** `infrastructure/edge/` (nginx config, compose, local CA scripts), experiments.
- **New tech:** Docker (as a tool, per Appendix A), Nginx. **End of v0.**

## Part II: Node runtime & JVM contrast

### Ch 7: The Node Event Loop, libuv & the Async Model
- **Book:** predict-then-run ordering; **bare-`http` Pulsely service** with `/panel` (CPU stub), `/patient/:id` (async fs read), `/healthz`, `/metrics` (loop-lag p50/p99/max via `monitorEventLoopDelay`); blast-radius load test; fix three ways (setImmediate chunking, worker_threads, separate process); `UV_THREADPOOL_SIZE` experiment.
- **New tech:** Node `http` module (first time).

### Ch 8: Node Deeper: Streams, Memory/GC, Workers, Profiling, Shutdown
- **Book:** bounded export `GET /exports/encounters` (NDJSON + gzip via `pipeline()` from a `pg` cursor, flat RSS vs naive OOM, disconnect cleanup, size/time caps, audit entry); graceful shutdown state machine + **ADR-008**; leak hunt (heap snapshots, LRU fix, Buffer leak); `piscina` offload + `transferList`.
- **Env:** the book's exercise uses a `pg` cursor here, ahead of Part IV. **Decided:** borrowed on credit; the Appendix A lab Postgres (`infrastructure/lab/compose.yaml`, port 5433 because the host's 5432 is taken) is a data source only, in a `lab` schema. The edge→v1 switch planned for Ch 8 moves to Ch 13 (v1 lacks the TLS listener ADR-006 requires).

### Ch 9: TypeScript for Backend & the JVM Concurrency Contrast
- **Book:** DTOs + parse-don't-validate (`ValidatedClaim` brand, zod `.strict()`, reject `"150.00"`); `as`/`any`/`!` boundary audit; Java/Spring thread-per-request sketch + comparison; block-the-loop (ReDoS) demo → fix; **ADR-009**.
- **New tech:** zod; Java comparison code.
- **Decided:** zod 4 strict objects + brands; money never coerced, counts via a digit-string union (not `z.coerce.number()`); env parsed at boot (exit 78); lint ban replaced by an audit tool + ratchet test (typescript-eslint lacks TS 7 support); Ex 3 measured with a JDK-only `HttpServer` (Spring as a sketch).

## Part III: APIs as contracts (v1)

### Ch 10: APIs as Contracts: REST, HTTP Semantics, Idempotency, Errors
- **Book:** OpenAPI for patients/encounters/appointment-slots/claims + Spectral lint; `POST /claims` with `Idempotency-Key`; ETag / `If-None-Match` 304 / `If-Match` 412 on encounters; single `application/problem+json` error chokepoint; four diagrams; ADR "Resource model & error format".
- **New tech:** OpenAPI, Spectral (+ ajv/yaml, dev-only, for a spec-conformance test).
- **Decided:** design-first `api/openapi.yaml`, held to the server by a CI conformance test; the chokepoint is hand-written for `node:http` (Express is Ch 13); 404 for "not yours" on PHI, 403 only for visible-but-not-permitted; key required on `POST /claims`, per-principal, 24 h TTL, in memory (durable in Ch 25); `428` without `If-Match`; v0's own routes join the spec with the Express service (Ch 13). ADR-010.

### Ch 11: API Evolution: Versioning, Pagination, Validation, Rate Limiting
- **Book:** keyset pagination (HMAC-signed opaque cursor) with an offset-vs-keyset benchmark; zod validation everywhere (allow-listed sort/filter, `limit` cap, RFC 9457); in-process token bucket (tiers, cost weights, 429 + Retry-After), demonstrate the 2× leak across 2 instances; expand/contract drill `note.body`→`note.content`; **ADR-011**.
- **Decided:** URI versioning (`/v1`; the Ch 10 paths a deprecated alias with RFC 9745/8594 headers); Ch 10 envelope kept (renaming it would break the contract); benchmark in the lab Postgres (borrowed on credit, `db/lab/ch11_timeline.sql`); `/orders` (seeded, with a lab-partner principal) and `/search/patients` added because the exercises assume them; the rename is `note` → `noteContent` (Ch 10 flattened the note) with usage measured by client-version analytics and a committed snapshot guarding the contract step in CI.

### Ch 12: Beyond REST: GraphQL, gRPC, Webhooks
- **Book:** GraphQL worklist N+1 → DataLoader (+ singleton-loader leak); depth/complexity limits + persisted queries; **gRPC** `order.proto` `GetOrder` with deadline + tag-renumber corruption demo; **signed claim-status webhook** (HMAC, timestamp window, event-id dedup, replay test, tamper test); **ADR-012a/b**.
- **New tech:** graphql, dataloader, @grpc/grpc-js (+ @grpc/proto-loader; protobufjs dev-only for the wire guard).
- **Decided:** graphql-js on `node:http` (no Apollo/Express before Ch 13); SDL file as the contract + persisted-operation allowlist; the orders service as a separate process (`src/orders/`) with `GetOrder` + `BatchGetOrders`, `optional double value_num`; codegen via `proto-loader-gen-types` (post-processed) + drift test + `labs/tools/proto-guard.ts` (the loader doesn't enforce `reserved`); webhook at `/v1/webhooks/claims` in the OpenAPI contract, partner-sized per-IP bucket, fails closed; monotonic claim status + ledger keyed by event id.

### Ch 13: Express From First Principles
- **Book:** `tinyexpress` (~60 lines); **Pulsely on Express** with the canonical middleware order; asyncHandler; supertest async-error test (hang → fixed twice); ordering-invariant regression tests.
- **New tech:** Express, supertest.
- **Carried in (Ch 8 decision):** give the Express service the TLS listener ADR-006 requires and switch the Ch 6 edge from v0 to it; keep the ADR-008 lifecycle (tracked handlers, readiness window).
- **Decided:** Express 5 (Express 4 only as a dev alias to reproduce the hang); helmet + cors implement the book's security-header and CORS links; the stack is data (`STACK`, `ROUTE_CHAIN`) and its order is regression-tested; raw capped bodies (webhook HMAC, ADR-010 semantics); one shared process bootstrap for both transports; the edge serves the Express service as `pulsely-api.internal`; v0's domain routes stay delegated → Ch 14 Patients module. ADR-013.

### Ch 14: NestJS, DI & Application Architecture
- **Book:** Nest feature modules (Patients, Encounters, Scheduling, Claims, Worklist, Alerts, Search + Core); hexagonal `ClaimsModule` with ports and fakes; AuthGuard + `@Roles`, ValidationPipe overposting test; fail-fast ConfigModule; circular-dependency and scope-bubbling drills; **ADR-014**.
- **Carried in (Ch 13):** v0's chart/vitals/documents/formulary routes join the contract in the Patients module; decide the fate of the two transports (node:http dispatcher, Express pipeline); the hand-wired composition root (`src/v1/bootstrap.ts`) is the DI pain Nest resolves; ADR-013's order maps onto middleware → guards → pipes → handler → filters.
- **Decided:** NestJS 12.5.0; use cases framework-free in `src/modules/*`, shared by three transports (node:http, Express frozen; Nest behind the edge); Claims hexagonal, the rest plain-layered (ADR-014); explicit `@Inject` everywhere (no `design:paramtypes` under tsx/vitest); zod pipes reading bodies after the guards instead of class-validator; encounter signing added so signed-before-billed is real (contract 1.3.0); `NODE_ENV=production` fail-fast; v0 routes deferred again → Ch 16.
- **New tech:** NestJS.

## Part IV: Data & storage (persistence)

### Ch 15: Relational Foundations
- **Book:** `patients`/`claims` DDL + constraint violations; GROUP BY/HAVING, anti-join two ways, CTE; 3VL drill; normalization to 3NF.
- **New tech:** PostgreSQL (Appendix A lab), `pg`.
- **Carried in (Ch 14):** decide whether the frozen node:http/Express transports are retired once storage moves; a Postgres `ClaimRepository` adapter behind the Ch 14 port when claims get a table.
- **Decided:** schema as versioned DDL (`db/schema/pulsely/NNNN_*.sql`) + a transactional migration runner (`src/db/migrate.ts`); the book's §4 schema plus code systems and a diagnosis junction (the normalization landing); honest pg type parsers (DATE as text, BIGINT as string) + zod rows; labs and tests only: the API's storage move waits for Ch 16's model (the teaching schema ≠ the API's claim).

### Ch 16: Data Modeling as a Discipline
- **Book:** conceptual ER diagram; access-pattern inventory; per-aggregate physical decisions + **ADR-016**; god-table expand/contract refactor; time-modeling drill.
- **Carried in (Ch 14):** v0's chart/vitals/documents/formulary routes become contract resources (real vitals/documents schema); the encounter workflow (arrived, in-progress, addenda to signed notes); a fee schedule (server-owned charge amounts).
- **Carried in (Ch 15):** reconcile the Ch 15 teaching schema with the API's domain (UUIDv7 vs BIGINT ids, claim statuses incl. `accepted`, units, encounter link, clearinghouse ref) in the physical model; then the Postgres `ClaimRepository` adapter behind the Ch 14 port; real identifier modeling for MRNs.
- **Decided:** model first (ER + 16-pattern inventory in the repo), then migrations 0003-0007 by EXPAND on top of Ch 15 (no replacement; contracts gated); snapshots on claim lines; valid-time fee schedule with EXCLUDE; partitioned append-only audits/alerts; worklist MV; ADR-016 with a per-aggregate schedule for leaving memory (Ch 17 patients/providers/slots/encounters; Ch 25-26 claims; Ch 28 alerts). The v0-routes carry-in is re-decided: their data is modeled here, their re-exposure moves to Ch 40 (strangler fig).

### Ch 17: Transactions, ACID, Isolation
- **Book:** failing concurrent `bookSlot` test → fix three ways (atomic UPDATE, FOR UPDATE, optimistic version) with throughput/abort measurements; deadlock 40P01 + lock ordering; write skew under RR vs Serializable; ADR on isolation/concurrency.
- **Carried in (Ch 16, ADR-016):** move patients, providers, slots and encounters from memory to Postgres behind the Ch 14 ports (the booking and charting concurrency exercises then run on the real store); slots have `status` + `version`, encounters `note_version`, ready for the three fixes.
- **Decided:** RC + atomic conditional UPDATE + a partial-unique-index floor (ADR-017); `withTransaction`/`withRetry`; scheduling moved to Postgres behind an async port (memory remains the default); patients/encounters re-scheduled to Ch 19.

### Ch 18: How Databases Store Bytes
- **Book:** index prediction drill; selectivity with EXPLAIN on 5M observations; UUIDv4 vs bigserial page splits; inspect a SQLite B-tree on disk.
- **New tech:** better-sqlite3 (inspection only).
- **Decided:** predictions written first (`db/schema/pulsely/INDEX_PREDICTIONS.md`), checked in throwaway lab schemas, no migration (adoption is Ch 19's ADR); "login by email" mapped to the MRN lookup (staff credentials arrive in Ch 32); the diagnosis + date composite needs a denormalized date (code and date live in two tables); page splits measured on bigserial, UUIDv4 and two UUIDv7 generators (the bare one bloats); **ADR-018**: BIGINT identity PKs, UUIDv4 public ids for patient-linked entities (a v7 would publish visit/registration dates), any time-ordered id must be monotonic.

### Ch 19: PostgreSQL Deep Dive
- **Book:** pg_stat_statements → EXPLAIN → ESR composite, GIN, partial indexes (ADR "Index choices from EXPLAIN"); PgBouncer transaction mode (ADR pool sizing); expand/contract retype `observations.value`; CREATE STATISTICS misestimate fix.
- **Carried in (Ch 17, ADR-016/017):** move patients (all reads) and encounters to Postgres behind their ports, with index choices from EXPLAIN; lock/MVCC monitoring (`pg_locks`, `pg_stat_activity`, bloat).
- **Carried in (Ch 18, `INDEX_PREDICTIONS.md`):** adopt the confirmed predictions as migrations: `encounters (provider_id, signed_at DESC)`; `claims (patient_id, submitted_at DESC)` replacing `claims_patient_id_idx`; decide P3 (denormalized `encounter_at` + `(icd10_code, encounter_at)` vs `encounters (scheduled_for)`); MRN normalization or an expression index; a partial index for rare patient statuses; the planner's bitmap choice at 40% (cost settings); bloat baselines that expect ~70% density on `*_public_id_key` (ADR-018). The encounters adapter mints UUIDv4 public ids (replacing Ch 10's v7) and pages by `(created_at, public_id)` (ADR-018).
- **New tech:** PgBouncer.
- **Decided:**
  - **The move.** Encounters and patient reads moved to Postgres behind async ports
    (`PULSELY_CLINICAL_STORE`, keyset paging in SQL, a CAS PUT, contract 1.4.0 `?q=`).
  - **Index choices from EXPLAIN** (ADR-019a), from the API's own top 5 under a
    production-shaped load:
    - the ESR composite replacing `(patient_id)`;
    - a partial index on open encounters;
    - a top-N-per-patient query shape;
    - `random_page_cost=1.1`;
    - per-table autovacuum;
    - CONCURRENTLY migrations with `lock_timeout`.
  - **The GIN was measured and NOT adopted** (scanned 0 times at care-team scope).
  - **Ch 18's other predictions were not migrated:** no API query yet.
  - **PgBouncer** in transaction mode, sized 17 (ADR-019b).
  - **The retype exercise** was done on a legacy-feed copy.
  - **Every chapter's labs and tests pin their schema version.**

### Ch 20: NoSQL Thinking & MongoDB
- **Book:** worklist document modelled 3 ways; aggregation pipeline with ESR index (IXSCAN proof); dual-write PG→Mongo migration; ADRs (per-aggregate store; shard key).
- **New tech:** MongoDB.

### Ch 21: Redis Beyond Caching
- **Book:** Redis sessions (sliding TTL, non-evicting DB, rolling restart); weekly biller leaderboard (ZSET); Lua sliding-window limiter across 5 instances (fail-closed login / fail-open search); stampede lab (jittered TTL + single-flight); **ADR-021a/b**.
- **New tech:** Redis, ioredis.

### Ch 22: Search Infrastructure
- **Book:** hand-built inverted index + TF-IDF vs BM25; OpenSearch mappings/analyzer/facets/access-scope filter; transactional outbox sync + versioned upserts + reconcile + kill-mid-batch proof; **ADR-022** PG FTS vs OpenSearch.
- **Carried in (Ch 19, ADR-019a):**
  - Note search (`GET /v1/encounters?q=`) is the API's top statement by total time
    (~6 ms; `to_tsvector` recomputed per note).
  - ADR-022 decides between a stored `tsvector` (expand-contract: a STORED generated column
    rewrites the table) with the measured-but-unused GIN, or OpenSearch.
  - The GIN wins only for population-wide search (79 ms vs 2.6 s).
- **New tech:** OpenSearch.

## Part V: Distributed systems, messaging, realtime & scale

### Ch 23: Distributed Systems Theory I
- **Book:** distribution audit table; clock-skew bug + monotonic fix; vector-clock comparator; lost-ack claim simulation → Idempotency-Key in same transaction.

### Ch 24: Distributed Systems Theory II
- **Book:** PG primary + async replica, stale read → LSN-gated routing; consistent-hash ring vs mod N; partition design table; **ADR-024**.

### Ch 25: Idempotency, Delivery Semantics
- **Book:** `idempotency_keys` table (in_flight/completed, 409, replay, 422 on body mismatch) with a 50× concurrent proof; idempotent remittance webhook with fencing; naive check-then-act break; TTL window experiment; ADR.

### Ch 26: Queues & Background Processing
- **Book:** outbox + SKIP LOCKED relay; `claim.submitted` workers (837 + notification) with backoff/jitter/5 attempts/DLQ; dual-write crash repro; poison message + DLQ replay; visibility timeout + lease heartbeat; ADR "Outbox over dual-write".

### Ch 27: Log-Based Streaming & EDA (Kafka)
- **Book:** `pulsely.clinical.events` topic with 2 independent consumer groups; hot-key partition skew → salting; rebalance storm → fix; replay-to-rebuild; ADRs (log vs queue; partition key).
- **New tech:** Kafka, kafkajs.

### Ch 28: Realtime & Streaming Backends
- **Book:** SSE alerts with Last-Event-ID replay; Redis pub/sub backplane across 2 instances behind NGINX; TTL presence with kill -9; ADRs (SSE vs WS; backplane); bounded per-connection send queue.

### Ch 29: Scalability Building Blocks
- **Book:** stateless Pulsely with 3 instances + rolling deploy; cache-aside worklist with stampede demo; PG read replica + RYW bug/fix; capacity estimate; **ADR-029a/b**; bottleneck drill.

### Ch 30: Performance Engineering & Tail Latency
- **Book:** k6 constant-arrival profiling (p50/p99/p999); kill N+1 with a CI query-count assertion; Little's Law pool sizing + load shedding + ADR; fan-out p99 regression → fix.
- **New tech:** k6.

## Part VI: Security, reliability & observability (secured and operable)

### Ch 31: Security & Cryptography
- **Book:** STRIDE tables; envelope encryption + crypto-shredding; secrets out of the repo + gitleaks + rotation runbook; harden 3 endpoints (SQLi, SSRF, outbound webhook HMAC); four-verbs drill.

### Ch 32: Authentication & Authorization
- **Book:** OIDC Auth Code + PKCE against Keycloak, BFF session cookie; rotating refresh tokens with reuse detection; IDOR exploit → `authorize()` guard + break-glass; Postgres RLS with two walls.
- **New tech:** Keycloak (dev IdP).

### Ch 33: Reliability Engineering
- **Book:** shared resilience client (deadline → bulkhead → breaker → retry budget → per-attempt timeout → fallback), separate pools; chaos drill; SLOs + error budget; restore game-day; **ADR-033a/b**.
- **New tech:** opossum.

### Ch 34: Observability & Debugging
- **Book:** pino + AsyncLocalStorage + OTel traces on encounter signing; RED/USE dashboards with chosen buckets; burn-rate alert + **ADR-034**; hash-chained HIPAA audit stream via outbox; injected-incident lab; blameless postmortem.
- **Carried in (Ch 19):**
  - export `src/db/vitals.ts` (long transactions, blocked sessions, dead tuples, XID age ≥ 200M) as metrics and alerts;
  - `pg_stat_statements` regression alerting;
  - PgBouncer `cl_waiting` / `maxwait`;
  - note: `idx_scan` counts the planner's min/max probes, so index-usage alerts need plans (`auto_explain`), not the counter alone.
- **New tech:** pino, OpenTelemetry, Prometheus/Grafana/Jaeger (containers).

## Part VII: Delivery (shipped)

### Ch 35: Testing & Quality Strategy
- **Book:** pure-function unit tests; Testcontainers integration (ON CONFLICT, RLS, audit-on-view); queue-flow with awaitUntil + redelivery; consumer-driven contract + 837/835 fixture; ADR test strategy.
- **New tech:** Testcontainers, Pact (or equivalent).

### Ch 36: Containers & the 12-Factor App
- **Book:** multi-stage non-root Dockerfile, compose stack; cache/size audit; SIGTERM + probes + shell-form break; env config + secret mount + **ADR-036**.

### Ch 37: Cloud & AWS
- **Book:** VPC/Fargate/ALB/Aurora/ElastiCache/S3/SQS/MSK topology; IAM least-privilege drill; ADRs (ECS vs Lambda; Aurora vs DynamoDB; MSK vs SQS); FinOps audit.
- **Env:** **no real AWS resources without explicit authorization**. Topology as IaC + diagrams + offline validation.

### Ch 38: CI/CD, IaC & Deployment Strategies
- **Book:** GitHub Actions build→test→scan→package with promotion by digest; Terraform/CDK with drift detection; `clinical_orders.priority_code` expand/contract across deploys; canary + auto-rollback; **ADR-038a/b**.
- **Env:** pipeline authored and run locally where possible; cloud applies need authorization.

## Part VIII: Synthesis (capstone)

### Ch 39: Software Architecture & Service Boundaries
- **Book:** six bounded contexts + glossary; context map; consolidated design doc; ADR-0001/0002; `no-restricted-imports` boundary enforcement proven by a failing build; DTO/domain/persistence split with a measured blast radius.

### Ch 40: Working in Brownfield Systems
- **Book:** dependency graph + churn×coupling; git archaeology on a magic number; **inherit the 1,400-line legacy `ClaimService`**: characterization tests, seam, sprout prior-auth reservation behind a flag; strangler ADR for `FeeScheduleService`.
- **Carried in (Ch 10/13/14/16):** v0's legacy routes (chart, vitals, documents, formulary) still delegated to v0's handler: migrate them into the contract behind a strangler facade (their data model exists since Ch 16).

### Ch 41: System Design Mastery
- **Book:** 50M-patient capacity drill; URL-shortener design; Pulsely at 100× (worklist fan-out, alert dedup, search partitioning); narration drill.

### Ch 42: Backend for AI Features
- **Book:** pgvector + HNSW clinical semantic search with tenant pre-filter, hybrid RRF, 30-query golden set; guarded coding-assist through an LLM gateway (deadline, caps, rate limit, cache, PHI minimisation, allow-list, human confirm, kill switch, bulkhead proof); token budgets + chaos; ADR.
- **Env:** paid LLM/embedding APIs only with authorization. Default to a local deterministic provider behind the same gateway interface.

### Ch 43: Capstone: Pulsely End-to-End
- **Book:** consolidated design doc + ADR library + "superseded in hindsight" appendix; break drill; scale drill; recovery drill (PITR, measured RPO/RTO); drill-results matrix.

### Ch 44: Interview Readiness & the Senior Career
- **Book:** portfolio (ADR index, polished design doc, 6–8 STAR stories, git secret scan); timed coding reps (token bucket, LRU, bounded producer-consumer queue); design mock; self-levelling rubric.
