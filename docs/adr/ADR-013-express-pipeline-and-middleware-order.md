# ADR-013: The Express service and its middleware order

- **Status:** Accepted (Ch 13)
- **Date:** 2026-11-29
- **Implemented in:** `src/express/app.ts` (`STACK`, `ROUTE_CHAIN`, `createExpressApp`), `src/express/main.ts`, `src/v1/bootstrap.ts` (process wiring shared with `src/v1/main.ts`), `infrastructure/edge/` (upstream switched to the Express service)
- **Guarded by:** `tests/express/ch13-order.test.ts` (8 order invariants; 8 misorderings, each caught), `tests/express/ch13-pipeline.test.ts`, `tests/express/ch13-async-errors.test.ts`, `tests/v1/contract.test.ts` (OpenAPI conformance on **both** transports)
- **Evidence:** `docs/chapters/evidence/chapter-13/` (`misorder-drill.txt`, `edge-drill.txt`, `transport-bench.txt`, `async-gotcha.txt`)
- **Amends:** ADR-006 (implementation: the edge's upstream is now `pulsely-api.internal`), ADR-010 (the problem writer keeps transport-policy headers)
- **Amended by:** [ADR-014](ADR-014-layering-vs-hexagonal-boundary.md) (Ch 14): the edge now runs the NestJS service; this pipeline remains a conformance-tested transport over the same use cases, and Nest's middleware slot reuses its links (`crossCuttingLinks`)

## Context

Until Ch 12, v1's request handling was a hand-written `node:http` dispatcher.
Cross-cutting steps (request id, rate limit, route match, query validation,
problem mapping) ran in one function, in an order that existed only as line
order. Two problems:

1. **The order was wrong in one place and nothing would have caught it.** Ch 11
   parsed a route's query schema before authenticating, so an anonymous
   `GET /v1/encounters?sort=bogus` got a 400 listing the allowed sort keys. The
   book is explicit (§3, §8): *rate-limit → authenticate → authorize → validate
   → handle* is a security control. Misordering it ships a vulnerability.
2. **The edge still served v0.** ADR-006 needs a TLS listener on the internal hop,
   and v1 had none. Ch 8 deferred the edge switch to "the Express service".

Ch 13 introduces Express. The question is not only "use Express" but which
order, who owns errors, where the body is read, and how to keep that true.

## Decision

**1. One canonical order, declared as data, enforced by tests.**

```
STACK       = requestContext → securityHeaders → cors → rateLimit → accessLog
              → bodyParser → routes → notFound → errorMapper
ROUTE_CHAIN = authenticate → negotiate → validate → handle      (inside every route)
```

`createExpressApp` builds the app by iterating these arrays (tests may pass
another order). `ch13-order.test.ts` states eight black-box invariants (auth
before validation, mapper last, limiter before auth, request id first, security
headers before anything that answers, access log sees every request, 404 after
routes, CORS preflight before routing). It proves the canonical order satisfies
all of them **and** that each of eight deliberate misorderings is caught by the
invariant it breaks. Routes declare their auth requirement (`auth: 'clinician' |
'principal'` in the route spec), and the node:http dispatcher was fixed to the
same order.

**2. The framework is the transport, not the application.** The Express routes
mount the same route entries (controllers), contract router, problem registry,
rate limiter, idempotency store and lifecycle as the node:http service. Both
transports pass the same OpenAPI conformance test. Express replaces the
hand-written dispatch, nothing else.

**3. Bodies: read once, capped, raw.** `express.raw({ limit: PULSELY_MAX_BODY_BYTES })`
runs only for routes this app owns (contract templates, `/graphql`). The drained
bytes are handed to the handlers (`presetBody`), because the request stream is
one-shot. JSON parsing stays in the handlers: ADR-010's 415/400 semantics are
unchanged, and the claim webhook's HMAC is computed over the exact raw bytes
(a JSON body parser would re-serialize them). Ops routes (the 64 MiB FHIR
analyzer) and v0 routes stream their own bodies under their own caps.

**4. Errors: one 4-arg mapper; `asyncHandler` everywhere.** Every async handler
is wrapped (`.catch(next)`), even on Express 5, so the code does not depend on
the major version's forwarding. The single `ErrorRequestHandler` calls the Ch 10
chokepoint (`services.fail`). Body-parser errors map to registry types (413,
415, 400). The problem writer keeps headers that describe the **request or
transport policy** (`X-Request-Id`, `RateLimit-*`, deprecation, helmet's
security headers, CORS + `Vary`, `Connection: close` during a drain). It drops
headers that described a success that didn't happen (`ETag`, `Location`, …).

**5. Security headers (helmet):** an API CSP (`default-src 'none';
frame-ancestors 'none'`), `X-Frame-Options: DENY` to agree with it,
`Cross-Origin-Resource-Policy: same-site`, no `X-Powered-By`, Express's ETag off
(validators are resource versions, ADR-010). Behind the edge, **HSTS belongs to
the edge**: Envoy overwrites the app's copy instead of appending a second one.

**6. CORS: an exact allow-list with credentials** from `PULSELY_CORS_ORIGINS`,
validated at boot (bare `http(s)` origins only, so `*` and paths are refused,
exit 78). Preflights are answered before the limiter, auth and routing.

**7. Correlation:** `X-Request-Id` is adopted only if well-formed
(`[A-Za-z0-9._-]{1,64}`), else minted. Behind the edge, Envoy replaces an
external client's id and the app adopts Envoy's, so one id appears in the edge's
access log (`rid=`) and the app's.

**8. The edge's upstream is the Express service.** Envoy's cluster is
`pulsely_api`, SNI and SAN `pulsely-api.internal`, `/readyz` health checks; the
instances run `dist/src/express/main.js` with `PULSELY_TLS_CERT_FILE` /
`PULSELY_TLS_KEY_FILE` (both or neither, unreadable files exit 78) and the
shared `PULSELY_CURSOR_SECRET` from the operator's environment (never committed).

## Alternatives considered

- **Keep only the node:http dispatcher.** Rejected: the chapter's increment is
  Pulsely on Express. The hand-written dispatcher stays as the reference
  transport (it is what the framework replaces) until Ch 14 decides its fate.
- **Express 4.** Rejected: its default turns an async rejection into a hang (with
  a listener) or a process crash (without one). Both reproduced in
  `async-gotcha.txt`. Express 5 is current and forwards rejections; we still wrap.
- **`express.json()` / `body-parser` JSON.** Rejected for owned routes: it would
  change ADR-010's media-type semantics and destroy the bytes the webhook signs.
- **`express-rate-limit`.** Rejected in ADR-011 (fixed windows, no cost weights,
  no tiers). The Ch 11 token bucket became a middleware link.
- **`morgan` / `pino-http` for the logger link.** Deferred: structured logging is
  Ch 34. The access log is a 10-line `finish` listener on the existing context.
- **Express's `trust proxy`.** Not used: Pulsely resolves the client address with
  its own CIDR-checked `X-Forwarded-For` walk (Ch 5/6), so `req.ip` is never read.

## Consequences

- **Cost, measured** (`transport-bench.txt`, same handlers and route, loopback,
  16 connections, 3 rounds): node:http 17.3–17.8k rps, p50 0.82–0.83 ms;
  Express 14.3–14.8k rps, p50 0.97–0.99 ms. About 17% fewer requests per second,
  ≈ 12 µs more CPU per request, which includes helmet's and CORS's ~13 extra
  response headers.
- **Deploy safety holds on Express** (`edge-drill.txt`): a rolling restart of
  both instances under 32 TLS clients through the edge served 413,131 requests
  with 0 non-200 and 0 dropped; both drained and exited 0 (ADR-008).
- Two transports exist for now. The conformance test runs against both, so they
  cannot drift on the contract. Cross-cutting behaviour that exists only in the
  Express stack (helmet, CORS) is covered by the Express tests only.
- v0's domain routes (chart, vitals, documents, formulary) are still delegated
  to v0's handler and stay outside the contract (see chapter-13 §10).
- The Ch 6 lab scripts assume v0 behind the edge. Their evidence reproduces at
  tag `chapter-06`, not on this edge.

## Status

Accepted and implemented in Ch 13. Revisit in Ch 14 (Nest names these slots:
middleware, guards, pipes, interceptors, exception filters), Ch 32 (real
authentication replaces the lab session stub in the `authenticate` link),
Ch 34 (structured logging replaces the access-log link) and Ch 21 (shared rate-limit store).
