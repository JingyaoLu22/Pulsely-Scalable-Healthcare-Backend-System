# Chapter 7: The Node Event Loop, libuv & the Async Model

> **Book source:** `references/handbook/docs/part-2-node-runtime/ch07-event-loop-libuv-async.md` · **Tag:** `chapter-07`
> **Pulsely stage:** **v1 begins**. Pulsely is rebuilt on Node's `http` module (no framework), with loop-lag metrics and a CPU-bound `/panel` that can be blocked, chunked, or offloaded.

## 1. Learning objectives

- Answer, for any line of Node code: **which thread runs it**, and **does it
  yield or hog**?
- Hold the invariants: **run-to-completion**; **microtasks drain to empty after
  every callback**; **`nextTick` before Promise microtasks**; fixed phase order
  but **non-deterministic top-level `setTimeout(0)` vs `setImmediate`**;
  **liveness, not fairness**.
- Route work correctly: **network I/O never touches the libuv pool**;
  `fs`/`dns.lookup`/`crypto`/`zlib` do (default 4 threads).
- Read `async`/`await` as sugar: **`await` is a microtask suspension point, not
  a thread switch**, and awaiting CPU work offloads nothing.
- Measure **event-loop delay** and recognize the single-thread blast radius and
  the **pool-exhaustion vs CPU** distinction.

## 2. Core concepts (in my own words)

- **One waiter, a kitchen, two notebooks.** The JS thread never waits on the
  stove (the kernel or the pool) but does all the plating itself. Macrotasks are
  "when ready", microtasks are "before you look up again".
- **The six phases:** timers → pending → idle/prepare → **poll** (where the loop
  lives and sleeps in `epoll_wait`) → check (`setImmediate`) → close. `nextTick`
  and then the microtasks drain between *every* callback.
- **"Non-blocking" describes I/O, not computation.** Concurrency for waiting is
  free; thinking costs full price on one thread.
- **GC and deopts are loop lag too.** They run on the main thread.
- **Capacity = main-thread work per second per process.** Scale with processes
  (or move work off the loop), not cores or pool threads.

## 3. What exists / what changes / what stays deferred

