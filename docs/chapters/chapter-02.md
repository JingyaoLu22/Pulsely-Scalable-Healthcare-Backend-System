# Chapter 2: The Server as a Process: Sockets, Ports & the Accept Loop

> **Book source:** `references/handbook/docs/part-1-foundations/ch02-server-as-a-process.md` · **Tag:** `chapter-02`
> **Pulsely stage:** **v0**, a raw TCP server that parses HTTP/1.1 by hand. No framework, not even `node:http`.

## 1. Learning objectives

- See a server as **a process holding a listening socket in an accept loop**,
  and keep the **listening socket** (one, passive, "the host") separate from the
  **connection sockets** (many, carry bytes, "the tables").
- Explain the **5-tuple** and why thousands of clients can share port 3000.
- Treat HTTP/1.1 as **a byte format we agree on**: frame the river of bytes by
  hand (request line, headers, CRLFCRLF, exactly `Content-Length` body bytes).
- Hold the framing invariants: the **body length is never guessed**,
  **ambiguous framing is rejected**, and **responses go out in request order**.
- Know why `Content-Length` counts **bytes**, not string length.
- Recognize the floor-level hazards: slowloris, unbounded bodies, `EADDRINUSE`,
  `ECONNRESET` crashes, fd exhaustion.

## 2. Core concepts (in my own words)

- **Why a server stays alive.** It holds an open listening socket that the
  runtime knows may receive a connection. Close it and `main` falls through.
- **socket() → bind() → listen(backlog) → accept().** `bind` is where
  `EADDRINUSE` happens. `listen` makes you *reachable*. `accept` actually
  *services* a client. **Listening ≠ accepting**: the kernel completes the
  handshake into the accept queue even if your loop is wedged, which is how a
  health check can be green while users get 502s.
- **The accept loop is an event in Node.** `net.createServer(cb)` calls `cb`
  once per accepted connection socket.
- **A `'data'` event is an arbitrary slice of the stream**: half a header, one
  and a half requests, or a single byte. Accumulate, then frame.
- **Keep-alive** = don't hang up the pipe. It only works if both sides agree,
  byte for byte, where each message ends.
- **Request smuggling** happens when two parsers in a chain disagree about where
  a request ends (TE vs CL, duplicate CLs, bare LF, obs-fold). The defense is
  *one framing rule, reject ambiguity*.
- **Availability is a finite resource you defend.** A slowloris client pins an
  fd and a slot at ~0% CPU. Timeouts must be measured from the request's
  *first byte*.

## 3. What exists / what changes / what stays deferred

- **Existed:** docs only (Ch 0–1).
- **This chapter adds:** the Node/TypeScript toolchain from Appendix A
  (`typescript`, `tsx`, `@types/node`, `vitest`, dev-only), **Pulsely v0**
  (`src/v0/`), the exercise labs (`labs/ch02/`), 33 automated tests, and ADR-002.
