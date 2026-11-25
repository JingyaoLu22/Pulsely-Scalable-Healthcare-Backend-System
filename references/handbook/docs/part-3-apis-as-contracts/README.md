# Part III — Designing APIs as contracts

**Goal.** Treat an API as a deliberately designed *contract* over HTTP — principles first (resources, idempotency, errors, versioning, pagination, rate limiting, integration security), then frameworks (Express, then NestJS) as *ergonomics over mechanics you already own*. Spring is the enterprise lens.

**Milestone.** You can design a versioned, validated, paginated, rate-limited API with secure webhooks; justify REST vs GraphQL vs gRPC for a given problem; and structure a maintainable service with a clean middleware pipeline and dependency injection.

**Pulsely increment.** v1 — the same contract reimplemented in Node/NestJS: versioning, validation, keyset-paginated chart timelines, rate limiting, and a signed inbound lab-result/eligibility webhook.

**Chapters**
10. [APIs as Contracts: REST, HTTP Semantics, Idempotency, Errors](ch10-apis-as-contracts-rest.md)
11. [API Evolution at Scale: Versioning, Pagination, Validation, Rate Limiting](ch11-api-evolution-versioning-pagination.md)
12. [Beyond REST: GraphQL, gRPC, Webhooks & Integration Security](ch12-beyond-rest-graphql-grpc-webhooks.md)
13. [Express From First Principles: the Middleware Pipeline](ch13-express-from-first-principles.md)
14. [NestJS, Dependency Injection & Application Architecture](ch14-nestjs-di-application-architecture.md)

