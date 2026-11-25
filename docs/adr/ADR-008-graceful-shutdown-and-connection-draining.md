# ADR-008: Graceful-shutdown & connection-draining policy

- **Status:** Accepted (Ch 8). Platform wiring (`preStop`, probes, `terminationGracePeriodSeconds`) is applied in Ch 36.
- **Date:** 2026-11-25
- **Implemented in:** `src/v1/lifecycle.ts`, `src/v1/main.ts`, `src/v1/exports.ts`
- **Validated by:** `labs/ch08/ex2-drain.sh` → `docs/chapters/evidence/chapter-08/ex2-drain.txt`; unit tests in `tests/v1/ch08-units.test.ts`

## Context

Every deploy, scale-in and node drain stops Pulsely processes. A process that dies
while requests are in flight drops them. A chart save is lost, an export is cut
mid-file, a claim submission ends in an unknown state and gets retried into a
duplicate (Ch 8 "page two"). Ch 3 gave v0 a drain. Ch 8 makes shutdown a
**state machine** with four invariants (book §3):

1. once draining, no new requests are accepted;
2. every accepted request completes **or** is bounded by a deadline;
3. shutdown is idempotent;
4. the exit code tells a clean drain from a forced one.

Three facts from our own measurements shape the numbers below:

- **Durations.** In the 16-worker drain runs (`ex2-drain.txt`), a 20,000-row
  clinician export (realistic clinic size) has p50 ≈ 1.35–1.41 s and p99 ≈ 1.41–1.46 s.
  The 5,000,000-row export takes ≈157 s (`ex1-export.txt`). A chart read takes milliseconds.
- **The slowest synchronous route is bounded by construction.** The export has a
  time cap (`PULSELY_EXPORT_TIME_CAP_MS`, default 25 s) and a row cap (1,000,000).
  Bigger exports belong to an async job (Ch 26).
- **The load balancer is slow to notice.** The Ch 6 edge (Envoy) health-checks
  `/readyz` every 1 s, with a 1 s timeout and `unhealthy_threshold: 2`. It can
  keep routing to a draining instance for up to ≈3 s. Kubernetes removes
  Endpoints *in parallel with* sending SIGTERM, not before it (book §6), so the
  same race exists there.

## Decision

**Signals.** `SIGTERM` (orchestrators) and `SIGINT` (Ctrl-C) both start the same
drain. A second signal is ignored (invariant 3). `SIGKILL` cannot be handled;
the platform's grace period exists to keep us from ever receiving it.
`SIGUSR2` writes a heap snapshot and is *not* a shutdown signal. `SIGHUP` is
not handled.

**Order of operations** (`createLifecycle`):

```
SIGTERM ─▶ DRAINING: /readyz → 503 at once; keep serving for the READINESS WINDOW
          (responses now carry `Connection: close`)
        ─▶ close the listener + idle keep-alive sockets; wait for in-flight HANDLERS
        ─▶ all done ─▶ close piscina pool, process pool, pg pool ─▶ log "drained N request(s) in M ms" ─▶ exit 0
        └▶ DRAIN DEADLINE fires ─▶ mark + destroy in-flight responses ─▶ KILL GRACE for their cleanup/audit
                                ─▶ close resources (also bounded by the kill grace) ─▶ log "force-killed K" ─▶ exit 1
```

**Readiness flips before we stop accepting.** That ordering is what wins the
Endpoints-removal race. If the listener closed first, the LB would keep sending
requests for up to ≈3 s and every one would be refused (502s at the edge).
During the window the instance still accepts, so in-flight and late-routed
requests are served. `Connection: close` stops clients from parking new requests on old sockets.

| Setting | Value | Why |
|---|---|---|
| Readiness window `PULSELY_READINESS_DRAIN_DELAY_MS` | **5 000 ms** behind any LB (0 in dev/tests) | ≥ the edge's worst-case detection (1 s × 2 + 1 s timeout ≈ 3 s) plus margin. Ch 36 replaces it with a `preStop` sleep sized to the Kubernetes probe. |
| Drain deadline `PULSELY_DRAIN_DEADLINE_MS` | **30 000 ms** | Tied to request duration, not guessed. Interactive p99 is milliseconds and the export p99 is ≈1.5 s, but the export's worst case is **capped at 25 s**, so the deadline is the slowest route's bound + 5 s margin. An export inside its cap is never force-killed. Startup warns if `export time cap ≥ drain deadline`. |
| Kill grace `PULSELY_KILL_GRACE_MS` | **1 000 ms** | After a forced kill, handlers get this long to write their audit row before the DB pool closes. Resource closing in the forced path is bounded by it too. |
| Platform grace (`terminationGracePeriodSeconds`) | **≥ 45 s** | Must be **strictly greater** than the whole budget: readiness window + drain deadline + kill grace + resource close = 5 + 30 + 1 + 1 = 37 s, rounded up with margin. If it is ≤ that, the platform SIGKILLs a process that *would* have drained, and the log never says why (book pitfall "Kubernetes SIGKILLs you mid-drain"). |

