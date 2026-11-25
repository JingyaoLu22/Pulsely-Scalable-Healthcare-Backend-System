# Chapter 9: TypeScript for Backend & the JVM/Java Concurrency Contrast

> **Book source:** `references/handbook/docs/part-2-node-runtime/ch09-typescript-and-jvm-contrast.md` · **Tag:** `chapter-09`
> **Pulsely stage:** **v1 with a typed perimeter.** Every external edge (bodies, query params, environment, third-party payloads) passes a schema-derived parse gate. `POST /encounters` and `POST /claims` exist with separate request and response DTOs and branded domain types. Zero unaudited `as`/`any`/`!` remain in `src/`. ADR-009.

## 1. Learning objectives

- Internalize **erasure**: types are a compile-time checking pass, so a type
  asserted at a boundary is a *claim*, not a fact.
- **Parse, don't validate**: turn `unknown` into a narrower *type* at one gate.
  Below the gate, code trusts types; above it, nothing is a type yet.
- Use the tools precisely: `unknown` vs `any`, structural vs nominal (brands),
  the unsound escape hatches (`as`, `any`, `!`, index access), and strict
  compiler flags.
- Treat validation as a **DoS control** on a single-threaded runtime (bound before compute).
- Contrast **thread-per-request** (JVM, Loom) with the **event loop**, as
  different failure modes rather than "faster/slower".

## 2. Core concepts (in my own words)

- **Two boundaries, one idea.** The trust boundary decides what *data* gets
  into the core. The blocking boundary decides what *work* gets onto the
  thread. On Node one unbounded input can cross both at once: Ex 4's 29-byte
  string is simultaneously bad data and a 1.5 s outage.
- **A schema is the type, stated once in two registers.** Write the runtime
  check, infer the static type from it, and the two cannot drift.
- **A brand is a receipt.** `ValidatedClaim` cannot be built by hand, so holding
  one *proves* the parse happened. The compiler then enforces "no unparsed body
  reaches this function".
- **Every `as` is an unaudited trust assertion.** The healthy ones live right
  after the runtime check that earned them; usually the check can simply
  replace them (this chapter removed all 38).
- **Run-to-completion is Node's bargain.** In-process state is data-race-free
  for free, and paid for by "never block the loop". The JVM's bargain is
  blocking-friendly code, paid for in threads and the memory model; Loom makes
  the threads cheap.

## 3. What exists / what changes / what stays deferred

- **Existed:** v1 on `node:http` (Ch 7–8) delegating domain routes to v0, with
  v0's vitals POST deliberately naive (*"Ch 9's parse gate fixes this"*).
