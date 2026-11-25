# Chapter 8: Node Deeper: Streams, Memory/GC, Workers, Profiling & Graceful Shutdown

> **Book source:** `references/handbook/docs/part-2-node-runtime/ch08-node-deeper-streams-memory-workers.md` · **Tag:** `chapter-08`
> **Pulsely stage:** **v1, hardened.** A bounded, audited, streaming export from Postgres; per-request async context; a bounded chart cache; a `piscina` pool for CPU work with zero-copy hand-off; and graceful shutdown as a state machine (ADR-008), validated under load.

## 1. Learning objectives

- See the three constraints a laptop hides: **one JS thread, an OS-bounded heap,
  cooperative scheduling**. Production stresses all three at once.
- Hold the **backpressure invariant**: honour `write()` and `'drain'`, compose
  with `pipeline()` (never bare `.pipe()`). Memory is then O(highWaterMark), not
  O(rows), and one error tears down the whole chain.
- Treat memory as **two questions**: the working set (bounded by streaming and
  pools) and leaks (**unintended reachability**). Find leaks with the
  **three-snapshot diff**. Know that **Buffers live outside the V8 heap**.
- Choose **processes for throughput, threads for in-process CPU offload, a
  service for independent scaling**. Know that the **hand-off** (structured
  clone vs `transferList`) can cost more than the work.
- Carry request context in **`AsyncLocalStorage`**, never a global.
- Make shutdown a **state machine** (`RUNNING → DRAINING → CLOSED`) with four
  invariants. Flip readiness *before* `server.close()`. Write the policy down (ADR-008).

## 2. Core concepts (in my own words)

- **A process is a pipe network with a fixed reservoir.** Every failure in this
  chapter is something flowing faster than something else can absorb, with
  nothing pushing back. Rows outpace the socket, allocations outpace collection,
  one handler's CPU outpaces the loop's fairness, new requests outpace a dying
  process. The cure has one shape: **a bound, plus pressure that travels back to
  a producer that can pause.**
- **Backpressure is end-to-end or it is nothing.** A slow phone makes
  `res.write()` return false. gzip stops being read, the NDJSON transform stops,
  the cursor stops asking Postgres for the next batch, and Postgres waits.
  Observed in Ex 1B as `wait_event = ClientRead`.
- **A leak is reachability you didn't intend.** The GC frees what is
  unreachable. A module-level `Map` keyed by URL keeps every entry reachable
  forever. The fix is a *bound* (an LRU), not "more GC".
- **The V8 heap is not the process.** `heapUsed` counts JS objects. Buffer and
  ArrayBuffer backing stores are `external`/`arrayBuffers`. RSS is all of it plus
  code, stacks and the allocator's slack.
- **Offloading moves work, but the hand-off is work too.** `postMessage`
  structured-clones its argument *on the sending thread*. A parsed object graph
  is expensive to clone. A transferred `ArrayBuffer` is a pointer move.
- **Shutdown is a contract with the orchestrator.** Readiness goes first
  (so the LB stops routing), then the listener closes, then in-flight work drains
  (bounded by a deadline), then resources close. The exit code says which way it ended.

## 3. What exists / what changes / what stays deferred

- **Existed:** v1 on `node:http` (Ch 7) with `/panel`, `/patient/:id`,
  `/metrics`, and a basic readiness-flip shutdown; v0 behind the Ch 6 edge.
- **This chapter adds** (all in `src/v1/`):
  - `GET /exports/encounters`: NDJSON (+ gzip when accepted) streamed from a
    **`pg` cursor** under `pipeline()`. The provider comes from the session,
    never from the query string. Row cap, time cap, **concurrent-export cap**
    (429 + `Retry-After`), client-disconnect cleanup that destroys the cursor
    and *discards* the connection, and an **audit row** for every bulk PHI read
    whatever its outcome. A lab-only naive twin (`/lab/exports/encounters/naive`)
    exists to be OOM-killed.
  - **`AsyncLocalStorage` request context** (`context.ts`): request id (a valid
    inbound `X-Request-Id` or a UUID) and actor id, in every log line and audit row.
  - **Bounded chart cache** (`lru.ts`) and two lab-only planted leaks behind
    `PULSELY_LAB_LEAK` for Ex 3. `SIGUSR2` writes a heap snapshot (0600 file in a 0700 dir).
  - **`piscina` CPU pool** (`piscina-pool.ts`) for `/panel?mode=worker` and
    `POST /fhir/bundles/analyze?mode=main|clone|transfer` (Ex 4).
  - **Graceful-shutdown state machine** (`lifecycle.ts`) + **ADR-008**.
  - `arrayBuffersKB` in `/metrics`.
  - Lab infrastructure: `infrastructure/lab/compose.yaml` (Appendix A Postgres
    16 on `127.0.0.1:5433`), `db/lab/ch08_schema.sql`, `db/lab/ch08_seed.sql`
    (5,000,000 + 20,000 synthetic encounters).
