# Chapter 14: NestJS, Dependency Injection & Application Architecture

> **Book source:** `references/handbook/docs/part-3-apis-as-contracts/ch14-nestjs-di-application-architecture.md` · **Tag:** `chapter-14`
> **Pulsely stage:** **v1 restructured into Nest modules.** The use cases moved out of the HTTP handlers into framework-free services (`src/modules/*`). The Nest container builds them (`npm run start:nest`, now the service behind the edge). Claims is hexagonal (four ports, domain errors, signed-before-billed). Auth is a guard reading `@Roles`; input is validated by pipes after the guards; config fails at boot. The node:http and Express transports run the same use cases. OpenAPI 1.3.0, ADR-014.

## 1. Learning objectives

- Tell **dependency injection** (being handed your collaborators) from **dependency
  inversion** (arrows point toward the stable rule), and the container from the principle.
- Draw the **rings**: domain → use cases → ports the inside owns → adapters at the
  edge. Make the domain unit-testable with every port faked.
- Map every Nest slot onto the Express pipeline of Ch 13: middleware → guards →
  interceptors → pipes → controller → filter. Know why **guards run before pipes**.
- Scope discipline: stateless singletons; why request scope bubbles; why a
  stateful singleton leaks PHI across requests.
- The TypeScript **erasure tax**: why ports need tokens.
- Fail at boot, not under load.

## 2. Core concepts (in my own words)

- **A handler that summons its collaborators can't be tested apart from them.** The
  fix is not a framework: `new ClaimService(repo, gateway, ledger, notifier, clock)`
  is already DI. The container only automates building that graph once and owning
  its lifetimes (who closes the pool, in what order).
- **Ports are owned by the inside.** Pulsely defines what "submit a claim to the
  clearinghouse" means (`ClearinghouseGateway`); the vendor's SDK is made to fit it.
  The arrow from the vendor points *in*.
- **A module is a boundary with a public API.** What a module doesn't export, no one
  else can inject. The first boot of Pulsely's Nest app failed exactly so
  (`Nest can't resolve dependencies of the Symbol(Kernel) (…, ?, …)`: SchedulingModule
  had not exported its service).
- **Order is a security property, now fixed by the framework.** Ch 13 kept the order
  in an array someone could reorder (and tests to catch it). Nest's slots are fixed:
  guards always run before pipes. Pulsely moved body *reading* into the pipe slot, so
  an unauthenticated request's body is never read at all.
- **Type erasure decides how injection works.** The container can only find what
  exists at runtime: a class, a symbol, a string. An interface is gone after `tsc`.
  On this toolchain even class *parameter types* are gone (no `design:paramtypes`
  under tsx/vitest), so Pulsely injects everything by an explicit token.
- **Scope:** a singleton is built once and shared. Anything per-request on it is a
  leak; anything request-scoped under it drags it into request scope.

## 3. What existed / what this chapter changes / what stays deferred

- **Existed (Ch 13):** the v1 contract served by the node:http dispatcher and by an
  ordered Express pipeline, both mounting the same HTTP handlers (`resources.ts`), in
  which the rules lived. A hand-wired composition root (`bootstrap.ts`). The edge
  served the Express service. Claims could be billed for unsigned encounters.
- **This chapter adds:**
  - **Use cases, framework-free** (`src/modules/<feature>/*.service.ts`):
    Patients, Search, Encounters, Scheduling, Orders, Alerts, plus the hexagonal
    Claims (`domain/ports.ts`, `domain/errors.ts`, `application/claim.service.ts`,
    `infra/adapters.ts`, `http/{problems,submit,webhook-intake}.ts`).
    `src/modules/compose.ts` hand-wires them for the node/Express transports;
    `resources.ts` became a thin adapter.
  - **Encounter signing** (domain + contract 1.3.0):
    `POST /v1/encounters/{id}/signature` with If-Match; claims require a signed
    encounter (409 `encounter-not-signed`); a signed note is locked (409
    `encounter-signed`); the first claim moves `signed → billed`; `signedAt` on the
    Encounter DTO.
  - **The Nest service** (`src/nest/`, `src/modules/*/*.module.ts`, `npm run start:nest`):
    - ConfigModule (fail-fast) and CoreModule (runtime via `useFactory`, shutdown
      owner); feature modules; Platform (the shared kernel); Worklist (GraphQL);
      Ops (catch-all).
    - Global guards: rate limit → `@Roles` → negotiation.
    - Pipes: `@ValidQuery`, `@JsonBody`, `@RawBody`.
    - `ProblemFilter`.
  - **Production fail-fast** (`env.ts`): `NODE_ENV=production` refuses to boot
    without the cursor and webhook secrets, or with lab switches on.
  - `bootstrap.ts` split into `buildRuntime()` + `boot()`.
  - The edge (`compose.yaml`) now runs `dist/src/nest/main.js`.
  - Labs: `erasure-drill`, `cycle-drill`, `scope-drill`, `module-graph`, `boot-time`;
    tests in `tests/nest/`; the conformance test runs on node, express **and** nest.