- **Deliberately deferred (the book's own sequencing):**
  - TLS: ADR-002 records the decision; Nginx terminates TLS in **Ch 6**.
  - Graceful `SIGTERM` drain: Ch 3 Exercise 5 previews it, and Ch 8 owns it.
  - `Transfer-Encoding: chunked`: v0 answers **501** (one framing rule only).
  - Durable state, auth, audit, tenancy, input validation: Parts IV and VI, Ch 9.
    v0 is *intentionally unsafe*. It trusts the vital's field types and keeps
    state in memory.
  - Output backpressure (`socket.write()` returning `false`): Ch 5.

## 4. Implementation details

### Files created

| File | Purpose |
|------|---------|
| `package.json`, `tsconfig.json` | Appendix A toolchain: ESM, `nodenext`, `strict`; scripts `start:v0`, `test`, `typecheck` |
| `src/v0/http1.ts` | **The framer and serializer**: `tryParseRequest`, `serializeResponse`, `HttpError`, limits |
| `src/v0/server.ts` | `net.createServer` accept loop, per-connection buffer, in-order responses, the three timeouts, socket error handling |
| `src/v0/app.ts` | Routes: `GET /`, `GET /patients/:id`, `GET`/`POST /patients/:id/vitals` |
| `src/v0/store.ts` | In-memory synthetic patients (`José Muñoz`, `Zoë Okafor`, `Wei Chen`) and vitals |
| `src/v0/main.ts` | Entry point; env overrides for port, host, limits, and timeouts |
| `labs/ch02/01-echo-server.ts` | Exercise 1: raw TCP echo with `data`/`end`/`error`/`close` logging |
| `labs/ch02/02-parse-print.ts` | Exercise 2: logs every `data` event and prints the framed request |
| `labs/ch02/03-break-it.ts` | Exercise 4 attack client: `short-body`, `slowloris`, `utf8-request`, `utf8-response` |
| `labs/ch02/04-buggy-length-server.ts` | Exercise 4(c): a *deliberately wrong* `string.length` server |
| `tests/helpers/raw-client.ts` | Raw-socket test client that frames responses by `Content-Length` |
| `tests/v0/http1.test.ts` | 18 parser/serializer unit tests |
| `tests/v0/server.test.ts` | 15 real-socket integration tests |
| `docs/adr/ADR-002-terminate-tls-at-reverse-proxy.md` | ADR-002 |
| `docs/chapters/evidence/chapter-02/*` | Raw output of every experiment below |

### Architecture

```
                    Pulsely v0 process (one thread, one accept loop)
 client ──TCP──▶ ┌──────────────────────────────────────────────────────────────┐
                 │ LISTENING socket 0.0.0.0:3000 ── accept() per connection ──┐ │
                 │                                                             ▼ │
                 │ connection socket ─ 'data' ─▶ buffer += chunk               │ │
                 │                               │                              │
                 │                  ┌────────────▼─────────────┐  HttpError     │
                 │                  │ tryParseRequest(buffer)  ├──────────────▶ 4xx/5xx + close
                 │                  └──┬──────────────┬────────┘                │
                 │               null  │              │ frame (totalBytes)      │
                 │      (wait, arm     │              ▼                          │
                 │       timers)       │   buffer = buffer.subarray(totalBytes)  │
                 │                     │   res = app(request)   (sync handler)   │
                 │                     │   socket.write(serialize(res))          │
                 │                     │   keepAlive ? loop : end()              │
                 └──────────────────────────────────────────────────────────────┘
```

**Connection timers** (any set to 0 is disabled):

```
 accept ──▶ [IDLE] ── first byte ──▶ [HEAD] ── CRLFCRLF ──▶ [BODY] ── CL bytes ──▶ respond ──▶ [IDLE] …
            keepAliveTimeout          headersTimeout                                 (keep-alive)
            → quiet end()             → 408 + close
                                      ◀──────────── requestTimeout → 408 + close ──────────▶
            (headers/request clocks start at the request's FIRST byte and are never reset per byte)
```

### Code walkthrough (non-obvious decisions)

1. **`tryParseRequest` returns `null` until the message is complete, and
   throws `HttpError` for bytes that can never be valid.** After a framing
   error we no longer know where the next request starts, so the server
   answers and **closes**. It never tries to resync.
2. **Limits are enforced before buffering.** A head that has already passed
   `maxHeaderBytes` without a CRLFCRLF throws 431 immediately. A declared
   `Content-Length` over `maxBodyBytes` throws 413 as soon as the head is parsed,
   before any body byte is read.
3. **Stricter than the book's snippet.** The book's parser `continue`s past a
   header line with no colon. v0 rejects it, along with whitespace before the
   colon, obs-fold continuation lines, bare CR/LF/NUL inside a line, duplicate
   `Host`, a missing `Host` on HTTP/1.1, conflicting duplicate `Content-Length`,
   and non-digit `Content-Length` (`-1`, `1, 1`). Each of these is a known
   disagreement point between parsers in a proxy chain. Identical duplicate
   `Content-Length` values are tolerated (RFC 9110 allows it).
4. **The head is decoded as `latin1`**, not `ascii`, so every byte maps to
   exactly one char and nothing is silently altered. Bodies stay `Buffer`s, and
   the vitals handler decodes them with a *fatal* UTF-8 decoder so invalid UTF-8
   becomes a 400, not U+FFFD in a chart.
5. **The serializer owns framing.** It computes `Content-Length` from the
   encoded `Buffer`, writes `Connection`, and refuses handler-set
   `Content-Length`/`Connection`/`Date`/`Transfer-Encoding` and any CR/LF in
   header values (response splitting).
6. **The header timeout is measured from the first byte, never reset.** An
   inactivity timer that resets on each byte is useless against slowloris, which
   always sends *something*. The integration test trickles a byte every 50 ms and
   still gets the 408 at about 300 ms.
7. **Handlers are synchronous**, so responses on a pipelined connection are
   trivially in order. The comment in `app.ts` flags that async handlers would
   need a per-connection response queue (which `node:http` provides in Ch 7).
8. **Trust touches even in v0.** `patientId` comes from the URL, and `id` and
   `recordedAt` come from the server. Named fields are copied, never `...body`.
   Field *types* are still unchecked, as Ch 9 expects.

## 5. How to reproduce

```bash
npm install
npm test                      # 33 tests (parser + real-socket integration)
npm run typecheck

npm run start:v0              # Pulsely v0 on 0.0.0.0:3000
curl -sv http://localhost:3000/
curl -s http://localhost:3000/patients/p-1001
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"type":"heart_rate","value":72,"unit":"bpm"}' http://localhost:3000/patients/p-1001/vitals
printf 'GET /patients/p-1003 HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' | nc localhost 3000

# Exercise rungs
npx tsx labs/ch02/01-echo-server.ts          # :4000
npx tsx labs/ch02/02-parse-print.ts          # :4001
npx tsx labs/ch02/04-buggy-length-server.ts  # :4002 (deliberately wrong)

# Break it: protections OFF, then ON
PULSELY_HEADERS_TIMEOUT_MS=0 PULSELY_REQUEST_TIMEOUT_MS=0 PULSELY_KEEPALIVE_TIMEOUT_MS=0 npm run start:v0
npx tsx labs/ch02/03-break-it.ts short-body 3000 8
npx tsx labs/ch02/03-break-it.ts slowloris 3000 8
npx tsx labs/ch02/03-break-it.ts utf8-request 3000 2
npx tsx labs/ch02/03-break-it.ts utf8-response 4002     # against the buggy server
PULSELY_HEADERS_TIMEOUT_MS=3000 PULSELY_REQUEST_TIMEOUT_MS=5000 npm run start:v0   # then re-run
```

## 6. Verification & results (actual output, see `evidence/chapter-02/`)

**Automated tests:** `vitest-run.txt`, **33/33 passed**, and 5/5 repeated runs
were green (the timing tests are stable).

| Check | Evidence file | Result |
|-------|---------------|--------|
| Echo server, accept/data/end/close logged | `ex1-echo-*.{txt,log}` | Two writes 0.5 s apart arrived as **two `data` events (10 + 9 bytes)** on one connection |
| Request "typed slowly" | `ex2-parse-print-server.log` | **3 data events (56 + 67 + 17 bytes)**, framed only after the 3rd; `HOST`/`content-type` lower-cased; `totalBytes: 140` |
| `curl -v` framing | `ex3-curl.txt` | `HTTP/1.1 200 OK`, `Content-Type: application/json`, `Content-Length: 33`, `Connection: keep-alive`; the second URL shows *"Reusing existing http: connection"* |
| Pipelining (one `nc` write, two requests) | `ex3-pipelining.txt` | Both answered **in order**; the second carries `Connection: close` and the socket closes |
| 5-tuple | `ex3-five-tuple.txt` | `lsof`: one `TCP *:3000 (LISTEN)` (fd 23) and two `ESTABLISHED` connection sockets (fds 18, 20) differing only by source port **51924 vs 51925** |
| `EADDRINUSE` | `ex3-eaddrinuse.txt` | A second instance prints `EADDRINUSE … 0.0.0.0:3000` and exits 1; `lsof -sTCP:LISTEN` names the holder pid |
| Restart through TIME_WAIT | `ex3-time-wait-restart.txt` | With **4 server-side TIME_WAIT** sockets on :3000, an immediate restart **binds fine** and serves. libuv sets `SO_REUSEADDR` on Unix by default |
| Bind address | `ex3-curl.txt` | curl tried `[::1]:3000` first and got **Connection refused**, because `0.0.0.0` is IPv4-only |

**Exercise 4: break it, before and after.**

| Attack | Protections OFF (`*_TIMEOUT_MS=0`) | Protections ON |
|--------|------------------------------------|----------------|
| (a) `Content-Length: 50`, 11 body bytes | **Still waiting after 8 s.** Server pid 7206 at **0.0 % CPU**, connection `ESTABLISHED`; closed only when the client gave up | **`408` at +5.00 s** (`requestTimeoutMs=5000`), then close |
| (b) slowloris, 1 byte/s, never finishes the head | **Connection held for the full 8 s**, one fd pinned, 0.0 % CPU | **`408` at +3.00 s** even though bytes kept arriving (`headersTimeoutMs=3000`) |
| (c1) request body `José Muñoz…`, CL = `string.length` (62 vs 64 bytes) + pipelined `GET /` | v0 frames exactly 62 bytes: **400 `body must be valid UTF-8 JSON`**. The 2 leftover bytes `"}` prefix the next request line, giving **400 `invalid method`** and a close. The innocent `GET /` is **never answered** (desync) | Same, by design. The *client* is buggy; the server's job is to stay byte-exact and refuse garbage, which it does |
| (c2) response with CL = `string.length` (buggy lab server) | `Content-Length: 79` for an 81-byte body. curl shows JSON **truncated** at `"1958-03-14`. On a pipelined connection, response #2's status line becomes **`"}HTTP/1.1 200 OK`** (desync) | Correct v0: **`Content-Length: 81`**, both pipelined bodies parse |
| Body cap | n/a | `Content-Length: 5000000000` gives **`413` immediately**; no body is read |

## 7. Exercise solutions

**Ex 1–3** are the code and evidence above. Here are the **mechanisms Ex 4
asks for**, derived from the framing invariants:

- **(a) Short body, so the request hangs.** The body-length invariant says the
  server must not respond before `Content-Length` bytes arrive. With 39 bytes
  missing, `tryParseRequest` keeps returning `null`, correctly. Nothing is
  wrong with the parser. What's missing is a *deadline*, so the connection waits
  forever and pins an fd. **Fix:** a request timeout from the first byte (408 +
  close).
- **(b) Slowloris, so the connection is pinned at ~0% CPU.** The head never
  reaches CRLFCRLF, so nothing is ever parsed. Each trickled byte is "progress"
  to a naive inactivity timer. N such clients exhaust connection capacity
  (fds, slots) without using CPU or memory: availability attacked directly.
  **Fix:** a header-read timeout anchored at the request's first byte. The
  proxy-buffering half of the defense comes in Ch 4/6.
- **(c) UTF-8 length, so truncation and desync.** `string.length` counts UTF-16
  code units, but `Content-Length` must count bytes on the wire. `é` and `ñ` are
  2 bytes in UTF-8, so the declared length is 2 too small. The receiver reads
  2 bytes too few, so the body is truncated (corrupt PHI), and on keep-alive
  those 2 bytes become the start of the next message, so every later message is
  mis-framed. **Fix:** always derive `Content-Length` from the encoded `Buffer`.
- **Ex 4 fixes added:** a body-size cap (413 before buffering), a header-read
  timeout, and also the request and keep-alive idle timeouts that §5 lists.
- **ADR-002:** `docs/adr/ADR-002-terminate-tls-at-reverse-proxy.md`. The
  reversal condition: the internal network can no longer be treated as trusted
  (zero-trust/multi-tenant/compliance mandate). Then re-encrypt to the app
  with mTLS.

## 8. Common pitfalls (seen for real in this chapter)

- **One `data` event ≠ one request.** Ex 1/2 show requests split across 2–3
  events; the tests deliver a request one byte per write.
- **`Content-Length` from `string.length`.** Reproduced in both directions in (c1)/(c2).
- **Responding before the full body.** v0 refuses, and that is exactly why (a)
  hangs without a deadline.
- **No socket `'error'` handler.** The RST test (`resetAndDestroy()`) confirms
  the process survives and serves the next client.
- **Binding the wrong address.** `0.0.0.0` is IPv4-only, so curl's `::1`
  attempt was refused (harmless here because it fell back to 127.0.0.1). In a
  container, `127.0.0.1` would refuse *everything*.
- **`EADDRINUSE`: "just change the port".** No. `lsof -nP -iTCP:3000
  -sTCP:LISTEN` names the real holder.

## 9. Engineering trade-offs

- **Hand-rolled vs `node:http` vs a framework.** Raw is purely pedagogical
  here. Every edge case above is ours to get right, which is exactly why
  production uses a hardened server (Ch 7 onward).
- **Rejecting chunked (501) vs implementing it.** Implementing chunked decoding
  adds a second framing rule and its edge cases (chunk extensions, trailers,
  size overflow). v0's clients (curl, our tests) send `Content-Length`, so one
  rule is simpler and safer. I would reverse this if a real client streamed
  uploads; Ch 7's `node:http` handles chunked for us.
- **Timeout values.** Defaults are 10 s headers, 30 s request, and 5 s idle
  (similar in spirit to Node's `headersTimeout`/`requestTimeout`/
  `keepAliveTimeout`). Shorter timeouts shed slow attackers sooner but can cut
  off legitimate clients on bad networks (an RPM device on a dying cellular
  link, Ch 4). This is a policy knob, which is why it is configurable.
- **Strict parsing.** Rejecting obs-fold, bare LF, and whitespace before the
  colon may refuse some sloppy legacy clients. That is the price of never
  disagreeing with a proxy about message boundaries.
- **`Buffer.concat` per data event** is O(n²) for a request delivered in many
  tiny chunks. It is acceptable because the head is capped at 16 KiB and the
  body at 1 MiB.

## 10. Known limitations (deliberate unless noted)

- No TLS (Ch 6), no graceful shutdown (Ch 3/8), no chunked bodies (501).
- **In-memory state**: lost on restart, and *divergent across instances*. Ch 6
  runs two instances behind a proxy and will expose this (the Ch 1 statelessness
  pitfall).
- No authentication or authorization, no audit, no tenancy. Every caller sees
  every patient.
- Vital fields are stored without type checks (`"value": "72"` passes). Ch 9.
- Ad-hoc `{ "error": … }` bodies. Ch 10 replaces them with problem+json.
- **Output backpressure is ignored.** A client that pipelines many requests and
  never reads can grow the socket's write buffer without bound (a slow-read
  attack). Ch 5 exercises `write() → false` / `'drain'`.