- **Borrowed on credit:** **PostgreSQL + `pg` + `pg-query-stream`**. The book's
  exercise needs a cursor here, well before Part IV. Postgres is used only as a
  data source in a `lab` schema. Modelling, transactions and indexes are
  Ch 15–19. The orchestrator side of shutdown (Kubernetes `preStop`, probes,
  `terminationGracePeriodSeconds`) is the book's own borrowed-on-credit item,
  wired in Ch 36. ADR-008 states the numbers it must satisfy.
- **Deferred:** async export jobs for big exports (Ch 26); durable audit (outbox,
  Ch 34); `Idempotency-Key` on `POST /claims` (Ch 10, semantics Ch 25); tail
  latency as a discipline (Ch 30); the JVM contrast (Ch 9). **The Ch 6 edge still
  fronts v0.** See §12 for why the move to v1 is postponed.

## 4. Implementation details

### Files created or modified

| File | What |
|---|---|
| `src/v1/exports.ts` | cursor → NDJSON → (gzip) → `res` under `pipeline()`; caps; cleanup; audit; the naive twin |
| `src/v1/lifecycle.ts` | the drain state machine: `prependListener` request tracking, `track(handler)`, readiness window, deadline, kill grace, exit codes |
| `src/v1/context.ts` | `AsyncLocalStorage` request context |
| `src/v1/lru.ts` | `LruCache` (Map insertion order; hits/misses) |
| `src/v1/piscina-pool.ts` | `createCpuPool(tasks)`: piscina over a generated task module; `run` / `runTransfer` (`move()`) |
| `src/v1/tasks.ts` | self-contained worker tasks: `analyzeBundle` (critical potassium, LOINC 2823-3 > 6.0), `syntheticBundle` |
| `src/v1/fhir.ts` | the three offload modes |
| `src/v1/app.ts` | new routes, ALS wrapper, LRU, planted leaks, export cap, `lifecycle.track` |
| `src/v1/main.ts` | pools, pg pool, lifecycle, `SIGUSR2` snapshot, new env vars |
| `src/v0/app.ts` | `AppLifecycle.track?` (optional; v0 ignores it) |
| `infrastructure/lab/compose.yaml`, `db/lab/*.sql` | lab Postgres + seed |
| `labs/ch08/ex1-export.sh` | Ex 1: streaming vs naive in a 512 MB container |
| `labs/ch08/drain-hammer.ts`, `ex2-drain.sh` | Ex 2: SIGTERM under concurrent load, four scenarios, audit reconciliation |
| `labs/ch08/leak-hunt.ts`, `heap-diff.ts` | Ex 3: three snapshots + a scripted Comparison/Retainers/dominator analysis |
| `labs/ch08/offload-drill.ts` | Ex 4: main vs clone vs transfer, loop delay, unrelated-endpoint latency |
| `tests/v1/ch08-units.test.ts`, `tests/v1/exports.test.ts` | LRU, ALS interleaving, lifecycle (5 cases), FHIR modes, export integration (4 cases) |
| `docs/adr/ADR-008-graceful-shutdown-and-connection-draining.md` | the policy |

### Architecture

```
                       backpressure travels RIGHT → LEFT
 Postgres ──FETCH 500──▶ QueryStream ──rows──▶ toNdjson ──bytes──▶ gzip ──▶ res ──TCP──▶ client
 (lab.encounters,        (objectMode,          (row cap)                     │
  provider_id = session)  hwm 500 rows)                                       ├─ 'close' before finish → cursor.destroy()
                                                                              │   + client.release(err): connection DISCARDED
 AbortSignal.timeout(time cap) ─────────────────────────────▶ pipeline() ─────┘
 every outcome (complete | row-cap | time-cap | client-aborted | shutdown-killed | error)
   └─▶ INSERT INTO lab.audit_events (request_id, actor_id from ALS, detail)

 SIGTERM ─▶ readiness 503 ─(window)─▶ server.close() + closeIdleConnections()
         ─▶ wait: in-flight responses AND tracked handlers ─▶ close piscina/process/pg pools ─▶ exit 0
         └▶ deadline ─▶ mark + destroy ─▶ kill grace (audit) ─▶ bounded close ─▶ exit 1
```