**"In flight" means the handler, not the response.** The lifecycle tracks every
`ServerResponse` (registered with `prependListener`, so it runs before the app's
handler) *and* every handler's promise (`lifecycle.track`). Resources close only
when both sets are empty, because a handler can outlive its response: the
export writes its audit row after the last byte. Ex 2 found both bugs this
prevents (see Consequences).

**What gets force-killed at the deadline.** Every response still in flight. Its
socket is destroyed, so the client sees a truncated body or a reset, never a
silently "complete" one. Export cursors are destroyed and their pg connections
discarded. The audit row records `outcome: "shutdown-killed"`. Queued and
running piscina tasks are dropped (`pool.destroy()`), and Ch 7 process-pool
children are killed. Exit code **1** = forced. **0** = clean drain. Other codes
mean something else: 133/134 V8 heap OOM (arm64 / x64), 137 kernel OOMKill or
SIGKILL (Ex 1). So a deploy dashboard can tell "drained", "deadline fired" and "crashed" apart.

**The idempotency assumption clients must satisfy.**

- `ECONNREFUSED` means the request never reached the process. It is safe to
  retry against another replica for any method (the Ch 6 edge already retries
  `connect-failure,reset-before-request` only).
- A reset or truncated response **after** the request was sent is ambiguous.
  Only idempotent methods (`GET`, `PUT`, `DELETE`) may be retried blindly.
  Exports are `GET`: a truncated export (missing chunked terminator or gzip
  trailer) is retried from the start.
- **Non-idempotent writes must carry an `Idempotency-Key`** (`POST /claims`,
  e-prescriptions). After a forced kill, the server must answer a retry with
  the original outcome, not perform the write twice. This is a *requirement on
  the API*. Pulsely has no claims endpoint yet; the key is introduced in Ch 10
  (`POST /claims` with `Idempotency-Key`) and its storage and semantics in Ch 25.
  Until then, no non-idempotent PHI write may be exposed through a path that a
  retrying client or proxy can replay.

## Alternatives considered

- **`server.close()` immediately on SIGTERM (no readiness window).** Simplest,
  and correct for a single process with no LB. Rejected: it loses the race with
  the LB. In scenario C every request routed after the signal is refused
  (57 of 203 chart reads in the recorded run). Counts vary between runs, but
  every run refuses requests that a readiness window would have served.
- **A short deadline ≈ interactive p99 (2–3 s).** Fast deploys and rollbacks.
  Rejected *for now*: it would force-kill any in-cap export longer than the
  deadline (scenario D shows exactly that). Revisit once exports move to async
  jobs (Ch 26). The deadline can then drop to a few seconds, tied to
  interactive p99 alone.
- **No deadline (wait forever).** Never drops work, but one slow-loris export
  (book §9) blocks a deploy indefinitely, and the platform SIGKILLs us anyway.
  Rejected (invariant 2).
- **A library (`http-terminator`, `stoppable`).** They solve the idle
  keep-alive problem (we use `server.closeIdleConnections()`, Node ≥ 18.2).
  They track sockets, not handlers, so they would still have lost the audit row
  found in Ex 2.

## Consequences

- Worst-case time to stop one instance is ≈37 s. Rolling deploys and rollbacks
  are bounded by that per batch. That is the price of never cutting an in-cap export.
- The drain is **validated, not assumed** (`ex2-drain.txt`, 16 concurrent
  exports + 50 chart reads/s, SIGTERM mid-flight):
  - A (5 s-class window, here 1.5 s): 48/48 exports complete, 0 dropped,
    `drained 32 request(s) in 1517 ms`, exit 0, 48/48 audited.
  - B (window shorter than an export): the listener closes with 16 in flight;
    all finish, 0 dropped, exit 0.
  - C (no window, readiness ignored): 0 dropped mid-response, but 57 chart
    reads routed after the signal were refused (ECONNREFUSED). This is the
    race the window exists for.
  - D (misconfigured cap > deadline): `force-killed 2 … their cleanup/audit
    finished; exit 1`, both audited `shutdown-killed`.
- Two bugs were found by this validation and fixed with regression tests:
  1. The lifecycle's `'request'` listener ran *after* the app's. A handler that
     answers synchronously (`/readyz`, polled by the LB *during* the drain) had
     already sent headers, so `setHeader('Connection','close')` threw and crashed
     the process mid-drain. Fix: `prependListener` plus a `headersSent` guard.
  2. Resources closed when the last *response* closed. The force-killed exports
     had streamed ≈390,000 PHI rows each and left **no audit row**. Fix:
     `lifecycle.track(handler)`, waiting on handlers, and the bounded kill grace.
- The policy has a startup check: `export time cap ≥ drain deadline` logs a
  warning, which is the misconfiguration behind scenario D.
- The audit write is still best-effort (logged, not retried). Making it durable
  is Ch 34's outbox.