- **Stays deferred:**
  - a Postgres `ClaimRepository` adapter (Part IV);
  - real identities and roles behind `@Roles` (Ch 32);
  - v0's own routes as contract resources (still delegated; §10);
  - interceptors beyond the access log (Ch 34: tracing/metrics);
  - a Notifier that reaches a person (Ch 28).

## 4. Implementation details

### Files created or modified

| Area | Files |
|---|---|
| use cases (framework-free) | `src/modules/{patients,search,encounters,scheduling,orders,alerts}/*.service.ts`, `src/modules/shared/{errors,paging,clock}.ts`, `src/modules/compose.ts` |
| Claims (hexagonal) | `src/modules/claims/domain/{ports,errors}.ts`, `application/claim.service.ts`, `infra/adapters.ts`, `http/{problems,submit,webhook-intake}.ts`, `claims.module.ts` |
| Nest | `src/nest/{tokens,config.module,core.module,platform.module,ops.module,app.module,create,main}.ts`, `src/nest/http/{route,guards,pipes,problem.filter,contract}.ts`, `src/modules/*/*.module.ts` |
| domain + contract | `src/v1/domain/encounters.ts` (sign, lock, billed), `src/v1/domain/actors.ts`, `src/lib/problem.ts` (2 types), `src/v1/contracts/encounters.ts` (`signedAt`), `api/openapi.yaml` 1.3.0 |
| other transports | `src/v1/resources.ts` (thin adapter), `src/v1/app.ts` (`services`, `deprecations` options; domain-error mapping at the chokepoint), `src/v1/bootstrap.ts` (`buildRuntime`), `src/v1/env.ts` (`NODE_ENV`, production rules), `src/express/app.ts` (`crossCuttingLinks`, `requestIdOf`, `setRouteLabel`) |
| infra | `infrastructure/edge/{compose.yaml,envoy.yaml}`, `tsconfig.json` (`experimentalDecorators`) |
| labs | `labs/ch14/{erasure-drill,cycle-drill,scope-drill,module-graph,boot-time}.ts`; Ch 10/12 labs sign before billing; Ch 13 edge drill + transport bench extended |
| tests | `tests/nest/ch14-{claims-hexagonal,pipeline,architecture,config,di-drills}.test.ts`, `tests/helpers/v1-server.ts` (`'nest'` transport, `signedEncounter`), updated claim-creating tests |

### Architecture: the module graph (drawn before the code; checked against the container in `module-graph.txt`)

```
                    ConfigModule ──CONFIG──▶ CoreModule (global): OPTIONS, stores, cursors, idempotency,
                                              deprecations, webhook receiver, clock, log, RUNTIME (+ shutdown)
   PatientsModule ◀── SearchModule
        ▲   ▲
        │   └────── SchedulingModule
        └────────── EncountersModule ◀──┐
   OrdersModule      AlertsModule ◀─────┤
                                        │
                           ClaimsModule ─┘  (hexagonal: CLAIM_REPOSITORY, CLEARINGHOUSE_GATEWAY,
                                              ENCOUNTER_LEDGER → EncountersService, NOTIFIER → AlertsService)
   PlatformModule (KERNEL = createV1({ services })) ◀── imports every service-exporting module
   WorklistModule (POST /graphql) ──▶ Platform        OpsModule (catch-all, LAST) ──▶ Platform
   AppModule: global guards [RateLimit → Auth(@Roles) → Negotiation], ProblemFilter, middleware (Ch 13 links)
```