### Non-obvious decisions

- **`client.release(err)` on any pipeline error.** After an abort, the server
  side may still be mid-query. Returning that connection to the pool would hand
  the next caller a connection in an unknown protocol state. Passing the error
  makes `pg` destroy it.
- **Errors after the 200.** Once headers are out, an export cannot become a 500.
  The server destroys the socket so the client sees a *truncated* body (missing
  chunk terminator or gzip trailer), never a silently short "success". This is
  the partial-response trade-off of book §7, and the reason clients must treat
  an export as complete only on a clean end of stream.
- **The provider is the session's.** `?provider_id=` is ignored. A test asks for
  `c-reyes` with `c-okafor`'s cookie and gets only `c-okafor`'s rows.
- **The audit table is append-only**, so tests use per-run request ids instead of deleting rows.
- **"In flight" = handler, not response** (ADR-008). The export's audit
  `INSERT` runs *after* the last byte. Ex 2 showed a force-killed export losing
  its audit row when the pool closed under it.
- **The lifecycle listener is `prependListener`ed.** Registered normally, it
  ran *after* the app handler, and `setHeader('Connection','close')` threw on
  synchronous responses (`/readyz` during the drain). That crashed the process
  mid-drain (Ex 2).
- **piscina gets a generated `.mjs` file** (`os.tmpdir()/pulsely-cpu-tasks-<sha256>.mjs`).
  piscina rejects `data:` URLs. Tasks are self-contained functions whose source
  is written out, which keeps `src/` runnable under both `tsx` and `dist`.
- **`exactArrayBuffer`.** `transfer` only moves a buffer the Buffer owns
  outright. A pooled slice would detach the shared slab under unrelated Buffers,
  so it is copied first (`Buffer.poolSize` is 64 KiB in Node 26; see Ex 3).
- **Lab Postgres on port 5433.** The host's 5432 belongs to the user's
  Postgres.app, which we must not touch. The compose file binds to `127.0.0.1` only.

## 5. How to reproduce

```bash
npm install && npm run build
docker compose -f infrastructure/lab/compose.yaml up -d
PGPASSWORD=devpassword psql -h 127.0.0.1 -p 5433 -U pulsely -d pulsely -f db/lab/ch08_schema.sql -f db/lab/ch08_seed.sql   # ~11 s, ~1 GB
npm test                                    # 82 tests; export tests auto-skip without the lab DB
docker build -t pulsely-lab-ch06 labs/ch06  # curl client image (Ch 6), if not present
sh labs/ch08/ex1-export.sh                  # Ex 1 (~3 min)
sh labs/ch08/ex2-drain.sh                   # Ex 2 (~30 s)
H=/path/outside/repo/heap                   # Ex 3: snapshots NEVER inside the repo
node dist/labs/ch08/leak-hunt.js --mode unbounded-map --requests 3000 --heap-dir $H/map   # also: none, buffer
node --max-old-space-size=8192 dist/labs/ch08/heap-diff.js <s1> <s2> <s3>
node dist/labs/ch08/offload-drill.js --mb 32 --seconds 10 --uploaders 2                  # Ex 4
# manual: DATABASE_URL=postgres://pulsely:devpassword@127.0.0.1:5433/pulsely npm run start:v1
#   curl -H 'Cookie: pulsely_session=sess-okafor' -H 'Accept-Encoding: gzip' localhost:3100/exports/encounters | gunzip | wc -l   # 20000
```

## 6. Verification & results (raw output in `evidence/chapter-08/`)

**Tests:** 82/82 passing, 3× stable (`npm test`; was 70 at Ch 7). `npm run typecheck` is clean.
Ex 1 and Ex 2 evidence was regenerated from the final code. Ex 3 and Ex 4 ran before the
export-concurrency cap was added; that change touches only the export route, which those runs don't use.

### Ex 1: the bounded export (`ex1-export.txt`, Linux container, 512 MB limit)

