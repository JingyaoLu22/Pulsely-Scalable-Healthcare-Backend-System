# Pulsely: progress tracker

> Update this file at the end of every chapter (and before any session ends).
> It is the authoritative "where are we" record. Git tags are the snapshots.

## Current state

- **Current chapter:** Ch 3 (next)
- **Last verified checkpoint:** `chapter-02`
- **Pulsely stage:** v0 (raw `node:net` server, hand-parsed HTTP/1.1, in-memory store)
- **Lab services required right now:** none

## Chapter status

| Ch | Title | Status | Tag | Verification | Notes |
|----|-------|--------|-----|--------------|-------|
| 00 | How to Use This Book & Mindset Shift | ✅ done | `chapter-00` | answers checked against the chapter's invariants (no code by design) | race drill is proven empirically in Ch 17 |
| 01 | What a Backend Is & the Request's Journey | ✅ done | `chapter-01` | availability arithmetic checked (0.99^5 = 0.9510) | spine + charter in `docs/architecture/request-spine.md` |
| 02 | The Server as a Process | ✅ done | `chapter-02` | 33/33 vitest (5× stable); curl/nc/lsof experiments; before/after attack table | ADR-002 |
| 03 | OS & Runtime Fundamentals | pending | | | |
| 04 | I/O & Concurrency Models | pending | | | |
| 05 | Networking I: IP, TCP/UDP, DNS | pending | | | |
| 06 | Networking II: TLS, HTTP, Proxies | pending | | | |
| 07 | Node Event Loop & libuv | pending | | | |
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
npm run start:v0         # Pulsely v0 on 0.0.0.0:3000 (env: PORT, HOST, PULSELY_*_TIMEOUT_MS, PULSELY_MAX_BODY_BYTES, PULSELY_QUIET=1)
curl -s localhost:3000/patients/p-1001
```

Chapter labs live in `labs/chNN/` (see each chapter doc for commands).

## Open issues / known limitations (carried forward)

Deliberate v0 limitations, each with the chapter that resolves it:
- No TLS → Ch 6 (ADR-002). No graceful shutdown → Ch 3 (preview) / Ch 8.
- In-memory state that diverges across instances → shows up in Ch 6, fixed in Part IV.
- No authN/authZ/audit/tenancy → Ch 13/14, 32, 34. Vital field types unchecked → Ch 9.
- Ad-hoc `{error}` bodies → Ch 10 (problem+json). `Transfer-Encoding: chunked` → 501 until Ch 7 (`node:http`).
- Output backpressure ignored (slow-read) → Ch 5. No max-connections cap → Ch 3 (EMFILE).

## ADR index

| ADR | Title | Chapter | Status |
|-----|-------|---------|--------|
| [ADR-002](docs/adr/ADR-002-terminate-tls-at-reverse-proxy.md) | Terminate TLS at a reverse proxy | 2 | Accepted (implemented Ch 6) |

## Session log

- **2026-11-25:** Found the book (Markdown source zip + PDF in `~/Downloads`).
  Extracted the Markdown into `references/handbook/`. Read the TOC, intro,
  Ch 0, the Pulsely brief, Appendix A, and every chapter's exercises section.
  Wrote `CLAUDE.md`, `ROADMAP.md`, and `PROGRESS.md`.