- **This chapter adds:**
  - `src/v1/boundary.ts`: the gate (`parseJsonBody`, `parseWith`, field-level issues).
  - `src/v1/contracts/`: request schemas and response DTOs for **`POST /encounters`** and **`POST /claims`**.
  - `src/v1/domain/`: entities and branded ids, and functions that accept only parsed types.
  - `src/v1/clinical-store.ts`: an in-memory store keyed by branded ids.
  - `src/v1/env.ts`: the whole environment parsed at boot (exit 78 on any problem, typo detection).
  - `src/v0/vitals.ts`: the vitals gate (a discriminated union on `type`) pays the Ch 2 debt.
  - `src/lib/errors.ts`, `src/lib/regex.ts`: narrowing helpers that replace `(e as Error)` and `m[1]!`.
  - `tsconfig`: **`exactOptionalPropertyTypes: true`**, completing the book's §5 floor
    (`strict`, `noUncheckedIndexedAccess` and `noImplicitOverride` were already on).
  - `labs/tools/boundary-audit.ts` + ratchet test; labs for Ex 3/4.
  - **New tech:** `zod` 4.6.7 (the book's schema-first road).
- **Deferred:** problem+json errors, `Idempotency-Key`, 201 `Location`, 405s,
  OpenAPI (Ch 10); class-first validation and DI (Ch 14); encounter state
  transitions and persistence (Ch 10/16+); real authN/Z (Ch 32; the lab session
  stub and care-team check stand in).

## 4. Implementation details

### Files created or modified

| File | What |
|---|---|
| `src/v1/boundary.ts` | content-type → JSON (`unknown`) → `schema.safeParse` → `Gate<T>` |
| `src/v1/contracts/claims.ts` | `CreateClaimRequest` (strict, branded `ValidatedClaim`), `Units`, `ChargeAmountCents`, `CptCode`, `ClaimResponse` + mapper |
| `src/v1/contracts/encounters.ts` | `createEncounterRequest(gate)`, `NAIVE_REASON` / `SAFE_REASON`, `EncounterResponse` + mapper |
| `src/v1/domain/{ids,encounters,claims}.ts` | branded ids minted by parsing; entities; `totalCents` / `draftClaim` / `scheduleEncounter` |
| `src/v1/clinical-store.ts` | encounters/claims maps |
| `src/v1/env.ts`, `src/v1/main.ts` | `EnvSchema` / `parseEnv`; main rewritten on the typed `Config` |
| `src/v1/app.ts` | two new routes, `z.enum` query params, `unknown` in the catch-all, `group()` |
| `src/v0/vitals.ts`, `src/v0/app.ts`, `src/v0/store.ts` | vitals gate; `Vital` is now `VitalReading & {...}` |
| `src/v0/{forwarded,http1,main,server,stats}.ts`, `src/v1/{exports,fhir,lifecycle,lru,offload,piscina-pool,tasks}.ts` | the assertion clean-up (Ex 2) |
| `labs/tools/boundary-audit.ts`, `tests/labs/boundary-audit.test.ts` | the audit + ratchet |
| `labs/ch09/*` | zod probe, ReDoS scaling + drill, `EncounterServer.java`, Spring sketch, Node twin, in-flight bench |
| `tests/v1/{boundary-types,ch09-gate,env}.test.ts` | compile-time proofs, HTTP gate tests, env tests |
| `docs/adr/ADR-009-type-the-api-boundary-and-validate-at-runtime.md` | the decision |

### Architecture

```
            UNTRUSTED                       │ gate (src/v1/boundary.ts + contracts)          │ TRUSTED CORE
 POST body ─ content-type? ─ UTF-8 JSON ─ unknown ─▶ strictObject.safeParse ─▶ ValidatedClaim ─▶ draftClaim(ValidatedClaim)
 ?mode=    ────────────────────────────── unknown ─▶ z.enum(PANEL_MODES)    ─▶ PanelMode       ─▶ rankPanel(mode)
 env       ─ (once, at boot) ──────────── unknown ─▶ EnvSchema              ─▶ Config          ─▶ main.ts
 FHIR bundle (worker) ─────────────────── unknown ─▶ isRecord narrowing     ─▶ counts          ─▶ response
                    415 / 400 + issues[{path, code, message}] ◀── failure, at the door

 entity (domain/)  ──explicit field-by-field mapping──▶  response DTO (contracts/)   createdBy/version/patientId stay inside
```

### Non-obvious decisions

- **Money is never coerced; counts are coerced narrowly** (see ADR-009 §5 and `zod-probe.txt`).
- **Strict = reject, not strip.** The vitals test that smuggled `"id":"evil"`
  now gets a 400 naming `id` and `recordedAt` (a deliberate contract change).
- **Brands are minted only by schemas**, including server-generated ids
  (`EncounterIdSchema.parse(randomUUID())`), so there is no `as EncounterId` anywhere.
- **Env typos are fatal** (`PULSELY_DRAIN_DEADLNE_MS` → exit 78). A silently
  ignored variable means a policy (ADR-008) the operator believes is in force
  isn't. **Exit 78 (`EX_CONFIG`)** keeps config failures distinct from ADR-008's 0/1.
- **`(err: Error)` in `.catch` is an assertion too.** A rejection reason is
  `unknown`. Narrowing goes through `toError` / `errorMessage` / `errnoCode`.
- **`Task = (arg: never) => unknown`** replaces `(arg: any)`: by parameter
  contravariance, every one-argument function is assignable to it.
- **The FHIR analyzer counts into a `Map`.** A bundle with
  `resourceType: "__proto__"` would otherwise rewrite the result object's prototype.
- **Pipeline without `@ts-expect-error`.** Two explicit `pipeline()` calls
  replace the spread stage array, so every stage is type-checked.

## 5. How to reproduce

```bash
npm install && npm run build
npm run typecheck                         # includes the @ts-expect-error proofs in tests/v1/boundary-types.test.ts
npm test                                  # 113 tests
node dist/labs/tools/boundary-audit.js src --list          # Ex 2 (risk surface 0)
npx tsx labs/ch09/zod-probe.ts                             # zod's behaviour on each hostile input
npx tsx labs/ch09/redos-scaling.ts                         # Ex 4 calibration
node dist/labs/ch09/redos-drill.js --seconds 12 --attack-len 28   # Ex 4
docker run --rm --sysctl net.core.somaxconn=16384 --ulimit nofile=65536:65536 -v "$PWD":/pulsely:ro -w /pulsely \
  pulsely-lab-ch04 node dist/labs/ch09/inflight-bench.js                                # Ex 3 (50 ms DB wait)
docker run --rm --sysctl net.core.somaxconn=16384 --ulimit nofile=65536:65536 -e DB_MS=5000 -e SIZES=10000 \
  -e SERVERS=unbounded,virtual,node -v "$PWD":/pulsely:ro -w /pulsely pulsely-lab-ch04 node dist/labs/ch09/inflight-bench.js   # Ex 3 held
curl -s -X POST localhost:3100/claims -H 'Cookie: pulsely_session=sess-reyes' -H 'Content-Type: application/json' \
  -d '{"encounterId":"…","cptCode":"99213","units":2,"chargeAmountCents":"150.00"}'          # → 400, path chargeAmountCents
```

## 6. Verification & results (raw output in `evidence/chapter-09/`)

**Tests:** 113/113 passing, 3× stable (82 at Ch 8; +31). `npm run typecheck` is
clean, and it fails (TS2578) if `.brand()` is removed from the claim schema,
checked by hand.

### Ex 1: DTOs + parse-don't-validate

- Compile time: `totalCents(raw)`, `totalCents(lookalikeObject)`,
  `totalCents(raw as {...})`, `store.getEncounter(patientId)` and
  `store.getEncounter("…")` are all type errors (`@ts-expect-error`).
  `CreateClaimRequest.parse(raw)` compiles, and `expectTypeOf` confirms it *is* `ValidatedClaim`.
- Run time (`zod-probe.txt`, `ch09-gate.test.ts`): `"150.00"` charge → 400
  `chargeAmountCents: invalid_type`. `role` / `totalCents` / `status` /
  `__proto__` → 400 `unrecognized_keys` (and `Object.prototype` stays clean).
  Units `"2"` is accepted; `true` / `"0x10"` / `"1e2"` / `" 2 "` / `[3]` are rejected.
- Book's `z.coerce.number()` vs Pulsely's `Units`:

  | input | `z.coerce.number()` | Pulsely `Units` |
  |---|---|---|
  | `true` | OK **1** | FAIL |
  | `"0x10"` | OK **16** | FAIL |
  | `"1e2"` | OK **100** | FAIL |
  | `[3]` | OK **3** | FAIL |
  | `"2"` | OK 2 | OK 2 |

### Ex 2: boundary audit (`ex2-audit-before.txt` → `ex2-audit-after.txt`)

| | `as` | `any` | `!` | `@ts-*` suppress | **risk surface** | book's raw grep (lines) |
|---|---:|---:|---:|---:|---:|---:|
| `chapter-08` | 25 | 3 | 9 | 1 | **38** | 44 |
| `chapter-09` | 0 | 0 | 0 | 0 | **0** | 28 (all prose in comments, plus 3 `as const`) |

All 38 were removed rather than annotated:

- **8** catch-clause casts (`(err as Error)`, `as NodeJS.ErrnoException`) → `toError` / `errorMessage` / `errnoCode`.
- **4** Node-API casts → `globalThis.gc` is already typed; `process.report` is
  parsed with zod; `server.address()` is narrowed.
- **10** capture, index and invariant assertions:
  - 6 × `m[1]!` → `group()`, which throws if the regex and code disagree;
  - a loop index → iteration;
  - a tuple cast → destructuring defaults;
  - `pop()!` / `shift()!` → an explicit invariant check.
- **4** query-param and env casts → `z.enum` / `EnvSchema`.
- **3** `any` → a `never` parameter; `unknown` plus narrowing in the FHIR analyzer.
- **2** casts onto parsed input → v0's `parsed as Record<…>` became the
  `VitalReading` gate; an `ArrayBuffer.isView` cast was unnecessary.
- **4** symbol-property casts on `ServerResponse` → a `WeakSet`.
- **1** iterator `as K` → a `done` check; **1** `slice() as ArrayBuffer` → a typed `Uint8Array` copy.
- **1** `@ts-expect-error` → two explicit `pipeline()` calls.

### Ex 3: thread-per-request vs event loop (`ex3-inflight*.txt`, Linux container, 8 cores, JDK 25.0.5.1, Node 26.13.1)

Same `POST /encounters` (bounded read, minimal gate, one database wait), N requests sent at once:

| server | N = 1 | N = 100 | N = 10,000: wall · p50 | threads (peak) | RSS peak |
|---|---:|---:|---:|---:|---:|
| Java, fixed pool 200 | 60 ms | 76 ms | **3,950 ms · 2,607 ms** | 230 | 343 MB |
| Java, unbounded platform threads | 54 ms | 74 ms | 1,364 ms · 944 ms | 772 | 390 MB |
| Java, virtual threads | 59 ms | 80 ms | 1,124 ms · 775 ms | 40 | 374 MB |
| Node, event loop | 56 ms | 82 ms | **931 ms · 608 ms** | 7 | 190 MB |

**All 10,000 held in flight at once** (5 s database wait, `ex3-inflight-held.txt`):

| server | completed | threads | RSS idle → peak |
|---|---:|---:|---:|
| Java, unbounded platform threads | 10,000 | **10,029** | 124 → **1,169 MB** (≈105 KB/thread) |
| Java, virtual threads | 10,000 | 40 | 128 → 547 MB |
| Node, event loop | 10,000 | 7 | 60 → 256 MB |

Caveat: client and server share the container's 8 cores, and a 10,000 burst
means 10,000 new TCP connections. Even Node needs ≈0.9 s for the burst. Compare
the rows with each other, not with 50 ms.

### Ex 4: block the loop, then fix it at the gate (`ex4-redos-*.txt`, host, Node 26.5.0)

Naive regex cost vs payload length: 24 chars 91 ms, 26 chars 363 ms, **28 chars
1,464 ms** (×2 per character); the safe regex takes ≤ 0.2 ms at every length.

| gate | attack (29 bytes, every 2 s) | legit POST p99 | loop delay p99 / max | `/healthz` + chart p50 / p99 / max | unrelated > 100 ms |
|---|---|---:|---:|---:|---:|
| naive | 400 after **1,497 ms** | 1,473 ms | **1,482 / 1,502 ms** | 306 / **1,476** / 1,497 ms | **323 / 551** |
| bounded (≤ 500 chars, same regex) | 400 after 1,538 ms | 1,578 ms | 1,501 / 1,723 ms | 406 / 1,628 / 1,727 ms | 342 / 541 |
| **safe** (bound + linear regex) | 400 after **4.1 ms** | 5.8 ms | **2.9 / 8.1 ms** | 3.1 / **5.6** / 6.4 ms | **0 / 557** |

The naive timeline shows the lockstep: each ▲ (attack) is followed by unrelated
probes waiting 1,487 → 1,009 → 514 ms, the remaining freeze, then normal again.

## 7. Exercise solutions

1. **DTOs + parse-don't-validate.** See §4/§6. `ValidatedClaim` is
   `z.output<typeof CreateClaimRequest>` with a brand. `totalCents` /
   `draftClaim` compile only with it. The tests reject the stringy charge and
   the extra `role` at the gate with field-level issues.
2. **Boundary audit.** Risk surface 38 → 0, enforced by a ratchet test. The
   metric is the tool's count, not the grep's (the grep went only 44 → 28 and
   never reached zero).
3. **Thread-per-request sketch + comparison.** `labs/ch09/spring/EncounterController.java`
   (Spring MVC, `@Valid` DTO, blocking `JdbcTemplate`) plus the measured JDK
   stand-in and its Node twin. The comparison:
   - **1 request:** indistinguishable (54–60 ms); the database wait dominates.
   - **100:** indistinguishable (74–82 ms); 100 < 200 threads and ≪ the loop's capacity.
   - **10,000:** the 200-thread pool *queues*, 50 waves × 50 ms, so p50 is 2.6 s.
     That is the JVM's cliff, thread-pool saturation, isolated per request but
     walled. Unbounded platform threads remove the queue and pay in memory:
     10,029 threads and 1.17 GB RSS held. That is the platform-thread memory
     ceiling the book names. Virtual threads keep the blocking code and the
     isolation, with 40 threads and less than half that memory. Node uses 7
     threads and the least memory, but has the other cliff: one blocked
     callback stalls all 10,000 (Ex 4).
   - **Choice for Pulsely.** RPM vitals ingest is I/O-bound with very many mostly
     idle connections, so it goes on the **event loop** (or Loom). Report-PDF
     rendering is CPU-bound, so it goes on **threads or a separate worker**
     (Ch 8's piscina, or a service).
   - **What Loom changes:** the 10,000 row no longer argues for Node on cost.
     Virtual threads came within ≈20% of Node's burst time, with blocking-style
     code. Node's remaining edges are the data-race-free model and the TS/JS
     ecosystem (book §7).
4. **Block-the-loop demo + ADR-009.** The ReDoS payload in `reason` (lab gate
   `naive`) is measured, a length bound alone is shown insufficient (`bounded`),
   and the fix is bound-first + linear regex (`safe`). ADR-009 is written from
   these numbers.

## 8. Common pitfalls (observed)

- **The audit tool had a false negative.** A rename filter skipped *every* line
  starting with `export`, so `export const f = (r as unknown as T)` was missed.
  The baseline briefly read 35 instead of 38. Fixed, covered by a scanner unit
  test, and the baseline regenerated from `git archive chapter-08`. The tool
  that measures the risk surface needs its own tests.
- **The grep is not the metric.** It counts prose ("as soon as") and misses
  `x!)`, `x![i]`, `@ts-expect-error`.
- **The book's `NaN` example is wrong for `*`.** Writing the test exposed it.
  The test now pins the true behaviour (`*` → 300, `+` → `"0150.00"`, `"150,00"` → NaN).
- **`z.coerce.number()` is `Number(x)`**, with all of its surprises (table above).
- **A length bound doesn't defuse an exponential regex** (28 chars ≪ 500).
- **zod messages are JSON-escaped inside a response body.** A regex on the raw
  text (`/"id"/`) failed; parse the body first.
- **`tsc` emits even when it reports errors.** A lab file with a TS7006 still
  ran (its JS was identical, which is the chapter's point about erasure).
  `npm run typecheck` is the gate, not `npm run build`.
- **No `timeout` binary on macOS** (`timeout: command not found`). Not needed after all.

## 9. Engineering trade-offs

- **Reject vs strip unknown keys.** Rejecting surfaces client bugs and attacks,
  but breaks forward compatibility when clients add fields. Writes reject;
  tolerant third-party reads may strip (ADR-009).
- **Schema-first (zod) vs class-first (decorators):** single-source inference
  and portability now; NestJS's `ValidationPipe` road is weighed again in Ch 14.
- **Brands everywhere vs surgically.** Applied to ids and validated money
  values, where mix-ups are dangerous, not to every string.
- **Event loop vs threads** (Ex 3): different cliffs. Loom narrows the cost gap.
- **Fatal env typos** are safer, but mean a stray `PULSELY_*` in a shell blocks startup.

## 10. Known limitations

- The audit is lexical. It cannot see library `any` (`JSON.parse` results before
  assignment, `pg` rows, `piscina.run<T>`). A type-aware linter
  (`typescript-eslint` `no-unsafe-*`) would; it doesn't support TypeScript 7 yet.
- Error bodies are ad hoc `{ error, issues }` until Ch 10. Wrong methods on
  `/encounters` and `/claims` fall through to 404, not 405 (Ch 10).
- Encounters and claims are in memory, per process (Part IV). Claims are not
  yet restricted to *signed* encounters, because the lifecycle endpoints are
  missing (Ch 10/16).
- No `Idempotency-Key` on `POST /claims` yet (Ch 10, semantics Ch 25). ADR-008's
  retry assumption is still open.
- Ex 3 is a JDK `HttpServer` stand-in for Spring, with `Thread.sleep` standing
  in for JDBC, and client and server on one machine.

## 11. ADRs

- **[ADR-009](../adr/ADR-009-type-the-api-boundary-and-validate-at-runtime.md)**:
  type the API boundary, validate at runtime (new).

## 12. Differences from the book

- **Erratum:** §1 says `"150.00" * 2` → `NaN`; in JavaScript it is `300`. The
  incident's lesson stands, through `+` concatenation and locale strings
  (pinned in `boundary-types.test.ts`).
- **`z.coerce.number()` is not used for counts or money** (ADR-009 §5, `zod-probe.txt`).
- **Lint ban → audit + ratchet test.** `typescript-eslint` (peer dependency
  `typescript < 6.1`) doesn't support this repo's TypeScript 7. The audit tool is
  a documented substitute with known blind spots (§10).
- **Ex 3 measured instead of only reasoned.** Spring isn't a dependency (Java is
  a comparison lens only), so the controller is a sketch and the measurements
  use the JDK's `HttpServer` with three executors.
- **Validation over HTTP uses 415 for a wrong content type.** This is a small
  piece of Ch 10's HTTP semantics, taken because headers are an edge (§2).
