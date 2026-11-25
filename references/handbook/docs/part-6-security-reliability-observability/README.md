# Part VI — Security, identity, reliability & observability

**Goal.** Make the distributed system safe to expose and trustworthy to operate — *before* it ships. Security and cryptography fundamentals (including PII/compliance), authentication and authorization at scale, reliability engineering (resilience patterns, SLOs, DR), and observability (logs/metrics/traces, alerting, debugging). These concerns span every prior layer and must be designed in, not retrofitted.

**Milestone.** You can threat-model and secure a system; implement correct authN/authZ with multi-tenant isolation; design for failure with timeouts, retries, circuit breakers, and SLO/error budgets; and instrument, alert on, and debug a distributed system in production.

**Pulsely increment.** Secured & operable — OIDC login, rotating refresh tokens with a Redis denylist, RBAC, row-level multi-tenancy; resilience patterns; SLOs; OpenTelemetry logs/metrics/traces; a deliberately injected incident you debug and write up as a blameless postmortem.

**Chapters**
31. [Security & Cryptography Engineering](ch31-security-and-cryptography.md)
32. [Authentication & Authorization at Scale](ch32-authentication-and-authorization.md)
33. [Reliability Engineering: Resilience, SLOs, DR](ch33-reliability-engineering.md)
34. [Observability & Debugging in Production](ch34-observability-and-debugging.md)

