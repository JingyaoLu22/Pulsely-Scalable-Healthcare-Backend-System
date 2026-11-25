# Chapter 3: OS & Runtime Fundamentals: Processes, Threads, Memory, Syscalls

> **Book source:** `references/handbook/docs/part-1-foundations/ch03-os-and-runtime-fundamentals.md` · **Tag:** `chapter-03`
> **Pulsely stage:** v0, now instrumented with the three meters, with a graceful SIGTERM drain, an fd watchdog, and a bounded lingering close.

## 1. Learning objectives

- Reason in the kernel's units: **CPU time, memory pages (RSS), file
  descriptors**. Capacity is the **minimum** across the three meters.
- Know that **a connection ≠ a unit of execution**: a connection is one fd plus
  socket buffers plus bookkeeping (kilobytes), and uses zero execution while idle.
- Tell **VSZ** from **RSS** (RSS is what the OOM killer reads), and the **V8 heap**
  from **off-heap** memory (`external`/`arrayBuffers`).
- Read a server's job description in syscalls (`epoll_wait`, `read`, `write`).
- Treat signals (`SIGTERM` vs `SIGKILL`) as the OS offering a clean exit.
- **Produce numbers, not vibes**: the per-connection budget.

## 2. Core concepts (in my own words)

- **Three meters.** A process is one address space, one fd table, and N
  threads. Each meter can take the server down by itself, while the other two
  look healthy.
- **User/kernel boundary.** I/O requires a syscall, which costs a mode switch.
  A *context switch* (changing task) is the expensive one, because it flushes
  caches and the TLB. Batching syscalls is why buffering and readiness loops
  exist.
- **Processes vs threads** is one dial: isolation bought with duplication, or
  sharing bought with data-race danger.
- **Readiness notification (`epoll`).** One `epoll_wait` reports which of
  thousands of fds are ready. Network I/O is truly async. fs, DNS, crypto, and
  zlib go to libuv's 4-thread pool.
- **RSS = V8 heap resident + off-heap.** A Buffer-heavy service can be
  OOM-killed while `heapUsed` is flat.
- **Set limits where the process is born** (systemd/container/pod spec), never
  in an interactive shell. Keep the heap limit below the cgroup limit, with
  headroom for off-heap memory.

## 3. What exists / what changes / what stays deferred

- **Existed:** Pulsely v0 (Ch 2).
- **This chapter adds to v0:**
  - `src/v0/stats.ts`: the three meters from inside the process (memoryUsage,
    fd count, fd soft limit, CPU time, `/proc/self/status` on Linux).
  - `SIGUSR2` → one stats line; `PULSELY_STATS_INTERVAL_MS` → periodic stats.
  - **fd watchdog**: warns at ≥80% of the soft fd limit (Ex 2 showed why
    it's needed).
  - **Graceful drain on `SIGTERM`/`SIGINT`** (preview; Ch 8 owns the full state
    machine, readiness flip, and ADR-008). `PULSELY_GRACEFUL=0` reproduces the
    no-handler baseline.
  - **Accept errors after startup are no longer fatal.**
  - `POST /patients/:id/documents`: a binary upload (fingerprinted, not stored)
    for the off-heap exercise.
  - **Bounded lingering close**: every hang-up goes through one `hangUp()` path
    with a `lingerMs` bound. Rejections mid-upload also stop reading.
- **Bugs found by measuring and fixed** (details in §6):
  1. **(Ch 2 bug)** the idle timer killed *busy* keep-alive connections 5 s after
     their first request;
  2. a rejected client that kept streaming could **pin an fd forever**;
  3. a drain-completion race between Node's internal connection counter and ours.
- **Tooling:** `labs/tools/loadgen.ts` (raw-socket load generator: `hold`/`load`/
  `upload`/`stream`), `npm run build` (plain JS in `dist/`), and
  `labs/ch03/Dockerfile` (Linux lab image with `strace`/`procps`/`iproute2`).
- **Deferred:** the full graceful-shutdown policy and ADR-008 (Ch 8), `/metrics`
  (Ch 7), streaming bodies instead of buffering them (Ch 8), max-connections
  cap/backpressure defenses (Ch 4/5).

## 4. Implementation details

### Files created or modified

| File | Change |
|------|--------|
| `src/v0/stats.ts` | **new**: `processStats()`, `countOpenFds()` (EMFILE-aware), cached `fdSoftLimit()` |
| `src/v0/server.ts` | connection registry + `beginDrain()`; `hangUp()` with `lingerMs`; idle-timer bug fix |
| `src/v0/main.ts` | SIGTERM/SIGINT drain + deadline backstop; SIGUSR2 stats; stats interval; fd watchdog; non-fatal accept errors |
| `src/v0/app.ts` | `POST /patients/:id/documents` |
| `tests/v0/lifecycle.test.ts` | **new**: drain (idle closed, in-flight finishes), uploads, processStats |
| `tests/v0/server.test.ts` | + busy-connection regression test, + linger test |
| `labs/tools/loadgen.ts` | **new**: load generator |
| `labs/ch03/Dockerfile`, `labs/ch03/ex{1..5}-*.sh` | Linux lab image and one script per exercise |
| `tsconfig.build.json`, `package.json` (`build`) | compile to `dist/` for running on bare `node` |

### The lab setup (why a container)

The book's exercises read `/proc/<pid>/status` and run `strace`, which are
Linux-only, and this machine is macOS without passwordless sudo. Every
measurement therefore runs inside **one Linux container** (`node:26-bookworm-slim`
+ strace/procps/iproute2, `--cap-add SYS_PTRACE`) with the repo mounted
read-only. Server and load generator run **in the same container** (no Docker
port forwarding in the path). v0 has zero runtime dependencies, so `dist/` runs
on plain `node`. The processes are started with `docker exec`, so **node is
never PID 1**. As PID 1 it would ignore a default-action SIGTERM, which is a
container gotcha that returns in Ch 36.

### Code walkthrough (non-obvious decisions)

1. **`hangUp()` is the only way v0 closes a connection.** It sends a FIN
   (optionally after a final response), then a `lingerMs` timer (default 2 s)
   destroys the socket if the peer never closes its side. On *rejections*
   (`failAndClose`) it also `pause()`s reading, so we stop allocating Buffers
   for a body we already refused, and TCP flow control pushes back on the
   sender. It does not pause on a normal `Connection: close`, otherwise the
   peer's FIN would go unread and every closed connection would hold its fd
   for the full linger time.
2. **Drained = listener closed AND our set empty.** `server.close()`'s callback
   fires from Node's internal counter (decremented in the socket's `_destroy`)
   one tick before the socket's public `'close'` event. The first version
   resolved "drained" while `openConnections()` still said 1, and a test caught it.