- **Existed:** v0 (raw `net`), behind the Ch 6 edge.
- **This chapter adds Pulsely v1** (`src/v1/`) on `node:http`:
  - The Ch 7 endpoints: `GET /panel[?mode=block|chunk|worker|process]`,
    `GET /patient/:id` (async fs read of a synthetic chart file; strict
    `p-NNNN` allow-list, because the id becomes a file path), `GET /metrics`
    (loop lag p50/p99/max/mean since the last scrape, plus memory), and the
    lab-only `GET /lab/pbkdf2`.
  - **Every other route is delegated to v0's `createApp`** through a
    `node:http` → `ParsedRequest` adapter. Same domain logic, new transport.
  - What `node:http` gives us for free: chunked request bodies (v0 answered
    501), pipelining order, timeouts (set explicitly), output backpressure.
  - Off-loop strategies: chunking (`setImmediate`), a `worker_threads` pool, a
    child-process pool (`src/v1/offload.ts`). The default `/panel` mode is
    **worker** (Ex 4's decision).
  - Graceful shutdown: readiness flip → `server.close()` +
    `closeIdleConnections()` → close the pools.
  - Synthetic chart files in `data/synthetic/charts/`.
- **Deferred:** a production worker pool (piscina), streams and backpressure on
  large responses, heap/leak profiling, ADR-008 (all Ch 8); TypeScript boundary
  validation (Ch 9); Express (Ch 13). **The Ch 6 edge still fronts v0**. v1 will
  move behind the edge once it has the full shutdown policy (Ch 8).

## 4. Implementation details

### Files created or modified

| File | Purpose |
|------|---------|
| `src/v1/app.ts` | Route table, v0 delegation adapter, body reading with cap + **drain-and-discard 413**, `/metrics` |
| `src/v1/server.ts` | `http.createServer` with explicit `headersTimeout`/`requestTimeout`/`keepAliveTimeout`/`maxHeaderSize`, `clientError` handler |
| `src/v1/main.ts` | Env config, lazy pools, readiness-flip shutdown, `PORT=0` support |
| `src/v1/loop-lag.ts` | `monitorEventLoopDelay` wrapper, **resolution-corrected**, windowed |
| `src/v1/panel.ts` | `rankPanelSync` (the book's stub) and `rankPanelChunked` |
| `src/v1/offload.ts` | Fixed-size `worker_threads` and child-process pools (FIFO queue, crash replacement) |
| `data/synthetic/charts/*.json` | Synthetic charts for `/patient/:id` |
| `tests/v1/v1.test.ts` | 9 in-process tests: endpoints, modes, pools, delegation, chunked body, 413 |
| `tests/v1/blast-radius.test.ts` | 4 **black-box** tests (server in a child process): block delays `/healthz`; chunk/worker/process don't |
| `labs/ch07/ordering.mjs` | Ex 1: the §4 snippet, 200 fresh processes per variant |
| `labs/ch07/probe.ts`, `summarize.mjs`, `chart.mjs` | Open-loop health probe, phase summaries, SVG chart |
| `labs/ch07/ex3-blast-radius.sh`, `ex4-fixes.sh`, `ex5-pool.sh` | Ex 3–5 in a Linux container |
| `tests/v0/server.test.ts` | Linger test made race-free (wait for the server-side close) |

### Architecture

```
                  ┌──────────── Pulsely v1 process ─────────────────────────────┐
 HTTP ──epoll──▶  │ main thread (JS): node:http → route                         │
                  │   /panel?mode=block   → rankPanelSync()  ← HOGS this thread  │
                  │   /panel?mode=chunk   → batches + await setImmediate (yield) │
                  │   /panel?mode=worker  ─┬─▶ worker_threads ×4 (other threads) │
                  │   /panel?mode=process ─┼─▶ child processes ×4 (IPC) ───────┐ │
                  │   /patient/:id → fs.readFile ─▶ libuv pool (4)             │ │
                  │   /lab/pbkdf2  → crypto.pbkdf2 ─▶ libuv pool (4)           │ │
                  │   anything else → adapter → v0 createApp (unchanged)        │ │
                  │   /metrics ← monitorEventLoopDelay (lag − resolution)      │ │
                  └────────────────────────────────────────────────────────────┼─┘
                                                              separate heaps ◀─┘
```

### Non-obvious decisions

1. **v1 delegates to v0's domain handlers** rather than rewriting them. The
   transport changed and the contract didn't, which is the book's
   "frameworks are evidence" point. It also keeps every earlier feature working.
2. **Pools ship the function's source (`fn.toString()`) into an `eval` worker
   or a `node -e` child.** This avoids path resolution for `.ts` vs compiled
   `.js` and behaves identically under tsx, vitest, and `dist/`. The function
   must stay self-contained (documented on `rankPanelSync`).
3. **`/metrics` reports lag minus the resolution, over the window since the last
   scrape.** See the gotcha in §6.
4. **Oversized bodies:** 413 *without* closing, then drain and discard the
   rest (bounded at 4× the cap). Closing a socket with unread data makes the
   kernel send RST, so the uploader sees `EPIPE` instead of the 413, as the
   first version of the v1 test proved.
5. **The blast-radius test is black-box.** In-process, the test client shares
   the server's single loop, so it is frozen too and cannot observe the block.

## 5. How to reproduce

```bash
npm test && npm run build
npm run start:v1                                   # :3100 (PULSELY_PANEL_MODE=worker by default)
curl -s localhost:3100/panel?mode=block; curl -s localhost:3100/metrics

node labs/ch07/ordering.mjs 200                    # Ex 1
docker run --rm -v "$PWD":/pulsely:ro node:26-bookworm-slim sh /pulsely/labs/ch07/ex3-blast-radius.sh
docker run --rm -v "$PWD":/pulsely:ro node:26-bookworm-slim sh -c 'apt-get update -qq && apt-get install -y -qq procps >/dev/null; sh /pulsely/labs/ch07/ex4-fixes.sh'
docker run --rm -v "$PWD":/pulsely:ro node:26-bookworm-slim sh /pulsely/labs/ch07/ex5-pool.sh
node labs/ch07/chart.mjs <probe.jsonl> out.svg "title" 5 15
```

## 6. Verification & results (raw output in `evidence/chapter-07/`)

**Tests:** 70/70, 5 repeated runs green (the black-box blast-radius tests
included).

### Ex 1: predict, then run (`ex1-ordering-{macos,linux}.txt`)

Written predictions (before running): top level `1 6 5 4` then `{2,3}` in either
order; inside `fs.readFile`, `1 6 5 4 3 2` always.

| Variant (200 fresh processes) | macOS, Node 26.5 | Linux, Node 26.13 |
|---|---|---|
| top level | `1 6 5 4 3 2` ×175, **`1 6 5 4 2 3` ×25** | ×175 / **×25** |
| inside `fs.readFile` callback | `1 6 5 4 3 2` **×200** | **×200** |

- **The first 10 runs were all `… 3 2`** on both platforms. Running the
  book's "ten times" would have suggested the order is deterministic. The flip
  shows up in 12.5% of runs. (The identical 175/25 split on both platforms is
  coincidence: separate machines and Node builds.)
- **Why:** sync code runs first (1, 6). The `nextTick` queue drains before
  Promise microtasks (5, then 4). At the top level, whether the ~1 ms timer
  clamp has elapsed when the loop first reaches the timers phase is a race, so
  2 and 3 can swap. Inside an I/O callback the loop is in **poll**, so the next
  phase is **check** (`setImmediate`, 3) before the next lap's timers (2).

### Ex 2: the bare-`http` service

`src/v1/` (above): `/panel`, `/patient/:id`, `/healthz`, `/metrics`, no Express.
Verified by the 13 v1 tests.

### Ex 3: the blast radius (`ex3-probe.jsonl`, **`ex3-blast-radius.svg`**)

Linux container, 8 cores. `/panel` = 300 M iterations ≈ 210 ms. 4 clients from
t = 5 s to 15 s. An independent open-loop probe sends `/healthz` every 250 ms
and scrapes `/metrics` every 1 s.

| Phase | `/healthz` p50 / p99 | would fail a 1 s liveness probe | loop-lag p99 per window |
|---|---|---|---|
| idle (0–5 s) | 4 / 48.6 ms | 0 / 19 | 5.3 ms |
| **`/panel` load (5–15 s)** | **1,470 / 7,606 ms** | **35 / 37** | **807–824 ms** |
| after (16–20 s) | 3.3 / 36 ms | 0 / 16 | 5.3 ms |

The chart shows `/healthz` latency and loop lag rising and falling **in
lockstep** with the `/panel` load, though `/healthz` does nothing. In the §1
incident, an orchestrator probing with a 1 s timeout would have declared this
healthy-but-busy process dead about 35 times in 10 s, killed it, and moved the
same load onto the replacement.

### Ex 4: fix it three ways (`ex4-fixes.txt`)

8 clients on `/panel?mode=…` for 10 s; pools of 4. CPU from `/proc` tick
deltas over 2 s (server + children).

| Strategy | `/panel` throughput | `/panel` p50 | `/healthz` p50 / p99 | loop-lag p99 | CPU | memory |
|---|---|---|---|---|---|---|
| block (the bug) | 4.7 req/s | 1,643 ms | **6,028 / 10,861 ms** (37/37 probes fail) | **1,638 ms** | 100% | 69 MB |
| (a) chunk (`setImmediate`) | 4.9 req/s | 1,647 ms | **1.9 / 3.3 ms** | 1.6 ms | 101% | 71 MB |
| (b) `worker_threads` ×4 | **18.3 req/s** | 434 ms | **1.6 / 3.9 ms** | 6.7 ms | 403% | 101 MB |
| (c) child processes ×4 | **18.0 req/s** | 444 ms | **1.7 / 2.6 ms** | 5.4 ms | 402% | 64 + **211** MB |

**What I'd ship for Pulsely: (b) `worker_threads`** (now the default). Chunking
removes the blast radius but not the capacity ceiling: it's still one core,
4.9 req/s, and each panel takes as long as eight queued computations. Workers
and processes both add ~3.9× capacity and keep `/healthz` in single-digit ms.
Workers do it in ~1/3 of the memory, with cheaper data transfer. Panel scoring is
a pure, trusted function (no native code, no untrusted input executed), so a
separate crash domain buys little. I'd reverse toward a separate *service* if
scoring needed its own scaling or deploy cadence, or ran untrusted or
crash-prone native code. Chunking stays useful for small divisible jobs where
spawning work isn't worth it.

### Ex 5: pool tuning (`ex5-pool.txt`)

`/lab/pbkdf2` (≈88 ms per hash) at concurrency 8 on 8 cores:

| `UV_THREADPOOL_SIZE` | throughput | p50 | p99 | CPU used |
|---|---|---|---|---|
| **4** (default) | 43.4 req/s | **182 ms** | 269 ms | **403%** |
| 8 | 57.7 req/s | **131 ms** | 250 ms | 766% |
| 16 | 60.1 req/s | 131 ms | 189 ms | 770% |

**Pool mechanics, not CPU.** With 4 threads and 8 concurrent hashes, half the
requests wait for a free pool thread. p50 ≈ 2 × 88 ms is one hash plus one
wave of queueing. All the while the process used **403% of 8 cores**: four
cores idle and latency doubled. That is the "latency up, CPU not maxed"
signature. At 8 threads the waves disappear (p50 131 ms, not 88 ms, because
the load generator and main thread compete for the same 8 cores). **16 buys
nothing more:** hashing is CPU-bound, so threads beyond the cores just share
them.

## 7. Exercise solutions

All five are done above. The Ex 1 explanation is in §6. The Ex 4 shipping
decision is in §6. Ex 5 is explained purely from the pool.

## 8. Common pitfalls (observed)

- **`monitorEventLoopDelay` values include the sampling interval.** Its minimum
  equals the resolution (10.05 ms at `resolution: 10`, 19.89 ms at 20), so code
  that prints `h.mean / 1e6` (as the book's snippet does) reports ~12 ms of
  "lag" on an idle loop. `src/v1/loop-lag.ts` subtracts the resolution.
- **`ps %cpu` is a lifetime average**, not current usage. It reported 47.7%
  for a process pinning a full core. Use `/proc` tick deltas or `top`.
- **Testing a blocked loop from inside the same process.** The test's own timer
  was frozen along with the server, so the measurement lied.
- **Closed-loop probing under overload.** A probe that waits for each answer
  took 3 samples in 10 s and hid the problem. Probe open-loop on a fixed period
  (as orchestrators do).
- **Windowed metrics and queued scrapes.** Scrapes stuck behind a blocked loop
  ran back to back, producing windows with zero samples. Report "no data", not "0".
- **413 + `Connection: close` mid-upload** → the client gets `EPIPE`, never sees
  the 413.
- **Calibration:** the book's 30 M-iteration stub takes ~20–64 ms on an Apple M3
  (V8 optimizes the loop well). Reproducing "hundreds of ms" needed 300 M.

## 9. Engineering trade-offs

- **Chunk vs worker vs process** (measured): chunking gives fairness but no
  capacity; workers give capacity and cheap memory but share the process's
  fate; processes give capacity, isolation and separate heaps at ~3× memory and
  IPC serialization.
- **Pool size:** a larger `UV_THREADPOOL_SIZE` helps when pool work waits on
  I/O. For CPU-bound pool work (crypto, zlib), stop at the core count.
- **Windowed vs cumulative lag metrics:** windows (reset per scrape) are
  readable and chartable but break with multiple scrapers. Prometheus-style
  cumulative histograms come with real observability (Ch 34).
- **Delegating to v0 handlers** keeps one source of domain truth during the
  transport migration. The cost is an adapter layer and v0's synchronous
  handler style until Ch 13/14 restructure it.

## 10. Known limitations

- The offload pools are minimal: unbounded FIFO queue, no task timeouts, no
  backpressure to callers. Ch 8 (piscina) and Ch 30/33 (load shedding) address this.
- **The edge (Ch 6) still routes to v0**, not v1.
- `/metrics` is JSON with reset-on-read windows, which suits a single scraper.
  Proper metrics come in Ch 34.
- `/lab/pbkdf2` exists only behind `PULSELY_LAB_ROUTES=1`.
- No health-check-driven readiness on loop lag yet (the book suggests failing
  readiness above a lag threshold with hysteresis). Left for Ch 8/33.

## 11. ADRs

None (the book defines none for this chapter). ADR-008 (graceful shutdown) comes in Ch 8.

## 12. Differences from the book

- **Iteration count:** 300 M instead of 30 M, to reproduce the book's "hundreds
  of ms" on this hardware.
- **Endpoint naming:** `/patient/:id` (the book's fs-read endpoint) coexists
  with v0's `/patients/:id` (the in-memory record), both kept.
- **Ex 4 (b) and (c)** were built here with minimal pools. The book defers them
  to Ch 8, where they will be redone properly with piscina and transfer lists.
- **The lag correction** (subtracting the resolution) deviates from the book's
  snippet, deliberately, based on measurement.
- **Ex 1** was run 200× per variant (book: 10×), and the extra runs were needed
  to see the non-determinism.
