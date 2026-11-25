# Chapter 23 — Distributed Systems Theory I: Failure, Time, Consistency, CAP/PACELC

> **Part V · Distributed Systems, Messaging & Scale** | **Prerequisites:** [Ch 17](../part-4-data-and-storage/ch17-transactions-acid-isolation.md) | **Builds:** the laws you trade against the moment Pulsely spans more than one node

In [Chapter 17](../part-4-data-and-storage/ch17-transactions-acid-isolation.md) you got a gift and didn't notice it was a gift. Inside a single database, a transaction either commits or it doesn't, you read your own writes the instant they land, and "before" and "after" are real, total facts about the world. That gift was paid for by physics you got for free: one machine, one clock, one address space, one place where the bytes actually live. This chapter is the invoice. The moment any fact in Pulsely lives on more than one machine — a read replica, a cache, a search index, a second service across a socket — every one of those single-node guarantees stops being free, and you have to *decide* which ones to keep buying and which ones to let go. Distribution is not a feature you add; it is a set of guarantees you *subtract*, and your job is to subtract them on purpose instead of by accident.

This is a theory-heavy chapter on purpose. We are deriving the laws you'll spend the chapters ahead obeying. Every section answers one question: *what single-node guarantee just stopped being free, and what does it now cost?* Hold that question and the rest is bookkeeping.

---

## 1. The problem: the system is "working" and the clinician is wrong

A provider taps **Sign & submit** on a lab order for a patient. Your API does everything right: the write commits on the primary database, the handler returns `200 OK`, the order genuinely exists. The app navigates to the confirmation view, which fires `GET /orders/:id` to render "Order placed — sent to the lab." That read lands on a *read replica* — a second machine that copies the primary's writes with a small delay. The replica is 80 milliseconds behind. It has never heard of this order. It returns `404`. The provider sees **"Order not found,"** assumes the lab order was lost, and re-enters it — or worse, assumes the lab never received it and starts chasing a result that is already on its way.

Nothing crashed. No exception was thrown. No code is "buggy" in the sense you can fix by reading the function. The order is real, the write landed, the system is *working* — and the provider is correct that something is broken. Welcome to distributed systems, where "working" and "correct" come apart.

Now a worse version. Two front-desk staff try to book the *same* last 9:00 slot for two different patients. Both availability checks run at the same instant, and your read load is spread across two replicas that haven't yet converged on the latest booking. Replica A says "9:00 is open," replica B says "9:00 is open," both bookings are accepted, both patients get "You're confirmed for 9:00." You have now **double-booked one slot** — two patients in the waiting room for one visit, a provider who can only see one, and possibly a sicker patient bumped. On a single node a `SELECT ... FOR UPDATE` or a `UNIQUE` constraint made this physically impossible. Across two replicas, the constraint is enforced *somewhere*, but not at the place both reads looked.

Here is the contrast that organizes the whole chapter. On a single node, a function call has exactly **three** outcomes, and you can write code for all three:

1. it returns a value (success),
2. it throws (handled failure),
3. the process dies (and nothing partial survives, because the transaction rolls back).

Across a network there is a **fourth** outcome, and it is the one that ruins your night: *the call may have happened, may not have happened, and you may never find out which.* The classic shape is the **lost ack** — your server received the request, committed the order, and then the response packet was dropped on the way back. The client sees a timeout. Did the order go through? The client cannot tell. The honest answer is: *the network refuses to say.*

```
   client                         server                       DB
     │   POST /orders             │                             │
     │ ─────────────────────────▶ │                             │
     │                            │ ── INSERT order ──────────▶ │
     │                            │ ◀───── committed ────────── │   ← it HAPPENED
     │        200 OK              ░│                             │
     │ ◀╳╳╳ (response dropped) ╳╳╳ │                             │
     │                            │                             │
     │  ?? timeout ?? retry ??    │   the four outcomes:
     │                            │   succeeded+seen / succeeded+UNSEEN /
     │                            │   failed+seen   / failed+UNSEEN
```

Why is this unavoidable rather than a bug you can engineer away? Because the instant two machines must agree on a fact, you have inherited the network's inalienable rights: to **drop**, **delay**, **duplicate**, and **reorder** any message, with no notification. And you've inherited each machine's right to **pause** (a garbage-collection stop-the-world, a VM the hypervisor descheduled, a disk that froze) or **die** independently, in a way that — crucially — *looks identical to slowness* from the outside. You cannot tell a dead peer from a slow one. That single indistinguishability is the seed of every hard problem below.

> 🧭 **A useful distinction.** A bug is something you can fix so it never happens again. Partial failure is not a bug; it is a *standing condition of the medium*, like friction. You don't eliminate it — you design so that when it happens (and it will, today, in production, while you read this) the system lands in a state you wrote code for instead of one you didn't.

---

## 2. The mental model: partial failure, the timeout-detector, and three losses

Hold three pictures for the rest of Part V. They're the distributed-systems analogue of the three pillars from the opening of the book.

### Partial failure is the defining property

A distributed system is one where **an independent failure of a component you depend on — one you cannot distinguish from slowness — can leave you in a state you never wrote code for.** Notice what's *not* the hard part: total failure. If everything is down, that's easy; you return 503 and wait. The hard part is *partial* failure: the database is up but one replica lagged, the eligibility service answered but the ack was lost, three of your five workers are fine and two are wedged. The system is half-true. Most distributed-systems engineering is the discipline of making half-true states safe.

### The timeout is your only failure detector — and it cannot tell dead from slow

You will reach, constantly, for "is this peer alive?" There is no oracle. The only tool you have is the **timeout**: wait a while, and if no answer arrives, *assume* failure. But a timeout is fundamentally a **lie detector that cannot tell the difference between a dead peer and a slow one.** Set the timeout short and you'll declare healthy-but-slow peers dead (false positives → you retry, you fail over, you cause duplicates and split brain). Set it long and you'll wait minutes on a corpse (false negatives → cascading hangs). Choosing a timeout is not "detecting truth." It is *choosing your false-positive vs false-negative rate* on a detector that is wrong by construction. Internalize that and you'll stop expecting certainty from it.

> 🧭 **Mental model.** Every cross-node call has a hidden parameter: *how long until I give up and act as if you're dead?* On a single node that parameter didn't exist — a function call returns when it returns. Across a network, refusing to choose it just means inheriting a *default* (often the OS TCP timeout: minutes), which is almost always wrong.

### Three things you lose at the network boundary

