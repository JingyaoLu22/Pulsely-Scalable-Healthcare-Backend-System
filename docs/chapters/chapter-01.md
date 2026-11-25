# Chapter 1: What a Backend Is & the Request's Journey

> **Book source:** `references/handbook/docs/part-1-foundations/ch01-what-a-backend-is.md` · **Tag:** `chapter-01`
> **Pulsely stage:** pre-v0. This is a concept chapter ("we are building the map before we walk the territory").

## 1. Learning objectives

- Explain **why a backend must exist**: state that is **shared**, **durable**, and
  **trusted** needs an authority the clients cannot edit.
- Hold three pictures: the **three pillars** (logic, durable state, trust
  boundary), the **membrane** (claims in, rulings out), and the **spine**
  (browser → DNS → TCP → TLS → LB → server → handler → DB → back).
- Apply the **authority invariant** and the **single-source-of-truth** rule.
- Reason about the spine quantitatively: latency **adds** along serial hops,
  availability **multiplies**, saturation **propagates upstream**.

## 2. Core concepts (in my own words)

- **A backend is a role, not an artifact.** Somebody must be the authority over
  shared state. BaaS runs the box for you, but the trust-boundary
  responsibility stays yours.
- **Anything computed only on the client is a request, not a fact.** The $1
  balance story: the client sent `{ amountDue: 1 }` and the payment step
  trusted it.
- **Three pillars.** Take one away and you get a file store (no logic), a
  calculator (no state), or a liability (no trust boundary).