No arrow points back at Claims: Encounters never imports it (that would be the
cycle `cycle-drill.txt` shows). The rings inside Claims:

```
 inbound adapters   ClaimsController · ClaimWebhookController · resources.ts (node/Express)
 use case           ClaimService(repo, gateway, ledger, notifier, clock, log)
 ports (owned)      ClaimRepository · ClearinghouseGateway · EncounterLedger · Notifier   + domain errors
 domain             Claim, draftClaim/markSubmitted, isBillable (signed-before-billed)
 outbound adapters  InMemoryClaimRepository · StubClearinghouseAdapter · EncountersLedgerAdapter · AlertsNotifierAdapter
```

### Code walkthrough (non-obvious decisions)

- **Use cases are plain classes, wired by `useFactory`.** They carry no decorators,
  so the node and Express transports can import them without `reflect-metadata`,
  and the domain ring stays framework-free (fitness test 5). The book's
  `useClass: ClearinghouseAdapter` needs `@Injectable` + `@Inject` on the adapter;
  `useFactory` + `inject` binds a plain class to a token instead.
- **One service graph for the kernel and the controllers.** `PlatformModule` builds
  the shared kernel (`createV1`) from the *container's* instances. The kernel holds
  the limiter, the problem chokepoint, metrics, ops routes, GraphQL and the v0
  delegate. So `/metrics`, the alert inbox and the stores are the same objects the
  controllers use. `CoreModule` normalises the options once (one clinical store,
  one inbox, one deprecation tracker).
- **Bodies are read in the PIPE slot.** `@JsonBody(schema)` and `@RawBody()` read the
  capped body, then check media type and JSON, then the strict zod schema. Pipes run
  after guards, so a 401 never reads a byte of body. Measured: an anonymous POST
  that never finishes its body gets an immediate 401 from Nest; Ch 13's Express
  stack waits for the bytes (`ch14-pipeline.test.ts`).
- **Creates validate in the pipe; replacements don't.** For `PUT`, the resource
  (404) and `If-Match` (428/412) outrank the content (RFC 9110 §13.2.2), so `PUT`
  takes `@RawBody()` and parses after the preconditions. For `POST /claims`, the pipe
  rejects an overposting body *before* the idempotency key is registered: the same
  key stays free for the honest retry. The node transport still stores a 422 under
  the key (Ch 10 semantics); §12 records the difference.
- **Schemas travel wrapped, under `spec`.** Nest treats a decorator argument with a
  `.transform` method as a pipe (every zod schema has one), and Nest 12 reads
  `{ schema }` as Standard-Schema options. Both swallowed the schema before the
  factory saw it; both were found by the 500s they caused.
- **Deny by default.** A handler with neither `@Roles` nor `@Public` throws in
  `AuthGuard`, and fitness test 3 fails the build first. Mutation-checked: dropping
  one `@Roles` turns tests 2 and 3 red.
- **The catch-all comes last.** `OpsModule`'s `@All('{*path}')` follows the node
  dispatcher's precedence: a 405 for a known contract path with another method;
  `/graphql` 405; the ops routes; v0 routes; otherwise 404.
- **Shutdown has an owner.** `main.ts` runs ADR-008's drain on SIGTERM, then
  `app.close()`. `RuntimeResources.onApplicationShutdown` then closes the sweeper,
  gRPC channel, pools and Postgres pool, in order.

## 5. How to reproduce

```bash
npm install && npm run build
npm run start:nest                                   # the Nest service (same env as start:v1/start:express)
NODE_ENV=production npm run start:nest               # exit 78 without PULSELY_CURSOR_SECRET + webhook secret
npx vitest run tests/nest                            # Ex 2–5 and the fitness tests
npx tsx labs/ch14/erasure-drill.ts                   # type erasure on this toolchain
npx tsx labs/ch14/cycle-drill.ts                     # Ex 5a
npx tsx labs/ch14/scope-drill.ts                     # Ex 5b (needs npm run build: uses the loadgen)
npx tsx labs/ch14/module-graph.ts                    # Ex 1, as the container built it
npx tsx labs/ch14/boot-time.ts                       # boot cost per transport
bash labs/ch13/transport-bench.sh                    # per-request cost: node:http vs Express vs Nest
sh infrastructure/edge/certs/make-certs.sh && bash labs/ch13/edge-drill.sh   # Nest behind the edge
```