Everything a single node gave you for free decomposes into three losses. Pin them; they are the spine of this chapter.

1. **You lose a single global *now*.** One machine had one clock. N machines have N clocks, each drifting, none authoritative. There is no instant you can point to and say "this is the time everywhere." (Beat 3, *Time & clocks*.)
2. **You lose a single global *order of events*.** One machine ran one instruction stream, so every pair of events had a real before/after. Across machines, "simultaneous" is *meaningless*; only *causal* order survives, and even that you have to track yourself. (Beat 3, *consistency spectrum*.)
3. **You lose *exactly-once* effects.** One address space meant one atomic mutation: it happened once or not at all. Across a network, the lost ack means every reliable caller must *retry*, so every effect is now *at-least-once* unless you do extra work. (Beat 4, and the whole idempotency chapter.)

### Replication is the *root*, not an optimization

Here is the realization most people resist: the instant the same fact lives in two places, you have a consistency problem, and you do not get to choose *whether* — only *which anomalies you'll permit and for how long.* A read replica is two places. A Redis cache is two places. A search index holding a denormalized copy of a patient record is two places. A second microservice with its own table is two places. You think of these as performance features, but each one is a *fork of the truth* that can disagree with the original. Replication isn't a thing you add to a distributed system; replication *is* the distributed system.

### Consistency is a dial, not a switch

The last picture: consistency is a continuous **dial**, not an on/off **switch**. Turn it toward "strong" and every replica behaves like one copy — but you pay coordination, which costs latency always and availability during partitions. Turn it toward "weak" and reads get cheap and fast and survive partitions — but now *you* owe the application logic to tolerate the anomalies the weak setting permits. CAP and PACELC, which we'll state honestly in Beat 3, are just the names for *where the dial physically cannot sit*. They don't tell you where to put it; they tell you which positions are forbidden by physics.

---

## 3. Theory & invariants: fallacies, clocks, the consistency spectrum, CAP/PACELC

This is the load-bearing section. We'll move from the liabilities you inherit (the fallacies), to the loss of time, to the loss of order (the consistency spectrum), to the two theorems that fence the dial (CAP, PACELC).

### The eight fallacies of distributed computing

In 1994 Peter Deutsch (with others at Sun) wrote down the assumptions engineers smuggle in from single-machine programming and then get punished for. They're worth knowing not as trivia but because **each one is a specific way Pulsely will break.** Here they are, each restated as a concrete Pulsely liability:

| # | Fallacy | How it bites Pulsely |
|---|---------|----------------------|
| 1 | The network is reliable | A dropped ack makes the client retry `POST /claims` → **the same claim submitted to the clearinghouse twice → the payer double-billed and a duplicate-denial to unwind**. |
| 2 | Latency is zero | An encounter handler that calls the patient service, then the eligibility service, then the coverage service serially turns one request into **an N+1 of cross-service round trips**. |
| 3 | Bandwidth is infinite | A high-frequency RPM monitor streaming vitals, or fanning one reading out to a whole care-team panel, ships far more per request than you expect; **the wire, not the CPU, is the bottleneck**. |
| 4 | The network is secure | The hop from your API to the eligibility clearinghouse (or the search index) crosses a real network carrying PHI; "internal" is **a trust boundary, not a safe zone**, and a sniffed hop is a reportable breach ([Ch 31](../part-6-security-reliability-observability/ch31-security-and-cryptography.md)). |
| 5 | Topology doesn't change | A hardcoded replica IP or "the leader is always node-1" breaks the first time you fail over or autoscale. |
| 6 | There is one administrator | A deploy spanning the EHR, the RCM service, and the clearinghouse connector has no single hand on the lever; **version skew is normal**, not exceptional. |
| 7 | Transport cost is zero | Serialization, TLS, and connection setup are real CPU and latency; **a chatty interface pays the tax per call** ([Ch 6](../part-1-foundations/ch06-networking-ii-tls-http-proxies.md)). |
| 8 | The network is homogeneous | Two services with mismatched timeouts, retry policies, or **X12-vs-FHIR-JSON** encodings disagree at the seams. |

You don't memorize these to recite them. You memorize them so that when you write `await otherService.call()`, a small alarm goes off: *which fallacy am I assuming right now?*

### Time and clocks: you lost the global *now*

The first concrete loss. There are two completely different things a computer means by "time," and conflating them is one of the most common and most invisible bugs in backend code.

**Wall-clock (time-of-day) time.** `Date.now()` in Node, `System.currentTimeMillis()` in Java: "what does the calendar say?" It's set by NTP, which **slews** (gently speeds/slows the clock to correct drift) and sometimes **steps** (jumps it forward or backward). It is subject to leap seconds, VM clock drift, and an admin fat-fingering the date. Crucially, **it can go backwards.** The classic, brutal bug:

```ts
const start = Date.now();
await doWork();                       // ... during this, NTP steps the clock back 200ms
const elapsed = Date.now() - start;   // elapsed is now NEGATIVE. Your "duration" is a lie.
```

**Monotonic time.** `process.hrtime.bigint()` / `performance.now()` in Node, `System.nanoTime()` in Java: a counter that only ever increases, with no relationship to the calendar. It exists for exactly one job: measuring *elapsed* time. It cannot jump backward.

> 🔑 **The clock-discipline invariant.** Use wall-clock time only to *display* or *timestamp for humans*. Use monotonic time for *any* duration, timeout, or rate measurement. And **never use either kind of wall-clock timestamp to order events across machines** — because two machines' wall clocks disagree by milliseconds-to-seconds, "event A's timestamp < event B's timestamp" does not mean A happened before B. Ordering by `Date.now()` across nodes is the single most seductive distributed-systems mistake, and we'll watch it silently destroy data in Beat 6.

So if you can't order events by wall clock, how *do* you order them? You give up on "what time did it happen?" and ask the only question that's well-defined: **"did this event causally depend on that one?"**

**The happened-before relation (→).** Since wall-clock time can't order events across machines, we need a different, well-defined notion of "before." It's called **happened-before**, written `a → b`, and it means exactly one thing: *there is a real chain of cause and effect from a to b.* Concretely, `a → b` holds when any of these is true:

- *a* and *b* are on the same node and *a* ran first; or
- *a* is a message being **sent** and *b* is that same message being **received**; or
- there's a chain of the above linking them (if `a → x` and `x → b`, then `a → b`).

