# Chapter 4: I/O & Concurrency Models: Blocking, Non-Blocking & the Event-Loop Idea

> **Book source:** `references/handbook/docs/part-1-foundations/ch04-io-and-concurrency-models.md` · **Tag:** `chapter-04`
> **Pulsely stage:** v0 (unchanged). This chapter *observes and explains* v0's concurrency model against the classic blocking one. The book says: **"No fix."**

## 1. Learning objectives

- Restate the server problem as **"how do I wait on 10,000 things without
  dedicating an executor to each wait?"**
- Separate the two independent axes: **blocking/non-blocking** (a property of
  the call) and **sync/async** (how you learn the result), and place real
  syscalls in each quadrant.
- **Concurrency ≠ parallelism.** The event loop gives massive concurrency and
  zero parallelism.
- Derive C10k from **thread-per-connection** (the original sin), and its
  resolution from **non-blocking sockets plus O(n) → O(ready) readiness**
  (`select`/`poll` → `epoll`/`kqueue`).
- Know **readiness vs completion** (`epoll` vs `io_uring`/IOCP), the
  edge-triggered drain-to-`EAGAIN` trap, and libuv's **4-thread pool that fakes
  async** for fs/DNS/crypto.

## 2. Core concepts (in my own words)

- **Backends are I/O-waiting engines that occasionally compute.** The scarce
  resource in a stall is *executors free to do work*: attention, not CPU or RAM.
- **Cheap connections, expensive executors.** A connection is an fd plus
  buffers (~10 KB measured in Ch 3). A platform thread is a stack, a slot in
  the run queue, and a share of the scheduler's attention, paid in context
  switches.
- **The inversion.** Instead of an executor that sleeps on one wait, use one
  that only touches what is ready *now*. That is the event loop: one tireless
  worker, a ready-list, and an ironclad rule that nobody blocks.
- **The invariant:** *no handler may park the single executor.* The property
  that lets one thread serve 10,000 clients lets one careless line freeze all
  10,000.
- **Two routes up one mountain:** change the API to non-blocking (Node), or
  make the thread cheap (Loom virtual threads, borrowed on credit until Ch 9).
- **Little's Law** (preview, owned by Ch 30): L = λ × W. Threads needed ≈
  throughput × latency, so doubling latency doubles the pool you need.
- **Degradation shapes:** thread-per-connection thrashes (a cliff; alarm on
  threads and context switches). An event loop queues (a slope; alarm on
  event-loop lag).

## 3. What exists / what changes / what stays deferred

- **Exists:** Pulsely v0 (non-blocking `node:net`, hand-written framer,
  timeouts and limits from Ch 2–3), the load generator, the Linux lab approach.
- **This chapter adds (labs only; Pulsely code unchanged):**
  - `labs/ch04/BlockingHttpServer.java`: the classic **blocking,
    thread-per-connection** server (`pool N` or `unbounded`). This is the
    book's enterprise lens, and the contrast every exercise needs.
  - `labs/ch04/loop-server.ts`: v0's *own* server core with a CPU route,
    `labs/ch04/loop-cluster.ts` (one event-loop process per core), and
    `labs/ch04/cpu-work.ts`. The CPU workload is identical in both languages
    (matching checksum `2530524660`, ~30 ms each).
  - `labs/ch04/slow-device.ts` (a dribbling RPM cuff), the `ex2-*` echo server
    and probes, `ex4-libuv-pool.ts`, the `ex*.sh` scripts, and a JDK 25 + Node 26
    lab image.
  - `loadgen load`: `--close 1` (one connection per request) and `--timeout MS`
    (a client deadline).
- **Deferred, as the book insists:** the *fixes* for the stall (app timeouts
  exist since Ch 2 but are switched off here; the buffering proxy is Ch 6),
  event-loop internals and `/metrics` with loop lag (Ch 7), worker threads
  (Ch 8), virtual threads (Ch 9), pool sizing (Ch 30).

## 4. Implementation details

### Files created

