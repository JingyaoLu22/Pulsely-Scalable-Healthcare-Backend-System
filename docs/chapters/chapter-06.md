# Chapter 6: Networking II: TLS, HTTP/1.1–3, Proxies, Load Balancers, CDNs

> **Book source:** `references/handbook/docs/part-1-foundations/ch06-networking-ii-tls-http-proxies.md` · **Tag:** `chapter-06`
> **Pulsely stage:** **v0 complete.** Two v0 instances run behind a TLS-terminating, h2/h3, L7 load-balancing edge (Envoy) that re-encrypts to upstream. This closes Part I.

## 1. Learning objectives

- Keep the edge's **three orthogonal axes** apart: **encryption** (TLS),
  **framing** (the HTTP version), **topology** (proxy/LB/CDN).
- Know TLS's three guarantees (confidentiality, integrity, server-only
  authentication by default), the **separation of key agreement (ECDHE, forward
  secrecy) from identity (the cert chain)**, SNI, ALPN, and 1-RTT (1.3) vs 2-RTT
  (1.2).
- Know that HTTP semantics are version-invariant and only framing changes, and
  where **HOL blocking** lives in 1.1 (requests), 2 (TCP), and 3 (solved per
  stream).
- See a request as a **chain of hops, each terminating and re-originating a
  connection**.
- Operate the edge: health-check **liveness shallow, readiness deep**; draining;
  trusting `X-Forwarded-*` only from known proxies; retries bounded by
  idempotency; **cache correctness = key + freshness + `Vary`**.

## 2. Core concepts (in my own words)

- **"Termination" is the one verb.** TLS termination, L7 routing, and caching
  all mean a hop decrypts, understands, and re-originates the request. There is
  no single connection from browser to app.
- **ALPN picks the HTTP version inside the TLS handshake**, so "enable h2" means
  "offer h2 at whatever hop terminates TLS".
- **TLS 1.3 encrypts the certificate. SNI still leaks the hostname.**
- **Readiness, not liveness, gates traffic.** On SIGTERM, fail readiness
  *first*, keep serving until the LB notices, then stop accepting.
- **A cache that ignores the auth dimension turns a hit into a breach.**

## 3. What exists / what changes / what stays deferred

- **Existed:** v0 (Ch 2–5). A single plaintext process.
- **This chapter adds:**
  - **The edge** (`infrastructure/edge/`): Envoy with TLS termination
    (h2/http1.1 via ALPN, and HTTP/3 over QUIC), an HTTP→HTTPS redirect, HSTS,
    `Alt-Svc`, **request buffering**, L7 round-robin over two v0 instances,
    **active readiness checks**, **re-encryption to upstream** (TLS 1.3, SAN
    validation), retries only on provably-not-sent failures, and an upstream
    idle timeout below v0's keep-alive.
  - **A local CA** (root → intermediate → leaf) via
    `infrastructure/edge/certs/make-certs.sh`. Keys are gitignored.
  - **v0 increments:**
    - `/healthz` (liveness) and `/readyz` (readiness, 503 while draining);
    - a SIGTERM sequence of **readiness flip → delay → stop accepting → drain**;
    - an optional **TLS listener** for the internal hop (bounded handshake time);
    - **trusted-proxy** `X-Forwarded-*` resolution (`src/v0/forwarded.ts`), with
      the client IP and protocol logged per request;
    - `GET /reference/formulary` (public, cacheable);
    - `GET /patients/:id/chart`, a **lab-session stub** with care-team
      authorization, `Cache-Control: private, no-store` + `Vary: Cookie`, and a
      lab-only unsafe switch;
    - `GET /patients/:id/documents/:docId` (synthetic 128 KiB scans).
  - **ADR-006**, which amends ADR-002.
- **Deferred:** real authentication (the session stub is replaced in
  Ch 13/14/32), mTLS on the internal hop (Ch 32), shared state across
  instances (Part IV; the divergence is demonstrated below), certificate
  automation with ACME (production, Ch 37/38), the edge's own redundancy (Ch 29/37).

## 4. Implementation details

### Files created or modified

