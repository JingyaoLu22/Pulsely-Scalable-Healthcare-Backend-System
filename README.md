# Pulsely

Pulsely is a connected-care healthcare backend (a lightweight ambulatory EHR,
remote patient monitoring, and revenue-cycle billing). This repo rebuilds it
**chapter by chapter** following Vijay Joshi's *Backend Engineering From First
Principles*, starting with a hand-rolled server on a raw TCP socket and ending
with an observable, distributed, cloud-ready platform.

> All data in this repository is **synthetic**. No real patient information, no
> real credentials.

## Navigating the repo

| Path | What it is |
|------|------------|
| `ROADMAP.md` | Chapter-by-chapter plan (Ch 0 to 44) taken from the book's exercises |
| `PROGRESS.md` | What is done, what is next, how to run it, ADR index |
| `CLAUDE.md` | Working rules for this project (also used by Claude Code) |
| `docs/chapters/` | One document per chapter: concepts, implementation, evidence, exercises |
| `docs/adr/` | Architecture Decision Records |
| `docs/architecture/` | Diagrams and design docs |
| `api/openapi.yaml` | Pulsely's HTTP contract (OpenAPI 3.1, design-first, from Ch 10); `npm run lint:api` |
| `api/graphql/` | The GraphQL contract (SDL) and the registered (persisted) operations (Ch 12) |
| `proto/` | The internal gRPC contract (`pulsely.orders.v1`) and its published wire baseline (Ch 12); `npm run gen:proto` |
| `references/` | The book's Markdown source (CC BY-NC-SA 4.0), kept apart from the code |

Each completed chapter is a git tag, so any stage can be checked out on its own:

```bash
git tag -l 'chapter-*'      # list snapshots
git checkout chapter-02     # see Pulsely v0 as it was at the end of Ch 2
```

## Pulsely's evolution

| Stage | Chapters | What Pulsely is |
|-------|----------|-----------------|
| v0: raw socket | 1–6 | HTTP/1.1 parsed by hand over `net`, behind a TLS-terminating proxy |
| v1: runtime + framework | 7–14 | Node `http`, then Express, then NestJS; versioned, validated, paginated, rate-limited |
| persistence | 15–22 | Postgres clinical core, Mongo RPM firehose, Redis, search index |
| distributed | 23–30 | Outbox, idempotent consumers, Kafka clinical events, realtime alerts |
| secured & operable | 31–34 | OIDC, RBAC, RLS, resilience, SLOs, OpenTelemetry, audit log |
| shipped | 35–38 | Test suite, containers, IaC, CI/CD |
| capstone | 39–44 | Design doc, ADR library, brownfield, drills |

See `PROGRESS.md` for the current stage and how to run it.