| Run | Result |
|---|---|
| A. streaming 5,000,000 rows, gzip | RSS 64 MB before; **85–87 MB across all 76 samples of the 157 s export** (cgroup 38–40 MB); HTTP 200, 65.4 MB gzip, **5,000,000 rows** received; audit `complete, rows 5000000, 156680 ms` |
| B. same export, client limited to 1 MB/s | server RSS 87 MB; Postgres session `active / Client / ClientRead`: **Postgres is waiting for Pulsely to ask for the next batch**; audit `client-aborted` after 8 s / 87,657 rows |
| C. naive `db.query` + `join`, default heap | dead in ~1 s: `FATAL ERROR: Ineffective mark-compacts near heap limit … JavaScript heap out of memory`, **exit 133**, `OOMKilled=false` |
| D. naive with `--max-old-space-size=4096` (heap ceiling above the container) | dead in ~1 s: **exit 137, `OOMKilled=true`**: the kernel, not V8 |

C and D are the two ways to die. The V8 heap limit (Node sizes it from the
cgroup limit) gives a V8 fatal error. A heap ceiling above the container's
memory gives the kernel's OOM killer, which is the book's `137`. Exit 133 is
128 + SIGTRAP: on this arm64 container V8's fatal-error path ends in a trap
instruction. (x86-64 typically reports 134/SIGABRT; not measured here.)

### Ex 2: graceful shutdown under load (`ex2-drain.txt`)

16 concurrent exports (each verified row-by-row: exactly 20,000 JSON lines) plus
50 chart reads/s, all routed through a simulated LB that polls `/readyz` every
100 ms. SIGTERM at t = 3 s.

| Scenario | Server log | Exports | Chart reads | Audit |
|---|---|---|---|---|
| A. readiness window 1.5 s, deadline 30 s | `drained 32 request(s) in 1517 ms (16 in flight at the signal, 16 accepted during the readiness window); exit 0` | 48/48 complete, **0 dropped** | 147/147 | 48/48 ✓ |
| B. window 300 ms (shorter than an export) | listener closes with **16 in flight**; `drained 19 request(s) in 1080 ms`; exit 0 | 48/48, **0 dropped** | 146/146 | 48/48 ✓ |
| C. no window, client ignores readiness | `drained 17 …; exit 0` | 48/48 | **57 of 203 refused** after the signal | 48/48 ✓ |
| D. export cap 600 s > deadline 2 s (misconfigured) | startup `[WARNING]`; `force-killed 2 in-flight request(s); their cleanup/audit finished; exit 1` | 2 dropped (by design) | 148/148 | 2/2 ✓ `shutdown-killed` |

### Ex 3: leak hunt (`ex3-leak-hunt.txt`, host, Node 26.5.0, 3,000 distinct URLs per exercise)

| Mode | post-GC heapUsed (snap 1 → 2 → 3) | external (1 → 2 → 3) | three-snapshot survivors | dominator found |
|---|---|---|---|---|
| `unbounded-map` | **9.8 → 24.4 → 38.9 MB** | 3.9 → 3.9 → 3.9 MB | 367,141 objects, 14.9 MB (`Object` 102k, strings 186k) | `Map` via **context `"leakyChartCache"`**, retains 30.8 MB, frees 97.9% of survivor bytes |
| `none` (LRU fix) | 8.3 → 8.4 → 8.5 MB | 3.9 → 3.9 → 3.9 MB | 1,061 objects, 166 KB, all JIT code | none |
| `buffer` | **8.4 → 8.9 → 9.2 MB** | **5.2 → 17.7 → 30.2 MB** (arrayBuffers 1.4 → 13.9 → 26.4) | 3,000 `Buffer` objects worth only **305 KB** + 201 `system / JSArrayBufferData` worth 12.8 MB | `Array` via context `"leakyResponseCopies"` |

Retainer path printed by `heap-diff` for the Map leak:
`(GC roots) → (Stack roots) → … SourceTextModule → Generator → system / Context
→ context "leakyChartCache" → Map → internal "table" → Object (a parsed chart)`.

### Ex 4: offload drill (`ex4-offload.txt`, host, 32 MiB synthetic bundle, 2 uploaders, chart probe every 20 ms, 10 s/phase)

Hand-off cost on the sending thread: `JSON.parse` 110.9 ms · **`structuredClone`(parsed graph) 336.5 ms** · `structuredClone`(32 MiB ArrayBuffer, copied) 21.4 ms · **transferred 0.058 ms**.