| File | Purpose |
|------|---------|
| `infrastructure/edge/envoy.yaml` | The edge: listeners (:8080 redirect, :8443 TCP TLS h2/h1.1, :8443/udp QUIC h3), buffer + router filters, cluster with active checks, upstream TLS, retry policy |
| `infrastructure/edge/compose.yaml` | Envoy + app1 + app2 (+ `lab` profile client), network 10.60.0.0/24 |
| `infrastructure/edge/certs/make-certs.sh` | Local root CA → intermediate → `edge` and `internal` leaves (90 days) |
| `src/v0/forwarded.ts` | `resolveClient()`: trust X-Forwarded-* only from trusted peers, walking right-to-left |
| `src/v0/lab-sessions.ts` | Synthetic session table for the cache drill (**not** auth) |
| `src/v0/app.ts` | `/healthz`, `/readyz`, formulary, chart, document download; handlers get a `RequestContext` |
| `src/v0/server.ts` | TLS listener option, `trustedProxies`, per-request client resolution and logging |
| `src/v0/main.ts` | TLS cert/key env, trusted proxies, readiness-flip delay, unsafe-cache switch |
| `tests/v0/forwarded.test.ts`, `tests/v0/edge.test.ts` | 12 new tests (forwarded trust and spoofing, liveness/readiness, cache headers, documents, TLS hop) |
| `labs/ch06/Dockerfile` | Lab client: Debian trixie curl (**HTTP/3**), openssl, tcpdump/tshark, tc, Node |
| `labs/ch06/ex1-edge.sh`, `ex1-rolling-deploy.sh` | Ex 1 verification and the draining proof |
| `labs/ch06/ex2-handshake.sh` | Ex 2 handshake archaeology |
| `labs/ch06/ex3-hol.sh`, `hol-summary.mjs` | Ex 3 HOL demo |
| `labs/ch06/cache/*`, `ex4-cache-drill.sh` | Ex 4 Varnish safe/unsafe VCLs and the drill |
| `labs/tools/loadgen.ts` | `--tls 1 --ca --servername` |
| `docs/adr/ADR-006-…md`, ADR-002 (status amended) | ADR |

### Architecture

```
                    10.60.0.0/24 (docker network)
 client ──TCP+TLS1.3, ALPN h2──▶ ┌───────────────── Envoy edge 10.60.0.2 ─────────────────┐
 client ──QUIC (h3) ───────────▶ │ :8443 tcp+udp  TLS terminates here (full chain, HSTS)   │
 client ──http :8080──▶ 301 ───▶ │ buffer filter (≤1 MiB) → router → retry(connect-failure)│
                                 │ cluster pulsely_v0: ROUND_ROBIN, active GET /readyz 1 s │
                                 └──────────────┬───────────────────────────┬──────────────┘
                                   TLS 1.3 (re-encrypted, SNI+SAN pulsely-v0.internal), HTTP/1.1, pooled
                                                ▼                           ▼
                                    app1 10.60.0.11:3443           app2 10.60.0.12:3443
                                    v0 (TLS listener)              v0 (TLS listener)
                                    trusts XFF only from 10.60.0.2; in-memory store (per instance!)
```

### Non-obvious decisions

1. **Envoy instead of Nginx.** The exercise requires *active* health checks,
   which open-source Nginx doesn't have. Envoy also covers upstream TLS with SAN
   checks and HTTP/3. The book allows either.
2. **The LB probes `/readyz`, not `/healthz`.** The LB asks a readiness question
   (should I route here?). Liveness (`/healthz`, shallow) is for an orchestrator's
   restart decision (Ch 36), and Ch 29 asks for both.
3. **The edge buffers request bodies.** Two reasons. It is Ch 4's slow-client
   defense. It also turned out to be *required*: Envoy forwards an HTTP/3
   request whose stream end arrives after its headers as HTTP/1.1 with
   `Transfer-Encoding: chunked`, which v0 refuses with 501 by design (Ch 2's one
   framing rule). Buffering converts it to Content-Length framing. (Found in the
   first Ex 1 run: `curl --http3-only` → 501 from v0.)
4. **`no_traffic_interval: 1s`.** By default Envoy probes only every 60 s until
   the cluster has carried traffic, and an already-scheduled 60 s timer isn't
   shortened when traffic starts. A freshly started edge therefore could not
   eject a draining instance, which caused ~500 503s per deploy. Measured and
   diagnosed in §6.
5. **Retry only `connect-failure,reset-before-request`.** These are the requests
   that provably never reached an instance. A blanket retry on reset or 5xx
   could re-run a non-idempotent POST.
6. **Upstream idle timeout (3 s) < v0 keep-alive (5 s)**, so the proxy never
   reuses a connection the app is just closing (the Ch 3/5 keep-alive race).
7. **`internal_address_config` = loopback only.** Envoy's default treats every
   RFC 1918 client as "internal" (more trusted). At the edge, no client is
   internal.
8. **v0's forwarded-header algorithm** walks X-Forwarded-For from the right
   while hops are trusted, so a client-prepended `6.6.6.6` is never chosen.

