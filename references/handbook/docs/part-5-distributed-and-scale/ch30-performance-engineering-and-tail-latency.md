# Chapter 30 — Performance Engineering & Tail Latency

> **Part V · Distributed Systems, Messaging & Scale** | **Prerequisites:** [Ch 29](ch29-scalability-building-blocks.md) | **Builds:** Pulsely profiled under load — an N+1 killed, pools sized, a p99 regression fixed

The previous chapter gave you the levers of scale — horizontal replicas, caches, partitions, the load balancer fanning work across a stateless herd. This chapter is about the thing those levers don't fix on their own: *speed under load, especially for the unlucky few*. You can add ten servers and watch the slowest 1% of your requests get *slower*, because the problem was never raw compute — it was a pool you sized by guessing, a query that secretly ran fifty times, or a downstream call that turned one slow dependency into a coin-flip you lose on every request. Performance engineering is the discipline of finding those, and the only honest way to find them is to *measure*, model the queue, change one thing, and measure again.

This chapter owns the vocabulary the rest of the book has been deferring to it: latency versus throughput, Little's Law in full, why averages lie, what the *tail* is and why fan-out amplifies it, the general N+1 problem, connection-pool sizing from first principles, batching, concurrency limits, load shedding, and caching seen as a performance move. By the end you'll have put Pulsely under synthetic load, killed an N+1 in the clinician worklist, sized its pool with arithmetic instead of vibes, and chased down a p99 regression that doubled the tail while the dashboard stayed green. It's dense on purpose — performance is where sloppy thinking costs the most.

---

## 1. The problem: the average says everything is fine

It's a Tuesday. Pulsely's `/worklist` endpoint — the clinician's inbox of encounters waiting to be reviewed and signed — shows a median latency of 40 ms. The dashboard is a wall of green. Throughput is healthy, CPU sits at 35%, the database isn't sweating. And the support queue is filling with "the app is so slow" — from real clinicians, at the point of care, with screenshots showing the spinner that wouldn't stop.

Here is what's happening, and why your monitoring lied to you. One request in a hundred takes between three and eight seconds. The *average* of ninety-nine 40 ms requests and one 5,000 ms request is about 90 ms — still green-ish, still "fine." The mean smeared the disaster across the happy requests until it disappeared. But users don't experience the mean. A clinician with one slow request *experienced a slow app*, and a provider who opens the worklist ten times a shift has a better-than-even chance of hitting your tail at least once. The number that was telling the truth — p99 = 5 s — wasn't on the dashboard at all.

Now make it worse, the way production actually does. Last week a deploy added a single downstream call to the worklist path: the handler now pings the eligibility service to decorate each encounter with the patient's live coverage status. Throughput didn't change. The mean barely moved, from 42 ms to 48 ms. And p99 went from 600 ms to 1.3 s. Nobody noticed in the PR review, because the PR didn't change the *typical* request — it changed the *unlucky* one, and nobody was looking at the unlucky one.

Why does this whole class of pain exist? Because a backend is a pile of *shared, finite resources* — CPU cores, the Node event loop, connection-pool slots, database locks — meeting *variable demand*. When demand for a resource exceeds its width, requests don't fail; they *wait in line*. And waiting time behaves viciously: as a resource approaches saturation, the queue in front of it grows non-linearly, and that growth shows up first and worst in the tail. The slow requests aren't slow because the work is slow. They're slow because they *waited*.

And the reflexes you bring from "make it faster" don't help here. "Add servers" doesn't move a p99 caused by a pool cap of 10 — every new server has the same cap. "Add an index" doesn't move a p99 caused by fan-out to a slow dependency — the query was never the problem. Scaling the wrong layer burns money and leaves the tail exactly where it was. The skill this chapter teaches is *locating the actual bottleneck before touching anything*, then reasoning about it with a little queueing theory so your fix is the right size.

> 🧭 **A useful distinction.** "Fast" and "fast under load" are different properties, and most performance bugs live in the gap. A request that takes 40 ms with one user on the box can take 4 s with ten thousand — not because the code changed, but because the *queue in front of the code* changed. Benchmarking a single request tells you service time; only load tells you wait time, and wait time is where users live.

---

## 2. The mental model: every endpoint is a queue

Hold one picture for the whole chapter. **A backend endpoint is a queueing system.** Requests *arrive* at some rate, *wait* for a resource (a CPU slice, a pool slot, a lock), get *serviced*, and *leave*. That's it. Every latency number you'll ever debug decomposes into exactly two parts:

```
   latency  =  wait time  +  service time
              (in the queue)  (doing the work)
```

The single most important consequence: **most "slow" is wait, not work.** When an endpoint is slow under load, the instinct is to optimize the work — make the query faster, the JSON smaller, the function tighter. But if the request spent 3 s waiting for a pool slot and 40 ms running the query, optimizing the query to 20 ms saves you nothing a user can feel. You have to know the split before you can fix it.

Four more pictures, each a refinement of the queue:

**Latency is a distribution, not a number.** Carry a histogram in your head, never a single value. p50 (the median, the *typical* request), p95 and p99 (what a meaningful slice of real users actually feel), p999 (the one-in-a-thousand that blows your SLO and pages you). The mean is a summary that gets *more* misleading the more skewed your distribution is — and latency distributions are always right-skewed, because there's a floor (you can't be faster than the work) but no ceiling (you can always wait longer).

**Resources are pipes with finite width.** Every pool — DB connections, the HTTP agent's sockets, worker threads, the event loop itself — has a concurrency ceiling. Below the ceiling, requests flow. At the ceiling, the next request *queues*, and queue depth is the multiplier that turns a 40 ms service time into a 4 s latency. You don't get to opt out of having ceilings; you only get to choose where they are and what happens when you hit them.

**Tail latency is contagious through fan-out.** An endpoint that calls N dependencies and waits for all of them doesn't inherit their *average* latency — it inherits the *slowest of the N*. If each dependency is fast 99% of the time, calling one is fine; calling a hundred means you're rolling that 1% dice a hundred times per request, and you'll lose most rounds. Fan-out turns a rare per-dependency slowness into a near-certain per-request slowness. This is the math behind the opening regression.

**Caching, batching, pooling, and shedding are all the same move at different angles** — they change *how work meets the bottleneck*. Caching *removes* work from the hot path. Batching *amortizes* fixed per-call cost across many items. Pooling *reuses* expensive capacity instead of rebuilding it. Shedding *refuses* work to protect the work you've already accepted. Once you see them as four ways to relieve a queue, you stop reaching for them by habit and start reaching for the one that fits the bottleneck you measured.

