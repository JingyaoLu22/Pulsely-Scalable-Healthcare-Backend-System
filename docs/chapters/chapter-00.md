# Chapter 0: How to Use This Book & the Frontend→Backend Mindset Shift

> **Book source:** `references/handbook/docs/00-front-matter/ch00-how-to-use-and-mindset-shift.md` · **Tag:** `chapter-00`
> **Pulsely stage:** pre-v0, no code. The chapter says: *"Don't install anything yet. Think first."*

## 1. Learning objectives

- Replace "backend = where the API lives" with the book's working definition:
  **a shared mutable state machine accessed concurrently over an unreliable
  network, that must stay correct and observable while individual parts fail.**
- Name the seven shifts (book-wide invariants) and the frontend assumption each
  one replaces.
- Tell **CPU-level data races** (which Node's single thread prevents) apart from
  **logical/state-level races** (which it does not).
- Meet Pulsely and its seven surfaces, and record a "what could go wrong here"
  baseline to grade against at the end of the book.

## 2. Core concepts (in my own words)

**Two execution contexts.** Frontend code runs for *one* user on *one* device
*now*, with throwaway state, and it calls *out* to the network. Backend code is
*called into* by many untrusted clients at once, runs as N processes, and touches
state that is shared, durable, and lives indefinitely behind a connection pool.

**The one sentence, clause by clause:**

```
"a shared mutable state machine"  ──▶ data & persistence            (Part IV)
"accessed concurrently"           ──▶ concurrency & consistency     (Parts II, IV)
"over an unreliable network"      ──▶ timeouts, retries, failure    (Parts V, VI)
"that must stay correct"          ──▶ transactions, idempotency     (Parts IV, V)
"and observable"                  ──▶ logs, metrics, traces         (Part VI)
"while individual parts fail"     ──▶ reliability & resilience      (Part VI)
```

> The chapter's own map attaches "observable" to Part VII. In the actual table
> of contents, observability is Ch 34 (Part VI) and idempotency is fully built
> in Ch 25 (Part V). The repo follows the TOC.

**The request is a unit of work.** It has a *deadline* (the caller stops
waiting), a *blast radius* (the shared state it can damage), and a *cost*
(connections, threads, and DB time it holds while it runs).

**The seven shifts:**

| # | Frontend assumption | Backend reality |
|---|--------------------|-----------------|
| 1 | Calls are basically instant | **Latency is a budget.** Latency is a distribution, and the user feels the p99 tail, not the mean |
| 2 | A call works or throws | **Failure is partial and silent.** The dangerous bug returns 200 and corrupts state |
| 3 | State is mine and dies on refresh | **State is durable and shared.** Bugs compound in data that outlives the code |
| 4 | One user, top to bottom | **Concurrency is the default.** Interleaving is the baseline |
| 5 | The form shaped the input | **Trust is established, never assumed.** Every input is hostile until checked at the boundary |
| 6 | The data on screen is *the* user's | **You are multi-tenant.** Noisy neighbours, and one clinic seeing another's patients |
| 7 | Done = it works | **Operability is a feature.** See it, debug it, change it live, and in healthcare, audit it |

**CPU races vs state races.** Node runs JavaScript on one thread, so two
requests never write the same *variable* at the same instant. Each `await`,
though, hands the loop to another request. Two requests can both read an OPEN
slot before either writes BOOKED. **Concurrency control lives wherever the
shared state lives** (the row, the cache key, the queue), almost never in a
local variable. The JVM reflex ("guard the object with a lock") misses the same
point from the other side.

**Vocabulary taken on credit:** invariant, blast radius, idempotency, p50/p99/
tail latency, eventual vs strong consistency, single source of truth, trust
boundary.

## 3. What exists / what changes / what stays deferred

- **Exists before:** nothing. An empty directory and the book.
- **This chapter adds:** the repo's working method (`CLAUDE.md`, `ROADMAP.md`,
  `PROGRESS.md`, chapter template, `references/`) and the four Ch 0 exercises
  below.
- **Deferred on purpose:** all code and tooling. The race in Exercise 2 stays
  *unfixed* until the persistence chapters. Ch 17 reproduces it with a failing
  concurrent test, then fixes it three ways.

## 4. Implementation details

### Files created

| File | Purpose |
|------|---------|
| `CLAUDE.md` | Working rules, resume protocol, environment constraints |
| `ROADMAP.md` | Ch 0 to 44 plan, built from every chapter's *Exercises & Pulsely increment* section |
| `PROGRESS.md` | Status table, run instructions, ADR index, session log |
| `README.md` | Repo orientation and the evolution table |
| `references/` | Book Markdown (CC BY-NC-SA 4.0) and attribution |
| `docs/chapters/_TEMPLATE.md` | Shared chapter-doc skeleton |
| `docs/chapters/chapter-00.md` | This document |

### How the book was ingested