| Phase | Bundles | Server analyze p50 | Loop delay p99 / max | Chart read p50 / p99 / max | Chart reads > 100 ms |
|---|---:|---:|---:|---:|---:|
| baseline | 0 | – | 2.7 / 8.7 ms | 3.3 / 5.5 / 8.0 ms | 0 / 461 |
| main (on the loop) | 61 | 149 ms | **207.6 / 308.8 ms** | 91.5 / **308.8** / 391.0 ms | **209 / 452** |
| clone (the trap) | **32** | **622 ms** | **343.6 / 344.9 ms** | 145.4 / **328.7** / 351.0 ms | **294 / 457** |
| transfer | **112** | 157 ms | **4.3 / 9.7 ms** | 1.7 / **21.0** / 24.5 ms | **0 / 450** |

An earlier identical run measured main at loop p99 166.7 ms (chart p99 166.4
ms) and transfer at 2.6 ms (chart p99 11.6 ms). Run-to-run spread is real, and
the ordering never changed.

## 7. Exercise solutions

1. **Bounded export.** Built as above. Flat RSS is shown by sampling
   `/proc/1/status` and the cgroup's `memory.current` every 2 s through a 157 s,
   5M-row export. Disconnect cleanup, row/time/concurrency caps and audit are in
   place, and the naive twin is OOM-killed both ways.
2. **Graceful shutdown + ADR-008.** State machine in `lifecycle.ts`, policy in
   ADR-008: signals, a 30 s deadline tied to the slowest route's cap,
   `terminationGracePeriodSeconds ≥ 45 s`, readiness before close, what is
   force-killed and exit 1, and the `Idempotency-Key` assumption. Validated with
   zero dropped responses and the `drained N request(s) in M ms` line (scenarios A and B).
3. **Leak hunt.** Unbounded `Map` keyed by `req.url` (a cache-busting query
   param makes every key unique). Steady post-GC climb, three snapshots, and
   survivors traced to the `Map` through its retainer path and dominator. Fixed
   by the bounded LRU, which is flat. The Buffer leak climbs in `external` and
   `arrayBuffers` while `heapUsed` stays flat, because backing stores are
   allocated outside the V8 heap and only a small JS wrapper lives inside it.
4. **Offload drill.** The FHIR bundle parse moved to piscina. Loop p99 fell from
   208 ms to 4.3 ms, and the *unrelated* chart read p99 from 309 ms to 21 ms
   (0 reads over 100 ms). Throughput nearly doubled (61 → 112 bundles) because
   4 threads parse in parallel. Feeding the worker the parsed object graph
   (clone) was **slower than not offloading at all**: 622 ms per bundle and the
   loop as blocked as `main`, because the 336 ms structured clone runs on the
   loop. Moving the raw bytes with `transferList` fixed it.

## 8. Common pitfalls (observed)

- **Listener order bit the shutdown.** A `'request'` listener added after
  `createServer(handler)` runs after the handler. Calling `setHeader` there
  throws `ERR_HTTP_HEADERS_SENT` for synchronous responses. The first Ex 2 run
  crashed every server at the first `/readyz` probe after SIGTERM, and 16
  exports were cut. Fixed with `prependListener` plus a `headersSent` guard; a
  regression test fails on the old code.
- **Lost audit rows on forced exit.** The response closed, the drain declared
  victory, `pool.end()` ran, and the export's pending `INSERT` lost the race:
  two exports had each streamed ≈390,000 rows with no audit. Fixed with
  `track(handler)` and the kill grace; regression-tested.
- **A misleading drain log.** The first version counted requests in flight
  *when the listener closed* and printed `drained 0` after serving 16. It now
  counts from the signal.
