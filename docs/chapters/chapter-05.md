# Chapter 5: Networking I: IP, TCP/UDP, Sockets, DNS

> **Book source:** `references/handbook/docs/part-1-foundations/ch05-networking-i-ip-tcp-dns.md` · **Tag:** `chapter-05`
> **Pulsely stage:** v0, now honouring **TCP backpressure** (`socket.write() === false`) so a slow-reading client can't inflate its memory.

## 1. Learning objectives

- See the network as a **stack of illusions**. IP is best-effort "where". TCP
  manufactures "arrived, in order, intact". UDP is "IP with ports".
- Treat the **5-tuple** as a flow's identity (kernel demux, NAT, load balancers)
  and a connection as **a state machine held in two kernels**, not a pipe.
- Read a packet capture: handshake, data, teardown, the **active closer** and its
  **TIME_WAIT**.
- Explain **flow control** (receive window → backpressure), **congestion
  control** (cwnd, throughput ≈ window / RTT), and TCP head-of-line blocking.
- Know DNS as a **hierarchical, cache-driven, eventually consistent** system
  whose only consistency knob is **TTL**.
- Attribute latency to a **bucket** (DNS, handshake, app, transfer), and tell
  *refused* (RST) from *timed out* (dropped SYN) from *reset* (mid-stream RST).

## 2. Core concepts (in my own words)

- **Envelopes.** Link frame ⊃ IP packet ⊃ TCP segment ⊃ payload. Each layer reads
  only its own header.
- **TCP is a byte stream with no message boundaries.** That is why Ch 2's framer
  exists.
- **Handshake = 1 RTT** of pure setup (3 messages, because each direction must
  be proven and its sequence numbers synchronized). Connection reuse removes it.
- **TIME_WAIT is held by whoever closes first**, for ~60 s on Linux (it covers a
  lost final ACK and stray old duplicates). It is correct behaviour, but under
  connection churn it exhausts ephemeral ports (`EADDRNOTAVAIL`). The fix is
  pooling and keep-alive, not a sysctl.
- **Backpressure is TCP's receive window surfacing in your code.** A slow
  reader's buffer fills, it advertises `win 0`, the sender's kernel stops, and
  Node returns `false` from `write()`. Honour it, or buffer the world in RAM.
- **DNS:** stub → recursive resolver → root → TLD → authoritative, all cached by
  TTL. There is no invalidation, so "resolved once at boot" ignores failover
  forever. Node's `dns.lookup` (OS path, `/etc/hosts`, thread pool) and
  `dns.resolve` (a real query) can disagree.
- **Refused** = RST, nothing listening. **Timed out** = SYN silently dropped
  (firewall). **Reset** = RST mid-stream.

## 3. What exists / what changes / what stays deferred

- **Exists:** v0 with framing, timeouts, linger close, graceful drain, three-meter
  stats.
- **This chapter changes v0:** **output backpressure**. When `socket.write()`
  returns `false`, v0 stops answering pipelined requests *and* stops reading
  (`pause`) until `'drain'`. A client that never drains is cut off by the
  request timer. `PULSELY_BACKPRESSURE=0` reproduces the old behaviour for the
  before/after measurement. This closes a limitation logged in Ch 2.
- **Labs added:** a Linux lab image with tcpdump/tshark/dig/ss/curl; a **mock DNS
  hierarchy** (CoreDNS root, `.health` TLD and `pulsely.health` authoritative,
  plus an Unbound recursive resolver, on a private Docker network); a
  backpressure sender/receiver; a slow-reader attack client; a CIDR calculator
  used to *check* hand answers.
- **Deferred:** TLS, HTTP/2/3, and load balancers (Ch 6); connection pooling to
  real downstreams (Part IV onward); kernel tuning (only after pooling, per the
  book).

## 4. Implementation details

### Files created or modified

| File | Purpose |
|------|---------|
| `src/v0/server.ts` | **Output backpressure**: `awaitingDrain`, `pause()` on `write() === false`, `resume()` + `drain()` on `'drain'`; `respectBackpressure` option |
| `src/v0/main.ts` | `PULSELY_BACKPRESSURE=0` env switch |
| `tests/v0/lifecycle.test.ts` | Backpressure test: 2,000 pipelined requests for 16 KiB responses from a non-reading client. The handler count must stall below 2,000, then catch up in order |
| `labs/ch05/Dockerfile` | Lab image (Node 26, tcpdump, tshark, dnsutils, iproute2, curl) |
| `labs/ch05/dns/*` | Mock DNS: zone files, CoreDNS Corefiles, Unbound config + root hints, `compose.yaml`, resolver image |
| `labs/ch05/ex1-capture.sh` | Ex 1: two captures (client closes / server closes) + `ss` + tshark "Follow TCP Stream" |
| `labs/ch05/ex2-dns.sh`, `ex2-dns-run.sh` | Ex 2: cache hierarchy, `dig +trace`, TTL countdown, rotation, `dns.lookup` vs `dns.resolve4` |
| `labs/ch05/cidr.ts`, `tests/labs/cidr.test.ts` | Ex 3: subnet arithmetic that checks the hand answers |
| `labs/ch05/backpressure.ts`, `slow-reader.ts`, `ex4-backpressure.sh` | Ex 4: respected vs ignored backpressure, raw and against v0 |