- **The membrane.** Every endpoint is a door. Inputs are *claims* ("I am provider
  42"). Outputs are *rulings* ("booked", "403", "slot taken"). The ruling is the
  product.
- **Request/response is synchronous and bounded.** A request is a question with
  a deadline, and holding the caller costs resources. That is why slow work later
  moves to background jobs (Ch 26).
- **Statelessness (borrowed on credit).** Because the LB can send any request to
  any instance, per-user truth lives in the DB, never in process memory.
- **The DB is a separate machine.** It is often the dominant cost, and it has
  its own failure box.

## 3. What exists / what changes / what stays deferred

- **Exists:** Ch 0 artifacts (mindset, the race drawing).
- **Adds:** `docs/architecture/request-spine.md` (reusable spine, per-hop
  cost/failure table, ownership diagram) and the four exercises below.
- **Deferred:** all code. The chapter's Express snippet (`app.get('/worklist')`)
  is *illustrative only*. Express is introduced for real in Ch 13, and Ch 2 builds
  the same `path → handler → ruling` skeleton by hand.

## 4. Implementation details

### Files created

| File | Purpose |
|------|---------|
| `docs/architecture/request-spine.md` | The spine (teaching + production versions), per-hop latency/failure table, ownership and trust-boundary diagram (Mermaid + ASCII) |
| `docs/chapters/chapter-01.md` | This document: the exercise solutions |

## 5. How to reproduce

Read `docs/architecture/request-spine.md`. The arithmetic below is the only
executable part:

```bash
node -e 'console.log((0.99**5).toFixed(4), (0.999**8).toFixed(4))'
```

## 6. Verification & results

The chapter's one quantitative claim, checked:

```
0.99^5  = 0.9510
0.999^8 = 0.9920 (8-hop spine at three nines each)
monthly downtime at 95.10%: 2117 min; at 99.20%: 344 min
```

This matches the book's "≈ 95%" for five 99% hops. The per-hop latency figures
in the spine table are **orders of magnitude from the chapter, not
measurements**. They are measured on the real stack later: the TCP handshake and
TIME_WAIT in Ch 5, the TLS 1.2 vs 1.3 round trips in Ch 6, and the per-hop
latency breakdown with traces in Ch 34.

## 7. Exercise solutions

### Exercise 1: The spine from memory for `GET /worklist`

```
 browser ─▶ DNS ─▶ TCP ─▶ TLS ─▶ LB ─▶ server ─▶ handler ─▶ database ─▶ (back)
```

| Box | One latency contributor | One failure mode |
|-----|------------------------|------------------|
| DNS | Cold-cache round trip to the resolver | Name doesn't resolve, so no Pulsely code ever runs |
| TCP | 1 RTT of SYN/SYN-ACK/ACK before any data | Connection refused (nothing listening on the port) |
| TLS | +1 RTT (1.3) / +2 RTT (1.2) on a cold connection | Expired cert or hostname mismatch, so the client refuses to continue |
| Load balancer | Queueing when every backend is busy | No healthy instance → `503` |
| Server | Wait in the kernel accept queue under load | fd exhaustion (`EMFILE`) stops new accepts |
| Handler | Our CPU work plus every downstream await | Unhandled async error makes the request hang until the client times out |
| Database | Network RTT + query execution (often the biggest slice) | Pool exhausted or slow query, so requests queue behind it |
| Return trip | Every network leg again, plus payload size | Client already timed out and the response goes nowhere (wasted work) |

### Exercise 2: Pulsely's responsibility charter

| Capability | Backend owns (authoritative logic + durable state) | Client / third party owns | Justification (three pillars) |
|------------|---------------------------------------------------|---------------------------|-------------------------------|
| **Patients** | Patient identity per clinic: MRN issuance, demographics, coverage, consent state, tenant scoping | Form entry and display. The payer owns the *real* coverage facts (we cache them) | Shared across every clinician and app, durable for years, and trust-critical (PHI and consent), so all three pillars apply |
| **Encounters & notes** | The visit state machine (scheduled → arrived → in-progress → signed → billed), note versions, who may sign or amend | The editor UI and an unsaved local draft | Notes are a legal medical record: durable, shared by the care team, and only the author may sign, so all three pillars apply |
| **Appointment slots** | Slot inventory, reservation (one slot, one patient), the eligibility check before booking, appointment state | The "book" gesture and the optimistic UI | Two clients that can't see each other contend for one slot, so only a shared authority can serialize them |
| **Clinical orders & claims** | Order and claim records, the charge amount derived from posted charges and the fee schedule, submission state, exactly-once submission | **Labs/pharmacies** fulfil orders. **The clearinghouse/payer** adjudicates claims (837 → 835). The client only *requests* an order or submission | Money and clinical action: the backend must re-derive the charge and guard against duplicates; partners are separate authorities we integrate with |
| **Worklist** | Which patients and tasks a provider sees, filtered by assignment and authorization | Sorting and rendering in the UI, local "read" highlighting | It is a *derived* view over shared state, and what a provider may see is a trust decision, so logic and trust apply. Its durable truth is the underlying encounters and results |
| **Alerts** | Detecting critical values, the alert record, routing, escalation, acknowledgement state | **Push/SMS/pager providers** deliver the message. The device shows the notification | Patient safety: an alert must be durably recorded and escalated even if delivery fails, so the backend owns the truth and third parties are only channels |
| **Search** | The index (a *copy*: the source of truth stays in the primary store), and above all the **access-scope filter** applied on every query | The search box, debounced typing, result rendering | The index is a stale-able copy (single source of truth). The scope filter is a trust-boundary decision that must never be left to the client |

### Exercise 3: First concrete request path, coloured by ownership

See the Mermaid diagram in `docs/architecture/request-spine.md` (blue =
shared infrastructure, green = Pulsely's code, red = the trust boundary).

**The single trust boundary** sits right after the server parses the request and
before the handler touches durable state: authenticate (who is asking),
authorize (may provider X see this worklist), and validate (is every input
well-formed). TLS is *not* the trust boundary: it guarantees the bytes are
private and unaltered, not that the sender is entitled to anything.

### Exercise 4: Trust-boundary attack drill for a naive `POST /claims`

Naive request: `{ "patientId": "p-123", "encounterId": "e-9", "chargeAmount": 18.00 }`.

| # | Abuse | Server-side rule that neutralizes it (re-derive from durable state) |
|---|-------|---------------------------------------------------------------------|
| 1 | **Inflate the charge.** Send `chargeAmount: 18000` (or deflate it to undercut a copay) | **Ignore any client-sent amount.** Compute the charge from the encounter's posted charge lines (CPT codes × the clinic's fee schedule) in the database. The request names *which* encounter to bill, never *how much* |
| 2 | **Bill against another patient's encounter.** Send `patientId` of patient A with B's `encounterId`, or an encounter from another clinic | **Derive `patientId` from the encounter row, not the body**, then authorize: the caller must be a biller in the *same clinic (tenant)* as the encounter, and the encounter must be **signed** (signed-before-billed). A mismatch returns `404`/`403`, never a claim |
| 3 | **Replay the same claim twice** (double-click, network retry, or deliberate) to get paid twice | **One claim per billable encounter**: a uniqueness rule on `(encounter_id)` for an active claim, plus an idempotency key on the request so a retry replays the first ruling instead of creating a second claim. (Mechanics borrowed on credit: Ch 10 and Ch 25) |

The general reflex: *"If the user set this field to anything they wanted, what
would break?"* For `chargeAmount` the answer is money, and for `patientId` it is
someone else's data, so both are re-derived, never trusted.

## 8. Common pitfalls (from the book)

- Trusting the client (`amountDue`, `role`, `patientId` read from the body).
- Business logic only in the frontend "to be fast". It drifts across web and
  mobile, and the looser copy becomes the exploit.
- Treating the DB as in-process, then tuning code while the time is in the DB
  round trip.
- Ignoring TCP/TLS setup in latency budgets (cold requests are slow), which is
  why keep-alive matters. v0 in Ch 2 implements keep-alive for this reason.
- Per-user state in server memory. It breaks the moment there is a second
  instance (Ch 6 runs two instances for the first time).
- Blaming your handler for a slow downstream. Measure per hop first.

## 9. Engineering trade-offs

- **Thick backend vs thick client.** Pulsely is backend-thick: money, PHI, and
  multi-user contention dominate. I would reverse only for an offline-first,
  single-user, non-critical feature.
- **Sync vs background.** Fast rulings (book a slot) are synchronous. Slow or
  flaky work (claim submission to a clearinghouse, mass reminders) will move to
  background workers in Ch 26.
- **More hops vs fewer.** v0 deliberately starts with zero infrastructure hops.
  Each box (proxy in Ch 6, cache in Ch 21/29, queue in Ch 26) is added only when
  a chapter shows the need.
- **Own server vs BaaS.** Moot for this project (we are learning the role), but
  the trust boundary would be ours either way.

## 10. Known limitations

- Latency numbers in the spine table are typical values, not measurements yet.
- The responsibility charter assumes HIPAA-style PHI handling but does not yet
  model consent or minimum-necessary rules in detail (Ch 32).

## 11. ADRs

None for this chapter. The first ADR (ADR-002, TLS termination) comes in Ch 2.

## 12. Differences from the book

- "Colour each hop" is done as a Mermaid diagram with class colours plus an
  ASCII fallback, instead of pen colours on paper.