| File | Purpose |
|------|---------|
| `labs/ch04/Dockerfile` | Lab image: Temurin JDK 25 + Node 26 binary + procps/strace/iproute2 |
| `labs/ch04/BlockingHttpServer.java` | Blocking thread-per-connection HTTP/1.1 server (single-file `java` launch) |
| `labs/ch04/loop-server.ts`, `loop-cluster.ts`, `cpu-work.ts` | Event-loop side (v0's server) and its multi-process variant |
| `labs/ch04/slow-device.ts` | K devices dribbling a vitals body at 1 byte / N ms |
| `labs/ch04/ex2-echo-loop.ts`, `ex2-probe.ts` | One-blocker experiment (server and probes run in **separate processes**) |
| `labs/ch04/ex4-libuv-pool.ts` | Pool saturation, network contrast, fs-behind-crypto |
| `labs/ch04/ex1-stall.sh`, `ex3-head-to-head.sh`, `ex3b-active.sh` | Orchestration scripts |
| `labs/tools/loadgen.ts` | `+ --close`, `+ --timeout` |

### Design choices

- **Same HTTP, same work, different concurrency model.** Both servers speak
  minimal HTTP/1.1 with keep-alive and run byte-for-byte identical CPU work.
  Their single-request service times are **30.0 ms (Java) vs 29.8 ms (Node)**,
  so every difference below comes from the concurrency model, not from JIT
  quality.
- **Healthy clients use one connection per request** (`--close 1`) in Ex 1. A
  keep-alive client would pin a blocking server's thread for the connection's
  whole life, which is a different (also real) effect. The stall is shown
  through threads parked on *slow devices*.

## 5. How to reproduce

```bash
npm run build
docker build -t pulsely-lab-ch04 labs/ch04
docker run -d --name pulsely-ch04 --cap-add SYS_PTRACE -v "$PWD":/pulsely:ro pulsely-lab-ch04 sleep infinity
docker exec pulsely-ch04 sh /pulsely/labs/ch04/ex1-stall.sh
docker exec pulsely-ch04 sh -c 'cd /pulsely; PORT=4100 node dist/labs/ch04/ex2-echo-loop.js & sleep 0.5; node dist/labs/ch04/ex2-probe.js --port 4100'
docker exec pulsely-ch04 sh /pulsely/labs/ch04/ex3-head-to-head.sh
docker exec pulsely-ch04 sh /pulsely/labs/ch04/ex3b-active.sh
docker exec pulsely-ch04 sh -c 'cd /pulsely; for p in 4 8 16; do UV_THREADPOOL_SIZE=$p node dist/labs/ch04/ex4-libuv-pool.js; done'
docker rm -f pulsely-ch04
```

## 6. Verification & results (raw output in `evidence/chapter-04/`)

Environment: Docker Desktop Linux VM, 8 cores, client and servers in one container.

### Ex 1: the Pulsely stall (`ex1-stall.txt`)

16 healthy clients (one connection per request, 2 s deadline, 8 s), with 0, 1,
32, and 100 RPM devices dribbling 1 byte per 3 s:

| Slow devices | **v0 (event loop)** rps · p99 | **Blocking, pool 32** rps · p99 |
|---|---|---|
| 0 | 50,615 · 0.74 ms | 37,258 · 0.45 ms |
| 1 | 46,982 · 0.89 ms | 38,288 · 0.38 ms |
| **32** | **47,802 · 0.60 ms** | **0 · all 64 requests timed out** |
| 100 | 51,014 · 0.42 ms | **0 · all timed out** |

**Where each server is stuck** (sampled at 32 devices under load):
- **Blocking server:** `jstack` shows **32/32 pool threads inside
  `NioSocketImpl.read` → `SocketDispatcher.read0`**. Java labels them
  `RUNNABLE`, but the kernel's `/proc/<pid>/task/*/wchan` says **`wait_woken`
  (asleep) for all 32**. Meanwhile **16 accepted healthy connections have
  `Recv-Q > 0`**: their request bytes have arrived and sit unread in the kernel,
  because no thread is free to `read()` them.
- **v0:** 7 threads, main thread **`R`** (running, serving the healthy load),
  67 open fds (each device holds one fd and nothing else). Only 1 connection
  had transiently unread bytes.

### Ex 2: one blocker poisons the loop (`ex2-one-blocker.jsonl`, 3 runs)

20 probe connections ping every 50 ms. At t = 2 s a 21st connection sends
`BLOCK 2000`.

| Phase | p50 RTT | p99 RTT | max |
|---|---|---|---|
| before (0–2 s) | 1.07–1.18 ms | 1.8–3.6 ms | ≤ 3.7 ms |
| **during the block** (2–4 s) | **950–1,025 ms** | **1,952–2,001 ms** | **~2,000 ms** |
| after (4.5–6 s) | 0.82–0.95 ms | 1.1–7.0 ms | ≤ 7.9 ms |

**20/20** probe connections were frozen in every run, and they never sent a
`BLOCK` themselves. (p50 ≈ 1 s because pings sent mid-block wait for the
*remainder* of it.)

### Ex 3: head to head (`ex3-head-to-head.txt`, `ex3b-active.txt`)

**(a) 5,000 mostly-idle keep-alive connections** (+ a 16-client active probe):

| | threads | RSS | active probe rps · p99 |
|---|---|---|---|
| event loop, baseline | 7 | 51 MB | 141,885 · 0.24 ms |
| event loop **+5,000 idle** | **7** | **125 MB** | 143,448 · 0.24 ms |
| thread-per-conn, baseline | 18 | 126 MB | 158,479 · 0.20 ms |
| thread-per-conn **+5,000 idle** | **5,026** | **661 MB** | 159,426 · 0.20 ms |

The loop wins decisively on the resource that defines C10k: **~15 KB vs ~107 KB
per connection, 7 vs 5,026 threads**. Throughput didn't move *for either*,
because **idle threads are asleep**: off the run queue, ignored by the
scheduler. Their cost is memory, until they become runnable:

**(a′) 1,000 *active* keep-alive connections** (two runs):

| | live threads | rps | p99 | **context switches/s** | server CPU |
|---|---|---|---|---|---|
| event loop | 7 | 132,048–136,530 | 8.8–11.2 ms | **324–340** | 101% |
| thread-per-connection | 1,027 | 116,365–123,238 | 11.3–13.6 ms | **~123,400** | 130–133% |

Once threads are runnable and outnumber the cores 128:1, the scheduler
switches **~370× more often**, and the server does ~10% less work while burning
~30% more CPU. That is the thrash the book describes. (The single-process load
generator caps both near 135k req/s, so the absolute gap is a lower bound.
The loop also showed one ~2.7 s max-latency outlier in both runs with p99
unaffected. It was not investigated further.)

**(b) CPU-bound handler** (`/cpu`, ~30 ms per request):

| concurrency | event loop (1 process) rps · p99 | thread pool (32) rps · p99 | event loop × 8 processes rps · p99 |
|---|---|---|---|
| 1 | 33.4 · 34 ms | 33.5 · 31 ms | 33.5 · 31 ms |
| 8 | **33.6** · 418 ms | **202.8** · 50 ms | 201.7 · 48 ms |
| 32 | **33.5** · 1,847 ms | **200.8** · 235 ms | 204.6 · 279 ms |
| CPU used | **100% of one core** | **799%** | n/a |

### Ex 4: libuv pool (`ex4-libuv-pool.jsonl`)

pbkdf2 calibrated to ~100 ms per call; times when the *last* call completes:

| concurrent pbkdf2 | pool 4 | pool 8 | pool 16 (8 cores) |
|---|---|---|---|
| 4 | 107 ms | 104 | 105 |
| **5** | **207 ms** ← step | 121 | 119 |
| 8 | 213 | 143 | 142 |
| **9** | **314 ms** ← step | **232 ms** ← step | 180 |
| 16 | **425 ms** (4 waves) | 286 (2 waves) | 298 (smeared) |
| network: 16 × 300 ms waits | **311 ms** | 308–309 | 311–312 |
| 1 KB `fs.readFile` behind 8 pbkdf2 | **227 ms** (alone 1.5 ms) | 143 ms | 10 ms |

Completions arrive in **waves of exactly P** (pool 4: 106 ms ×4, 212 ms ×4,
317 ms ×4, 423 ms ×4). Network I/O shows no steps at any pool size.

## 7. Exercise solutions

### Ex 1: the one-page explanation (no fix)

> **The Pulsely stall, explained with only this chapter's I/O model.**
>
> A dribbling RPM device is a *wait*, not *work*. It costs the CPU nothing. The
> question is whether the server spends an **executor** on that wait.
>
> **Blocking thread-per-connection** spends one. When a pool thread calls
> `read()` on the device's socket and the receive buffer is empty, the kernel
> takes that thread **off the run queue** (`wait_woken`). It holds no CPU and
> has nothing to do, yet it is unavailable to anyone else for the ~2.5 minutes
> the 48-byte body takes to dribble in. Each device captures one thread. The
> pool has 32. At 1 device the server has 31 executors left and nobody notices.
> At **32 devices every executor is parked in `read()`**. New healthy requests
> are still accepted (the acceptor thread is free, and the kernel completes their
> handshakes), and their bytes arrive into kernel receive buffers (`Recv-Q > 0`),
> but **no thread is free to read them**. They wait in the executor's queue
> until the client's 2 s deadline expires: **0 req/s, 100% timeouts, CPU idle,
> no error logged.** The stall is *not* the accept queue (accepting continued),
> and it is *not* CPU. It is **workers blocked in `read`**, with the cliff exactly
> at *devices = pool size*.
>
> **Pulsely v0 (event loop)** spends none. Its sockets are `O_NONBLOCK`. A read
> on an empty socket returns `EAGAIN` immediately, and the single thread goes
> back to `epoll_wait`, which hands it only sockets that are *ready*. A device's
> socket becomes ready once every 3 s with one byte. The loop appends that byte
> to the connection's buffer in microseconds and moves on. So 100 devices cost
> v0 **100 fds plus a few KB each**, and **zero executor time between bytes**.
> Healthy throughput and p99 were unchanged at 0, 1, 32, and 100 devices, and
> the main thread was observed *running*, not parked.
>
> **So v0 does not stall from slow clients. It stalls from what *would* park its
> one executor** (Ex 2: a CPU-bound or synchronous handler), **or from running
> out of the cheap thing it hands each wait: fds** (Ch 3: EMFILE at the
> ulimit). An attacker who can't park v0's thread will try to exhaust its fds
> instead. That makes the defenses obvious: hang up on clients that are too slow
> (header/request deadlines, minimum data rate) so each one releases its fd and
> slot, and let a **buffering proxy** absorb the dribble so the app only ever
> sees complete requests.

### Ex 2

Done above: 20/20 independent connections frozen for the full 2 s, because the
loop's one executor was busy spinning. On a thread-per-request server the
blast radius would have been one thread.

### Ex 3: one sentence each

- **(a) The loop wins** because waiting needs *concurrency*, and the loop
  provides it for the price of an fd per connection (7 threads, ~15 KB/conn),
  while thread-per-connection buys the same concurrency with a whole OS thread
  per connection (~107 KB/conn, and ~370× the context switches once they are
  runnable).
- **(b) The loop loses** because CPU work needs *parallelism*, and one loop
  has exactly one unit of it (100% of one core, 33 req/s no matter the
  concurrency), while a thread pool spreads the work over all 8 cores (799%,
  ~200 req/s). The fix inside the event-loop world is *more processes*
  (8× `node:cluster` reached 205 req/s), not a bigger loop.

### Ex 4

Proven: pbkdf2 completions arrive in **waves of P**, so latency steps exactly
when concurrency crosses a multiple of the pool size. Raising the pool moves
the step. Network I/O at the same concurrency has no steps (311 ms for 16 ×
300 ms), so **network async is real while crypto/fs async is a thread pool in
disguise**. A 1 KB file read that should take 1.5 ms took **227 ms** behind 8
hashes. On a dashboard that looks exactly like "the storage/DB got slow".
**Nuance the numbers add:** a pool bigger than the core count (16 on 8 cores)
removes the step but not the cost. CPU-bound pool work is still capped by
cores, so 16 hashes took 298 ms, not 100.

## 8. Common pitfalls (observed)

- **"Health looks fine, nobody is served."** Blocking server at 32 devices: CPU
  idle, no errors, 0 req/s.
- **Trusting the JVM's thread state.** `RUNNABLE` threads were asleep in the
  kernel (`wait_woken`). Check `wchan`/kernel state for the truth.
- **One endpoint slows every endpoint.** Ex 2's signature: everyone's RTT ≈ the
  blocker's duration.
- **Steps in latency that look like a slow database.** The libuv pool (Ex 4).
- **"More threads past the core count."** Pool 16 on 8 cores didn't make
  crypto faster.
- **Lab hygiene (my own slips, kept as lessons):** `pkill -f pattern` inside
  `sh -c '…pattern…'` matches its *own shell* and kills it, which left a stale
  server holding the port. And per-thread counters in `/proc/<pid>/task/*`
  only include *live* threads, so sample them during the load, not after.

## 9. Engineering trade-offs

- **Thread-per-connection vs event loop.** Threads buy linear blocking code
  and free parallelism. They cost ~107 KB and a scheduler slot per connection,
  plus a cliff when slow clients ≥ pool size. The loop buys connection density.
  It costs async-coloured code and zero tolerance for blocking. Pulsely's
  workload (I/O-bound: charts, vitals, claims) favours the loop. A CPU-heavy
  path (risk scoring, PDF rendering, imaging) needs threads, workers, or more
  processes.
- **Pool size.** A bounded pool protects memory but hard-caps concurrent
  *waits*. An unbounded one (thread per connection) never says no, until RAM
  or the scheduler gives out.
- **`UV_THREADPOOL_SIZE`.** Raise it to match concurrent fs/DNS/crypto
  *waits*, but CPU-bound pool work cannot exceed the core count, so measure
  first.
- **Measuring in one container.** The load generator shares the 8 cores with
  the servers, which caps absolute numbers (~140k req/s). The comparisons are
  relative.

## 10. Known limitations

- No fix for the slow-client stall is applied in this chapter, by design.
  v0's Ch 2 timeouts were *disabled* for Ex 1. With them on, a device
  dribbling one byte per 3 s would be cut off at the 30 s request timeout.
  The proxy-buffering defense is Ch 6.
- No `select`/`poll` vs `epoll` micro-benchmark. The book's exercises don't
  ask for one, and Ch 3's strace already showed `epoll_pwait` amortizing ~50
  ready sockets per call.
- `io_uring`/IOCP and virtual threads were not exercised (book: named only,
  Ch 9 owns Loom).

## 11. ADRs

None (the book defines none for this chapter).

## 12. Differences from the book

- **Ex 1 result:** the book's §1 narrates v0 stalling behind one dribbling
  device. Measured, **v0 (non-blocking Node) does not stall**. The stall
  reproduces exactly as described on the **blocking thread-per-connection**
  server, which I added to locate it. The write-up explains why, using only the
  chapter's model. This is consistent with the chapter's theory: §3 and §4
  derive that non-blocking readiness I/O is what avoids parking an executor
  per wait.
- **Ex 3 (a):** at 5,000 *idle* connections, throughput didn't degrade for
  either model (idle threads sleep). The loop's win was in memory and threads.
  An added *active*-connection run (a′) shows the context-switch thrash.
- **Additions:** the Java contrast server (the book's enterprise lens), a
  `node:cluster` run demonstrating the §6 "process per core" fix, and the
  fs-behind-crypto measurement (the "looks like a slow database" claim, made
  concrete).