- **Harness bugs that would have faked results** (each caught by looking at a
  number that didn't make sense):
  - Scenario D first used time cap = deadline − 1 s, so the *time cap* cut the
    exports at 1 s and the backstop never fired.
  - Scenario C first had no open-loop traffic. The client was busy parsing, so
    no request arrived during the drain and the race never happened.
  - The offload drill checked `body.entries`, but the field is `resources`, so
    `undefined === undefined` passed.
  - The "transfer" micro-timing first included a 32 MiB `slice()` copy.
- **Tests vs a single export slot.** A cancelled export holds its slot until the
  server notices. The next test raced it and got 429. Tests now wait for the
  export's audit row, which is written last.
- **Truncated gzip makes `res.text()` reject.** That is the point of a
  row-capped stream; the test reads chunk by chunk.
- **piscina rejects `data:` URLs.** Fixed with a generated temp module.
- **Port 5432 already taken** (Postgres.app). The lab uses 5433.
- From the book, reproduced: `db.query` on a big table is an OOM. Bare
  `.pipe()` leaks on error; we only use `pipeline()`. A global "current request"
  scrambles under concurrency; the ALS test interleaves three chains.

## 9. Engineering trade-offs

- **Drain deadline: 30 s vs ~2 s.** The long one never cuts an in-cap export
  but makes each instance take up to ≈37 s to stop. The short one would match
  interactive p99 but force-kill exports (scenario D). Revisit when exports
  become async jobs (Ch 26).
- **Partial responses vs buffering.** Streaming makes memory flat, but errors
  after the 200 can only truncate. Buffering gives clean errors at the cost of
  O(rows) memory, which is what Ex 1C/D kills.
- **Row/time/concurrency caps** protect the process and the DB but turn big
  exports into 4xx/429 until async jobs exist.
- **Readiness window** costs deploy time (5 s per instance) and buys zero refused requests.
- **Threads (piscina) vs processes (Ch 7).** Threads share memory and allow
  zero-copy transfer. A crash or OOM in a worker thread is still inside our
  process. The process pool isolates but must copy.
- **Transfer detaches.** After `move()`, the request body is gone on the main
  thread. That is fine here and a trap if a later step (e.g. archiving the raw
  bundle) needs it.

## 10. Known limitations

- The audit write is best-effort: failures are logged, not retried. → Ch 34 outbox.
- Heap snapshots on `SIGUSR2` are always enabled. They are owner-only files
  outside the repo, but in production the signal should be gated (Ch 31/34).
- Exports beyond 1,000,000 rows or 25 s are refused or truncated. → async jobs, Ch 26.
- The export cap is per process, not global. → distributed rate limiting, Ch 11/21.
- v0's framer still re-`concat`s per chunk (O(n²)). v1's body reader collects
  chunks and concatenates once; v0 stays the Part I artifact.
- No CPU profiles taken. The book's profiling toolchain (`--cpu-prof`, flame
  graphs) is described, not exercised. Ch 30 measures tail latency for real.

## 11. ADRs

- **[ADR-008](../adr/ADR-008-graceful-shutdown-and-connection-draining.md)**:
  graceful-shutdown & connection-draining policy (new).

## 12. Differences from the book

- **Exit code of the naive export.** The book says "watch it OOM (exit 137)".
  With Node 26 in a 512 MB container the *default* heap limit is below the
  container limit, so V8 aborts first (exit 133 on arm64). 137 appears only when
  the heap ceiling exceeds the container (Ex 1D). That is the misconfiguration
  to avoid, and it is also what older, cgroup-unaware Node versions did by default.
- **"Buffers are invisible in the heap view".** True for `heapUsed` and the V8
  heap statistics. Current V8 heap snapshots *do* list backing stores, as
  `native: system / JSArrayBufferData` nodes. What hides them in a snapshot is
  that each `Buffer` object's own (shallow) size is ≈100 bytes. Also, Node 26's
  `Buffer.poolSize` is **64 KiB** (was 8 KiB), so 4.3 KB copies are slices of
  shared slabs (201 backing stores for 3,000 Buffers). Retaining one small slice
  pins its whole slab.
- **Book erratum.** In the pitfall "Kubernetes SIGKILLs you mid-drain", the
  *Fix* line reads "`terminationGracePeriodSeconds` ≤ your drain deadline". That
  is the *cause*; the fix (next sentence, and ADR-008) is strictly greater.
- **DevTools → script.** The book finds the retainer in Chrome DevTools. This
  run is autonomous, so `labs/ch08/heap-diff.ts` does the same Comparison
  (stable object ids), Retainers (shortest non-weak path) and dominator
  (retained size by removal) from the `.heapsnapshot` files.
- **Additions beyond the book's sketch,** found necessary by Ex 2: tracking
  handlers (not just responses), the kill grace, and bounding resource close on
  the forced path.
- **The edge still fronts v0** (Ch 7 planned the switch here). v1 has no TLS
  listener, and ADR-006 requires re-encryption on the internal hop. Adding one
  to a `node:http` service that Ch 13 replaces with Express would be churn. The
  switch moves to the Express service (Ch 13). ADR-008's readiness window is
  already sized to that edge's health checks.
- **Postgres borrowed on credit** (see §3); data source only, in a `lab` schema.
