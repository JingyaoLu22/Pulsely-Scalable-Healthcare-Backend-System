# ADR-009: Why we type the API boundary (and validate at runtime, not just compile time)

- **Status:** Accepted (Ch 9)
- **Date:** 2026-11-25
- **Implemented in:** `src/v1/boundary.ts`, `src/v1/contracts/*`, `src/v1/domain/*`, `src/v1/env.ts`, `src/v0/vitals.ts`, `labs/tools/boundary-audit.ts`
- **Evidence:** `docs/chapters/evidence/chapter-09/` (`zod-probe.txt`, `ex2-audit-*.txt`, `ex4-redos-*.txt`)

## Context

TypeScript's types are erased by `tsc`. When a request arrives there is no
`CreateClaim`, only bytes. `req.body as CreateClaim` is a promise to the
compiler, not a check on the wire. In Pulsely that gap was real:

- **Data corruption at the edge.** Until this chapter, v0 stored
  `{"value":"72"}` as a vital as-is. In the book's claim incident, a stringy
  charge flows into money arithmetic. We reproduced it and found the book's
  arithmetic is slightly off: `"150.00" * 2` is `300` (`*` coerces). The real
  failures are `0 + "150.00"` → `"0150.00"` (silent string concatenation) and
  `"150,00" * 2` → `NaN`, both of which pass an `as` cast and a `total > 0`
  check silently (`tests/v1/boundary-types.test.ts`).
- **The boundary is a DoS surface on a single-threaded runtime.** A 29-byte
  `reason` of `"a"×28 + "!"` against a nested-quantifier regex froze Pulsely's
  only JS thread for **~1.5 s per request**. With one such request every 2 s,
  unrelated `/healthz` and chart reads went from p99 **5.6 ms → 1,476 ms**, and
  323 of 551 probes took over 100 ms (`ex4-redos-drill.txt`). A length bound
  alone (500 chars) did **not** help (p99 1,628 ms): the pattern is exponential
  at 28 characters.
- **Over-posting, type confusion and prototype pollution** all arrive through
  the same door. Structural typing lets `{ …, "role": "admin" }` satisfy a type
  with fewer fields.
- **Under HIPAA, the response is a disclosure surface.** An entity serialized
  as-is leaks every column added to it later.
- **The assertion count was a hidden risk surface:** **38** unaudited
  `as` / `any` / `!` / `@ts-expect-error` in `src/` at `chapter-08`
  (`ex2-audit-before.txt`).

## Decision

1. **Every external edge passes through one parse gate that turns `unknown` into
   a domain type.** That covers HTTP bodies (`parseJsonBody`: content-type → 415,
   UTF-8/JSON → 400, schema → 400 with field-level issues), query params
   (`z.enum`), headers, `process.env` (parsed once at boot, exit 78 on any
   problem, unknown `PULSELY_*` names rejected), and third-party payloads (the
   FHIR bundle analyzer narrows `unknown` field by field). Handlers only ever see
   the schema's *output* type.
2. **Schema-first (zod 4) and the type inferred from it** (`z.output<typeof S>`),
   so the check and the type are one fact and cannot drift. Class-first
   validation (decorators) is NestJS's road and is revisited in Ch 14.
3. **Strict objects.** Unknown keys are *rejected*, not stripped. A client that
   sends `role`, `totalCents`, `id`, `recordedAt` or `__proto__` gets a 400 that
   names them, which also turns silent client bugs into visible ones.
4. **Branded domain types.** `ValidatedClaim`, `PatientId`, `EncounterId`,
   `ClaimId` and `ProviderId` can only be minted by their schemas. Domain
   functions (`totalCents`, `draftClaim`, `scheduleEncounter`) accept only those
   types. A raw `unknown`, a look-alike object, or an `as`-cast is a compile
   error, proven by `@ts-expect-error` tests that fail typecheck if the brand is removed.
5. **Coercion is a per-field decision, never the default.**
   - **Money is never coerced** (`"150.00"` → 400). `z.coerce.number()` would
     read it as 150 *cents*, a silent 100× undercharge.
   - **Counts accept only integer or digit-string input**, not the book's
     `z.coerce.number()`, which is `Number(x)` and accepts `true`→1,
     `"0x10"`→16, `"1e2"`→100 and `[3]`→3 (`zod-probe.txt`).
   - **Clinical values (vitals) are JSON numbers only.**
6. **Bound before compute.** The HTTP body cap (1 MiB) bounds `JSON.parse`.
   Strings have a `max` checked *before* any regex (`.pipe()` stops at the first
   failing stage), and every pattern applied to user input must be linear (no
   nested quantifiers over overlapping classes). `SAFE_REASON` accepts exactly
   the language of the naive pattern; this is verified exhaustively for all
   335,922 strings up to length 7 over a 6-symbol alphabet.
7. **DTOs are not entities.** Request and response contracts live in
   `src/v1/contracts/`, entities in `src/v1/domain/`. The mapping is explicit,
   field by field, so `createdBy`, `version` and `patientId` stay out of
   responses unless deliberately added.
8. **The assertion budget is zero and enforced.** `labs/tools/boundary-audit.ts`
   counts `as`, `any`, `!` and `@ts-*` suppressions in `src/`, ignoring comments
   and strings. `tests/labs/boundary-audit.test.ts` fails on any unaudited hit.
   An exception needs a `boundary-ok: <why>` note on the line, stating which
   runtime check earned it. (`typescript-eslint`'s `no-explicit-any` /
   `no-unsafe-*` would be the conventional tool but does not support
   TypeScript 7 yet.)

## Alternatives considered

- **Trust the compiler at the boundary** (`as CreateClaim`). Zero runtime cost,
  zero runtime safety exactly where the data is hostile. Rejected: this is the
  incident.
- **Ad hoc per-field checks in handlers.** These drift from the type,
  re-validate downstream, and miss fields. Rejected.
- **Strip unknown keys silently** (zod's default, NestJS `whitelist` without
  `forbidNonWhitelisted`). Safe against escalation, but it hides client bugs
  and attempted attacks. Rejected for writes. It may be the right choice for
  tolerant reads of third-party payloads.
- **Fix ReDoS by length bounds alone.** Measured ineffective for exponential
  patterns. Necessary, not sufficient.
- **Offload validation to a worker.** It would protect the loop, but it moves
  an unbounded cost instead of removing it and costs a structured clone per
  request (Ch 8). Rejected for validation. Still right for genuinely heavy
  parses (FHIR bundles, Ch 8).

## Consequences

- Malformed input fails at the door with a field-level issue (status 400/415)
  and a stack trace that points at the cause. The ReDoS payload is a 4 ms 400,
  and unrelated endpoints are unaffected (loop p99 2.9 ms).
- One validation hop per request (microseconds for these schemas), plus the
  discipline of keeping contracts and entities separate.
- v0's vitals contract got stricter: bodies with server-owned fields (`id`,
  `recordedAt`), string values, wrong units or out-of-range values are now 400.
  The Ch 2 test that sent `"id":"evil"` was updated deliberately.
- Error bodies are still ad hoc `{ error, issues }`. Ch 10 replaces them with
  `application/problem+json` at one chokepoint.
- **Blind spots the audit cannot see:** library functions that return `any`
  (`JSON.parse` before it is assigned to `unknown`, `pg` rows, `piscina.run<T>`,
  `Array.isArray` narrowing to `any[]`). Those are typed-but-unchecked by
  construction. The rule is to assign them to `unknown` and parse, which a
  type-aware linter would enforce.
- **Revisit if** a fully internal, fully typed service-to-service path with no
  untrusted hop wants to skip the gate for latency. Measure first.