## 5. How to reproduce

```bash
npm install && npm test && npm run build
sh infrastructure/edge/certs/make-certs.sh                 # local CA + certs (gitignored)
docker build -t pulsely-lab-ch06 labs/ch06
docker compose -f infrastructure/edge/compose.yaml --profile lab up -d
curl --cacert infrastructure/edge/certs/out/ca.pem --resolve api.pulsely.local:8443:127.0.0.1 \
     https://api.pulsely.local:8443/patients/p-1001        # from the host, via the edge

sh labs/ch06/ex1-edge.sh              # redirect, ALPN, h1.1/h2/h3, round-robin, XFF, internal-hop sniff, statelessness
sh labs/ch06/ex1-rolling-deploy.sh    # rolling deploy with/without readiness delay, and a crash
sh labs/ch06/ex2-handshake.sh         # s_client chain, ClientHello, 1.3 vs 1.2 RTTs, cert visibility, chain pitfall
TRIALS=5 sh labs/ch06/ex3-hol.sh      # HOL: h1.1x6 vs h2 vs h3 with 40 ms RTT ± 2% loss
docker compose -f infrastructure/edge/compose.yaml --profile lab down
sh labs/ch06/ex4-cache-drill.sh       # Varnish safe/unsafe × app safe/unsafe
```

## 6. Verification & results (raw output in `evidence/chapter-06/`)

**Tests:** 57/57 (3× repeated). The TLS test runs against a throwaway cert that
`openssl` generates at test time, and it was confirmed to run, not skip.

### Ex 1: stand up the edge (`ex1-edge.txt`)

| Requirement | Observed |
|---|---|
| HTTP → HTTPS redirect | `301 Moved Permanently`, `location: https://api.pulsely.local:8443/…` |
| TLS terminates at the edge, real cert path | TLSv1.3 / TLS_AES_256_GCM_SHA384 / x25519; leaf `CN=api.pulsely.local` issued by the intermediate; SAN matched |
| HTTP/2 to clients | `ALPN: server accepted h2` → `HTTP/2 200`; HSTS and `alt-svc: h3=":8443"` set |
| Same URL over 1.1 / 2 / 3 | `HTTP/1.1 200`, `HTTP/2 200`, `HTTP/3 200` (edge log protocol field agrees) |
| L7 round-robin, two instances | Upstream alternates `10.60.0.11` / `.12`. Ordering is per Envoy worker, so it isn't strictly alternating per request |
| Active health checks | Both upstreams `health_flags::healthy` via `GET /readyz` over the TLS hop. Ejection and re-addition events logged (see draining) |
| `X-Forwarded-*`, proxy only | Client spoofs `X-Forwarded-For: 6.6.6.6`, `-Proto: http`. The edge forwards `xff="6.6.6.6,10.60.0.100"` and v0 logs **`client=10.60.0.100 proto=https`**. The same spoof sent **directly** to app1 is also ignored (`client=10.60.0.100`) |
| **Re-encrypted** to upstream | Sniffing app1's interface during chart fetches: 41 packets, **0 plaintext MRN hits**, ServerHello `0x0304` (**TLS 1.3**), only handshake/CCS-compat/application-data records |
| (Statelessness, borrowed on credit) | POST a vital through the edge, then GET it ×4: **0, 2, 0, 2 items**. Each instance has its own in-memory store |

**Draining (`ex1-rolling-deploy.txt`).** 32 TLS clients keep loading the edge
(~45k req/s) while instances restart, on a **freshly started edge**:

| Scenario | Requests | Non-200 | Dropped |
|---|---|---|---|
| **A. Rolling deploy (app1 then app2): readiness flip, 3 s, then drain** | 1,139,378 | **0** | **0** |
| B. Same, no readiness delay (stop accepting at once) | 1,070,022 | 535 × 503 (`UO,UF` 503, `UC` 32) | 0 |
| C. Crash: `SIGKILL` app1 under load | 352,983 | 580 × 503 | 0 |

In A, app1 had **one** connection left to drain (Envoy had already moved its
traffic away), and the logs show `eject_unhealthy_event` then
`add_healthy_event`. In B, the `UO` flag is Envoy's **retry circuit breaker**
(default 3 concurrent retries, `upstream_rq_retry_overflow`): retries cannot
mask a mass connection failure, by design. That is why the readiness flip, not
retries, is the fix.