3. **Counting fds needs an fd.** At 100% usage, `readdir('/proc/self/fd')`
   itself fails with EMFILE. `countOpenFds()` treats that error *as* the reading
   ("we're at the limit"), otherwise the watchdog goes blind exactly when it's
   needed.
4. **`SIGUSR2` + `--expose-gc`.** When run with `--expose-gc`, the stats handler
   collects garbage first, so a per-connection delta of ~10 KB isn't buried in
   garbage left from the warm-up request.

## 5. How to reproduce

```bash
npm test && npm run typecheck
npm run build                                    # dist/ (plain JS)
docker build -t pulsely-lab-ch03 labs/ch03
docker run -d --name pulsely-ch03 --cap-add SYS_PTRACE -v "$PWD":/pulsely:ro pulsely-lab-ch03 sleep infinity
docker exec pulsely-ch03 sh /pulsely/labs/ch03/ex1-connection-budget.sh
docker exec pulsely-ch03 sh /pulsely/labs/ch03/ex2-emfile.sh
docker exec pulsely-ch03 sh /pulsely/labs/ch03/ex3-strace.sh
docker exec pulsely-ch03 sh /pulsely/labs/ch03/ex4-offheap.sh
docker exec pulsely-ch03 sh /pulsely/labs/ch03/ex5-graceful-restart.sh
docker rm -f pulsely-ch03

# on the host: stats on demand
npm run start:v0 &  kill -USR2 %1     # prints one [stats] JSON line
```

## 6. Verification & results (all raw output in `evidence/chapter-03/`)

**Tests:** 40/40 pass (3× repeated). New regression tests were mutation-checked:
each fails when its fix is removed.

### Ex 1: the per-connection budget (`ex1-connection-budget.jsonl`, `ex1-budget-fit.txt`)

| Idle keep-alive conns | VmRSS (kB) | open fds | heapUsed (kB) | Threads | ΔRSS/conn | Δfd/conn |
|---|---|---|---|---|---|---|
| 0 (baseline) | 57,956 | 19 | 4,984 | 7 | n/a | n/a |
| 1 | 57,872 | 20 | 5,091 | 7 | (noise) | 1.00 |
| 100 | 59,320 | 119 | 5,619 | 7 | 13.6 kB | 1.00 |
| 1,000 | 75,572 | 1,019 | 8,252 | 7 | 17.6 kB | 1.00 |
| 5,000 | 109,676 | 5,019 | 18,435 | 7 | 10.3 kB | 1.00 |

Least-squares slope for N = 100–5,000: **9.7 kB RSS per idle connection** (≈2.6
kB of it live JS heap). `ss -tmn` on idle server sockets: `skmem:(r0,rb131072,
t0,tb2626560)`. The kernel buffers have *limits* of 128 KiB rcv / 2.5 MiB snd
but **allocate 0 bytes while idle**, and that is kernel memory, outside RSS.
**Threads stayed at 7** from 0 to 5,000 connections.