## 6. Verification & results (raw output in `evidence/chapter-14/`)

- `npm test`: **333/333**, three consecutive runs. Typecheck, build, Spectral (1.3.0),
  contract guard, proto guard and the boundary-audit ratchet (risk surface 0) are clean.
- The OpenAPI conformance suite passes on **all three transports** (every operation,
  every documented status observed, bodies schema-valid, the 429/503 sweeps).

### Ex 1: modules (`module-graph.txt`)

The container's graph matches the drawing. The first boot failed with the book's
pitfall #1, verbatim (`unresolved-dependency.txt`): `Nest can't resolve
dependencies of the Symbol(Kernel) (Symbol(V1Options), …, ?, …). Please make sure that
the argument SchedulingService at index [4] is available in the PlatformModule
module.` Fix: SchedulingModule exports its service.

### Ex 2: Claims, hexagonal (`ch14-claims-hexagonal.test.ts`)

`Test.createTestingModule({ providers: CLAIMS_USE_CASE })` overrides all four port
tokens with fakes. Results:

- An unsigned encounter is refused (`EncounterNotSignedError`) with nothing
  transmitted, stored, billed or notified. **The rule evaluates in 1.2–1.4 ms**
  across runs (first call, JIT-cold).
- The happy path transmits once, stores, marks the encounter billed and notifies.
- The check order is unknown → 403 → 409, all before any clearinghouse call.
- A notifier outage leaves the submitted claim intact.

### Ex 3: guards and pipes (`ch14-pipeline.test.ts`)

- `@Roles`: no session → 401; a partner on a clinician route → 403; a partner on
  `@Roles('clinician','partner')` → 200.
- An anonymous `?sort=bogus` gets 401, never the 400 that names the sort keys.
- **Overposting.** The payload `{…, status:'paid', clearinghouseRef:'CH-FORGED',
  paidAmountCents:1, totalCents:1}` gets 422 `unrecognized_keys` before the handler:
  0 clearinghouse submissions, 0 claims. The honest request with the same key then
  succeeds as new.
- The Ch 13 order invariants hold under Nest's slots:
  - errors are problem+json with no stack, carrying CSP and X-Request-Id;
  - a 401 is rate-limited (429 after 3 tokens);
  - a pipe's 413 carries the id;
  - the access log sees 200/401/404;
  - a preflight is 204 with no rate-limit charge;
  - HEAD on an ops GET is 405.

### Ex 4: fail-fast config (`config-fail-fast.txt`, `ch14-config.test.ts`)

```
[config] invalid environment:
  - PULSELY_CURSOR_SECRET: required: a per-process secret makes every instance reject the others' cursors (NODE_ENV=production)
  - PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET: required: without it the claim webhook answers 503 to the payer (NODE_ENV=production)
exit code: 78
```

**The contrast, measured.** In development the same service boots,
`/v1/appointment-slots` is 200, and the first clearinghouse callback gets **503**.
That is the late, route-specific failure the boot check moves to deploy time.

### Ex 5: the two DI failures (`cycle-drill.txt`, `scope-drill.txt`, `ch14-di-drills.test.ts`)

```
A1. Claims ⇄ Encounters, symbol tokens → Nest refuses to build the graph
     Cannot convert a Symbol value to a string   ← Nest's own message crashed