- No max-connections cap. Ch 3 reproduces `EMFILE`.
- IPv4 only (`0.0.0.0`); set `HOST=::` for dual-stack.

## 11. ADRs

- **ADR-002: Terminate TLS at a reverse proxy, not in the app process.**
  Accepted. Implemented in Ch 6.

## 12. Differences from the book

- **Additions beyond the book's snippets** (all within the chapter's own text):
  request and keep-alive idle timeouts (listed in §5) on top of the header
  timeout and body cap that Ex 4 requires; a 431 header-size cap and
  request-line validation (§8 "cap header size, validate the request line");
  the stricter header rules in §4 item 3.
- **Routes:** besides `GET /` (book §4), v0 serves `GET /patients/:id` and
  `GET`/`POST /patients/:id/vitals`, per the Part I brief (*"`POST` a vital,
  `GET` a patient"*).
- **`SO_REUSEADDR`:** the book says to enable it. Node/libuv already sets it on
  Unix listening sockets, and we verified a restart through TIME_WAIT binds
  fine. In Node, `EADDRINUSE` in practice means a *live* holder.
- **"Use `nc` and type slowly"** was done with timed `printf … ; sleep 1` pipes
  into `nc`, so the result is reproducible and recorded.
- **Tooling:** Node 26 / TypeScript 7 / vitest 5 (book: Node ≥ 20). Only dev
  dependencies were installed. The runtime libraries in Appendix A (`pg`,
  `ioredis`, …) wait for their chapters.