If neither `a → b` nor `b → a` holds, the two events are **concurrent** (written `a ‖ b`). Read that carefully, because it fights your intuition: *concurrent does **not** mean "at the same instant"* — that phrase isn't even definable across machines. It means **nothing connects them**, so no node is entitled to claim which came first, and you mustn't pretend one did. Think of two clinicians typing in two browser tabs with no network between them: until their edits sync, neither edit "came before" the other.

To track causality without a global clock, you use **logical clocks**:

- **Lamport clocks.** Each node keeps a counter. Increment on every local event; on receiving a message stamped `t`, set your counter to `max(local, t) + 1`. This gives a **total order consistent with causality**: if `a → b` then `Lamport(a) < Lamport(b)`. But it *loses information* — `Lamport(a) < Lamport(b)` does **not** imply `a → b`; the two might be concurrent. Lamport gives you *an* order; it cannot tell you that two events were actually independent.

- **Vector clocks.** Start with the intuition. A Lamport clock is a single number, so the most it can ever say is "this one is bigger." A vector clock keeps a *separate tally per node* — picture a React component tree where each child keeps its own render count in one shared object, `{alice: 2, bob: 0}`. Each node increments only its own slot on a local event; on receiving a message it takes the element-wise `max` of the two vectors (catch up on everything the sender already knew), then bumps its own slot. Now you can *compare two versions by checking every slot*:
  - if one version is ahead-or-equal on **every** slot, and strictly ahead on at least one, it genuinely came later — `V(a) < V(b)` means `a → b`;
  - if each version is ahead on a *different* slot, neither can claim to be later — that is a **genuine conflict** (two people edited the same doc offline).

  That second case is real **conflict detection** — it's how Dynamo-style stores decide "these two writes are a genuine conflict, not one superseding the other." The cost: O(number-of-nodes) metadata per value, and that vector grows with every actor that has ever written — a real operational tax we'll return to in the next chapter.

```
   Lamport says:   c1 < c2   → "c1 before c2"   (but they might be CONCURRENT — info lost)
   Vector says:    V1 ‖ V2   → "concurrent!"    (conflict detected — keep both, resolve)
```

> 📎 **Borrowed on credit: conflict resolution.** Vector clocks *detect* that two writes conflict. Deciding *what to do* about it — last-write-wins, merge, CRDTs, version vectors in a Dynamo-style store — is replication-strategy depth. We name it here; Chapter 24 builds it.

### The consistency spectrum: you lost the global *order*

Now the heart of the chapter. When the same fact is replicated, *which orderings of reads and writes are clients allowed to observe?* Each consistency model is defined by **exactly one thing: the anomaly it forbids.** Stronger models forbid more anomalies and cost more coordination. Here is the dial, strongest to weakest:

```
  STRONGER  ◀───────────────────────────────────────────────────▶  WEAKER
  (more coordination, more latency, less available under partition)

  Linearizable  ──  Sequential  ──  Causal  ──  Eventual
  "one real copy"   "some agreed   "causally    "converges
   respecting        total order"   ordered ops   eventually,
   real time                        seen in order  if writes stop"
                                     by everyone"
```

- **Linearizable** (strongest). In plain terms, a linearizable store behaves *as if there is only one copy of the data and everyone is looking at that one copy.* The instant a write commits, any read anywhere sees it — which is exactly the guarantee that would have prevented the opening "Order not found," where the provider's own just-signed order was invisible on a lagging replica. Formally: every read returns the result of the **most recent completed write**, and there is a single history of operations that respects **real time** — if write W completed before read R *started*, R must see W or something later. The catch is what that costs. To fake single-copy behavior across many machines, the read and write paths have to **coordinate** — talk to each other — on every operation, and that coordination adds latency to every request, healthy network or not. Linearizable is the dial pinned hard to "strong."

- **Sequential.** All nodes agree on *some* single total order of operations, consistent with **each client's own program order** — but *not necessarily real time*. Your write may legitimately be invisible to a *later* (by wall clock) read on another client, as long as everyone agrees on one consistent story. Weaker than linearizable precisely because it drops the real-time constraint.

- **Causal.** Operations that are **causally related** (`a → b`) are seen in that order by *everyone*; **concurrent** operations may be seen in *different* orders by different observers, and that's allowed. Causal consistency is special: it is **the strongest model you can have while remaining available under a partition.** It captures most of what users *mean* by "things should make sense" (you never see an addendum before the note it amends) without paying linearizable's coordination.

- **Eventual** (weakest). Replicas **converge to the same value *if writes stop*.** That's the entire promise. It says nothing about *when*, and nothing about what any *individual* read you'll actually make returns. The honest reading: **eventual consistency is a promise about the *limit*, not about any read you'll ever actually observe.** It's often the right choice — but only when you've decided the intermediate anomalies are harmless.

Below the textbook tiers sit four **session guarantees** that matter *more* in day-to-day code than the formal levels, because they're cheap and they kill the most common user-visible bugs:

- **Read-your-writes:** you always see your *own* writes (the fix for the opening incident).
- **Monotonic reads:** time never goes *backward* for you — you won't read fresh data, then read staler data on a later request.
- **Monotonic writes:** your writes are applied in the order you issued them.
- **Writes-follow-reads:** if you read X and then write Y, everyone who sees Y also sees the X you read.

These are the 90/10 lever: roughly 90% of the *perceived* correctness for roughly 10% of the coordination cost of full linearizability. We'll cash them in Beat 5.

> 🔑 **The replication-anomaly invariant.** Every replicated read returns a value that was correct *at some point on some replica's timeline* — not necessarily *now*, and not necessarily *the same point* as your last read. You don't get to assume "the database said X" means "X is true now." You get to assume "X was true on the replica I asked, as of however far behind it is." Design every read path knowing *which* guarantee it actually has.

### CAP, stated honestly

CAP is the most cargo-culted theorem in our field, and the popular version — "pick 2 of 3: Consistency, Availability, Partition-tolerance" — is *actively misleading*. Let's state it the way Brewer and the formal proof actually mean it.

A **partition (P)** is a network failure that splits your nodes into groups that can't talk to each other. Here's the honest statement, and it's easiest to see as a tiny scene. Say a network cut splits your servers into **Group A** and **Group B**, and the two groups can't reach each other. A write lands on A. A moment later, a read arrives at B. B has exactly two options and no third:

1. **refuse to answer** until the split heals — it stays correct, but it is now *unavailable*; or
2. **answer from its own possibly-stale copy** — it stays *available*, but it may now disagree with A.

