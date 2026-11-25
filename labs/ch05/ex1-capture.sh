#!/bin/sh
# Ch 5 Exercise 1: capture a real connection to Pulsely v0 (run INSIDE the ch05
# lab container; tcpdump needs CAP_NET_RAW, which containers have by default).
#   capture 1 (:3000): curl's default keep-alive → curl closes first  → CLIENT is the active closer
#   capture 2 (:3001): "Connection: close" from a client that WAITS for the
#                      server's FIN (curl would race v0 and often FIN first)
#                                                → v0 closes first   → SERVER is the active closer
set -u
cd /pulsely
PULSELY_QUIET=1 PORT=3000 node dist/src/v0/main.js >/tmp/v0a.log 2>&1 &
PULSELY_QUIET=1 PORT=3001 node dist/src/v0/main.js >/tmp/v0b.log 2>&1 &
sleep 1

capture() { # name port client...
  name=$1; port=$2; shift 2
  rm -f /tmp/td.err
  tcpdump -i lo -nn -U --immediate-mode -s 0 -w /tmp/"$name".pcap "tcp port $port" 2>/tmp/td.err &
  TD=$!
  for _ in $(seq 1 50); do grep -q 'listening on' /tmp/td.err 2>/dev/null && break; sleep 0.1; done
  echo "===== $name: $*"
  "$@"; echo
  sleep 0.5
  echo "--- ss -tan state time-wait (port $port), taken right after: who holds TIME_WAIT?"
  ss -tan state time-wait "( sport = :$port or dport = :$port )"
  kill "$TD"; wait "$TD" 2>/dev/null
  echo "--- tcpdump -nn -S -r $name.pcap   (every segment; -S = absolute sequence numbers)"
  tcpdump -nn -S -r /tmp/"$name".pcap 2>/dev/null
  echo "--- tshark 'Follow TCP Stream' (the request bytes and the response bytes)"
  tshark -r /tmp/"$name".pcap -q -z follow,tcp,ascii,0 2>/dev/null
  cp /tmp/"$name".pcap /out/ 2>/dev/null || true
}
# A client that sends "Connection: close", prints the response, and only closes
# AFTER it sees the server's FIN ('end'), so the server is the active closer.
waiting_client() {
  node -e '
    const s = require("node:net").connect(3001, "127.0.0.1", () =>
      s.write("GET /patients/p-1001 HTTP/1.1\r\nHost: 127.0.0.1:3001\r\nConnection: close\r\n\r\n"));
    let body = ""; s.on("data", (d) => (body += d));
    s.on("end", () => process.stdout.write(body.split("\r\n\r\n")[1] ?? ""));'
}
capture client-closes 3000 curl -s http://127.0.0.1:3000/patients/p-1001
capture server-closes 3001 waiting_client
kill %1 %2 2>/dev/null; pkill -f 'dist/src/v0/main.js' 2>/dev/null; true
