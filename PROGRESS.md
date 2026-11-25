# Pulsely: progress tracker

> Update this file at the end of every chapter (and before any session ends).
> It is the authoritative "where are we" record. Git tags are the snapshots.

## Current state

- **Current chapter:** Ch 8 (next)
- **Last verified checkpoint:** `chapter-07`
- **Pulsely stage:** **v1 begun** (`src/v1/`, node:http: /panel with block/chunk/worker/process, /patient/:id, /metrics loop lag; delegates all v0 routes to v0's createApp). v0 complete: raw `node:net` server, hand-parsed HTTP/1.1, in-memory store, three-meter stats, readiness-flip drain, TCP backpressure, TLS on the internal hop; behind an Envoy edge (TLS 1.3, h2/h3, L7 round-robin, active readiness checks, re-encryption)
- **Lab services required right now:** Docker (Linux lab containers for OS-level experiments: `labs/ch03/Dockerfile`, `labs/ch04/Dockerfile` with JDK 25 + Node 26)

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
| 08 | Streams, Memory, Workers, Shutdown | pending | | | |
| 09 | TypeScript & JVM Contrast | pending | | | |
| 10 | APIs as Contracts: REST | pending | | | |
| 11 | Versioning, Pagination, Validation, Rate Limiting | pending | | | |
| 12 | GraphQL, gRPC, Webhooks | pending | | | |
| 13 | Express From First Principles | pending | | | |
| 14 | NestJS & DI | pending | | | |
| 15 | Relational Foundations | pending | | | |
| 16 | Data Modeling | pending | | | |
| 17 | Transactions, ACID, Isolation | pending | | | |
| 18 | How Databases Store Bytes | pending | | | |
| 19 | PostgreSQL Deep Dive | pending | | | |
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
npm run start:v1         # Pulsely v1 on 0.0.0.0:3100 (node:http; PULSELY_PANEL_MODE, PULSELY_PANEL_ITERATIONS, UV_THREADPOOL_SIZE)
npm run build            # plain JS in dist/ (runs on bare node, e.g. in the Linux lab container)
node dist/labs/tools/loadgen.js <hold|load|upload|stream> ...   # raw-socket load generator
curl -s localhost:3000/patients/p-1001
```

The edge (Ch 6):

```bash
sh infrastructure/edge/certs/make-certs.sh      # once: local CA + certs (gitignored)
npm run build
docker compose -f infrastructure/edge/compose.yaml up -d        # add --profile lab for the lab client
curl --cacert infrastructure/edge/certs/out/ca.pem --resolve api.pulsely.local:8443:127.0.0.1 https://api.pulsely.local:8443/patients/p-1001
docker compose -f infrastructure/edge/compose.yaml down
```

Chapter labs live in `labs/chNN/` (see each chapter doc for commands).

## Open issues / known limitations (carried forward)

Deliberate v0 limitations, each with the chapter that resolves it:
- ~~No TLS~~ edge + re-encrypted hop in Ch 6 (ADR-006). Graceful drain + readiness flip are previews; full policy + ADR-008 → Ch 8. No mTLS on the internal hop → Ch 32.
- The edge is a single Envoy (SPOF) → redundant edge / managed LB in Ch 29/37. Lab certs are a local CA, no ACME → Ch 37/38.
- `/patients/:id/chart` uses a lab session STUB (not auth) → Ch 13/14/32.
- In-memory state diverges across instances (demonstrated in Ch 6 through the edge) → fixed in Part IV.
- No authN/authZ/audit/tenancy → Ch 13/14, 32, 34. Vital field types unchecked → Ch 9.
- Ad-hoc `{error}` bodies → Ch 10 (problem+json). `Transfer-Encoding: chunked` → 501 until Ch 7 (`node:http`).
- ~~Output backpressure ignored~~ fixed in Ch 5. No max-connections cap (fd limit is the cap; fd watchdog warns at 80%) → Ch 4/29.
- Bodies buffered whole with `Buffer.concat` per chunk (O(n²), garbage amplification) → streaming in Ch 8.
- v1's offload pools are minimal (unbounded queue, no task timeouts) → piscina in Ch 8; load shedding Ch 30/33.
- The Ch 6 edge still routes to v0, not v1 → move v1 behind the edge with the full shutdown policy (Ch 8).

## ADR index

| ADR | Title | Chapter | Status |
|-----|-------|---------|--------|
| [ADR-002](docs/adr/ADR-002-terminate-tls-at-reverse-proxy.md) | Terminate TLS at a reverse proxy | 2 | Accepted, amended by ADR-006 |
| [ADR-006](docs/adr/ADR-006-edge-tls-termination-with-re-encryption.md) | Edge TLS termination with re-encryption to upstream | 6 | Accepted (implemented) |

## Session log

- **2026-11-25:** Found the book (Markdown source zip + PDF in `~/Downloads`).
  Extracted the Markdown into `references/handbook/`. Read the TOC, intro,
  Ch 0, the Pulsely brief, Appendix A, and every chapter's exercises section.
  Wrote `CLAUDE.md`, `ROADMAP.md`, and `PROGRESS.md`.
