# Pulsely's API contract: four diagrams (Ch 10 Ex 5)

The contract itself is [`api/openapi.yaml`](../../api/openapi.yaml). The decisions
behind it are [ADR-010](../adr/ADR-010-resource-model-and-error-format.md). These
four diagrams are the mental model, drawn with Pulsely's real endpoints and,
where a run exists, its real output.

## (a) Method × property truth table, with the Pulsely endpoint in each cell

```
 METHOD   SAFE  IDEMPOTENT  CACHEABLE   Pulsely endpoints, and how the property is KEPT in code
 ───────  ────  ──────────  ─────────   ───────────────────────────────────────────────────────────────────────
 GET       ✔       ✔           ✔        GET /appointment-slots, /appointment-slots/{slotId}
                                          → Cache-Control: public, max-age=5   (no PHI: an edge may absorb spikes)
                                        GET /patients[/{id}], /encounters[/{id}], /claims[/{id}], …/booking
                                          → cacheable by HTTP, but Cache-Control: no-store  (PHI: every read must
                                            reach the origin, so every read can be audited; Ch 34)
 HEAD      ✔       ✔           ✔        HEAD on every GET route: GET's headers (ETag, Content-Length), no body.
                                          HEAD /encounters/{id} is the "does it exist / how big / which version" probe
 OPTIONS   ✔       ✔           ✗        not offered (no cross-origin browser client yet) → 405 + Allow
 PUT       ✗       ✔           ✗        PUT /encounters/{id}: full replacement of the editable fields, If-Match required;
                                          replacing a state with itself keeps the version (same ETag)  ← earned
                                        PUT /appointment-slots/{slotId}/booking: same patient again → 200, no change
 DELETE    ✗       ✔           ✗        DELETE /appointment-slots/{slotId}/booking: 204, then 404; slot is free either way
 POST      ✗       ✗ ─ made ✔   ✗        POST /claims: Idempotency-Key + dedup store → a retry REPLAYS, never re-submits
                    by contract         POST /encounters: not keyed (a duplicate visit is a nuisance, not money;
                                          a known limitation, Ch 25 generalises keys)
 PATCH     ✗       ✗           ✗        not offered: full replacement via PUT instead of an unspecified partial update
```

What each column licenses: **safe** → prefetch and caching; **idempotent** →
*automatic* retry after a timeout; **neither** → the server must make a retry
safe by hand (row POST).

## (b) The Richardson ladder, one claim submission per rung

```
 L3  Hypermedia      GET /claims/0193…  → 200 {…, "_links": {"encounter": "/encounters/…", "remittances": "…"}}
      ▲                clients follow links instead of knowing URIs.          NOT adopted (ADR-010 a): first-party
      │                                                                       clients already know our URIs
 L2  Verbs + status  POST /claims   Idempotency-Key: 4f1a…   {"encounterId":"…","cptCode":"99213",…}
      ▲   ◀── PULSELY  → 201 Created   Location: /claims/0193…     (a retry → 201 + Idempotent-Replayed: true)
      │                → 422 problem+json  type …/validation        (bad charge: the CLIENT must fix it)
      │                → 409 problem+json  type …/idempotency-in-flight + Retry-After: 1
      │                DELETE /claims → 405  Allow: GET, POST, HEAD
 L1  Resources       POST /claims/submit {…}    → 200 {"ok":true,"id":"clm_42"}
      ▲                POST /claims/clm_42/get  → 200 {"ok":false,"error":"not found"}
      │                the nouns exist, but every call is POST and every answer is 200
 L0  One endpoint    POST /api {"op":"submitClaim","encounterId":"…",…} → 200 {"ok":false,"error":"member not eligible"}
                       HTTP as a tunnel: no intermediary can tell a read from a write or a success from a failure
```

## (c) The idempotency-key sequence: lost response → retry → one claim, replayed