> 🧭 **Mental model.** A profiler tells you where *service time* goes; only a load test under a realistic arrival model tells you where *wait time* goes. Your intuition about the hot path is, reliably, wrong — every senior engineer has spent a day optimizing a function that turned out to be 0.3% of the profile. The cardinal rule that frames this entire chapter: **measure, don't guess.** The flame graph and the histogram are the source of truth; your hunch is a hypothesis to test, not a verdict to act on.

---

## 3. Theory & invariants

Mental models tell you how to picture the queue. These laws tell you what the queue *must* do, regardless of your code. They're the difference between "the pool feels too small" and "Little's Law says we need 24 connections to hit 400 req/s at 60 ms, so 10 is the bug."

### Latency and throughput are different axes

**Throughput** is requests completed per second — a *rate*, a property of the system as a whole. **Latency** is time per request — a *duration*, a property of one request's journey. They are not the same number and they are not even positively correlated: you can be high-throughput and high-latency at the same time (a system grinding through 1,000 req/s where each takes 2 s because they're all queued). Worse, they *trade off against each other*: as you push throughput toward the system's capacity, latency inflates super-linearly, because the queue you're building to sustain that throughput is exactly what each request now has to wait through. The lesson that falls out: you do not run a latency-sensitive system at maximum throughput. You leave headroom.

### Little's Law — the law this book deferred to here

This is the derivation earlier chapters promised. Here it is in full, because it's the single most useful piece of arithmetic in capacity planning.

**Little's Law:** for any stable system, the average number of items inside it equals the average arrival rate times the average time each item spends inside.

```
   L  =  λ  ×  W

   L = average concurrency  (items in the system at once)
   λ = arrival rate         (items entering per second)
   W = average time in system (seconds each item spends inside)
```

Why is it true? Imagine standing at the exit and counting. In steady state — nothing piling up, nothing draining — items leave at the same average rate λ they arrive. Each item that's currently *inside* arrived at some point in the last W seconds (that's the definition of W: how long it stays). So the number inside right now is "everything that arrived in the last W seconds," which is rate times window: λ × W. No assumptions about the distribution of arrivals, the service-time shape, the number of servers, or the queueing discipline. It holds for *any* stable system, which is what makes it so powerful — and so abusable if you forget "stable" means "not saturating."

Three ways you'll actually use it:

1. **Size a resource for a target throughput and latency.** You want to sustain λ = 400 req/s, and each request holds a DB connection for W = 60 ms (0.06 s) of its life. Then the average number of connections in use is L = 400 × 0.06 = 24. A pool of 24 keeps up *on average*; you'll size a bit above it for variance (we do this for real in §5). This is how you turn "how big should the pool be?" from a guess into a calculation.

2. **Back out a latency you can't measure directly.** You observe 50 requests concurrently in flight (L = 50) and an arrival rate of 200 req/s (λ = 200). Then W = L / λ = 0.25 s. If your dashboard claimed 80 ms, something is queueing that your timing missed — probably pool-wait.

3. **Sanity-check a capacity claim.** Someone says "this single box does 10,000 req/s at 5 ms latency." That implies L = 10,000 × 0.005 = 50 concurrent requests. Plausible on an event loop? Maybe. "100,000 req/s at 5 ms" implies 500 concurrent — now ask where 500 simultaneous in-flight requests are being serviced, because that's a lot of pool slots and sockets.

> 🔑 **The Little's Law invariant.** In any stable system, `L = λ × W`. You cannot sustain an arrival rate λ with a concurrency ceiling lower than λ × W without the queue growing without bound — and a queue growing without bound *is* the definition of an overloaded system. Every pool size, thread count, and concurrency limit in your stack is an L, and Little's Law tells you the smallest L that won't collapse. If your ceiling is below λ × W, no amount of faster code saves you; the requests pile up in front of the ceiling.

### Utilization drives latency off a cliff

Little's Law tells you the *average*. Queueing theory tells you the *shape*, and the shape is brutal near the top. Two bits of notation first, so the formula reads cleanly: **utilization ρ** is just how full the resource is — ρ = 0.8 means it's busy 80% of the time — and **∝ means "grows in proportion to."** For a wide class of systems, the average wait time scales roughly as:

```
   wait  ∝  1 / (1 − ρ)        where ρ = utilization (0 = idle, 1 = 100% busy)
```

As ρ creeps toward 1, the `1/(1−ρ)` term explodes. Plug in numbers and feel it. At ρ = 0.5 the factor is 2. At ρ = 0.8 it's 5. At ρ = 0.9 it's 10. At ρ = 0.95 it's 20. At ρ = 0.99 it's 100. Utilization climbed by a few percent near the top and wait time *multiplied*. This is the **knee**: somewhere around 70–80% utilization, the curve bends from gentle to vertical, and every additional bit of load buys a disproportionate amount of latency.

```
  latency │                                      ╱
          │                                   ╱
          │                              ╱   ← the cliff
          │                        ╱
          │              ___..--‾‾  ← the knee (~70–80%)
          │     __..--‾‾
          │_..-‾
          └────────────────────────────────────  utilization ρ →
          0%        50%      70%  80%  90%  100%
```

> 🔑 **The utilization invariant.** Plan to run shared resources *below the knee* — target ρ ≈ 70%, not 95% — because past the knee, latency stops being a function of your code and becomes a function of how close you are to 1. "We're only at 90% CPU, we have headroom" is exactly backwards: 90% is already deep into the cliff. The headroom *is* the performance. This is why a system at 35% CPU can still have a 5 s tail: some *other* resource (a pool, a lock, the event loop) is the one at 99%, and that's the one setting the latency.

### Percentiles, and why you can never average them

The mean is dominated by the tail under right-skew — one 5 s request drags the mean of a hundred 40 ms requests up to 90 ms, hiding both the typical case and the disaster. And a *bimodal* distribution — say, a 95% cache-hit at 5 ms and a 5% cache-miss at 500 ms — has a mean of about 30 ms, a latency *no single request ever experiences*. The mean describes a fictional request.

Percentiles describe real requests: p99 = 500 ms means "1% of requests took at least 500 ms," which is a fact about actual users. But percentiles come with a rule that trips up every dashboard built by someone who didn't read this chapter:

> 🔑 **Percentiles are neither additive nor averageable.** You cannot add the p99 of stage A to the p99 of stage B to get the p99 of A-then-B (the slow A's and slow B's rarely coincide on the same request). And you absolutely cannot *average* the p99 from host 1 with the p99 from host 2 to get a fleet p99 — that number is mathematically meaningless. The only correct way to aggregate is to merge the underlying *histograms* and compute the percentile from the combined distribution. If your monitoring averages per-host p99s, it is reporting a number that corresponds to nothing.

### Tail amplification — the fan-out math

Here is the law behind the opening regression, stated precisely. If a request makes N independent dependency calls and each is "slow" with probability p, then the probability the request hits *at least one* slow call is:

```
   P(request is slow)  =  1 − (1 − p)^N
```

Walk it: with p = 1% (each call is fast 99% of the time) and N = 1, the request is slow 1% of the time — fine. At N = 10, it's `1 − 0.99^10 ≈ 9.6%`. At N = 100, it's `1 − 0.99^100 ≈ 63%`. A per-call p99 of 1% became a *per-request* slow rate of 63% just by fanning out to a hundred dependencies. The endpoint inherits the *max* of its dependencies' latencies, and the max of many samples lives way out in the tail. This is *the* reason microservice fan-out and N+1 queries destroy p99 even when every individual call looks fast.

### Coordinated omission — the measurement trap

One invariant about *measuring*, because a wrong measurement is worse than none. Most naive load generators are *closed-loop*: a fixed number of virtual users, each of which sends a request, waits for the response, then sends the next. The trap: when the system stalls, the slow response *delays the next request from being sent*. The generator never issues the requests that would have measured the stall — the slowness coordinates with (and hides) its own victims. Your closed-loop test reports "p99 = 50 ms" and production reports 4 s for the identical system.

In plain terms: if your test tool waits for each response before firing the next — like `await`-ing every `fetch` in a serial loop before the next one goes out — then a slow response also pauses the clock on all the requests that *should have* piled up behind it. Those requests never get sent, so the test never sees them, and the tail it reports is a fiction. Real users don't wait politely: new requests keep arriving whether or not yours came back, and the backlog they form is exactly the pain you're trying to measure.