The book was available as a PDF and as its Docusaurus Markdown source
(`backend-engineering-handbook-main.zip`). The Markdown was used as the primary
source because it can be diffed and grepped and it keeps the exact code blocks.
For the roadmap, I first read the TOC, intro, Ch 0, the Pulsely brief, and
Appendix A in full. I then extracted the *Exercises & the Pulsely increment*
section of **every** chapter (the book's own "breadth pass" in §5). Each
chapter is still read in full before it is implemented.

## 5. How to reproduce

```bash
unzip -q ~/Downloads/backend-engineering-handbook-main.zip \
  'backend-engineering-handbook-main/docs/*' 'backend-engineering-handbook-main/README.md' -d references/
mv references/backend-engineering-handbook-main references/handbook
# the per-chapter exercise sections used to build ROADMAP.md:
for f in references/handbook/docs/part-*/ch*.md; do
  awk '/^### Exercises & the Pulsely increment/{p=1} /^## Key takeaways/{p=0} p' "$f"; done
```

## 6. Verification

Ch 0 has nothing executable by design. Verification here means **checking the
answers against the chapter's own invariants**:

- Every "invisible failure" in Exercise 1 returns **no error** (shift #2). Each
  was checked against that rule, and failures that throw were rejected as
  examples.
- The race in Exercise 2 is the same interleaving as the book's §4 diagram:
  read, read, check, check, write, write.
- Exercise 2 becomes *empirical* in Ch 17: a concurrent integration test must
  **fail** against the naive handler before any fix counts. That test settles
  whether this drawing is right.

## 7. Exercise solutions

### Exercise 1: Meet Pulsely (the increment)

For each surface: **the shared state it owns** and **one invisible failure**,
meaning one that returns success while corrupting state or exposing PHI.

| Surface | Shared state it owns | Invisible failure (no error raised) |
|---------|---------------------|-------------------------------------|
| **Patients** | Patient identity per clinic (tenant): MRN, demographics, coverage, consents | Two front-desk staff register the same walk-in at the same moment. Both get `201`, the person now has **two MRNs**, and allergies recorded on one chart are missing from the other |
| **Encounters** | The visit state machine (*scheduled → arrived → in-progress → signed → billed*) and versioned clinical notes | Two clinicians edit the same note. Both saves return `200`, and the second **silently overwrites** the first's addendum (lost update). The chart quietly disagrees with what was said in the room |
| **Scheduling** | Finite provider slot inventory: one slot, one patient | Two bookings for the same 9:00 slot interleave. Both return "confirmed", and **two patients arrive for one slot**. Nobody finds out until 9:00 |
| **Orders** | Lab, Rx, and referral orders and their fulfilment status; claims and their submission state | A claim is committed, the 837 transmission to the clearinghouse is lost in the dual-write gap, and the API still returns `201`. The **claim is never submitted** and the clinic is never paid. (Mirror case: a client retry submits the claim **twice**) |
| **Results feed** | The chart timeline, provider worklist, and the RPM vitals stream (append-heavy, time-ordered) | A worklist cache serves a stale view that **omits a just-arrived abnormal result**, or an RPM reading is filed under the wrong patient because of an ID mix-up. Every read returns `200` |
| **Alerts** | Critical-value, result-ready, and reminder notifications and their escalation state | The alert consumer acks a critical potassium result, then crashes before sending the page. **No error anywhere**: the absence of an event is not an exception |
| **Search** | The patient and clinical search index: a *derived copy* of chart data, plus access scope | The index misses the tenant/access-scope filter and returns **another clinic's patient** to a valid query (a PHI breach with a `200 OK`). Milder version: a stale index hides an existing patient, so staff register a duplicate (feeding the Patients failure above) |

**The surface I would least want to be paged for at 3 a.m.: Alerts.**
The failure is the *absence* of an event: no exception fires, no log line
appears, and no user is looking at a broken screen. The harm is clinical and
time-bound: a critical potassium value that waits until morning can hurt a
patient. Every other surface leaves *something* wrong in state that a later
reader might notice. A dropped alert leaves nothing.

### Exercise 2: The race drill

Two concurrent `POST /appointments` for **Dr. Reyes, 09:00**, against one slot
record:

```
 time  Lane A (front desk)               Lane B (patient portal)            slot 09:00 row
 ────  ────────────────────────────────  ─────────────────────────────────  ──────────────
  t0   SELECT status FROM slot  ───────────────────────────────────────────▶ OPEN
  t1                                     SELECT status FROM slot ─────────▶ OPEN
       ┌───────────────────────────────────────────────────────────────────────────────┐
  t2   │ if (status === 'OPEN') ✓                                                      │
  t3   │                                 if (status === 'OPEN') ✓                      │  ◀── THE
       └───────────────────────────────────────────────────────────────────────────────┘      INTERLEAVING
  t4   UPDATE slot SET BOOKED, patient=P1 ─────────────────────────────────▶ BOOKED (P1)
  t5                                     UPDATE slot SET BOOKED, patient=P2 ▶ BOOKED (P2) ← lost update
  t6   201 "confirmed" → P1              201 "confirmed" → P2               two patients told "yes"
```

**The exact interleaving that double-books** is **t1 before t4**: Lane B
*reads* while Lane A is between its read and its write. Once both reads return
OPEN, both checks pass, and the order of the writes no longer matters. The
`await` on the read is what lets the event loop run Lane B in the gap.

**Why the obvious fix ("check again before writing") does not work:** the
re-check is another read with the same gap. Any read → check → write sequence
in application code leaves the gap open. The fix belongs **where the state
lives**: one atomic conditional write (`UPDATE … WHERE status='OPEN'` and check
the affected row count), a row lock, or a unique constraint. This drawing comes
back in Ch 17.

### Exercise 3: Mindset audit

*Stand-in feature (the user can swap in their own):* **a patient-portal
"book an appointment" flow in a single-page app.** The user picks a provider and
a slot, confirms, sees an optimistic "Booked!" toast, and the slot greys out.

| Shift | What the frontend version let me ignore |
|-------|----------------------------------------|
| Latency is a budget | I awaited one `fetch` and showed a spinner. I never had to split a p99 budget across DNS, TLS, load balancer, handler, and DB, or notice that 1 in 100 bookings takes 4 s |
| Failure is partial and silent | A failed `fetch` showed a red toast. I never asked what happens if the booking **committed** but the response was lost: the user retries and books twice |
| State is durable and shared | The "selected slot" lived in component state and vanished on refresh. Backend booking state outlives the session, the deploy, and the code that wrote it |
| Concurrency is the default | The slot list was a snapshot for *one* viewer. Another patient booking the same slot one second later was outside my code's world entirely |
| Trust is established | The form only offered valid slots and a valid patient. A backend must assume the request was hand-crafted with someone else's `patientId` and a past or non-existent slot |
| Multi-tenancy | The UI showed one clinic's providers. The backend serves every clinic from shared resources, and one clinic's runaway query or crossed tenant filter hurts or exposes the others |
| Operability | "Done" meant the toast rendered. A backend booking is done only when I can see its success rate and latency, trace a failed one, change it live, and audit who booked what |

### Exercise 4: Reading plan

- **Path:** a breadth pass first, already done by extracting every chapter's
  exercises into `ROADMAP.md`. Then a **strict sequential depth pass**, Ch 1 to
  Ch 44, implementing every chapter in order, because this project's goal is to
  reproduce the book's derivation and not to skip to the parts I need. This is a
  deliberate variation on the book's default of "depth on demand": every chapter
  is a depth chapter here.
- **The 3–4 chapters to implement against Pulsely first** (where the book's
  most important increments land):
  1. **Ch 2**: Pulsely v0 on a raw socket. Everything later is a refinement of
     this accept → read → frame → respond loop.
  2. **Ch 17**: fix the Exercise 2 race for real (failing test first, then three
     fixes).
  3. **Ch 25**: idempotent `POST /claims`, which fixes the "submitted twice" half
     of the Orders failure.
  4. **Ch 32**: object-level authorization and RLS, which fixes the Search and
     Patients PHI-exposure failures.
- **Revisit:** at Ch 43/44, grade this document's Exercise 1 table against what
  Pulsely ended up defending.

## 8. Common pitfalls (from the book, applied to this project)

- **"It works on my machine."** Every concurrency claim in this repo needs a
  concurrent test or experiment, not a single-request demo.
- **Treating the DB as a bucket.** Invariants such as "one slot, one patient" and
  "a claim submits once" must be enforced where the state lives.
- **"Single-threaded so no races."** Exercise 2 is the counterexample.
- **Forward-borrowing.** `CLAUDE.md` forbids it: no Express before Ch 13, no
  Redis before Ch 21, and so on. Any borrowing the book's own exercises require
  is labelled "borrowed on credit".

## 9. Engineering trade-offs

- **Sequential depth vs breadth then depth on demand.** I chose sequential
  depth for every chapter. It costs time on chapters I might otherwise skim, and
  in exchange no derivation is skipped. I would reverse this only for a
  production emergency in one area.
- **One running system vs snippets.** Pulsely carries domain weight, and that
  is the point: coupling and consequence show up only when features must survive
  each other.
- **Committing the book's Markdown into `references/`.** It makes the repo
  self-contained and reproducible. The license (CC BY-NC-SA 4.0) allows it for
  non-commercial use with attribution. If the repo is ever used commercially,
  remove `references/handbook` and point to the online edition.

## 10. Known limitations

- Exercise 3 is personal by design. I used a representative stand-in feature,
  and the user may want to replace it with one they actually shipped.
- Nothing here is empirically verified yet. The race claim gets its proof in
  Ch 17.

## 11. ADRs

None. The book's ADR habit starts with ADR-002 in Ch 2. The "record decisions
as ADRs" meta-ADR (ADR-0001) is formally written in Ch 39, as the book orders it.

## 12. Differences from the book

- The book suggests pen and paper. The answers here are written as Markdown so
  they live in the repo and can be graded at the end.
- The breadth pass was done by reading each chapter's exercises and increment
  section rather than beats 1, 2, and 7 of every chapter. Each chapter's full
  text is read before it is implemented.
