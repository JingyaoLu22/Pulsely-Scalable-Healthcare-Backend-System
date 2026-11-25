# The request spine (Pulsely)

> Introduced in Ch 1. Every later chapter zooms into one box of this diagram.
> When lost, ask: **which box am I in?**

## Teaching spine for `GET /worklist`

```
 browser ─▶ DNS ─▶ TCP ─▶ TLS ─▶ load balancer ─▶ server ─▶ handler ─▶ database
    ▲                                                                     │
    └─────────────────────────── response travels back ◀──────────────────┘
```

| Hop | What happens | Latency contributor | Failure mode | Deep dive |
|-----|--------------|---------------------|--------------|-----------|
| DNS | `api.pulsely.health` resolves to an IP | 1 RTT to the resolver on a cold cache (tens of ms); ~0 when cached | NXDOMAIN or SERVFAIL: the request dies before any Pulsely code runs | Ch 5 |
| TCP | 3-way handshake (SYN → SYN-ACK → ACK) | 1 full RTT before a single HTTP byte | Connection refused (nothing listening), firewall timeout, lossy link | Ch 2, 5 |
| TLS | Authenticate the server cert and agree keys | +1 RTT (TLS 1.3), +2 RTT (TLS 1.2); ~0 on resumption | Expired cert, name mismatch, protocol or cipher mismatch | Ch 6, 31 |
| Load balancer | Picks one healthy instance out of N | Small routing cost; queueing when the backends saturate | No healthy instances → `503`; LB misconfiguration | Ch 6, 29 |
| Server | Accept the connection, read bytes, parse HTTP | Accept-queue wait; parse time | Accept queue full, fd exhaustion (`EMFILE`), slowloris | Ch 2–4, 7 |
| Handler | Pulsely's code: authZ, rules, query building | Our CPU time, plus waiting on everything below | Throws, an unhandled rejection hangs the request, wrong authZ leaks PHI | Ch 10–14 |
| Database | Separate machine across the network | Network RTT + query execution (often the dominant cost) | Slow query, pool exhausted, deadlock, primary down | Ch 15–19 |
| Return trip | Response retraces the path | Every network leg again, plus response size / bandwidth | Client gave up (timeout), connection reset mid-response | Ch 5, 30 |

**Physics of the spine (Ch 1 §3).**

- Latency is **additive and serial**:
  `total ≈ DNS + TCP + TLS + LB + (server queue + handler) + DB + return`.
  It can be no faster than the slowest serial hop.
- Availability **multiplies**: five hops at 99% give 0.99⁵ = **95.10%**
  (≈2,117 min of downtime per 30 days). Eight hops at 99.9% give 0.999⁸ =
  **99.20%** (≈344 min). Computed with `Math.pow` in the Ch 1 verification.
- Saturation is a **chain property**: a slow DB holds connections longer,
  which drains the pool, which grows the server queue, which grows the LB
  queue, which times out users.

## Production spine (what actually runs)

```
 client ─▶ CDN/edge ─▶ load balancer ─▶ [API gateway] ─▶ app #1 ─┐
                                                       ├─ app #2 ─┼─▶ Postgres (primary → replicas)
                                                       └─ app #N ─┘        │
                                                                          └─▶ Redis, queue/Kafka, search, partners
                                                                              (eligibility 270/271, clearinghouse 837/835, labs)
```

## Ownership and the trust boundary for `GET /worklist`

```mermaid
flowchart LR
  subgraph UNTRUSTED["UNTRUSTED (claims)"]
    B[Clinician browser / app]
  end
  subgraph INFRA["Shared infrastructure"]
    D[DNS]:::infra --> T[TCP]:::infra --> S[TLS]:::infra --> L[Load balancer]:::infra
  end
  subgraph PULSELY["Pulsely's own code (rulings)"]
    SV[Server: accept + parse]:::pulsely --> TB{{TRUST BOUNDARY<br/>authenticate + authorize<br/>+ validate}}:::boundary --> H[Handler: worklistService.forProvider]:::pulsely --> Q[(Queries → Postgres)]:::pulsely
  end
  B --> D
  L --> SV
  Q -. ruling travels back .-> B
  classDef infra fill:#dbeafe,stroke:#1d4ed8,color:#1e3a8a;
  classDef pulsely fill:#dcfce7,stroke:#15803d,color:#14532d;
  classDef boundary fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d,stroke-width:3px;
```

Plain-text version of the same picture:

```
[UNTRUSTED]           [SHARED INFRASTRUCTURE]                 [PULSELY'S OWN CODE]
 browser ──▶ DNS ──▶ TCP ──▶ TLS ──▶ LB ──▶ server ──▶ ((TRUST BOUNDARY)) ──▶ handler ──▶ queries ──▶ Postgres
                                                     authN + authZ +
                                                     input validation
```

There is **one** trust boundary, and it is the point where Pulsely first *acts* on
the request. TLS protects the bytes in transit (confidentiality and integrity),
but it does not tell us *who* is asking or *what they may see*. Authentication,
authorization, and validation sit just behind the server's parse step, before
the handler touches durable state. Infrastructure boxes carry the claim; only
Pulsely's code turns it into a ruling.

> **Planned evolution.** v0 (Ch 2) has no DNS name, TLS, or LB. In Ch 6 Nginx
> takes the TLS and LB boxes (TLS terminates at the proxy, ADR-002). Auth (the
> trust-boundary box) becomes real in Ch 13/14 (guards) and Ch 32 (OIDC, RLS).