**How the `no_traffic_interval` fault was found.** The first run of scenario A
produced 1,216 503s. Edge logs showed Envoy kept sending app1 ~24k req/s
throughout the readiness window, and health-check counters showed no failures.
Probing `/readyz` by hand returned 503 within 0.5 s of SIGTERM, so v0 was
correct. On a quiet edge, Envoy *did* eject app1. Right after an edge restart,
however, it ran **8 health checks in 56 s** before resuming 1/s. That is its
60 s `no_traffic_interval`. Every failing trial had run inside that window
(I had recreated the edge ~45 s earlier). With `no_traffic_interval: 1s`, a
fresh edge gives 0 errors.

### Ex 2: handshake archaeology (`ex2-handshake.txt`)

- **Chain sent:** `0 s:CN=api.pulsely.local i:…Intermediate` → `1 s:…Intermediate
  i:…Root`; `Verify return code: 0 (ok)`, ALPN `h2`.
- **ClientHello (tshark):** 30 cipher suites (TLS 1.3 suites first);
  **SNI `api.pulsely.local` in cleartext**; **ALPN offer `h2`, `http/1.1`**;
  supported versions 1.3 and 1.2; key shares **`X25519MLKEM768`** (a
  post-quantum hybrid) and `x25519`.
- **Round trips** (client egress +50 ms, mean of 5):

| | TCP connect | **TLS handshake** | time to first byte |
|---|---|---|---|
| TLS 1.3 | 52 ms | **57 ms (1 RTT)** | 194 ms |
| TLS 1.2 | 52 ms | **109 ms (2 RTT)** | 244 ms |

- **Certificate on the wire:** with TLS 1.3, tshark can read only ClientHello
  and ServerHello, and no certificate subject is visible. With TLS 1.2 it reads
  Certificate, ServerKeyExchange, ServerHelloDone, and ClientKeyExchange, and
  **every subject in the chain** is visible to an eavesdropper.
- **Incomplete-chain pitfall:** `openssl verify` of the leaf alone →
  **verification failed**. With the intermediate → **OK**.

### Ex 3: head-of-line blocking (`ex3-hol.txt`)

24 synthetic documents × 128 KiB; 5 trials; netem on both directions of the
client↔edge path.

| Network | HTTP/1.1 (6 conns) | HTTP/2 (1 conn) | HTTP/3 (1 QUIC conn) |
|---|---|---|---|
| 40 ms RTT, no loss: median load | 544 ms | 692 ms | 455 ms |
| **+ 2 % loss each way: median load** | **1,288 ms** | **8,969 ms** (3.6–11.2 s) | **657 ms** |
| …per-doc completion, first / median / last | 69 / 200 / 869 ms | **4,425 / 6,492 / 8,351 ms** | 435 / 482 / 607 ms |

- **HTTP/2 under loss:** even the **first** of 24 documents took 4.4 s. Every
  stream rides one ordered TCP byte stream, so each lost segment stalls them all,
  and the one shared congestion window collapses for all of them. That is the
  TCP-layer HOL invariant.
- **HTTP/3** recovers per stream and was barely affected (+44% vs no loss).
- **HTTP/1.1 ×6** spreads loss across six independent TCP connections. Its first
  documents finish fast, but its tail is long.
- **Without loss, h2 on one connection was slower than h1.1 on six.** Six
  connections get six initial congestion windows during slow start, which is
  exactly the "six connections" hack h2 replaced.
- **Caveat:** QUIC and TCP here also differ in congestion-control and
  loss-recovery implementation (Envoy/QUICHE vs Linux TCP), so not all of the
  ~14× gap is HOL alone.

### Ex 4: cache + safety drill (`ex4-cache-drill.txt`)

| Shared-cache policy × app headers | formulary | Dr. Reyes (on team) | **Dr. Okafor (off team)** | anonymous |
|---|---|---|---|---|
| 1. safe VCL × `private, no-store` | MISS → **HIT** | 200 MISS | **403** | 401 |
| 2. **unsafe** VCL × `private, no-store` | HIT | 200 MISS | **403**: Varnish won't store `private` | 401 |
| 3. safe VCL × **`public, max-age=60`** | HIT | 200 MISS | **403**: the cookie forces a pass | 401 |
| 4. **unsafe × public (both broken)** | HIT | 200 MISS | **200 HIT: "José Muñoz's chart rendered for Dr. Ana Reyes"** | **200 HIT: same leak** |
| 5. fixed again | HIT | 200 | **403** | 401 |

The leak (row 4) is a reportable HIPAA breach: a clinician *not* on the care
team, and an unauthenticated user, received another clinician's view of a
patient's chart, served from the shared cache.

## 7. Exercise solutions

1. **Edge:** all bullets met and verified (table above), including "a deploy of
   one instance doesn't drop traffic": 1.14 M requests, 0 errors.