Drawn from the measured run in `docs/chapters/evidence/chapter-10/lost-response.txt`
(clearinghouse 300 ms, client timeout 200 ms). Every keyed submission's trail was
`timeout → 409 → 201(replay)`.

```
 biller client                  Pulsely v1 (POST /claims)          idempotency store              clearinghouse
      │                                   │                         (c-reyes, K) record                (300 ms)
  t=0 │── POST /claims  K=4f1a…  {claim} ─▶│                                │                             │
      │                                   │── begin(c-reyes, K, sha256) ──▶│ miss → K: IN_FLIGHT         │
      │                                   │── submit(claim) ──────────────────────────────────────────────▶│
t=200 │ ✂ client timeout: the response    │                                │                             │
      │   it is waiting for will be LOST  │                                │                             │
      │   (unknown outcome → retry)       │                                │                             │
t≈250 │── POST /claims  K=4f1a…  {claim} ─▶│── begin(…) ───────────────────▶│ hit · same hash · IN_FLIGHT │
      │◀─ 409 idempotency-in-flight ───────│                                │                             │
      │   Retry-After: 1                  │                                │                             │
t=300 │                                   │◀── ref CH-000001 ─────────────────────────────────────────────│ ONE submission
      │                                   │── addClaim(claim, CH-000001)   │                             │
      │                                   │── complete(K, 201 + Location + body) ─▶│ K: DONE, response stored │
      │   (honours Retry-After)           │   (this 201 goes to a closed socket: the "lost" response)      │
t≈1250│── POST /claims  K=4f1a…  {claim} ─▶│── begin(…) ───────────────────▶│ hit · same hash · DONE      │
      │◀─ 201  Idempotent-Replayed: true ──│◀── the STORED response ────────│                             │
      │   same Location, same body        │                                │                             │

 Without the key (the Ch 9 shape): every attempt that reaches the server is a NEW claim:
 10 logical submissions × 6 attempts → 60 claims, 60 clearinghouse submissions, and the client saw "10 successes".

 Other branches:  same K + DIFFERENT body → 422 idempotency-key-reused (nothing runs)
                  a 5xx (e.g. clearinghouse down) → the key is RELEASED, the retry runs for real
                  K from ANOTHER caller → a different record (keys are scoped per principal)
```

## (d) Conditional requests: one validator, two wins

```
 READ PATH (bandwidth)                               WRITE PATH (optimistic concurrency: no lost update)
 ─────────────────────                               ────────────────────────────────────────────────────
 Dr. Reyes holds encounter v1 (ETag "v1")            Dr. Reyes and Dr. Nakamura both read ETag "v1"

 GET /encounters/{id}                                 Reyes:    PUT /encounters/{id}  If-Match: "v1"  {note A}
     If-None-Match: "v1"                                         │
          │                                                     current = "v1"? ── yes ──▶ apply ──▶ 200  ETag: "v2"
   current = "v1"?                                     Nakamura: PUT /encounters/{id}  If-Match: "v1"  {note B}
     ├── yes ──▶ 304 Not Modified                                │
     │           ETag: "v1", no body                    current = "v1"? ── no ("v2") ──┐
     │           (client reuses its copy)                                              │ already applied?
     └── no ───▶ 200 + body + ETag: "v2"                                              │ (body == current state)
                                                         ┌─────────────── no ─────────┤
 W/"v1" also matches (weak comparison).                   ▼                            └─ yes ─▶ 200 "v2" (RFC 9110 §13.1.1:
 PHI, so Cache-Control: no-store: the ETag is      412 Precondition Failed                         the lost-response retry)
 for the app's own revalidation, not shared        ETag: "v2" + problem+json
 caches.                                           → re-read v2, merge, PUT If-Match: "v2" → 200 "v3"

                                                    No If-Match at all → 428 Precondition Required.
                                                    If-Match uses STRONG comparison: W/"v1" never matches.
                                                    An encounter you can't see → 404 before any precondition.
```
