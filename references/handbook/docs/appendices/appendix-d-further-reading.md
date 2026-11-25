# Appendix D — Curated Further Reading

> A short, opinionated list — every entry earns its place, with a one-line note on *why* and *when* to read it. Read these *after* the relevant part, when you want to go deeper than a handbook chapter can.

## Foundations & networking ([Part I](../part-1-foundations/README.md))
- ***Computer Systems: A Programmer's Perspective* (Bryant & O'Hallaron)** — the OS/memory/I/O foundations under Ch 3–4, in depth.
- ***High Performance Browser Networking* (Ilya Grigorik)** — free online; the definitive practical guide to TCP, TLS, and HTTP/1–3 (Ch 5–6).
- **"The Fallacies of Distributed Computing"** — the eight assumptions that bite every backend engineer; read once, remember forever.
- **Cloudflare's blog (networking/TLS posts)** — the clearest writing anywhere on how the wire actually behaves.

## Runtime ([Part II](../part-2-node-runtime/README.md))
- **Node.js docs: the Event Loop, Timers, and `process.nextTick`** — the canonical source for Ch 7.
- **"Don't Block the Event Loop"** (Node.js guides) — the one-pager every Node engineer should internalize.
- **V8 blog (GC, hidden classes)** — for the memory/performance material in Ch 8.
- **Java Concurrency in Practice (Goetz et al.)** — the thread-per-request world Ch 9 contrasts against.

## APIs ([Part III](../part-3-apis-as-contracts/README.md))
- **RFC 9110 (HTTP Semantics)** and **RFC 9457 (Problem Details)** — the contracts behind Ch 10.
- **gRPC and GraphQL official docs** — for the Ch 12 decision framework.
- **Stripe API reference** — the gold standard for idempotency keys, pagination, and webhook signing done right.
- **NestJS docs** — for Ch 14's DI and module model.

## Data ([Part IV](../part-4-data-and-storage/README.md))
- **⭐ *Designing Data-Intensive Applications* (Martin Kleppmann)** — the single most important book adjacent to this one; read it after Parts IV–V.
- **The PostgreSQL manual** (Indexes, MVCC, Performance Tips chapters) — surprisingly readable; the source for Ch 18–19.
- ***Database Internals* (Alex Petrov)** — B-trees, LSM-trees, and storage engines in depth (Ch 18).
- **MongoDB data-modeling guides** and the **Redis docs** — for Ch 20–21.

## Distributed systems & scale ([Part V](../part-5-distributed-and-scale/README.md))
- **The Raft paper ("In Search of an Understandable Consensus Algorithm")** + **raft.github.io** visualization — Ch 24.
- **Kafka design docs** — the log abstraction from the source (Ch 27).
- **Marc Brooker's blog** (timeouts, retries, backoff) — the best practical writing on resilience math (Ch 30, 33).
- **"Exactly-once" Kafka write-ups** — to cement the delivery-vs-processing distinction from Ch 25.

## Reliability, security & observability ([Part VI](../part-6-security-reliability-observability/README.md))
- **⭐ The Google SRE Book and SRE Workbook** (free online) — SLOs, error budgets, and on-call; the source for Ch 33.
- **OWASP Top 10 and the OWASP ASVS** — the security checklist behind Ch 31.
- **OAuth 2.0 / OIDC specs** and **"OAuth 2.0 Simplified" (Aaron Parecki)** — for Ch 32.
- **OpenTelemetry docs** and **Honeycomb's observability writing** — for Ch 34.

## Delivery & cloud ([Part VII](../part-7-delivery/README.md))
- **The Twelve-Factor App** (12factor.net) — short, foundational; Ch 36.
- **AWS Well-Architected Framework** — the lens for Ch 37.
- **Terraform docs / "Terraform: Up & Running" (Yevgeniy Brikman)** — for the IaC in Ch 38.
- **"Accelerate" (Forsgren, Humble, Kim)** — the data behind why CI/CD and small batches win.

## Architecture, design & career ([Part VIII](../part-8-synthesis/README.md))
- **⭐ *A Philosophy of Software Design* (John Ousterhout)** — the clearest book on complexity and cost-of-change (Ch 39).
- **"Domain-Driven Design Distilled" (Vaughn Vernon)** — DDD-lite without the 500 pages (Ch 39).
- **"Working Effectively with Legacy Code" (Michael Feathers)** — characterization tests and safe change (Ch 40).
- **System-design write-ups** (the "System Design Primer" repo; engineering blogs from large products) — for Ch 41.
- **Anthropic / OpenAI API docs and "Building Effective Agents"** — for the LLM-integration patterns in Ch 42.
- **Levels.fyi and your target companies' engineering-levels guides** — to calibrate the leveling rubrics in Ch 44.

---

← Back to [Master TOC](../intro.md)