### The v0 backpressure change

```
 drain loop: frame request → app(request) → flushed = socket.write(response)
     flushed === true  → next pipelined request
     flushed === false → awaitingDrain = true; socket.pause(); break
                           (stop PRODUCING responses and stop READING requests:
                            TCP flow control now pushes back on the client)
 'drain'            → awaitingDrain = false; socket.resume(); drain()
 client never drains → buffered requests keep the request timer armed → 408 + hang-up
```

## 5. How to reproduce

```bash
npm test && npm run build
docker build -t pulsely-lab-ch05 labs/ch05
docker build -t pulsely-lab-unbound -f labs/ch05/dns/Dockerfile.unbound labs/ch05/dns

# Ex 1 and Ex 4 (one lab container; pcaps are written to the evidence folder)
docker run -d --name pulsely-ch05 -v "$PWD":/pulsely:ro \
  -v "$PWD/docs/chapters/evidence/chapter-05":/out pulsely-lab-ch05 sleep infinity
docker exec pulsely-ch05 sh /pulsely/labs/ch05/ex1-capture.sh
docker exec pulsely-ch05 sh /pulsely/labs/ch05/ex4-backpressure.sh
docker rm -f pulsely-ch05

# Ex 2 (mock DNS hierarchy)
sh labs/ch05/ex2-dns-run.sh
(cd labs/ch05/dns && docker compose down)

# Ex 3
npx vitest run tests/labs/cidr.test.ts
```

## 6. Verification & results (raw output in `evidence/chapter-05/`)

**Tests:** 45/45 (3× repeated). The new backpressure test was confirmed to
**fail on the pre-fix code** (`expected 2000 to be less than 2000`).

### Ex 1: a real connection, annotated (`ex1-capture.txt`, `client-closes.pcap`, `server-closes.pcap`)

`curl` → v0 `GET /patients/p-1001` (the v0 "chart" endpoint), absolute sequence numbers:

```
.688312  C:37782 → S:3000  [S]    seq 1479512359, win 65495, mss 65495, wscale 7   ← SYN        ┐
.688350  S:3000 → C:37782  [S.]   seq 2896137860, ack 1479512360                    ← SYN-ACK    │ handshake:
.688378  C:37782 → S:3000  [.]    ack 2896137861                                    ← ACK        ┘ 66 µs (loopback RTT)
.688590  C → S             [P.]   seq 1479512360:1479512453, length 93               ← HTTP request bytes
.688602  S → C             [.]    ack 1479512453                                     ← kernel ACKs the request at once
.693324  S → C             [P.]   seq 2896137861:2896138074, length 213              ← HTTP response (4.7 ms later = the
                                                                                         APP bucket: first request, cold JIT)
.693345  C → S             [.]    ack 2896138074
.693506  C → S             [F.]   ← FIN from the CLIENT: curl is the ACTIVE CLOSER
.694310  S → C             [F.]   ← server's FIN (passive close: CLOSE_WAIT → LAST_ACK)
.694334  C → S             [.]    ← final ACK; the client enters TIME_WAIT
ss -tan state time-wait: 127.0.0.1:37782 → 127.0.0.1:3000        (TIME_WAIT on the CLIENT's ephemeral port)
```

- Every sequence/ack pair checks out: the SYN consumes one sequence number
  (`ack = seq+1`), the request advances the client's sequence by 93, and the
  response advances the server's by 213.
- **tshark "Follow TCP Stream"** reassembles both directions. The body shows
  `Jos.. Mu..oz`: tshark's ASCII view prints **two dots per accented
  character**, the two UTF-8 bytes of `é` and `ñ` on the wire. That is Ch 2's
  byte-length lesson, seen in a packet trace.
- **Capture 2, a client that waits for the server's FIN:** v0 sends the first
  `[F.]` (`S:3001 → C:38972`), and `ss` shows **TIME_WAIT on `127.0.0.1:3001`**,
  the *server* side.
- **Race finding** (`ex1-capture-curl-race.txt`, `curl-connection-close-race.pcap`):
  with `curl -H 'Connection: close'`, **curl still FIN'd first**, 0.4 ms before
  v0. The active closer is simply whoever sends FIN first. curl closes the
  instant the declared body is complete, one event-loop turn before v0's
  `end()`. (The macOS run in Ch 2 went the other way 4/5 times.)