A2. Claims ⇄ Encounters, string tokens → A circular dependency has been detected inside "EncounterRecords". …
B.  class tokens   → refused before Nest runs: TS2449 at compile time, "Cannot access 'Billing' before initialization" at runtime
C.  forwardRef     → boots; a constructor that uses its dependency: TypeError: Cannot read properties of undefined (reading 'status')
D.  fix (Claims owns an EncounterLedger port) → boots
```

```
singleton rps= 24167  p50=0.58ms  p99=1.43ms   index built 1×     · controller built 1×              wrong-clinician answers: 0/200
bubbled   rps=   517  p50=28.35ms p99=64.09ms  index built 3317×  · controller built 3317× (3317 req) wrong-clinician answers: 0/200
leaky     rps=  6254  p50=2.27ms  p99=5.03ms   index built 1×     · controller built 1×              wrong-clinician answers: 99/200
```

Request scope bubbled into the hot singleton cost **47×** throughput: the
2,000-patient index was rebuilt for every request, even for `/stats`, which never
touches it. The stateful singleton answered **99 of 200** concurrent requests with
the other clinician's identity. (Its rps reflects the drill's deliberate 0–3 ms
await, not scope.) The fix in both cases is the stateless singleton with the
clinician passed as an argument.

### Type erasure (`erasure-drill.txt`)

```
design:paramtypes on ByTypeController: undefined
the app booted: true
A. injection by type     GET /by-type  → 500 {"statusCode":500,"message":"Internal server error"}
B. explicit @Inject      GET /by-token → 200 {"now":42}
```

TypeScript 7's own emit *does* write `__metadata("design:paramtypes", [Clock])`
(checked by compiling the probe with `emitDecoratorMetadata`). So type-based
injection would work in `dist/` and fail in dev and tests: the rule is explicit
`@Inject` everywhere (fitness test 4, mutation-checked).

### Costs and deploy safety

| | node:http | Express (Ch 13) | Nest |
|---|---|---|---|
| rps, `GET /v1/appointment-slots`, 3 rounds | 17,565 / 17,425 / 17,492 | 14,899 / 14,656 / 14,566 | 14,801 / 14,919 / 14,933 |
| p50 | 0.81–0.82 ms | 0.98–0.99 ms | 0.96–0.98 ms |
| boot, compiled, median of 7 | 150 ms | 171 ms | 286 ms |

Per request, Nest costs nothing measurable over the Express pipeline it runs on.
It pays at boot (+115 ms).

Behind the edge (`edge-drill.txt`):

- every probe matches Ch 13, plus `POST /v1/claims` on an unsigned encounter → 409;
- a cursor minted by app1 verifies on app2;
- **rolling restart under 32 TLS clients: 325,923 requests, 0 non-200, 0 dropped**;
  both instances drained and exited 0.

## 7. Exercise solutions

1. **Feature modules.** Patients, Search, Encounters, Scheduling, Orders, Alerts,
   Claims and Worklist, plus Core and Config. Pulsely also has Orders (Ch 11), and
   two infrastructure modules: Platform (the shared kernel) and Ops (catch-all).
   Drawn first (§4), then verified from the container (`module-graph.txt`).
2. **Hexagonal Claims.** Four ports defined by the domain, symbol tokens, adapters
   bound in the module (`CLAIMS_USE_CASE`), and the fast test with every port faked
   (§6). The book's `PrismaClaimRepository` is `InMemoryClaimRepository` until Part IV
   brings Postgres (§12). The rule needed the encounter to be signable, so signing
   was implemented end to end.
3. **Auth and validation in Nest.** `AuthGuard` reads `@Roles` via the `Reflector`
   (deny by default). Per-parameter strict zod pipes act as the input boundary.
   Overposting is rejected with 422 before the handler (§6).
4. **Fail-fast `ConfigModule`.** Parsed while the container is built; production
   rules; exit 78. Contrasted with the development 503 (§6).
5. **The DI failures, fixed the right way.**
   - The cycle: inverted through a port, not `forwardRef`.
   - Scope bubbling and the stateful singleton: fixed by a stateless singleton and
     an explicit argument, not by escalating scope (§6).
6. **ADR-014:** `docs/adr/ADR-014-layering-vs-hexagonal-boundary.md`.

## 8. Common pitfalls (observed)

- **"Nest can't resolve dependencies of X (…, ?, …)"**: a module didn't export its
  service. It happened on the first boot.
- **A zod schema passed to a param decorator is taken for a pipe** (it has
  `.transform`). In Nest 12, `{ schema }` is taken for Standard-Schema options. Both
  silently dropped the schema (500s), so it is now wrapped under another key.
- **Type-based injection under tsx/vitest injects `undefined`** and the app still
  boots. The failure moves to the first request.
- **Nest 12.5.0 bug:** a cycle between symbol-token providers reports `Cannot
  convert a Symbol value to a string` (`injector.js:89` interpolates the token).
  The real diagnosis appears only with string tokens.
- **forwardRef "fixes" a cycle into a half-built object** (TypeError in a
  constructor).
- **Request scope is contagious:** a handler that never uses the request-scoped
  dependency still rebuilds it (the `/stats` call counted).
- **Our own test count:** the bubbling test expected 25 rebuilds; there were 26.
  The `/stats` request rebuilt the index too, which is the point of the test.
- **A Ch 13 test was flaky, and the 3× run caught it.** An over-cap FHIR upload gets
  its 413 while the client is still writing; the client sometimes saw `EPIPE`
  instead (1 of 8 repeats). The server's ruling was right. The test now accepts the
  413 or a cut connection, and checks the server's own access-log line (10/10 since).
- **Nest's exception handler printed a stack trace above the `[config]` lines.** The
  logger is now silent while the container builds; the caller reports once.

## 9. Engineering trade-offs

- **Container vs hand-wired root.** The container gives lifetimes and shutdown order,
  module boundaries the framework enforces, and override-per-token testing. It costs
  ~115 ms of boot, framework stack traces and a token registry. `compose.ts` (one
  45-line file) builds the same graph by hand and still serves two transports.
- **Hexagonal vs layered, per module (ADR-014).** Claims pays for four ports and
  gets a rule test that runs in about a millisecond and a seam for outages. The other modules stay
  plain.
- **Per-parameter schemas vs a global pipe.** The book's global pipe can't be
  forgotten; ours can. Fitness test 1 plus the conformance suite cover this:
  every operation's 400/422 is observed on the Nest transport.
- **Three transports.** Kept for teaching and measurement. Frozen; revisited in Ch 15.

## 10. Known limitations

- **v0's own routes are still delegated, not contract resources.** The ROADMAP
  carried them into the Ch 14 Patients module; **deferred again**. The chapter's
  increment is the restructuring, and the six v0 routes (chart, vitals ×2,
  documents ×2, formulary) are resource design (shapes, auth, a 64 MiB binary upload).
  They go to the data-modeling chapters (Ch 16), where vitals and documents get
  their real schema.
- `@Roles` maps onto the lab session stub's two kinds (clinician, partner): no real
  roles, no attending/covering distinction beyond "rendering provider" (Ch 32).
- `arrived` / `in-progress` statuses exist but nothing moves an encounter there.
  Signing is allowed straight from `scheduled` (Ch 16 models the visit workflow).
  Signed notes are locked; addenda are not modelled.
- The charge amount is client-supplied (Ch 10's contract); a fee schedule is Ch 16.
  The overposting test therefore uses status/ref/amount-paid fields.
- POST /claims: the Nest pipe's 422 is not stored under the idempotency key; the
  node transport's is (§12).
- The node:http and Express transports must keep parity by hand. The conformance
  test catches contract drift, not behavioural drift outside the contract.

## 11. ADRs

- **ADR-014 (new):** layering vs hexagonal boundary; the seam; explicit injection;
  stateless singletons; Nest as the service behind the edge.
- **ADR-013 amended:** the edge runs Nest; the Express pipeline remains a tested transport.
- **ADR-010 amended:** problem types `encounter-not-signed`, `encounter-signed`.

## 12. Differences from the book

- **zod pipes instead of class-validator + global `ValidationPipe`**: one schema
  source since Ch 9 (ADR-009), and no `design:paramtypes` on this toolchain. Nest 12's
  `StandardSchemaValidationPipe` was considered (ADR-014).
- **`useFactory` instead of `useClass`** for adapters: they stay decorator-free and
  shared with the hand-wired transports.
- **`InMemoryClaimRepository` instead of `PrismaClaimRepository`**: no ORM or claims
  database before Part IV; the port is what the exercise tests.
- **No `@nestjs/config`, no `@nestjs/terminus`**: the ConfigModule wraps the Ch 9 env
  schema; liveness/readiness remain Ch 6/8's `/healthz` and `/readyz` with the
  ADR-008 state machine.
- **`app.enableShutdownHooks()` is not used**: SIGTERM runs ADR-008's drain first,
  then `app.close()` runs the container's hooks (the book's hooks, after the drain).
- **Body reading moved after the guards**, which goes beyond the book's ordering
  argument: it is applied to reading as well as validating.
- **`AlertsModule`** is the Notifier's target (an in-process inbox); the book lists
  it without content at this point.