> 🔑 **The open-model invariant.** Measure with a *constant arrival rate* (open model): send requests on a schedule regardless of whether prior ones have returned, so a stall produces a *backlog* you can see, exactly as real traffic does. Tools that get this right (wrk2, k6's constant-arrival-rate executor, Vegeta) correct for coordinated omission; tools that don't will systematically under-report your tail by an order of magnitude.

> 📎 **Borrowed on credit: timeouts, retries, and circuit breakers.** This chapter leans on tight per-dependency timeouts, bounded retries, and breakers as *load-shaping* tools — and you'll see them used in §5 against an external eligibility partner — but the reliability *mechanics* (backoff math, breaker state machines, retry budgets, bulkheads as a fault-isolation pattern) belong to reliability engineering. We use them here as instruments; they get their full treatment in Chapter 33. When this chapter says "add a per-call timeout," know that *why and how* is a forward chapter, not hand-waving.

---

## 4. Under the hood: where the milliseconds actually go

Let's open the boxes. The point of this section is to make the abstract queue concrete in a Node/TS backend, so that when you read a flame graph or a histogram you know what you're looking at.

### The event loop is your first and sneakiest bottleneck

Node runs your JavaScript on a *single main thread*. Everything you've already met about non-blocking I/O and the event loop cashes out here as one performance rule: **any CPU-bound or synchronous work on the main thread blocks *every* in-flight request.** A synchronous `JSON.parse` of a 5 MB payload, a synchronous crypto call, a regular expression with catastrophic backtracking, a tight loop over a big array — while that runs, the event loop cannot service *anything else*. The symptom is diabolical: latency spikes appear *correlated across completely unrelated endpoints*, because they all share the one thread. A slow `/worklist` makes `/health` slow too.

The instrument for this is **event-loop delay**. When the loop is healthy, it ticks promptly; when something blocks it, the lag between scheduled and actual tick time spikes. Node exposes it directly:

```ts
import { monitorEventLoopDelay } from 'node:perf_hooks';

const h = monitorEventLoopDelay({ resolution: 20 }); // sample every 20ms
h.enable();

// Periodically read it. p99 here is your "is the loop blocked?" alarm.
setInterval(() => {
  const p99ms = h.percentile(99) / 1e6; // nanoseconds → ms
  if (p99ms > 50) console.warn(`event-loop p99 delay ${p99ms.toFixed(1)}ms — main thread is blocking`);
  h.reset();
}, 5000);
```

For the deeper view you reach for CPU profiles (`node --cpu-prof`, `node --prof`) and flame-graph tooling (clinic.js's `doctor`/`flame`/`bubbleprof`, or `0x`). A flame graph is read *top-down for width*: a frame's width is the share of CPU time spent there, so the **wide** frames are your candidates and the narrow ones are noise — no matter how ugly they look.

### Profiling methodology — the loop that doesn't lie

Tools are useless without a method. The method is the chapter's thesis made operational:

1. **Reproduce under representative load.** Not one request — a constant-arrival-rate load test (open model) at and past expected peak, with a realistic traffic *mix*, because the bug lives in the queue and the queue only forms under load.
2. **Capture three things at once:** a CPU profile (on-CPU time), event-loop delay (is the main thread blocked?), and per-downstream timings (DB, cache, other services). You need all three because they catch *different* bottlenecks.
3. **Read top-down for wide frames**, and *classify the wait*. The single most important distinction: **on-CPU time** (you're computing — fix with a faster algorithm, less work, a worker thread) versus **off-CPU time** (you're *waiting* on I/O, a lock, or a pool slot — fix with batching, pooling, or parallelism). They demand opposite fixes; confusing them is how you spend a day optimizing a function that was never on the CPU.
4. **Form ONE hypothesis, change ONE variable, re-measure the same workload.** One change per experiment, or you can't attribute the result. This is the scientific method with a flame graph.

### Where latency accrues in a single request

When you instrument a request end to end, the time splits across segments most people never separate:

```
  │TLS│DNS│connect│  pool-wait  │  DB exec  │ serialize │ GC │
  └───┴───┴───────┴─────────────┴───────────┴───────────┴────┘
                   ↑ usually the surprise        ↑ also a surprise
```

The reflex is to blame `DB exec` (the query). But the two segments that most often hide the tail are **pool-wait** (the request sat waiting to *acquire* a connection before the query even started — invisible in your SQL timing) and **serialization** (turning a 10,000-row result into JSON on the main thread, blocking the loop). Instrument each segment separately or you'll optimize the box that isn't the problem — exactly the failure the book warned about early on: measure where the time actually goes.

### The N+1 query problem — the owner chapter

This is the bug this book deferred here from the data and API chapters. The mechanism: you fetch a list of N things with one query, then — usually because an ORM lazily loads a relation per row — issue *one more query for each row's related data*. Pulsely's clinician worklist is the canonical victim: load 50 encounters (1 query), then for each encounter fetch its patient (50 queries) and its latest vital-sign reading (50 queries). One conceptual "load the worklist" became **1 + 2N = 101 round trips** to the database. Each round trip is cheap; a hundred of them, serialized, is the tail.

The insidious part is that it scales with *result-set size*, so it's fast in dev (you have 3 encounters) and catastrophic in prod (a busy provider's worklist has 50, a triage nurse's has 200). **Detection** is the senior skill:

- **Query-count instrumentation** — count queries per request and assert on it; a worklist should be O(1) queries, not O(N).
- **ORM query logging** — turn it on under load and watch the same `SELECT ... WHERE patient_id = $1` scroll past 50 times.
- **`pg_stat_statements`** — one statement with a `calls` count in the thousands relative to request volume is a smoking gun (PG specifics live in [Ch 19](../part-4-data-and-storage/ch19-postgresql-deep-dive.md)).
- **APM span counts** — 100 DB spans on one request trace.

The **fixes**, in rough order of preference:

```ts
// ❌ N+1: one query for encounters, then one per encounter for patient + latest vital.
const encounters = await db.query(
  `SELECT * FROM encounters ORDER BY updated_at DESC LIMIT 50`);
for (const e of encounters.rows) {
  e.patient = (await db.query(`SELECT * FROM patients     WHERE id = $1`, [e.patient_id])).rows[0];
  e.vital   = (await db.query(`SELECT * FROM observations WHERE id = $1`, [e.latest_observation_id])).rows[0];
} // → 1 + 2N round trips

// ✅ Fix A — batch the relations with = ANY(...): 1 + 2 queries, total, regardless of N.
const encounters = (await db.query(
  `SELECT * FROM encounters ORDER BY updated_at DESC LIMIT 50`)).rows;
const patientIds     = [...new Set(encounters.map(e => e.patient_id))];
const observationIds = [...new Set(encounters.map(e => e.latest_observation_id))];
const patients     = await db.query(`SELECT * FROM patients     WHERE id = ANY($1)`, [patientIds]);
const observations = await db.query(`SELECT * FROM observations WHERE id = ANY($1)`, [observationIds]);
// then stitch in memory by id.

// ✅ Fix B — a single hand-written join when you always want them together.
const worklist = await db.query(`
  SELECT e.*, pt.display_name AS patient_name, o.value AS latest_vital
  FROM encounters e
  JOIN patients     pt ON pt.id = e.patient_id
  JOIN observations o  ON o.id  = e.latest_observation_id
  ORDER BY e.updated_at DESC LIMIT 50`); // → 1 round trip
```

Fix A — collect the foreign keys, dedupe, fetch all related rows in one batched `WHERE id = ANY(...)`, stitch in memory — is the general shape, and it's exactly what a **DataLoader** automates: a per-request batching-and-dedup layer that collects the individual `.load(id)` calls within a tick and flushes them as one batched query. (The GraphQL-specific framing of N+1 and DataLoader stays in [Ch 12](../part-3-apis-as-contracts/ch12-beyond-rest-graphql-grpc-webhooks.md); the *general* problem and its non-GraphQL fixes are this chapter's.) When you always need the relations together and the join is cheap, Fix B (one query) wins. Denormalization is the heavyweight option for when even the join is too expensive.

### Connection-pool sizing — the general derivation

A connection pool is a fixed, shared set of reusable DB connections with a hard cap on how many can be checked out at once — picture a clinic waiting room with a fixed number of exam rooms and a scheduler letting the next patient in only when a room frees up (in CS terms, a *bounded semaphore* — a counter that caps concurrent access to a shared resource). When a request needs the DB it calls `acquire()`; if a connection is free it gets one instantly, and if not it *waits in line* until someone returns theirs. That waiting is the pool-wait segment — real user latency that *does not appear in any SQL timing*, because the query hasn't started yet.

Sizing is a Goldilocks problem with a sharp downside on both ends:

- **Too small** → requests queue on `acquire()`. Symptom: DB logs say every query is fast, DB CPU is low, but end-to-end latency is terrible and `acquire`-wait is high. The bottleneck is your own pool, not the database.
- **Too large** → you overwhelm the *database*. PostgreSQL uses a **process per connection** ([Ch 19](../part-4-data-and-storage/ch19-postgresql-deep-dive.md)), so each pool slot is an OS process with its own memory; 500 connections is 500 backends context-switching, contending on locks, and burning RAM. Past a point, *more* connections make the DB *slower under load*, which makes latency worse, not better.

The derivation comes straight from Little's Law plus the structure of the work. The number of connections concurrently in use is L = λ × W, where W is the fraction of a request's life spent holding a connection. A more operational heuristic that captures the same physics:

```
   pool_size  ≈  cores × (1 + wait_time / compute_time)
```

The intuition: a connection doing pure compute on the DB needs a core; a connection mostly *waiting* (on I/O within the query, on a lock) can be overlapped with others, so you want more of them than cores. A query that's 80% wait and 20% compute justifies a pool several times the core count; a pure-CPU workload wants a pool *near* the core count. The honest answer: compute a starting point from this, then **load-test to the knee** — raise the pool until p99 stops improving and the DB starts degrading, then back off. (The HikariCP world on the JVM uses the identical physics with different knobs; same law, different dial.)

```ts
import { Pool } from 'pg';

const pool = new Pool({
  max: 24,                       // sized from Little's Law (§5), not guessed
  idleTimeoutMillis: 30_000,     // reclaim idle sockets
  connectionTimeoutMillis: 2_000 // FAIL acquire() after 2s rather than hang forever
});
// connectionTimeoutMillis is load-shedding at the pool: better a fast 503 than an infinite queue.
```

> 🛑 **What we deliberately did *not* explain here.** The breaker/bulkhead *patterns* that isolate one exhausted pool from poisoning the whole service; the retry-budget and backoff arithmetic that keeps a stall from becoming a retry storm; the tracing system that attributes a request's latency across services span by span. We *use* all three in this chapter as instruments — a per-dependency timeout here, a histogram there — but their mechanics are reliability and observability concerns, built in Chapters 33 and 34. This chapter owns *finding and shaping* the latency; it borrows the machinery that *contains the faults* and *records the spans*.

### Batching, pipelining, concurrency limits, and shedding

**Batching & pipelining** collapse N round-trips into one. The whole reason it works: for small operations, the fixed per-call cost — a network round trip, TLS framing, query parse — *dominates* the actual work, so amortizing that fixed cost across many items is nearly free throughput. Multi-row `INSERT`, `WHERE id = ANY(...)`, Redis `MGET`/pipelining ([Ch 21](../part-4-data-and-storage/ch21-redis-beyond-caching.md)), HTTP/2 multiplexing ([Ch 6](../part-1-foundations/ch06-networking-ii-tls-http-proxies.md)) are all the same move. The cost is a latency-vs-batch-size tradeoff: *time-window* batching (wait up to 5 ms to fill a batch) adds that window to every request, which is wrong for a single latency-critical call.

**Concurrency limits & load shedding** put a *semaphore in front of the handler* so in-flight work can't exceed a chosen ceiling. Below the ceiling, requests run; above it, you either *queue* (bounded — never unbounded, or you've just moved the memory blowup) or *shed* (return 429/503 fast). A bounded concurrency limit is how a system *degrades gracefully* instead of falling over: past capacity it serves *some* requests well rather than *all* requests badly.