That is the whole theorem: **during a partition you must choose, per request, between Consistency (linearizability) and Availability (every non-failing node still answers).** You cannot have both, because the two sides can't coordinate to agree.

The reframe that fixes everything:

- **P is not a choice.** Networks partition; that's a fact of the medium, not a design option. So you never "pick P." You *pick what to do when P happens.*
- **"CA systems" don't exist as distributed systems.** A "CA" system is just *a single node* (or a system that assumes partitions never occur — which means it gives up entirely when one does). The "pick 2 of 3" framing makes CA sound like a valid distributed design. It isn't; it's "I assumed the network never breaks."
- **CAP's C and A are both *extremes*.** C is *specifically linearizability* (the strongest model). A is *specifically total availability* (every non-failing node answers). Most real systems live in the **messy middle** — causal consistency, bounded staleness, "available on most nodes" — and **CAP says nothing about them.** CAP is a statement about two corner cases, not a design framework.

> 🚫 **A framing this book rejects.** "Our database is CA, so we don't have to worry about partitions." There is no such thing as choosing CA. You will have partitions; the only question is whether you decided in advance what happens during one, or whether you find out from a patient safety event. "We're CA" almost always decodes to "we never thought about partitions," which means the answer is whatever the code accidentally does — usually *diverge silently*.

### PACELC: the honest superset

CAP only describes the partition case — which is rare. **PACELC** (Abadi, 2012) extends it to the case you live in 99.9% of the time:

```
   if (Partition):
        choose  Availability  vs  Consistency       ← the CAP question (rare)
   else (normal operation):
        choose  Latency       vs  Consistency       ← the question you face all day (common)
```

The **"Else" branch is the one that matters most**, and CAP completely ignores it: *even when nothing is broken, every consistency guarantee costs latency,* because consistency *is* coordination, and coordination *is* round trips. A linearizable read may have to confirm with a quorum before answering; that's latency you pay on a perfectly healthy network. So every system has a two-letter PACELC stance. Pulsely's two anchor features sit at opposite corners:

| Feature | Partition stance | Else stance | PACELC | Why |
|---------|-----------------|-------------|--------|-----|
| Appointment booking / slot | Consistency | Consistency | **PC/EC** | Double-booking a slot is worse than a brief outage; pay latency for correctness. |
| RPM vitals stream / chart timeline | Availability | Latency | **PA/EL** | A slightly stale reading beats an error page; never block the timeline to be consistent. |

That table — "for *this* feature, in a partition I choose ___, and in normal operation I choose ___" — is a more useful artifact than any whiteboard CAP triangle, because it forces a *per-feature* decision instead of a system-wide religion.

> 🛑 **What we deliberately did *not* explain.** *How* linearizability is actually implemented (consensus, Raft), *how* replicas synchronize (sync vs async, quorums, R+W>N), *how* data is split across machines (partitioning, consistent hashing) — all of that is the mechanism, and it's Chapter 24. This chapter is about the *laws*: what's possible, what each choice costs, and which guarantee each feature needs. We located the machinery on the map; we didn't open it.

---

## 4. Under the hood: the lost ack, timeouts, clocks, and a vector-clock toy

Theory becomes muscle memory when you watch it happen in code. Four demonstrations, primary lab in TypeScript.

### The lost ack and the three delivery semantics

The opening incident's costliest cousin, in code — the same lost-ack shape, this time on a **claim** that must not be submitted twice. The handler commits, then the response is lost; the client retries; without protection you submit the claim to the clearinghouse a second time.

```ts
// The DANGEROUS handler: a retry after a lost ack submits the same claim twice.
app.post('/claims', async (req, res) => {
  const claim = await db.tx(async (t) => {
    const row = await t.query(
      `INSERT INTO claims (patient_id, encounter_id, charge_amount_cents, status)
       VALUES ($1, $2, $3, 'submitted') RETURNING *`,
      [req.body.patientId, req.body.encounterId, req.body.chargeAmountCents],
    );
    await clearinghouse.submit837(row.rows[0]);   // fire the 837 out to the clearinghouse
    return row;
  });
  res.status(201).json(claim);   // ← if THIS packet is dropped, the client retries the whole thing → a SECOND 837
});
```

There are exactly three delivery semantics, and you should be able to name where each lands:

- **At-most-once:** send and forget; never retry. You never duplicate, but you may *lose* the claim entirely. Wrong for anything that owes money.
- **At-least-once:** retry until acked. You never lose, but you may *duplicate* — the lost ack above. This is the only sane default for anything that must not be lost, which means **duplicates are the price of not losing data.**
- **"Exactly-once":** the marketing term. Worth stating bluntly: **exactly-once *delivery* across an unreliable network is impossible** (the message and its ack can both be lost, so no finite protocol guarantees a single delivery — the Two Generals result). What *is* achievable is **effectively-once *processing*** = at-least-once delivery **+** an **idempotent receiver** that makes the second, third, Nth copy a no-op.

The fix — an idempotency key so the second attempt returns the first result instead of re-executing — is the *whole subject of Chapter 25*. Here, just internalize *why* it's mandatory: you cannot prevent the duplicate from *arriving*; you can only make it *boring*. In claims, the natural key already exists — the **claim control number** the client puts on every retry of the same claim.

```ts
// The shape of the fix (mechanics → Ch 25): dedup on a stable key inside the same transaction.
const key = req.header('Idempotency-Key');           // e.g. the claim control number, reused across retries
const existing = await db.query('SELECT response FROM idempotency_keys WHERE id = $1', [key]);
if (existing.rows.length) return res.status(201).json(existing.rows[0].response);  // replay, don't re-run
// ... else: do the work AND insert the key in ONE transaction, so a retry can't slip between them.
```

> 📎 **Borrowed on credit: idempotency keys & delivery semantics.** The atomic insert-on-conflict, the in-flight vs completed states, response replay, fencing tokens, webhook dedup for inbound 271/835/e-Rx callbacks — Chapter 25 owns all of it. We name the pattern here because it's the direct answer to the fourth outcome.

### Timeouts: the only detector, and the trap of not setting one

A cross-node call with *no* explicit timeout doesn't mean "wait forever in a controlled way" — it means "inherit the OS TCP timeout," which can be *minutes*. One slow dependency then pins your connection pool (a fixed, shared set of reusable connections the whole server borrows from), and a single slow node becomes total unavailability. Three different timeouts hide behind the word, and you need all three:

