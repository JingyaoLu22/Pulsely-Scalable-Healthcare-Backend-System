# ADR-014: Layering vs hexagonal boundary for Pulsely

- **Status:** Accepted (Ch 14)
- **Date:** 2026-11-29
- **Implemented in:** `src/modules/*` (use cases, ports, adapters; framework-free except `*.module.ts`), `src/nest/` (container, guards, pipes, filter, entry point), `src/modules/compose.ts` (the hand-wired root the other two transports still use)
- **Guarded by:** `tests/nest/ch14-architecture.test.ts` (routes = contract, policy parity, deny by default, explicit injection, inward-only imports), `tests/nest/ch14-claims-hexagonal.test.ts`, `tests/v1/contract.test.ts` (OpenAPI conformance on node:http, Express **and** Nest)
- **Evidence:** `docs/chapters/evidence/chapter-14/` (`module-graph.txt`, `cycle-drill.txt`, `scope-drill.txt`, `erasure-drill.txt`, `config-fail-fast.txt`, `edge-drill.txt`, `transport-bench.txt`, `boot-time.txt`, `ch14-tests.txt`)
- **Amends:** ADR-013 (the edge's service is now Nest; Express keeps its pipeline as a tested transport); ADR-010 (two problem types: `encounter-not-signed`, `encounter-signed`)

## Context

At the end of Ch 13 every use case lived inside an HTTP handler (`src/v1/resources.ts`).
The handler parsed the request, applied the clinical and billing rules, called the
clearinghouse stub, wrote to the store and shaped the response. Two symptoms, the
book's §1 exactly:

- **The billing rule could not be unit-tested.** Testing "a claim needs a signed
  encounter" meant standing up the HTTP stack, the in-memory stores and the
  clearinghouse stub. And the rule did not exist yet: Pulsely billed unsigned visits.
- **The composition root kept growing** (`bootstrap.ts` + `createV1` + `createExpressApp`).
  Every new collaborator touched three files. Nothing but `bootstrap.ts`'s closer
  list owned shutdown order.

Ch 14 brings a DI container (NestJS). The question this ADR answers is the book's:
**where does the framework/domain seam sit, and which modules pay for ports?**

## Decision

**1. Asymmetric architecture, by volatility and value.**

| module | style | why |
|---|---|---|
| **Claims** | **hexagonal**: 4 ports (`ClaimRepository`, `ClearinghouseGateway`, `EncounterLedger`, `Notifier`), domain errors, symbol tokens | the money rules (signed-before-billed, rendering provider only); two external partners that change or go dark (clearinghouse, messaging); storage moves to Postgres in Part IV |
| Patients, Search, Encounters, Scheduling, Orders, Alerts, Worklist | **plain layered**: controller → service → store, the service throws registry `ProblemError`s | thin rules over one store; no second adapter is foreseeable before Part IV. Worklist is a read projection (GraphQL, Ch 12) |
| Core, Platform, Ops | infrastructure | config, the runtime and its closers; the cross-cutting kernel (limiter, problem chokepoint, metrics); ops and v0 routes |

**2. The seam.** The domain (`src/v1/domain/*`, `src/modules/claims/domain/*`) and
the use cases (`*.service.ts`, `claims/application/*`) are plain TypeScript. Classes
take their collaborators through the constructor and import no framework, no
adapter and no HTTP (fitness test 5). Nest appears only in `*.module.ts`
(providers, controllers) and `src/nest/`. The same use-case classes are therefore
built by the Nest container **and** by `src/modules/compose.ts` for the node:http
and Express transports. One rule, three transports, one conformance test.

**3. Injection rules.**
- Every constructor parameter is injected **explicitly** (`@Inject(token)`).
  `emitDecoratorMetadata` stays off: tsx/esbuild and vitest cannot emit
  `design:paramtypes`, so injection by type would wire in `dist/` and silently
  inject `undefined` in development and tests. Measured: the app boots, and the
  first request is a 500 (`erasure-drill.txt`). Fitness test 4 enforces the rule.
- Ports and plain values are bound to **symbol tokens**. Use cases and adapters are
  bound with `useFactory` + `inject`, because they carry no decorators.
- **Singletons, stateless.** Who is asking is an argument, never a field. No
  request-scoped provider exists (`scope-drill.txt`: request scope cost 47× throughput,
  and a stateful singleton answered 99/200 requests for the wrong clinician).
- No cycles. Claims depends on Encounters through its own `EncounterLedger` port,
  and Encounters imports nothing of Claims. `forwardRef` is not used
  (`cycle-drill.txt`).

**4. The pipeline in Nest's fixed slots.**
- **Middleware:** Ch 13's links (request id → helmet → CORS → access log).
- **Guards**, global, in order: rate limit (labels the route, flags the alias) →
  `AuthGuard` reading `@Roles` (deny by default: no `@Roles`/`@Public` is a 500) →
  negotiation (406).
- **Pipes:** strict zod query (400); body read **after** the guards
  (413 / 415 / 400 / 422).
- **Controller.**
- **Filter:** `ProblemFilter` → the shared problem+json chokepoint. Claims domain
  errors are mapped in one table (`claims/http/problems.ts`).

Creates (`POST /encounters`, `POST /claims`) validate their body in the pipe.
Replacements (`PUT`) take the raw body and evaluate resource existence and
`If-Match` first (RFC 9110 §13.2.2).

**5. Config fails at boot.** `ConfigModule` parses the environment (zod, ADR-009)
while the container is being built. With `NODE_ENV=production`, a missing
`PULSELY_CURSOR_SECRET` or webhook secret, or any lab switch, is fatal (exit 78,
every problem listed). In development the same gaps stay warnings.

**6. Nest is the service behind the edge** (ADR-006 upstream, ADR-013's
`pulsely-api.internal`). The node:http and Express transports stay. They share every
use case and are conformance-tested, so the transport is replaceable and the
comparison stays measurable. They are frozen: new HTTP features land in Nest first,
and the others follow only while parity costs less than it teaches (revisit in Ch 15).

## Alternatives considered

- **Uniform hexagonal everywhere: rejected.** It would give Patients, Search,
  Orders, Scheduling and Alerts each a repository port, an adapter and a token, for
  modules that have one store, no external partner and rules thin enough to read
  in one screen. That is about 20 more files and a token registry nobody can
  navigate. Every test of a read endpoint would fake a port that will never have a
  second implementation. The ceremony buys swappability nobody needs and costs
  onboarding time every week. The test that justifies ports, "the rule without the
  infrastructure", has no rule to protect in those modules. When a plain module
  grows a volatile dependency (Search → a search engine in Ch 22; Alerts → realtime
  delivery in Ch 28), it gets a port then. The asymmetry is reviewed per module,
  not decided once.
- **Uniform plain layering (Claims included).** Rejected: the signed-before-billed
  test would need a store and a clearinghouse, and a clearinghouse or messaging
  outage would have no seam to contain it. Measured: the Notifier port lets a
  messaging failure leave the submitted claim intact.
- **class-validator DTOs + global `ValidationPipe` (the book).** Rejected: the
  schemas are zod since Ch 9 (one source for three transports and the conformance
  test). A global pipe also finds a parameter's DTO through `design:paramtypes`,
  which this toolchain does not emit. Nest 12's `StandardSchemaValidationPipe`
  (zod-compatible) was considered. It runs before param-scoped pipes, so it cannot
  validate a body that a pipe reads after the guards, and its errors are not the
  registry's problem documents.
- **`emitDecoratorMetadata` + type-based injection.** Rejected: works only under
  `tsc` emit; silently broken under tsx/vitest (measured).
- **`forwardRef` for the Claims ⇄ Encounters relationship.** Rejected: it boots,
  but a constructor that uses its dependency meets a half-built object (measured
  TypeError). The port removes the cycle instead of hiding it.
- **Retire the node:http and Express transports now.** Deferred: they are the Ch 7
  and Ch 13 artifacts, they cost little while the use cases are shared, and they
  give the framework-cost measurements their baseline.

## Consequences

- **Measured costs** (`transport-bench.txt`, `boot-time.txt`): per request, Nest is
  indistinguishable from the Ch 13 Express pipeline (14.8–14.9k vs 14.6–14.9k rps,
  both ~15% under node:http). At boot it costs ~115 ms more (median 286 ms vs 171 ms
  Express, 150 ms node:http).
- **Deploy safety holds** (`edge-drill.txt`): rolling restart of both Nest instances
  under load, 325,923 requests, 0 non-200, 0 dropped, both drained, exit 0. After the
  HTTP drain the container's shutdown hook closes the runtime.
- **Two architectures in one codebase.** Reviewers must know which module is which;
  the table above and the fitness tests are the reference.
- **A token registry** (`src/nest/tokens.ts`, `claims/domain/ports.ts`). Symbol
  tokens make one Nest 12.5.0 bug likely to bite: a cycle between symbol-token
  providers reports `Cannot convert a Symbol value to a string` instead of the
  cycle (`cycle-drill.txt`).
- **Contract 1.3.0:** `POST /encounters/{id}/signature` (If-Match); claims require
  a signed encounter (409); a signed note is locked (409). A behavioural change for
  billing clients, announced in the spec as closing a compliance hole.
- The domain is portable. The same `ClaimService` runs under three transports
  today, and could run under a queue consumer (Part V) unchanged.

## Status

Accepted and implemented in Ch 14. Revisit: Ch 15–19 (the Postgres
`ClaimRepository` adapter; a repository port for Encounters if its rules grow),
Ch 22 (Search gets a port when a search engine arrives), Ch 26–28 (Notifier
adapters: a queue, realtime alerts), Ch 32 (`AuthGuard` on real identities and
roles), Ch 39 (whether Claims becomes its own service: the port boundary is where
it would split).