> **The budget:** *one idle keep-alive connection to Pulsely v0 costs ≈ 10 KB
> RSS + exactly 1 fd + one kernel socket-buffer pair that allocates ~0 bytes
> while idle (but can grow to 128 KiB rcv / 2.5 MiB snd under load).*
>
> So 10,000 idle clinicians' connections ≈ 100 MB RSS and 10,000 fds. With a
> default `ulimit -n 1024`, **the fd meter dies first, at ~1,000 connections,
> while RAM is nowhere near full.**

### Ex 2: EMFILE on purpose (`ex2-emfile.txt`)

- `/proc/<pid>/limits`: `Max open files 64`. The client asked to hold 100
  connections: **45 held** (64 − 19 baseline fds), **55 "closed"**.
- The signature: **open fds 64/64, CPU 1.7–2.6%, RSS 57 MB, 7.5 GB
  MemAvailable, accept errors logged by the app: 0.**
- A new client during exhaustion: **0 completed, ~42,000 connections in 2 s
  that were accepted and immediately closed**.
- **Recovery is automatic** once fds are freed (19 fds, 23,000 req/s on one
  connection).
- The fd watchdog logged `[fd-pressure] WARNING: 64/64 fds open (100%)` then
  `recovered: 19/64 fds open (30%)`.

### Ex 3: strace the job description (`ex3-strace.txt`)

| | Throughput | p50 | p99 |
|--|-----------|-----|-----|
| 50 keep-alive clients, no strace | **141,474 req/s** | 0.34 ms | 0.69 ms |
| same, `strace -c -f` attached | 20,922 req/s (−85%) | 0.35 ms | 5.99 ms |

| syscall | calls (10 s) | % time | why it's there |
|---------|-------------|--------|----------------|
| `futex` | 1,079 | **90.3%** | Six helper threads (4× V8 worker, delayed-task scheduler, signal inspector) **parked** waiting for work. Wall time blocked, not CPU |
| `write` | 90,008 | 5.6% | one per response (v0 serializes head + body into one buffer, so one write) |
| `read` | 90,009 | 3.6% | one per request (each request arrives in one segment) |
| `epoll_pwait` | **1,801** | 0.5% | **one wakeup per ~50 ready sockets**: readiness batching across all 50 connections |
| `openat`/`getdents64`/`close` | 10/20/10 | ~0 | the fd watchdog reading `/proc/self/fd` once per second |

**Top 3 by count:** `read`, `write`, `epoll_pwait`. Together they *are* the job:
wait for readiness, read a request, write a response. **Top by time:**
`futex`, which is a trap for the unwary, because `strace -c -f` sums wall time
blocked across idle threads.

### Ex 4: the off-heap surprise (`ex4-offheap.txt`, `ex4-offheap-repeats.txt`)

40 concurrent 8 MiB uploads, last byte held back 3 s (320 MiB of live bodies),
three runs:

| | RSS Δ | heapUsed Δ | external Δ |
|--|------|-----------|-----------|
| **Cap 16 MiB** (uploads buffered) | **+863 … +1,189 MB** | **+0.1 … +0.3 MB** | +446 … +1,076 MB |
| **Cap 1 MiB** (413, stop reading) | **+5.6 … +8.5 MB** | +1.7 MB | +3.8 … +6.0 MB |

`heapUsed` stays flat while RSS and `external` grow by about a gigabyte: the
"leak that isn't a leak". The amplification beyond 320 MiB comes from v0's
`Buffer.concat` per `data` event, which leaves superseded copies for the GC.
**Before the stop-reading fix** the capped run still grew by **+66.7 MB**
(the server kept reading and discarding each refused 8 MiB body).

### Ex 5: graceful shutdown saves requests (`ex5-graceful-restart.txt`)

50 clients POST vitals as slow uploads (body 200 ms after the head), SIGTERM
at t = 3 s, and a replacement instance 0.3 s later. Three trials each:

| | old process exit | in-flight dropped | completed | refused connects |
|--|-----------------|-------------------|-----------|------------------|
| **No handler** | **143** (killed by SIGTERM) | **50 / 50 / 50** | 1,600–1,621 | ~700–750 |
| **Graceful drain** | **0** | **0 / 0 / 0** | 1,650 | ~450–500 |

Old-process log: `[shutdown] drained 50 connection(s) in 134 ms; exiting`. The
graceful runs completed exactly **50 more** requests: the in-flight ones that
were saved. The remaining *refused connects* come from the window between the
old listener closing and the new one opening. That is closed by a load
balancer and a readiness flip (Ch 6, Ch 8), not by the process.

## 7. Exercise solutions

1. **Budget:** ≈10 KB RSS + 1 fd + an idle socket-buffer pair (≈0 bytes
   allocated, kernel side). Threads don't change, so connections and executors
   are decoupled, as claimed.