```ts
import pLimit from 'p-limit';
const worklistLimit = pLimit(40); // at most 40 concurrent worklist builds in flight

app.get('/worklist', async (req, res) => {
  if (worklistLimit.pendingCount > 200) {    // bounded queue: shed before piling up
    res.set('Retry-After', '1').status(503).end();
    return;
  }
  const items = await worklistLimit(() => worklistService.forProvider(req.user.id));
  res.json({ items });
});
```

Adaptive variants (AIMD, Netflix's `concurrency-limit`, TCP-Vegas-style) auto-tune the ceiling from observed latency instead of a hardcoded number — powerful, but harder to reason about and prone to oscillation, so start static and graduate.

> 🏭 The JVM contrast is instructive precisely because it's *different runtime, same queue*. A thread-per-request server (Tomcat) forms its queue at the **thread pool**: run out of threads and requests wait for one, exactly as Node requests wait for the event loop or a pool slot — the *location* of the queue moved, the queueing *shape* didn't. And the JVM adds a tail source Node mostly lacks: **stop-the-world GC pauses** (G1, ZGC) that freeze all threads for tens of milliseconds, a classic p999 spike. The transferable lesson: the queueing model in §2 is universal; only *where* the queue forms and *what* causes the pauses is runtime-specific.

---

## 5. In production: the Pulsely increment

Theory earns its keep when it fixes a real endpoint. We're going to take Pulsely's `/worklist` — the clinician's inbox of encounters to review and sign — from "green dashboard, angry users" to a known, measured p99, and in the process do every beat the chapter promised: profile under load, kill the N+1, size the pool, add a concurrency limit and shedder, and hunt down the fan-out regression.

### Step 0 — SLOs first, because "fast enough" needs a number

Before touching code, write the target down: **`/worklist` p99 ≤ 300 ms, p999 ≤ 800 ms, at 400 req/s sustained.** Without a number, you can't say "fast enough," you'll over-optimize the happy path forever, and you can't gate a regression in CI. Tie an error budget to it (e.g., 99% of requests under 300 ms over a rolling 28 days). The SLO is what tells you when to *stop*.

### Step 1 — profile under load, with an honest generator

Run k6 at a **constant arrival rate** (open model — no coordinated omission), at and past the 400 req/s target, with a realistic worklist-size mix:

```js
// k6: constant-arrival-rate, the model that doesn't hide the tail
export const options = {
  scenarios: { worklist: {
    executor: 'constant-arrival-rate',
    rate: 400, timeUnit: '1s', duration: '3m',
    preAllocatedVUs: 200, maxVUs: 1000,   // enough VUs that arrivals don't block on responses
  }},
  thresholds: { http_req_duration: ['p(99)<300', 'p(99.9)<800'] },
};
```

Capture the CPU profile, event-loop delay, and per-query timings together. The histogram comes back **p50 = 40 ms, p99 = 5.0 s, p999 = 8 s** — the right-skew from §1 made real. The per-query timing shows the DB is fast *per query*; the query *count* per request is ~101. There's the N+1.

### Step 2 — kill the N+1, and nail it dead in CI

Replace the per-encounter patient/vital lookups with the batched `ANY($1)` load (Fix A from §4), turning 1 + 2N into 1 + 2 queries. Re-run the identical load test: **p99 drops from 5.0 s to ~280 ms.** Then make sure it can never silently come back:

```ts
// CI regression test: the worklist must be O(1) queries, not O(N).
test('GET /worklist issues a bounded number of queries', async () => {
  const counter = installQueryCounter(db);      // wraps the driver, counts statements
  await request(app).get('/worklist').set('Authorization', token);
  expect(counter.count).toBeLessThanOrEqual(3); // 1 encounters + 2 batched relations
});
```

That assertion is the whole point of detection-as-prevention: a future deploy that reintroduces lazy loading fails the build, not production.

### Step 3 — size the pool with Little's Law, not a round number

Now that each request holds a DB connection for W ≈ 60 ms while building the worklist, and the target is λ = 400 req/s, Little's Law says average concurrent connections L = 400 × 0.06 = **24**. Size a bit above the average to absorb variance — call it **30** — then load-test to confirm the knee: raise it and watch p99; it stops improving past ~30 and the DB starts contending past ~60. Critically, **every app replica multiplies the pool**: 8 replicas × 30 = 240 connections hitting Postgres, which must stay well under `max_connections`. When the multiplication breaks the budget, you put **PgBouncer** in front so the database sees a small, multiplexed connection count regardless of replica count.

### Step 4 — concurrency limit + load shedder

Add the `p-limit` bulkhead from §4 in front of the worklist handler: cap in-flight worklist builds at 40 (a hair above the pool, so the pool is the binding resource), bound the queue at 200, and shed past that with a fast 503 + `Retry-After`. Now a traffic spike *degrades gracefully* — some clinicians get a fast retry signal instead of everyone getting a hung spinner. Shed *before* acquiring the expensive resource (the connection), and authenticate cheaply, so unauthenticated or over-quota traffic never spends a pool slot.

### Step 5 — the p99 regression: an unbounded external fan-out

A deploy lands. Throughput unchanged, mean 42 → 48 ms, and **p99 280 ms → 1.3 s.** This is the opening scenario, now diagnosable. The new code decorates each encounter with the patient's live coverage status by calling the **eligibility service** — an X12 270/271 check that goes out to an external clearinghouse — *once per encounter, serially*:

```ts
// ❌ the regression: N serial external calls, no per-call timeout, no deadline budget.
for (const enc of encounters) {
  enc.coverage = await eligibility.statusFor(enc.patient_id); // serial, unbounded, hits a clearinghouse
}
```

The tail-amplification math from §3 explains it exactly, and it's really *two separate effects*:

- **Effect 1 — latency adds up.** Fifty calls run one-after-another (serially) take the *sum* of all their times; run them in parallel (a `Promise.all`-style fan-out) and you only wait for the *slowest* one (the max).
- **Effect 2 — the odds of hitting a slow call.** That is set purely by *how many* calls you make, not by whether they run serial or parallel.

Parallelizing fixes Effect 1 but does *nothing* for Effect 2. With the eligibility clearinghouse at a 1% p99 and N ≈ 50, the probability a request hits at least one slow call is `1 − 0.99^50 ≈ 40%`, serial or parallel alike. So parallel fan-out fixes the latency *sum*, not the 40% — for that you need timeouts, caching, and hedging, below. The mean barely moved because the slow case is rare per call; the tail exploded because fan-out made it near-certain per request. The fix is parallel-with-a-deadline-budget, a per-call timeout *tighter than the parent's* (an `AbortController` deadline is the frontend analogue), and a cached fallback because eligibility for a patient rarely changes minute to minute:

```ts
// ✅ one batched 270, per-call timeout (50ms), overall deadline budget — degrade, don't hang.
const ids = [...new Set(encounters.map(e => e.patient_id))];
const coverage = await eligibility
  .statusForBatch(ids, { timeoutMs: 50 })         // one batched call, bounded by a deadline
  .catch(() => new Map());                         // on timeout: degrade to "coverage unknown", don't fail the worklist
for (const enc of encounters) enc.coverage = coverage.get(enc.patient_id) ?? 'unknown';
```

Batch the call (one round trip, not N), bound it with a timeout shorter than the worklist's budget, and *fall back* to a degraded-but-fast response when the partner is slow — the worklist renders with a neutral "coverage unknown" pill rather than not at all, and the clinician can still open the chart. Re-run the load test: **p99 back to ~290 ms.** Add a per-dependency latency span and a p99 alert so the *next* such regression pages you before users do. (A circuit breaker in front of the clearinghouse, so a partner outage stops hammering a dead endpoint, is the Chapter 33 machinery this leans on.)

> 🏭 **Two production habits to carry forward.** First, **caching is a performance move, and your real p99 is the *miss* path.** A 95% eligibility-cache hit ratio sounds great until you remember the SLO breach lives in the 5% miss that goes to the clearinghouse — so measure *miss* latency, not just hit ratio, and defend the miss path against a **thundering herd** when a hot key expires (request coalescing / single-flight so one miss recomputes while the rest wait, plus jittered TTLs so keys don't expire in lockstep, plus stale-while-revalidate). The price of caching is invalidation correctness; choose TTL vs write-through vs event-driven by your staleness tolerance — earlier you saw the *what* of caching; this is the *performance* lens. Second, **change discipline:** one optimization per deploy, before/after latency *histograms* attached to the PR, and a perf regression test (query-count + p99 budget) in CI so the N+1 and the fan-out stay dead.

### ADR: Pool sizing & concurrency limits

> **ADR-030 — Worklist-path pool sizing, concurrency limit, and load-shedding policy**
>
> **Status:** Accepted.
> **Context:** `/worklist` carries an SLO of p99 ≤ 300 ms at 400 req/s. Under load it exhibited a 5 s p99 from an N+1 (since fixed) and is sensitive to pool-wait and downstream fan-out to the external eligibility clearinghouse.
> **Decision:**
> 1. **DB pool = 30 per replica.** Derived from Little's Law: L = λ × W = 400 × 0.06 s = 24, plus headroom for variance, confirmed at the knee by load test. Across 8 replicas = 240 connections; **PgBouncer** fronts Postgres so the DB sees a multiplexed count well under `max_connections`.
> 2. **Per-endpoint concurrency limit = 40 in-flight worklist builds**, bounded queue = 200, then shed with `503 + Retry-After: 1`. Limit sits just above the pool so the pool is the binding resource; shed decision happens *before* acquiring a connection.
> 3. **Per-downstream timeout = 50 ms** on the eligibility call, tighter than the 300 ms parent budget; failure degrades to "coverage unknown", never fails the worklist. Eligibility results are cached with a jittered TTL to keep the clearinghouse off the hot path.
> **Rejected alternatives:** *Pool = 100* (overwhelms Postgres's process-per-connection model; DB-side contention made latency worse under load). *No concurrency limit* (a spike caused unbounded queue growth and a memory/cascade failure rather than graceful shedding). *Serial per-encounter eligibility fan-out* (tail amplification: `1 − (1 − p)^N` pushed p99 to 1.3 s). *More app servers* (doesn't move a p99 set by per-replica pool/fan-out limits).
> **Consequences:** p99 held at ~290 ms in load test; past capacity the system sheds cheap traffic fast instead of hanging; CI gates query-count and p99 so regressions can't ship silently.

---

## 6. Common pitfalls

Each is **signature → fix** — the symptom you'll observe, then the principle that resolves it.

**Optimizing on the mean.**
*Signature:* you shave the average from 90 ms to 70 ms, ship it, and the support tickets keep coming because p99 never moved — the rare slow request is still rare and still slow.
*Fix:* always optimize and gate against a *percentile tied to an SLO*, never the mean. The mean is insensitive to exactly the rare events users complain about.

**Coordinated-omission load test.**
*Signature:* staging reports "p99 = 50 ms," production is 4 s for the identical build; your closed-loop generator never sent the requests that would have measured the stall.
*Fix:* use a constant-arrival-rate (open-model) generator — wrk2, k6's constant-arrival-rate executor, Vegeta — so a stall becomes a visible backlog instead of a hidden gap.

**Pool too small.**
*Signature:* every query is fast in the DB logs, DB CPU is low, yet end-to-end latency is bad under load; `acquire`/checkout wait is high.
*Fix:* raise the pool to the knee, and *instrument pool-wait separately from query time* so this segment stops being invisible.

**Pool too large.**
*Signature:* DB CPU saturated, lock waits climbing, Postgres memory ballooning, latency *worse* under load than with a smaller pool.
*Fix:* shrink the pool, respect `max_connections`, and put PgBouncer between many app instances and the database.

**Silent N+1.**
*Signature:* the endpoint's latency scales linearly with result-set size; query count grows with rows; fine in dev, brutal in prod.
*Fix:* batch (`IN`/`ANY`) or join, then add a *query-count assertion* in tests so it can't crawl back in.

**Unbounded or serial fan-out.**
*Signature:* p99 equals the sum (serial) or max (parallel) of many dependents; one slow dependency — an external clearinghouse, a lab interface — tanks the whole endpoint.
*Fix:* parallelize within a *deadline budget* divided across hops, give each call a timeout tighter than the parent, degrade gracefully on timeout, and consider hedging when spare capacity exists.

**No concurrency limit.**
*Signature:* a traffic spike turns into a memory/queue blowup and a cascading failure instead of graceful degradation.
*Fix:* a bulkhead (bounded semaphore) + bounded queue + load shedding — serve some requests well rather than all requests badly.

**Premature optimization.**
*Signature:* a day spent shaving a function that's 0.3% of the flame graph while the real cost is pool-wait nobody measured.
*Fix:* profile first; only touch frames that are *wide*. Effort on a narrow frame is effort wasted.

**Caching the wrong thing.**
*Signature:* a 95% hit ratio on the dashboard and a p99 that still breaches SLO — because the 5% miss is your tail, and a thundering herd on expiry makes it worse.
*Fix:* measure *miss* latency, single-flight the recompute, jitter the TTL, and serve stale-while-revalidate.

**Averaging percentiles.**
*Signature:* a fleet "p99" computed by averaging per-host p99s — a number corresponding to no real request.
*Fix:* aggregate the *histograms*, then compute the percentile from the combined distribution.

---

## 7. Tradeoffs

Senior performance work is naming the spectrum and saying *why* you stand where you stand.

**Latency vs throughput.** Running near 100% utilization maximizes requests/second but drives the tail off the cliff (the `1/(1−ρ)` curve). You *deliberately leave headroom* — target ρ ≈ 70% — buying a tame tail with idle capacity. Reverse only for batch/offline systems where per-item latency genuinely doesn't matter and throughput is the only goal (an overnight claims-batch job, say).

**Pool size.** Bigger means more parallelism *until* DB contention flips the sign and bigger makes it slower. The optimum is a *knee found empirically*, and it *moves* with query mix and replica count — so a number that was right last quarter can be wrong after a schema change. Treat it as a tuned parameter with a load test behind it, not a constant.

**Batch window.** Bigger batches mean higher throughput and lower per-op cost, but a time-window batch adds its window to *every* request's latency — wrong for a single latency-critical call, right for a high-volume background flush (a queue of inbound HL7 lab results, for instance). Choose per workload.

**Queue vs shed.** A bounded queue absorbs bursts but adds latency and risks serving *stale* work; shedding keeps latency tight but drops requests on the floor. Choose by whether the work is *still valuable after a delay* — queue a job that's fine to run in 2 s, shed a worklist render that's worthless once the clinician gave up and walked to the next room.

**Cache freshness vs speed.** Longer TTL means a better hit ratio and a lower tail but more staleness; event-driven invalidation is fresh but complex and failure-prone (a missed invalidation is a correctness bug, and a security bug if the key crosses patients or tenants). Pick by staleness tolerance, and never optimize the tail into a stale-data incident — a stale coverage status is annoying; a stale allergy list is dangerous, so not everything gets the same TTL.

**Hedging cost.** Sending a backup request after p95 cuts the tail by racing the slow one — but it adds load, and against a *struggling* dependency it can amplify the very overload it's reacting to. Only worth it when spare capacity exists and the dependency is idempotent ([Ch 25](ch25-idempotency-and-delivery-semantics.md)) — you never hedge a claim submission.

**Adaptive vs static concurrency limits.** Adaptive self-tunes to traffic but is harder to reason about and can oscillate; static is predictable but goes stale as traffic shifts. Start static (you can reason about it and write the ADR), graduate to adaptive when traffic is variable enough that a fixed number is always wrong.

> 🚫 **A framing this book rejects.** "Don't prematurely optimize" is true *as a default* and false *as a dogma*. The maxim warns against shaving narrow frames before you've profiled — good advice. It does *not* mean "never think about performance until it hurts." When you have a known hot inner loop, a fixed hardware budget, or a latency SLO you already know the naive design can't meet, designing for performance *up front* is not premature — it's correct. The skill is distinguishing speculative micro-optimization (avoid) from architectural latency budgeting (do early). Treating the maxim as a license to ignore performance until the pager goes off is how you inherit a system whose tail can't be fixed without a rewrite.

---

## 8. Security & scale notes

Performance and security meet in one uncomfortable place: *the expensive path is an attack surface.*

**Tail latency is a DoS surface.** An attacker who finds your expensive path — an uncached patient search, an N+1, a regex with catastrophic backtracking, a huge-payload parse that pins the event loop — can take you down with *cheap* requests. They don't need a botnet; they need to find the one input that costs you 5 s of main-thread time and send it repeatedly. These are **algorithmic-complexity attacks**, and the defenses are performance controls: input size bounds, timeouts on every expensive operation, and per-tenant rate and concurrency limits so one clinic can't monopolize the queue for all the others.

**Load shedding is a security control.** Admission control plus bounded queues prevent resource exhaustion from cascading. Shed *before* doing expensive work, and authenticate *cheaply* — never spend a pool slot or a worklist-build slot on a request you're about to reject as unauthenticated. A shedder that runs after the expensive work is theater.

**Pool exhaustion is a blast radius.** One slow dependency or a single leaked connection can starve the *entire* service — and in a multi-tenant platform, one busy clinic can exhaust the shared pool and degrade every other practice on the box. **Bulkhead per dependency and per tenant** so a stall in one place is contained instead of contagious. (The bulkhead *pattern* as fault isolation is Chapter 33; here it's a latency-containment tool.)

**Caching introduces a correctness-and-security risk — and in healthcare it's a reportable breach.** The cache key *must* include the authorization scope. Cache a worklist or a chart under a key that omits the clinician, patient, or tenant and you'll serve **one patient's chart to the wrong clinician** — a PHI disclosure, not a cosmetic bug. Invalidation bugs become *data-exposure* bugs, and under HIPAA a cross-patient leak is an incident you have to report. Never cache PHI across tenants without scoping the key, treat the cache key's completeness as a security-review item, and remember minimum-necessary access still applies to whatever the cache returns.

> 🔑 **Behavior at the knee is a design decision, not an accident.** Document and *implement* what your system does past capacity. The good behavior is graceful shedding — fast `429`/`503` with `Retry-After` — not a silent storm of timeouts. And mind the feedback loop: a transient overload plus naive client retries can lock a system into a **metastable failure** — it stays overloaded even *after* the original load drops, because the retries it generated under stress now *are* the load. The retry storm is self-sustaining, and a monitoring device or mobile client that re-POSTs on every failure is a classic trigger. Breaking it requires bounded, *jittered* retries (so clients don't synchronize), retry budgets, load shedding, and circuit breaking (Chapter 33). A system that can't shed can't recover; it can only be restarted.

One last scaling note: adding replicas scales *throughput*, but it does nothing for a tail caused by a per-request fan-out or a per-replica pool cap — and it can *worsen* the tail by multiplying connections into a database that's already the bottleneck. The tail is fixed by *removing work, bounding fan-out, and right-sizing queues*, not by adding boxes. Horizontal scale and tail latency are different problems with different fixes; conflating them is how teams spend a quarter and a fortune moving p99 by nothing.

---

## 9. Interview lens & exercises

### Interview questions

Performance questions separate engineers who *reason about queues* from those who *recite optimizations*.

**"Your p50 is 30 ms but p99 is 2 s — how do you investigate?"**
- *Junior answer:* "add an index" or "add more servers" — a fix with no diagnosis.
- *Senior answer:* separates wait time from service time, suspects fan-out, pool-wait, or a GC/event-loop pause, asks for the *histogram and per-dependency spans* rather than a single number, and names coordinated omission as a reason the staging measurement might be lying. The fix comes *after* locating the time, not before.

**"How many DB connections should this service use?"**
- *Junior:* picks a round number — 100, because it sounds like enough.
- *Senior:* derives it from Little's Law (L = λ × W) plus the cores × (1 + wait/compute) heuristic, ties the total to `max_connections × replicas`, mentions PgBouncer for fan-in, and says the real number comes from load-testing to the knee. The arithmetic *is* the answer.

**"Why does adding one downstream call double your p99 but not your mean?"**
- *Junior:* "the call is slow."
- *Senior:* tail amplification — `1 − (1 − p)^N`. A fan-out inherits the *max* of its dependencies, the mean is insensitive to rare events, so a rare per-call slowness becomes a frequent per-request slowness without moving the average at all.

**"When would you shed load versus queue it?"**
- *Junior:* "just retry."
- *Senior:* reasons about the *value of stale work* — queue work that's still useful after a delay, shed work that's worthless once the user gives up — picks bounded queue vs fast-fail, prioritizes critical and authenticated traffic, and invokes preventing metastable failure as the reason shedding beats unbounded queueing.

**"How do you detect and fix an N+1 without an ORM telling you?"**
- *Junior:* "use eager loading" — a fix with no detection story.
- *Senior:* query-count instrumentation, `pg_stat_statements` showing one statement called thousands of times, APM span counts; then batch/`ANY`/join or a DataLoader; then a *CI query-count assertion* so it stays fixed. Detection and a regression gate, not just a fix.

### Exercises & the Pulsely increment

Do these with a load generator and a histogram, not by reading.

1. **Profile Pulsely under honest load.** Run k6 at a *constant arrival rate* against `/worklist` at and past 400 req/s, capturing a CPU profile, event-loop delay, and per-query timings together. Produce a p50/p99/p999 histogram and name the single dominant cost. If your tool waits for each response before sending the next, you measured the wrong thing — switch to an open model and watch the tail change.

2. **Kill the N+1.** Prove the worklist issues 1 + 2N queries via query-count logging. Replace it with a batched `ANY(...)` load (or a DataLoader, or a single join), and add a CI assertion that the worklist issues ≤ 3 queries. Attach before/after p99 histograms to the PR.

3. **Size the pool and add limits, then write the ADR.** Compute a target pool size from Little's Law for your measured W and target λ. Load-test to find the knee and confirm the number. Add a per-endpoint concurrency limit and a 429/503 load shedder. Write the "Pool sizing & concurrency limits" ADR (template in §5), including the rejected alternatives and the arithmetic that justifies each number.

4. **Fix a p99 regression you introduce on purpose.** Add an *unbounded serial* fan-out from `/worklist` to the external eligibility service. Observe p99 blow up while the mean barely moves, and explain it with `1 − (1 − p)^N`. Then fix it — batch the 270, parallelize within a deadline budget, add a per-call timeout, cache the result, degrade gracefully on timeout — and confirm p99 recovers. Add a per-dependency span and a p99 alert so the next such regression pages you, not your users.

---

## Key takeaways

- **Every endpoint is a queue:** latency = wait + service, and most "slow" is *wait*. You can't fix what you haven't split into those two parts.
- **Latency is a distribution.** The mean lies under right-skew and is meaningless for bimodal (hit/miss) workloads. Optimize and gate against a *percentile tied to an SLO*; never average percentiles across hosts — merge histograms.
- **Little's Law `L = λ × W`** sizes every pool, thread count, and concurrency limit. A ceiling below λ × W cannot sustain the load — the queue grows without bound, and faster code won't save it.
- **Utilization drives latency off a cliff** (`1/(1−ρ)`); plan to run below the ~70–80% knee. The headroom *is* the performance.
- **Fan-out amplifies the tail:** `1 − (1 − p)^N`. A rare per-call slowness becomes a near-certain per-request slowness — the reason N+1 and external-partner fan-out (eligibility, labs, e-Rx) destroy p99 while leaving the mean untouched.
- **The N+1** is 1 + 2N round trips hiding in lazy loads; detect it with query counts and `pg_stat_statements`, fix it with batch/join/DataLoader, and *gate it in CI*.
- **Measure with an open model** (constant arrival rate) or coordinated omission will under-report your tail by an order of magnitude.
- **Measure, don't guess.** Profile for *wide* frames, classify on-CPU vs off-CPU, change one variable, re-measure. Caching, batching, pooling, and shedding are four ways to relieve the one queue you actually measured.

---

← Previous: [Ch 29 — Scalability Building Blocks](ch29-scalability-building-blocks.md) · Up: [Part V overview](README.md) · [Master TOC](../intro.md) · Next: [Ch 31 — Security & Cryptography Engineering](../part-6-security-reliability-observability/ch31-security-and-cryptography.md) →