### Ex 2: DNS resolve and rotate (`ex2-dns.txt`)

Mock hierarchy: root `10.53.0.2` → `.health` `10.53.0.3` → `pulsely.health`
`10.53.0.4`; Unbound resolver `10.53.0.10`. The resolver's **upstream** packets
get +20 ms (netem on `dst 10.53.0.0/29`), so each iterative hop is visible.

| Lookup through the resolver | Query time | Why |
|---|---|---|
| `api.pulsely.health`, cold cache | **86 ms** | ≈4 upstream round trips: root priming, root → referral, TLD → referral, authoritative |
| `portal.pulsely.health` (new name, same zone) | **21 ms** | delegations to `.health` and `pulsely.health` already cached → **1** hop |
| `api.pulsely.health` again, +5 s / +10 s / +15 s | **1 ms** | cache hit; **TTL 55 → 50 → 45** (from 60) |

- **`dig +trace @10.53.0.2`:** `. NS a.root-servers.lab` → (from root)
  `health. NS a.nic.health` → (from TLD) `pulsely.health. NS ns1.pulsely.health`
  → (from auth) three `A` records, TTL 60.
- **Round-robin:** the order changes between queries. Over **300 queries the
  first address was 95 / 111 / 94** for `.10 / .11 / .12`. That is distribution
  without health awareness, and a client that caches one answer pins to it.
- **`dns.lookup` → `127.0.0.1`** (from `/etc/hosts`) while **`dns.resolve4` →
  `203.0.113.10–.12`** (from the DNS server, with TTL). Same name, two answers.
- First-run lesson: my first "cold" lookup cost only 1 hop, because `dig +trace`
  had resolved the nameserver *names* through the same resolver and warmed its
  delegation cache. That is the cache hierarchy doing its job, and the reason
  the measured sequence above runs first.

### Ex 3: subnet math (by hand; verified by `tests/labs/cidr.test.ts`)

See §7. 4/4 assertions pass.

### Ex 4: backpressure (`ex4-backpressure.txt`)

A producer makes 8 fresh 64 KiB chunks every 10 ms (~51 MB/s); the receiver
consumes 2 MB/s.

| t | **respects** `false`: written / left process / RSS | **ignores** `false`: written / left process / `writableLength` / RSS |
|---|---|---|
| 1 s | 9.5 MB / 9.4 MB / 57.6 MB | 41 MB / **6.5 MB** / 34.5 MB / 84 MB |
| 4 s | 14.1 / 14.1 / 63.0 | 164 / **6.6** / 157.4 / 208.6 |
| 8 s | 21.8 / 21.7 / **65.9 MB** | 324.5 / **6.6** / 317.9 / **370.1 MB** |

- Respecting: `write()` returned `false` 11 times with 10 `'drain'` events, and
  `writableLength` stayed ≤ 0.1 MB.
- Ignoring: `false` was returned (and ignored) **5,148** times. Only 6.6 MB ever
  left the process. The rest sat in the sender's memory.
- **The kernel's view at t ≈ 4 s** (`ss -tmn`): receiver `Recv-Q 2.2 MB` (unread
  by the slow app, `rb` ≈ 2.4 MB), sender `Send-Q 3.9 MB` (unacknowledged).
  tcpdump caught the receiver advertising **`win 0`**: flow control, live.
- **Applied to Pulsely v0.** A slow reader pipelines 200,000 `GET /patients/p-1001`
  and never reads:

| | v0 read | v0 RSS | v0 `external` | the client |
|---|---|---|---|---|
| `PULSELY_BACKPRESSURE=0` (pre-Ch 5) | all **200,000** | 64 → **247 MB** | 2.8 → **84 MB** | finished writing everything |
| default (Ch 5) | stopped early | 57 → **69 MB** | **flat 3.9 MB** | its own writes **stalled** (`clientStillBuffering: true`) |

The pressure travelled back to the slow party, and the server stayed flat.

## 7. Exercise solutions

**Ex 1:** annotated above. The client's handshake is SYN / SYN-ACK / ACK. The
request and response bytes are recovered by "Follow TCP Stream". The teardown is
FIN / FIN / ACK with the **active closer = the first FIN** (client in capture 1,
server in capture 2), and that side shows up in `ss -tan state time-wait`.

**Ex 2:** done against a mock zone, with every claim observed: the delegation
walk, TTL countdown, rotation, the cost of a cold resolve vs a warm one, and the
lookup/resolve disagreement.

