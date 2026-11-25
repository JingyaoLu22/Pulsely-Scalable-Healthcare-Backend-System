# ADR-002: Terminate TLS at a reverse proxy, not in the app process

- **Status:** Accepted (Ch 2). **Amended by [ADR-006](ADR-006-edge-tls-termination-with-re-encryption.md) (Ch 6):** the edge still terminates public TLS, but the internal hop is now re-encrypted (the reversal condition below was judged met for a PHI platform). Implemented in Ch 6 with Envoy (open-source Nginx lacks the active health checks the exercise needs).
- **Date:** 2026-11-25
- **Deciders:** Pulsely backend (book exercise, Ch 2 §5)

## Context

Pulsely must be served over `https://`: the bytes carry PHI, and TLS is what
makes them confidential and tamper-evident on shared networks. Pulsely v0 is
a hand-rolled HTTP/1.1 server on `node:net`. There are two places to terminate
TLS:

1. **In the app process.** Every Pulsely instance holds a certificate and
   private key and performs the handshake (e.g. `tls.createServer`).
2. **At a reverse proxy** (Nginx/Envoy/an ALB) in front of the instances. The
   proxy does the handshake and forwards plaintext HTTP/1.1 to the app over the
   private network.

Forces at play:
- Certificates expire and must be rotated (ACME / Let's Encrypt every ~60–90 days).
- We will run **N identical instances** behind a load balancer (Ch 1 statelessness, Ch 6).
- The handshake's asymmetric crypto costs CPU that the single-threaded event
  loop would otherwise spend on requests.
- We already need a proxy to **buffer slow clients** (the slowloris hazard seen
  in Ch 2 Exercise 4, defended for real in Ch 4/6), health-check, and balance load.
- TLS policy (protocol versions, cipher suites, HSTS) must be the same everywhere.

## Decision

**Terminate TLS at the reverse proxy.** Pulsely processes speak plaintext
HTTP/1.1 on an unprivileged port (`:3000`) and bind to the private network. The
proxy owns certificates, keys, TLS policy, and HTTP→HTTPS redirects.

## Alternatives considered

| Alternative | Why not (for now) |
|-------------|-------------------|
| TLS in every app process | Each of N instances needs the private key (a bigger blast radius if one is compromised). Rotation becomes a fleet-wide deploy. Handshake CPU competes with request handling on the event loop. The proxy is still needed for buffering and balancing, so we'd pay for both |
| TLS at the proxy **and** re-encrypt to the app (TLS/mTLS on the internal hop) | Correct for zero-trust networks, but it adds a certificate authority, workload identities, and rotation for every instance. That is overkill until the trigger below fires |
| TCP passthrough (L4 proxy, app terminates) | Gives up the proxy's L7 powers (buffering, header normalization, path routing) that Ch 6 needs |

## Consequences

**Positive**
- Certificates and keys live in one place, and rotation is a proxy reload, not
  an app deploy.
- The app has no private key in its blast radius. A code-execution bug in a
  handler can't steal the cert.
- Handshake CPU is offloaded from the event loop.
- One TLS policy for the whole fleet, plus a single place to add HSTS and
  security headers.
- It composes with what the proxy already does: buffering slow clients, health
  checks, load balancing.

**Negative / accepted risk**
- **The proxy→app hop is plaintext inside the trust boundary.** Anyone with a
  foothold on the private network can read PHI on that hop. For a HIPAA system
  this is a deliberate, documented risk acceptance, not a default.
- The app no longer sees the client's IP or scheme directly. It must trust
  `X-Forwarded-For` / `X-Forwarded-Proto`, and only from the proxy (Ch 6).
- The proxy is a new critical component and must itself be redundant.

## When we would reverse it

**The one condition: the internal network can no longer be treated as
trusted.** For example, a multi-tenant cluster shared with other workloads, a
compliance/zero-trust mandate that PHI must be encrypted on every hop, or
traffic that crosses a network we don't control (another AZ/VPC over a shared
link). Then we keep the edge proxy but **re-encrypt to the app with mutual TLS**
(service mesh or proxy-to-app mTLS), so every hop is authenticated and
encrypted.

## Notes

v0 (Ch 2) speaks plaintext and has no TLS at all. This ADR records the decision
ahead of the Ch 6 implementation, exactly as the book sequences it.
