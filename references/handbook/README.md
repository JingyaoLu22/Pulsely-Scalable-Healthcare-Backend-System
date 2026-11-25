# Backend Engineering From First Principles

> **From basic backend to senior engineer — built up from the socket, one derivation at a time.**

A comprehensive, first-principles backend-engineering handbook: **45 chapters across 8 parts (~360,000 words)** plus four appendices, taking a developer — especially one pivoting into backend — from "I can write an endpoint" to a senior engineer who can design, build, operate, and *defend* a real distributed system.

**📖 Read it:** https://thevijayjoshi.github.io/backend-engineering-handbook/

## What's inside

- **Part I — Foundations:** the machine, the wire, the request lifecycle (sockets → OS → I/O → networking → TLS/HTTP)
- **Part II — The Node.js Runtime & JVM Contrast:** event loop, streams/memory/workers, TypeScript + Java concurrency
- **Part III — Designing APIs as Contracts:** REST, versioning/pagination, GraphQL/gRPC/webhooks, Express, NestJS
- **Part IV — Data & Storage:** relational + modeling, ACID/MVCC, storage internals, PostgreSQL, MongoDB, Redis, search
- **Part V — Distributed, Messaging, Realtime & Scale:** CAP/consensus, idempotency, queues, Kafka, realtime, performance
- **Part VI — Security, Reliability & Observability:** crypto, authN/authZ, resilience + SLOs, logs/metrics/traces
- **Part VII — Delivery:** testing, containers/12-factor, AWS, CI/CD + IaC
- **Part VIII — Synthesis:** architecture + ADRs, brownfield systems, system design, AI features, the capstone, interview/career

Every chapter follows the same nine-beat structure (problem → mental model → theory → under the hood → production → pitfalls → tradeoffs → security/scale → interview lens) and advances one running system, **Pulsely**, from a raw-socket server to a cloud-deployed, observable, distributed platform.

Primary lab: **Node.js / TypeScript** (Express, NestJS); **Java / Spring / JVM** as a comparative enterprise lens. The concepts are language-agnostic.

## Run the site locally

```bash
npm install
npm start            # dev server at http://localhost:3000
npm run build        # production build — also the link audit (onBrokenLinks: throw)
```

Pushes to `main` auto-build and deploy to GitHub Pages via [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).

---

Content © Vijay Joshi · CC BY-NC-SA 4.0 · Site code MIT.