2. **EMFILE signature, recognized:** fds = limit, CPU low, RAM free, **logs
   clean**. New clients are *accepted and immediately hung up on* (Node/libuv),
   which an HTTP client reports as "socket hang up"/`ECONNRESET`, not
   `ECONNREFUSED`. Diagnosis: `ls /proc/<pid>/fd | wc -l` vs
   `/proc/<pid>/limits`. Then tell a leak (rising, never falling) from load
   (high, stable). The watchdog alert is the only app-level signal.
3. **Why `epoll_wait`/`read`/`write` dominate:** an event-loop server's whole
   job is *wait for readiness → read the request → write the response*.
   `epoll` amortizes the waiting (1 wakeup per ~50 ready sockets). `read` and
   `write` are 1:1 with requests and responses, because v0 writes head and
   body as one buffer.
4. **Off-heap:** proven above. The cap is what keeps RSS flat. A cap that
   *keeps reading* the refused body still leaks ~60 MB of garbage under load;
   stop reading too.
5. **Graceful shutdown:** 50 → 0 dropped. The default SIGTERM action is
   immediate termination (exit 143), which severs every mid-upload request.

## 8. Common pitfalls (observed)

- **"CPU is low, so we're fine"** while fds are at 100% (Ex 2).
- **EMFILE leaves no trace in the app's own error handling** (libuv's EMFILE
  trick). Only an fd-vs-limit alert sees it, and that alert must survive EMFILE
  itself (§4 item 3).
- **Profiling the heap for an off-heap problem**: `heapUsed` moved 0.1 MB while
  RSS grew 1.1 GB.
- **An idle timer that is never reset on activity** kills busy connections (the
  Ch 2 bug). A timer that *is* reset on every byte is useless against slowloris.
  The two timers need opposite reset rules.
- **`end()` without a bound**: a peer that never sends FIN keeps the fd. Always
  pair `end()` with a linger deadline.
- **Reading `strace -c -f` time literally**: `futex` "90%" was parked threads.
- **Node as PID 1** ignores a default-action SIGTERM. Avoided here by
  `docker exec`; revisited in Ch 36.

## 9. Engineering trade-offs

- **Linger time (2 s).** Shorter frees fds sooner but risks an RST arriving
  before a slow client has read the error response. Longer gives a
  misbehaving peer more time to pin an fd.
- **Stop reading on rejection.** It saves memory and bandwidth. The cost is
  that a client which keeps writing sees flow control (a stalled write) and
  then an RST at the linger deadline, rather than an orderly close.
- **Drain deadline (10 s default).** It must exceed the slowest legitimate
  in-flight request and stay *below* the orchestrator's grace period. ADR-008
  in Ch 8 ties it to p99.
- **fd watchdog at 80%, sampled every 1 s.** It is cheap (visible in strace as
  ~4 syscalls/s) but can miss a sub-second spike, as happened here: the jump
  from 19 to 64 fds fell between samples, and only the EMFILE-aware reading
  caught it.
- **Measuring in a container vs on the host.** Linux numbers are what
  production runs. The cost is that the client and server share one kernel and
  netns (sockstat counts both ends), and the Docker Desktop VM's kernel is not
  a production kernel.

## 10. Known limitations

- `Buffer.concat` per `data` event: O(n²) copying and garbage amplification for
  big bodies. Streaming bodies (Ch 8) is the real fix; v0 keeps the book's
  framing approach.
- The drain is per process. Clients still see refused connects during a
  restart without a load balancer (Ch 6).
- No max-connections cap yet (the fd limit is the cap). v0 has no `/metrics`
  endpoint (Ch 7). Stats are log lines.
- Exercise numbers come from Docker Desktop's Linux VM on an Apple M3, so
  absolute values (e.g. 141k req/s) are not production-representative. The
  *ratios and signatures* are the point.

## 11. ADRs

None in this chapter (the book introduces none here). The graceful-shutdown
policy becomes **ADR-008** in Ch 8.

## 12. Differences from the book

- **Platform:** the measurements ran in a Linux container rather than directly
  on a Linux host (see §4). `/proc`, `strace`, and `ss` are used exactly as the
  book names them.
- **EMFILE symptom:** the book describes clients seeing `ECONNREFUSED` or a
  hang. With Node/libuv they are **accepted and immediately closed** (libuv's
  EMFILE trick), and the app logs nothing. Verified in Ex 2.
- **`epoll_pwait`** is what modern libuv calls, rather than `epoll_wait`.
  Same mechanism.
- **Additions** the exercises needed: a load generator (no k6 until Ch 30), a
  stats/watchdog layer, a document-upload endpoint (the book's §4 mentions
  Pulsely's upload endpoint for scanned forms), and three bug fixes found by
  measurement (§3).