- **Connect timeout** — how long to wait to *establish* the connection.
- **Socket / idle timeout** — how long a stalled, already-open connection may produce no bytes.
- **Overall deadline** — the wall-clock budget for the *entire* operation, retries included. This is the one most people forget, and it's the most important.

Eligibility (270 → 271) is the perfect example: it *feels* synchronous to the front desk ("is this patient covered?"), but under the hood it's a call out to a payer through a clearinghouse that can be slow or down. You wrap it in a hard deadline, a circuit breaker, and a short-lived cache — never let the check hang the whole scheduling screen.

```ts
// Node: an explicit, bounded deadline on every cross-node call (here, an eligibility 270 check).
const res = await fetch('https://eligibility.internal/check-270', {
  method: 'POST',
  body: JSON.stringify(request270),
  signal: AbortSignal.timeout(800),   // hard 800ms deadline — fail fast, fall back to cached coverage
});
```

If `AbortController` for cancelling a `fetch` in the browser feels familiar, this is the same idea with a clock attached: give up deliberately instead of hanging forever.

Two Node-specific traps worth flagging now and mastering in Chapter 33: an `http.Agent` keep-alive pool can hold a connection to a peer that *died* between requests, so the first call after the death fails surprisingly; and a mismatch between your `server.keepAliveTimeout` and the load balancer's idle timeout produces phantom `ECONNRESET`s when the LB closes a connection your server still thinks is alive. Both are partial failure wearing a costume.

### Clocks: watch a duration go negative

The bug from Beat 3, made real:

```ts
// WRONG — wall clock can step backward; "elapsed" can go negative.
const t0 = Date.now();
await simulateNtpStepBackward();        // pretend NTP just yanked the clock back
console.log('elapsed (wall):', Date.now() - t0);   // e.g. -147  ← a NEGATIVE duration

// RIGHT — monotonic clock only ever increases.
const m0 = performance.now();
await simulateNtpStepBackward();
console.log('elapsed (mono):', performance.now() - m0);   // a sane positive number
```

If a `setTimeout`, a rate limiter, or a retry-backoff ever computes its interval from `Date.now()` differences, an NTP step can make it fire instantly or never. Durations are monotonic-only. No exceptions.

### A vector-clock comparator: causality you can run

Make "concurrent" tangible with two in-process "nodes" exchanging messages and a comparator that returns `before | after | concurrent`. This is the toy that finally makes happened-before stop being abstract. (Read `alice` and `bob` as two nodes — say, two clinicians' devices charting the same note offline.)

```ts
type VC = Record<string, number>;   // node id → counter

function compare(a: VC, b: VC): 'before' | 'after' | 'concurrent' | 'equal' {
  const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
  let aLess = false, bLess = false;
  for (const id of ids) {
    const av = a[id] ?? 0, bv = b[id] ?? 0;
    if (av < bv) aLess = true;
    if (av > bv) bLess = true;
  }
  if (aLess && bLess) return 'concurrent';   // neither dominates → causally independent
  if (aLess) return 'before';                // a → b
  if (bLess) return 'after';                 // b → a
  return 'equal';
}

// Node "alice" does a local event, then sends to "bob"; bob merges and acts.
const onSend = (clock: VC, self: string): VC => ({ ...clock, [self]: (clock[self] ?? 0) + 1 });
const onRecv = (local: VC, incoming: VC, self: string): VC => {
  const merged: VC = { ...local };
  for (const id of new Set([...Object.keys(local), ...Object.keys(incoming)]))
    merged[id] = Math.max(local[id] ?? 0, incoming[id] ?? 0);
  merged[self] = (merged[self] ?? 0) + 1;     // bump own slot on receive
  return merged;
};

// Two writes that never saw each other:
compare({ alice: 2, bob: 0 }, { alice: 0, bob: 2 });   // → 'concurrent'  (a real conflict)
compare({ alice: 1, bob: 0 }, { alice: 2, bob: 1 });   // → 'before'      (first causally precedes)
```

A *Lamport* clock would have stamped the two concurrent writes with different integers and reported one as "before" the other — a false ordering that, under last-write-wins, would silently discard one clinician's charting edit. The vector clock refuses to lie: it says **concurrent**, which is your cue to resolve the conflict deliberately (surface both versions, require a co-sign) instead of dropping a note by accident.

### The JVM lesson that transfers everywhere: a GC pause *is* a partition

The single most important cross-runtime lesson: **a stop-the-world garbage-collection pause is, from the outside, indistinguishable from a network partition.** Picture a leader node in a Java service holding a 10-second *lease* ("I'm the leader until time T"). The JVM enters a 12-second stop-the-world GC. While paused, it sends nothing, answers nothing — it looks *dead*. The rest of the cluster times out, elects a new leader, and moves on. Then the old leader *wakes up*, still believing — correctly, by its own paused clock — that it holds the lease, and resumes acting as leader. Now there are **two leaders**: **split brain.** Both accept writes; the histories diverge.

*(Skippable JVM aside — the payoff, not the vocabulary:)* this is why long-tail JVM GC pauses made split-brain famous, but it is *not* a Java problem — Node's V8 also pauses for GC, a VM can be descheduled by its hypervisor for seconds, a process can be `SIGSTOP`ped. The transferable lesson: **"I held the lease 5 seconds ago, therefore I still hold it" is never safe.** The fix (fencing tokens) is Beat 6 and Chapter 24. The same wall-vs-monotonic split exists in Java too — `System.nanoTime()` for durations, `System.currentTimeMillis()` for the calendar — identical discipline to Node's.

---

## 5. In production: write the consistency down before the incident writes it for you

The senior move in distributed systems is unglamorous: **make the consistency requirement an explicit, reviewable design input instead of a property you discover from a postmortem.** Here's what that looks like in practice.

**Write the consistency requirement per endpoint.** Most teams never decide their consistency model — they *inherit* one from whatever the ORM and the load balancer happen to do, and learn its shape only when a provider sees "order not found." Flip it: make a one-line entry per endpoint — *"this read must be read-your-writes," "this read tolerates 2s staleness," "this write must be linearizable on the slot."* That sentence is the cheapest reliability artifact you'll ever write. (It's the Pulsely increment below.)

**Read-your-writes for the writer.** The opening incident has a cheap, targeted fix that does *not* require making the whole system linearizable. For a short window after a user writes, **route that user's own reads to the primary** (or gate replica reads on the replica having caught up past the write's position). The provider always sees their just-signed order; everyone else still enjoys cheap replica reads. You bought the one session guarantee that mattered without paying for global strong consistency.

