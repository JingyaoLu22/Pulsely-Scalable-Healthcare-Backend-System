# ADR-012b: Inbound webhook signature scheme

- **Status:** Accepted (Ch 12)
- **Date:** 2026-11-29
- **Implemented in:** `src/v1/webhooks.ts` (verify, inbox, worker), `src/v1/resources.ts` (`POST /v1/webhooks/claims`), `src/v1/domain/claims.ts` (monotonic status), `src/v1/clinical-store.ts` (idempotent remittance ledger), `api/openapi.yaml` (the partner contract)
- **Evidence:** `tests/v1/ch12-webhook.test.ts`, `docs/chapters/evidence/chapter-12/webhook-drill.txt`

## Context

The clearinghouse tells Pulsely when a claim is accepted, paid or denied by POSTing
to a public URL. Three facts drive the design:

1. **Anyone can POST to a public URL.** Without proof of origin and integrity, one
   request marks an unpaid claim as paid (phantom revenue, a corrupted ledger).
2. **A valid message can be replayed.** A signature proves who wrote the bytes and
   that they weren't altered, not *when*. A captured genuine `paid` event re-POSTed
   later is still validly signed.
3. **Delivery is at-least-once, in any order.** An honest sender that doesn't see our
   `2xx` retries, so duplicates are normal, and events can arrive late or out of order.

## Decision

- **Header:** `X-Pulsely-Signature: t=<unix seconds>,v1=<hex>` (several `v1` values
  allowed, for sender-side rotation).
- **Signature:** `v1 = HMAC-SHA256(secret, "<t>." ‖ raw body bytes)`, computed over the
  **raw request bytes**, before any JSON parsing. Re-serialised JSON reorders keys
  and rewrites numbers, so a signature over the parsed body breaks on exactly
  those payloads (tested: `1.10e4` → `11000`).
- **Order of checks, cheapest first, nothing parsed or stored before the signature
  holds:**
  1. the route's rate limit (per IP, partner-sized bucket; fails closed);
  2. header present and well-formed, else **401** + `WWW-Authenticate`;
  3. `|now − t| ≤ 300 s`, else **400** (freshness, part 1). This is checked
     before the HMAC, so stale floods cost no hashing;
  4. HMAC compared with `timingSafeEqual` against the **current** and the
     **previous** secret (rotation overlap), else **401**;
  5. JSON + schema (the partner's snake_case format; tolerant, unknown fields
     ignored), else **415/400/422**. A verified event for an unknown claim is
     **422**: retrying can't fix it, so the sender should stop;
  6. **dedup on `event_id`** (freshness, part 2, and idempotency): a repeat is
     **200 `{status: "duplicate"}`** and changes nothing;
  7. enqueue and **ack 202 immediately**. Nothing is posted inside the request.
- **Processing is idempotent twice over:** a worker applies the status (monotonic:
  submitted → accepted → paid | denied; terminal states never move; a late or
  repeated transition is ignored), and the remittance ledger is keyed by event id
  (posting the same event twice is posting it once).
- **Secrets:** per partner, ≥ 32 characters, from the environment
  (`PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET`, `…_PREVIOUS` during rotation), never in
  the repo. Without a secret the receiver answers **503**: it can't verify, so it
  must not accept.
- **Observability:** `/metrics.webhooks` (received, verified, signatureFailures,
  stale, duplicates, queued, processed, remittancesPosted, ignoredTransitions,
  rotationPreviousKeyUsed). Alert on a spike in `signatureFailures`: either a probe
  or a botched rotation. The audit log records event id, claim, status, verification
  result and dedup hit/miss, **never a secret or a signature** (tested).

**Measured** (`webhook-drill.txt`, 20 claims, 30% of acks lost):

- **Sender:** 45 events took 68 deliveries; the receiver queued exactly 45.
- **Attacker:** replayed all 68 captured messages (every one a no-op 200), sent a
  6-minute-old capture (400), 10 one-byte tampers (401) and a forgery (401).
- **Result:** all 20 claims in their true state; 13 remittances for 13 paid claims;
  ledger 151,626 cents as expected.

## Alternatives considered

- **A plain API key in a header.** Rejected: it gives no integrity (bytes can change
  in flight or at a proxy) and no replay defense, and the key itself travels with
  every request.
- **Signing the parsed body.** Rejected: re-serialisation breaks verification on a
  random subset of genuine payloads.
- **`===` / `Buffer.equals` for the comparison.** Rejected: a short-circuiting
  compare leaks how many leading bytes matched (the cryptographic argument is Ch 31).
- **Timestamp only, or dedup only.** Each alone is insufficient. A window without
  dedup allows replays inside the window; dedup without a window needs unbounded
  memory and still accepts a captured event once it falls out of the store.
- **Processing inside the request.** Rejected: a slow posting makes the sender time
  out and retry, which double-posts without idempotency and costs throughput even with it.
- **mTLS instead of HMAC.** Not instead: mTLS proves the *connection*, HMAC proves
  the *message*. Layer mTLS under HMAC when the partner supports it (Ch 32).
  **Asymmetric signatures** give non-repudiation; HMAC is symmetric, so either side
  could have produced a message. Accepted for this partner trust model; revisit if a
  dispute process needs proof of origin.

## Consequences

- A forged, altered, stale or replayed event can't change a claim, and an honest
  sender's retries are harmless.
- **The inbox is in memory, not durable:** an event acked and then lost to a crash
  is gone (the sender won't retry an acked event). Store-then-ack on a durable
  queue is Ch 26; the dedup store's theory is Ch 25 (borrowed on credit). The dedup
  memory is per process, so two instances could each accept one delivery of the
  same event (the ledger is per process too, Part IV).
- Rotation is operational work: deploy `previous` = old and `current` = new, wait out
  the partner's switch, then drop `previous` (watch `rotationPreviousKeyUsed` → 0).
- Pulsely as a webhook *sender* (outbox, backoff, dead letters) is Ch 26.

## Status

Accepted and implemented in Ch 12. Revisit: Ch 25 (durable dedup), Ch 26 (durable
inbox, sender side), Ch 31 (HMAC and secret management in depth), Ch 32 (mTLS for
partners).
