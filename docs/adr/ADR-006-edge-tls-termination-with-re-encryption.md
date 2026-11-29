# ADR-006: Terminate TLS at the edge proxy AND re-encrypt to upstream

- **Status:** Accepted (Ch 6). **Amends ADR-002** (which accepted a plaintext internal hop).
- **Date:** 2026-11-25
- **Implemented in:** `infrastructure/edge/` (Envoy) and `src/v0/server.ts` (TLS listener)
- **Amended by [ADR-013](ADR-013-express-pipeline-and-middleware-order.md) (Ch 13, implementation only):** the upstream is the Express service (`src/express/main.ts`, TLS listener in `src/v1/server.ts`), named `pulsely-api.internal` (SNI, SAN match, health-check host); the edge owns HSTS (overwrites the app's copy) and logs the request id it mints. The decision itself is unchanged.

## Context

ADR-002 (Ch 2) decided that a reverse proxy, not the app, terminates public TLS,
and it accepted the cost: *"traffic between the proxy and the app travels as
plaintext inside the trust boundary."* It named the reversal condition: an
internal network that can no longer be treated as trusted.

Ch 6 §7 lays out the full spectrum for where TLS terminates:

1. **Edge-terminate, plaintext internally.** Central certs, L7 routing and
   caching, fastest.
2. **Edge-terminate AND re-encrypt to each upstream.** Keeps L7 routing and
   caching, and every internal hop is still encrypted.
3. **Full passthrough** (end-to-end TLS/mTLS to the app). Strongest, but no hop
   can read HTTP, so there is no L7 routing or edge caching.

Pulsely carries PHI on every internal hop: a chart in flight between proxy and
app is still a HIPAA exposure, and "it's behind the firewall" is not a control
an auditor accepts. At the same time we *need* L7 at the edge. That means
path routing, readiness-based load balancing, request buffering (the Ch 4
slow-client defense), and caching of public reference data (Ch 6 Ex 4).

## Decision

**Option 2.** The edge proxy (Envoy) terminates client TLS (1.2/1.3, ALPN
`h2`/`http/1.1`, plus HTTP/3 over QUIC). It then **opens a new TLS 1.3
connection to each Pulsely instance** and validates the instance certificate
against our CA, with SAN `pulsely-v0.internal`. Pulsely instances serve
HTTP/1.1 **inside TLS** on an unprivileged port.

Supporting rules that are part of this decision:
- The edge serves the **full chain** (leaf + intermediate). Certificates are
  automated (ACME in production). The lab uses a local CA from
  `infrastructure/edge/certs/make-certs.sh`.
- The edge sets **HSTS** and advertises **HTTP/3** via `Alt-Svc`.
- Instances honour `X-Forwarded-For`/`-Proto` **only from the edge's IP**
  (`PULSELY_TRUSTED_PROXIES`). The edge does not trust client-supplied
  forwarded headers (`xff_num_trusted_hops: 0`, no "internal" client ranges).
- The public edge never terminates TLS in Node. Node terminates only the
  *internal* re-encrypted hop, over long-lived pooled connections (the
  handshake cost is amortized; Envoy's upstream idle timeout of 3 s sits below
  v0's keep-alive of 5 s).

## Alternatives considered

| Option | Why not |
|--------|---------|
| Plaintext internal hop (ADR-002 as written) | PHI in cleartext on the internal network. A sniffer on any host on that segment reads charts. Rejected for a PHI platform |
| Full passthrough / mTLS to the app | Loses L7 at the edge: no readiness-based balancing on HTTP, no request buffering, no caching of public data. Reconsider for a single high-sensitivity service that can give those up (and mTLS identity is Ch 32) |
| Re-encrypt with **mTLS** (the app also verifies the edge) | The right end state. Client-certificate issuance and rotation are Ch 32's subject, so for now the hop is one-way TLS (the edge authenticates the instance) |

## Consequences

**Positive (measured in Ch 6):**
- A capture on app1's interface during chart fetches shows **0 plaintext MRN
  bytes** and only TLS 1.3 records (`evidence/chapter-06/ex1-edge.txt` §F).
- The edge still does L7 work: round-robin across instances, active readiness
  checks, an HTTP→HTTPS redirect, h2 and h3 to clients, request buffering.

**Negative / accepted:**
- An extra TLS handshake per *new* upstream connection, plus symmetric crypto on
  every request inside the app's event loop. Kept small by connection pooling
  (measured: ~19k req/s through both TLS legs on the lab box).
- Instance certificates must now be issued and rotated too, and v0 reads its
  certificate at boot (no hot reload), so rotating it means a rolling restart.
  That is safe now that draining is proven (Ch 6 Ex 1).
- One-way TLS only: the instance does not authenticate the edge (mTLS, Ch 32).

## Reversal conditions

- **Toward plaintext internal:** only on a genuinely isolated, attested network
  segment where PHI exposure on the wire is otherwise controlled, and the
  measured TLS cost matters.
- **Toward passthrough/mTLS end-to-end:** when a service handles the most
  sensitive flows on a shared substrate (zero-trust mandate) and can live
  without edge caching and routing for them.