```ts
// After a write, pin THIS provider's reads to the primary for a few seconds.
await writeToPrimary(order);
session.readFromPrimaryUntil = Date.now() + 5_000;   // cheap read-your-writes for the writer only

function pickDb(session) {
  return Date.now() < (session.readFromPrimaryUntil ?? 0) ? primary : replicaPool;
}
```

**Bounded staleness as a product decision, then an SLO.** "The chart timeline may lag ≤ 2 s; page if replica lag > 5 s" turns an invisible correctness property into a *monitored* number. Replica lag and oldest-unacked-offset stop being mysteries and become dashboards with thresholds. Staleness you measure is staleness you can reason about; staleness you ignore is an incident waiting for a date.

**Idempotency keys are mandatory in an at-least-once world.** Every mutating cross-node call — submit a claim, place an order, fire an e-Rx — should carry a client-supplied key; the server stores key → result and replays on retry. You're not preventing the retry; you're making it harmless. (*Why* here; full mechanics in Chapter 25.)

**NTP hygiene and monotonic discipline.** Run `chrony`/`ntpd`, alert on clock drift and step events, and adopt a code-review rule with no exceptions: **"no ordering or duration logic on wall-clock time."** And be honest about what you *don't* have: you do **not** have Google Spanner's TrueTime — atomic clocks plus GPS giving a *bounded* uncertainty interval that lets Spanner wait out the uncertainty and order writes by physical time. Without bounded uncertainty, you must *not* design as if synchronized clocks give you ordering. They don't.

> 🏭 **The dashboards that smell partial failure.** The operational tells that say "something is half-true": **p99 ≫ p50** (a fat tail is the fingerprint of partial failure — most requests fine, a few hitting a slow/failing node), **replica lag**, **retry rate**, **duplicate-key suppression rate** (rising = something upstream is retrying hard — a device or a claims worker in a re-POST storm), and **timeout / `ECONNRESET` counts**. None of these show up if you only watch averages and CPU. (Tail-latency depth: Chapter 30; observability machinery: [Ch 34](../part-6-security-reliability-observability/ch34-observability-and-debugging.md).)

### The Pulsely increment: a distribution audit

Run a **distribution audit** on Pulsely's monolith: walk every boundary where a network call, a replica, a cache, or a second process appears, and assign each feature its *required* consistency level and *tolerable* staleness. This is the chapter's deliverable — a one-page table that turns "we're eventually consistent" (a blanket excuse) into per-feature, defensible decisions.

| Feature | Where it becomes distributed | Required consistency | Tolerable staleness | CAP (during P) / PACELC |
|---------|------------------------------|----------------------|---------------------|--------------------------|
| Appointment booking / slot | Primary write; the invariant "slot booked at most once" | **Linearizable on slot capacity** | 0 — double-booking is unacceptable | **C** / **PC/EC** |
| Access check / RBAC | Role + token read; session store | **Read-your-writes** (a revoke or access change must take effect for that user) | seconds for others; 0 for the revoked user | lean **C** / **EC** |
| Provider's own just-signed order/note | Read replica right after write | **Read-your-writes** | 0 for the writer | route writer to primary |
| Chart timeline / RPM vitals stream | Read replica + cache + fan-out | **Causal-ish / eventual** | 2–5 s fine | **A** / **PA/EL** |
| Unread / alert badge counts | Denormalized counters, async | **Eventual** | tens of seconds fine | **A** / **PA/EL** |
| Patient / clinical search | Search index ([Ch 22](../part-4-data-and-storage/ch22-search-infrastructure.md)), async-indexed | **Eventual** | seconds–minute fine | **A** / **PA/EL** |
| Critical-value alert | Async fan-out, at-least-once | **At-least-once + idempotent** | seconds — but must **not** be dropped | **A** on delivery / **PA/EL** |
| Claim submission (837 → clearinghouse) | Third-party call + 835/271 callback | **At-least-once + idempotent** | n/a (effect must be once) | **C** on the effect |

The defense of the table is the point: appointment-slot ≠ chart timeline ≠ badge count, *because the cost of being wrong differs.* Double-booking a slot wastes a patient's trip, burns provider time, and can bump a sicker patient — so it earns linearizability and accepts a partition-time 503. A stale unread badge fools no one and harms nothing, so it never justifies an outage. And a **dropped critical-value alert can kill someone**, so it is *not* "eventual, whatever" — it's at-least-once with an idempotent, de-duplicated delivery path and escalation. **You spend consistency where being wrong is expensive, and you bank the latency everywhere else.**

---

## 6. Common pitfalls

Each is **signature → fix**: the symptom you'll see, then the principle that resolves it.