**Ex 3, by hand: `10.20.0.0/22`**
- Host bits = 32 − 22 = **10** → 2¹⁰ = **1,024** addresses.
- Mask: 22 ones = 8 + 8 + 6 → **255.255.252.0** (third octet `11111100` = 252).
- **Network address `10.20.0.0`** (third octet 0 AND 252 = 0).
- 1,024 addresses = 4 × 256, so the third octet spans 0..3 → **broadcast
  `10.20.3.255`**.
- **Range `10.20.0.0`–`10.20.3.255`; usable `10.20.0.1`–`10.20.3.254` = 1,022 hosts.**
- Which share the subnet? AND the third octet with 252:
  `10.20.3.200` → 3 & 252 = 0, **same subnet, talks directly**;
  `10.20.2.17` → 2 & 252 = 0, **same subnet, direct**;
  `10.20.4.10` → 4 & 252 = 4 → network `10.20.4.0`, **different subnet, must route**.
- (§3's `10.20.4.0/22` example → `10.20.4.0`–`10.20.7.255`, 1,022 usable.)

**Ex 4:** reproduced both the correct handling (`false` → stop, `'drain'` →
continue) and the pitfall (unbounded growth: +305 MB in 8 s), then applied the
fix to Pulsely.

## 8. Common pitfalls (observed)

- **Ignoring `write() === false`**: 370 MB in 8 s in the lab, and v0 itself
  grew +183 MB RSS before the fix.
- **`writableLength` is not memory.** Writing the *same* Buffer repeatedly made
  Node report a 1.1 TB `writableLength` (it queues references), while RSS grew
  only from per-write bookkeeping (`ex4-shared-buffer-artifact.txt`). Measure
  RSS and `external`, and use fresh buffers when simulating real producers.
- **"The active closer is the server because it sent `Connection: close`."**
  Not necessarily. It is whoever FINs first, and curl won that race on Linux.
- **"DNS lookup is free / always the same."** 86 ms cold vs 1 ms cached;
  `dns.lookup` ≠ `dns.resolve`.
- **Lab hygiene (my own slips, kept as lessons):** tcpdump without
  `--immediate-mode` killed after 0.5 s captured nothing ("20 received by
  filter, 0 captured"). A previous exercise's server still holding the port
  silently invalidated a run. Clean up first, check the listener.

## 9. Engineering trade-offs

- **Pause reading on backpressure vs keep reading and queue.** Pausing bounds
  memory and pushes the cost onto the slow client. The trade is that pipelined
  requests behind a slow reader wait, and a client that never drains is cut off
  (408) by the request timer. That is right for v0. A streaming server (Ch 8)
  will apply the same idea with `pipeline()`.
- **TCP vs UDP.** Pulsely's request/response APIs need TCP (ordered,
  exactly-once delivery, one RTT of setup). The DNS lab runs over UDP because a
  lost query is cheap to retry.
- **Short vs long TTL.** 60 s on `api.pulsely.health` means failover within a
  minute, at the cost of a resolver round trip every minute per client.
  Lower it before a migration, raise it afterwards.
- **Round-robin DNS vs a load balancer.** 95/111/94 looks balanced, but it has
  no health checks and clients pin to cached answers. Ch 6 puts a real LB
  behind the name.

## 10. Known limitations

- The mock DNS has no DNSSEC, no TCP fallback test (responses fit in UDP), and
  no negative-caching measurements.
- Loopback captures show no loss or retransmission. Congestion control, RTO, and
  TCP head-of-line blocking are explained but not exercised here. Ch 6's HOL
  demo adds packet loss with netem.
- No SYN-flood, port-exhaustion, or `tcp_tw_reuse` experiments (not in the
  book's exercise list). The TIME_WAIT mechanism behind `EADDRNOTAVAIL` is
  observed, but the exhaustion itself is not reproduced.
- v0 still opens no outbound connections, so pooling (§5) has nothing to apply
  to yet.

## 11. ADRs

None for this chapter (the book defines none).

## 12. Differences from the book

- **Ex 1 target:** the book says "Pulsely (client → Express API → Postgres)".
  Pulsely is still v0 at this point in the book's own sequence (Express arrives
  in Ch 13, Postgres in Ch 15), so the capture is of **v0's chart endpoint**.
  Captures ran inside a Linux container (no sudo for tcpdump on the macOS
  host). `tshark` replaces Wireshark's GUI "Follow TCP Stream".
- **Ex 2:** the mock zone is a real three-level hierarchy (CoreDNS) behind a
  real recursive resolver (Unbound), with netem delay so the DNS latency bucket
  is visible on a LAN.
- **Pulsely increment:** the book's Ex 4 is a standalone echo pair. I also
  applied its lesson to v0 (output backpressure), fixing a known v0 defect.
- **Docs:** an RFC 5737 documentation range (203.0.113.0/24) is used for all mock
  service addresses.