2. **Handshake:** cipher list, ALPN, SNI, and chain identified. **TLS 1.2 costs
   exactly one more RTT** (+52 ms at a 50 ms RTT).
3. **HOL:** h2's single TCP connection collapses under 2% loss (all streams late
   together). h3 does not. h1.1×6 sits in between.
4. **Cache:** public pages are cached (same `generatedAt`, `X-Cache: HIT`). The
   chart is never shared while *either* layer is correct. The leak was made to
   happen and then closed.

## 8. Common pitfalls (observed)

- **h3 → upstream h1.1 chunked → 501.** A framing mismatch between hops, and a
  "which axis?" bug (framing, not encryption).
- **LB default health-check intervals.** Envoy's 60 s `no_traffic_interval`
  silently disabled ejection on a fresh edge.
- **"Retries will cover the deploy."** Envoy's retry circuit breaker
  (3 concurrent) capped them: 535 errors without the readiness flip.
- **Envoy upstream TLS defaults to max 1.2.** The internal hop negotiated 1.2
  until `tls_params` was set.
- **Envoy flushes access logs every 10 s by default.** Scripts reading the log
  immediately saw nothing (`--file-flush-interval-msec 100`).
- **Serving only the leaf certificate**: verification fails for clients without
  the intermediate.
- **Trusting `X-Forwarded-For` blindly**: the spoofed `6.6.6.6` reached v0
  *inside* XFF. Only the right-to-left trusted walk stops it.
- **Lab slips (kept as lessons):** `curl --parallel-immediate` disables
  multiplexing (my first h2/h3 numbers used 24 connections); `asort` is gawk-only;
  zsh doesn't word-split `$VAR` (a debug run silently did nothing);
  `docker run --rm` discarded a sniffer's output.

## 9. Engineering trade-offs

- **TLS termination (ADR-006):** edge-terminate plus re-encrypt costs an extra
  internal handshake per pooled connection and symmetric crypto per request in
  v0's loop, in exchange for no plaintext PHI on the wire, while keeping L7 at
  the edge.
- **Buffering at the edge:** it protects v0's loop from slow uploads and fixes
  framing interop, at the cost of edge memory per in-flight body (capped at
  1 MiB) and no streaming of large uploads through the edge (revisit with
  object storage, Ch 29).
- **Readiness delay (3 s):** zero-error deploys, at the cost of 3 s more per
  instance restart and a grace period that must exceed delay + drain (20 s).
- **h2 vs h1.1 vs h3:** the measurements back "h2/h3 to clients, h1.1 internally"
  (the internal hop is low-loss and pooled). h3 wins on lossy networks but needs
  UDP through every middlebox.
- **Session stub:** a deliberately fake identity layer that exists only to make
  the cache drill meaningful. The real thing is Ch 32.

## 10. Known limitations

- **The edge itself is a single Envoy** (a SPOF, which §7 rejects as a
  production edge). Redundant edges and a managed LB are Ch 29/37.
- **Instances don't share state:** vitals diverge across app1/app2 (shown). Part IV.
- **No mTLS:** the instance can't verify it's talking to *our* edge (Ch 32).
- **Lab certificates** are file-based, readable keys (0644) from a local CA. No
  ACME, no rotation automation.
- **Least-connections and slow-start** (§5) are not configured. Round-robin fits
  v0's uniform cost profile.
- **No 0-RTT** (Envoy default off). The replay hazard is noted for later chapters.

## 11. ADRs

- **ADR-006: Edge TLS termination with re-encryption to upstream.** Accepted;
  amends ADR-002.

## 12. Differences from the book

- **Envoy rather than Nginx** (the book allows either), because of the
  active-health-check requirement.
- **"fronted by a load balancer":** Envoy fills both roles (TLS-terminating
  reverse proxy and L7 LB) in one process. The book's §1 calls the edge "a role,
  not a box". A separate L4 tier is not modelled.
- **`/readyz` as the LB check** (plus `/healthz` for liveness), per the chapter's
  own liveness/readiness rule.
- **The readiness flip before drain** is borrowed on credit from Ch 8 (previewed
  in Ch 3 §5). It was necessary to meet "draining works" with zero errors.
- **Varnish stands in for the CDN** and runs in front of plaintext v0 (Varnish
  OSS doesn't speak TLS). A real CDN terminates TLS itself.
- **Additions** beyond the book: request buffering at the edge (Ch 4's defense,
  required for h3 interop), HSTS, the `no_traffic_interval` fix, and HTTP/3
  served by the edge.