**Trusting wall-clock timestamps to order events.**
*Signature:* events processed out of order; a later state silently overwritten by an older one because its `updated_at` happened to be larger (the two machines' clocks disagreed by 40 ms). Last-write-wins quietly discards data and *no error is ever logged.*
*Fix:* never order across nodes by wall clock. Use logical/causal ordering or explicit version/sequence numbers; if you must use LWW, *know* you're choosing to drop one of two concurrent writes, and make sure the dropped one isn't a signed note or a claim.

**Duplicate claims or charges after a deploy or a flaky network.**
*Signature:* one encounter, two identical claims submitted to the clearinghouse; logs show *both* `POST /claims` succeeded.
*Fix:* treat **every** mutating cross-node write as at-least-once. Require an idempotency key (the claim control number) on every such call so the retry replays instead of re-executing. (Ch 25.)

**"It works in dev, races in prod."**
*Signature:* flawless on your laptop (one process, one DB — the single-node guarantees fully hold), intermittent corruption under production's replicas and concurrency.
*Fix:* dev *is single-node*, so distributed anomalies are invisible there by construction. Inject latency and partitions in a staging fault-injection harness so the anomalies surface in *your* test, not the front desk's booking screen.

**A retry storm cascades into total outage.**
*Signature:* one slow node → every caller retries → load *multiplies* exactly when the system is weakest → everything falls over. (A fleet of RPM devices all re-POSTing after a blip is a textbook trigger.)
*Fix:* explicit deadlines + **bounded** retries with **jittered exponential backoff** + a circuit breaker. A missing timeout turns one slow node into total unavailability. (Full mechanics: Chapter 33 — flagged here.)

**Split brain after a GC pause or partition.**
*Signature:* two nodes both believe they're leader, both accept writes, histories diverge; you discover it reconciling contradictory data.
*Fix:* **fencing tokens** — leadership carries a monotonically increasing token, and any resource (DB, lock) rejects a write stamped with a token older than the last it accepted. The woken-up old leader's stale token is refused. *Never* assume "I was leader 5 s ago, so I still am." (Mechanics: Chapter 24.)

**"We're eventually consistent" used to excuse a read that must be fresh.**
*Signature:* the remaining-slots number on the scheduling page is served from a lagging replica; it shows "2 open" when there's 0, and you double-book.
*Fix:* *classify the read.* Eventual is *wrong* for safety-critical reads. A slot check that gates a booking must hit the primary or use a consistent read; "eventual" is a per-read decision, not a system-wide license.

**A cached read serves one patient's chart to the wrong clinician.**
*Signature:* a mis-scoped cache key (or a replica serving a stale session) returns patient B's data under clinician A's request — a PHI leak with no stack trace.
*Fix:* scope every cache key by tenant **and** the accessing principal, never by resource id alone; treat a wrong-patient read as a reportable breach, not a cosmetic bug. Every replicated copy is another place minimum-necessary access must be enforced and every view logged.

**CAP cargo-culted as "pick 2 of 3."**
*Signature:* a design doc claims the system is "CA," and nobody can say what happens during a partition.
*Fix:* re-frame with PACELC: *during a partition, choose C-vs-A; the rest of the time, choose L-vs-C.* "CA" decodes to "single node / assumes no partition," which is not a plan.

---

## 7. Tradeoffs

Senior engineering is naming the spectrum and saying *why you stand where you stand.*

**Linearizable ↔ available (CAP, *during* a partition).**
The slot check wants **linearizable**: a brief 503 during a partition is far better than booking two patients into one visit. The chart timeline wants **available**: a slightly stale reading beats an error page, always. *Reverse the choice when the cost of being wrong flips.* An unread-badge count can *never* justify a partition-time outage; a controlled-substance dispense count *always* can. The decision is downstream of "what does being wrong cost?", not of taste.

**Strong ↔ eventual in the *non*-partition case (PACELC's EL/EC).**
Every consistency guarantee is paid for in **latency even when nothing is broken** — coordination is round trips. *Reverse toward eventual* when the read sits on the critical user-perceived latency path *and* staleness is harmless (chart timeline, badge counts, search). *Reverse toward strong* when correctness dominates and a few extra milliseconds are invisible next to the cost of a wrong answer (slot capacity, med counts, claim state).

**Logical ↔ vector clocks.**
Lamport: cheap, gives a total order, *cannot* detect concurrency — fine when you only need *an* order and accept LWW. Vector: detects genuine conflicts, costs O(nodes) metadata that *grows with every actor.* *Reject vector clocks* when you have a single writer per key or you've consciously accepted last-write-wins; *reach for them* only when concurrent writes to the same key are real (two clinicians co-editing a note offline) and silently dropping one is unacceptable.

**Session guarantees ↔ full linearizability.**
Read-your-writes and monotonic-reads buy ~90% of the *perceived* correctness for ~10% of the coordination cost. For user-facing reads, that's usually the right *default*: the provider is satisfied by seeing *their own* actions reflected; they rarely need a globally linearizable view of everyone else's. Pay for full linearizability only on the invariants where global correctness is the actual requirement.

> 🚫 **A framing this book rejects: "just synchronize the clocks and use timestamps to order everything."** It *feels* like it dissolves the whole problem — if all clocks agree, biggest timestamp wins, done. It doesn't work: NTP drifts and steps, clocks disagree by milliseconds you can't bound, and timestamps *cannot express causality vs concurrency* at all. The *only* context where physical-time ordering is sound is with **bounded-uncertainty clocks** (Spanner's TrueTime), which you do not have. Absent that, ordering by wall clock is a data-loss bug wearing the costume of a clever shortcut.

---

## 8. Security & scale notes

**Every replica is another copy of PHI to defend.** The "network is secure" fallacy bites twice here. First, *intra-service calls cross real trust boundaries* — the hop from your API to the search index, the cache, or the eligibility clearinghouse is a network an attacker can sit on, so it needs TLS and authentication just like an external call ([Ch 31](../part-6-security-reliability-observability/ch31-security-and-cryptography.md)). Second, *every replicated copy is another place the protected data lives.* PHI denormalized into a search index, a Redis cache, and three read replicas means **one breach reads it five times over** — and every one of those reads is a HIPAA event that must be logged. Each replicated copy must be encrypted at rest, network-restricted, access-audited, and expired — replication multiplies your breach blast radius, not just your read throughput.

**The clock is a security primitive.** JWT `exp` validation, TLS certificate validity windows, TOTP codes, and replay-protection windows *all* depend on wall-clock time. Clock drift causes spurious auth failures (a slightly-fast server rejects a just-issued PHI-access token) or, far worse, *accepts an expired token* (a slow server). And the **skew-tolerance window is itself an attack surface**: set it too wide to paper over drift, and you've widened the replay window an attacker can exploit. Tight NTP discipline is an authentication concern, not just an ops nicety. (Auth depth: [Ch 32](../part-6-security-reliability-observability/ch32-authentication-and-authorization.md).)

**Idempotency keys are an abuse surface too.** A globally-scoped or guessable key lets attacker A replay attacker B's cached response (a PHI leak) or *claim* a key to block a victim's legitimate request (DoS). Scope keys **per authenticated user**, make them unguessable, bind them to the request body, and expire them — both for correctness and to keep the dedup table from being a write-amplification DoS. (Ch 25.)

**Coordination doesn't scale linearly — it scales *negatively*.** This is the scale lesson that surprises people: the *more* nodes must agree on the linearizable path, the **lower** the throughput ceiling and the **higher** the tail latency, because every node added is another participant the coordination must wait for. Strong consistency makes *agreement* the bottleneck; weak consistency scales out because there's nothing to agree on. And partial failure gets *more* likely as the fleet grows — more independent things that can independently fail, and in RPM a fleet can be tens of thousands of devices — so **a bigger fleet is *more* distributed-systems-hard, not less.** Scaling out is not a way to escape this chapter; it's a way to encounter it at higher frequency. (Scaling building blocks: Chapter 29; tail latency: Chapter 30.)

> 🔑 **Coordination is the thing that doesn't scale.** Everything stateless scales horizontally almost for free (the stateless app tier). The instant a path requires N nodes to *agree*, you've found the part of the system that gets *slower and less available* as you add hardware. Spend agreement only where the invariant truly demands it; bank eventual consistency everywhere else.

---

## 9. Interview lens & exercises

### Interview questions

**"Explain CAP. Can you have a CA system?"**
- *Junior:* "Pick 2 of 3 — Consistency, Availability, Partition-tolerance. CA gives up partition-tolerance."
- *Senior:* "P isn't a choice — networks partition — so the real decision is C-vs-A *during a partition*. A 'CA system' just means a single node or one that assumes partitions never happen; it's not a distributed design. Then I'd pivot to PACELC, because the partition case is rare — the question I face all day is the *Else* branch: consistency costs latency even when nothing's broken."

**"Two front-desk staff book the last 9:00 slot simultaneously across two replicas. What happens, and how do you prevent the double-booking?"**
- *Junior:* "Add a lock."
- *Senior:* "Names it as a **linearizability requirement on the slot invariant**: both reads hit replicas that hadn't converged, so both saw the slot open. The fix routes the *check-and-book* through a single authority — the primary with `SELECT ... FOR UPDATE` or a conditional write, or a consistent read — and *accepts reduced availability for that path during a partition*, because a double-booked slot is worse than a brief 503. A lock 'somewhere' isn't an answer unless I can say *which node* the consistency comes from."

**"Why can't you just timestamp events to order them?"**
- *Junior:* "Use `Date.now()` and sort."
- *Senior:* "Wall clocks drift and step — `Date.now()` can go *backward* across an NTP correction — and even perfectly synced clocks can't express causality vs concurrency. The well-defined primitive is **happened-before**. Lamport clocks give a total order consistent with causality but can't detect concurrency; vector clocks can, which is how you detect real conflicts. Physical-time ordering is only sound with bounded-uncertainty clocks like TrueTime, which I don't have."

**"Your API returned 200, the client retried, and you submitted a duplicate claim. Why, and the fix?"**
- *Junior:* "The network is buggy."
- *Senior:* "The **lost ack**: the write committed but the response was dropped, and the network can't tell the client 'lost request' from 'lost response,' so a reliable client *must* retry — that's at-least-once, inherent. **Exactly-once delivery is impossible**; exactly-once *processing* is achievable by making the receiver idempotent — a claim control number, dedup-checked in the same transaction as the effect, replaying the stored result on retry."

**"Where in Pulsely do you accept eventual consistency, and where can't you?"**
- *Junior:* "We use eventual consistency." (blanket)
- *Senior:* Walks the per-feature table — *slot booking = linearizable (0 staleness, double-booking bumps a patient); provider's own just-signed order = read-your-writes (route the writer to primary); chart timeline/badges/search = eventual (seconds fine); critical-value alert = at-least-once + idempotent (must not drop)* — and names the user-visible anomaly each weak choice permits. The senior answer is *a classification with numbers*, not a religion.

### Exercises & the Pulsely increment

Do these with a text file and a Node REPL. Fluency, not perfection.

1. **The Pulsely distribution audit (the increment).** Produce the *feature → where-it-becomes-distributed → required-consistency → tolerable-staleness → CAP/PACELC-stance* table from Beat 5 for your own Pulsely. The grading rubric is the *defense*: in one sentence each, justify why slot-booking ≠ chart timeline ≠ badge count ≠ critical-value alert. If four features land on the same consistency level, you probably haven't thought hard enough about one of them.

2. **Clock-skew bug repro.** Write a TS duration timer using `Date.now()`. Simulate a backward clock step mid-measurement and observe a *negative* duration. Fix it with `performance.now()` / `process.hrtime.bigint()` and confirm it's immune. Write one sentence on which production code paths (rate limiters, backoff, lease expiry) this bug would have silently corrupted.

3. **Vector-clock comparator.** Implement `compare(vc1, vc2): 'before' | 'after' | 'concurrent'` for two in-process nodes exchanging messages (start from Beat 4's code). Construct a concrete case that Lamport clocks would *misclassify as ordered* but vector clocks correctly call concurrent — and explain what data last-write-wins would have silently dropped in that case (say, one clinician's addendum to a shared note).

4. **Lost-ack simulation.** Write an Express endpoint that submits a claim, then *randomly drops its own response* before sending. Point a retrying client at it and watch the duplicate claims accumulate. Then add an `Idempotency-Key` (the claim control number, dedup row inserted in the *same* transaction as the claim) and prove the duplicate disappears even under 50 concurrent retries of the same request. This is the bridge into Chapter 25.

---

## Key takeaways

- Distribution doesn't *add* guarantees — it **subtracts** the single-node gifts you started with. Every section asks: *what stopped being free, and what does it cost now?*
- **Partial failure** is the defining property: an independent failure you can't distinguish from slowness, leaving you in a state you didn't code for. The **timeout** is your only detector, and it cannot tell **dead from slow** — you choose a false-positive rate, not the truth.
- Three losses at the boundary: a global **now** (clocks), a global **order** (causality only), and **exactly-once** effects (everything is now at-least-once). **Replication is the root**, not an optimization: same fact in two places = a consistency problem you don't get to opt out of.
- Consistency is a **dial**: linearizable → sequential → causal → eventual, each defined by the anomaly it forbids; stronger = more coordination = more latency / less availability. Session guarantees (**read-your-writes**, monotonic reads) buy ~90% of perceived correctness for ~10% of the cost.
- **Never order events by wall clock** across nodes; use monotonic time for durations and logical/vector clocks for causality. A **GC pause is indistinguishable from a partition** — never assume "I was leader 5 s ago, so I still am" (fencing tokens).
- **CAP honestly:** P isn't optional, so you choose **C-vs-A only during a partition**; "CA" means single-node. **PACELC** adds the branch you live in: even healthy, you trade **Latency-vs-Consistency**. Write each Pulsely feature's stance down *before* the incident does.
- Spend strong consistency where being wrong is expensive (slots, meds, money), bank eventual everywhere else (chart timeline, counts, search). **Coordination is the part of the system that scales *negatively*.**

---

← Previous: [Ch 22 — Search Infrastructure](../part-4-data-and-storage/ch22-search-infrastructure.md) · Up: [Part V overview](README.md) · [Master TOC](../intro.md) · Next: [Ch 24 — Distributed Systems Theory II](ch24-distributed-systems-theory-ii.md) →
