#!/bin/sh
# Ch 4 Exercise 1: the Pulsely stall (run INSIDE the ch04 lab container).
#
# 16 healthy clients (one connection per request, 2 s client deadline) against
#   (A) Pulsely v0: event loop, node:net, timeouts DISABLED ("no fix")
#   (B) a blocking thread-per-connection server with a pool of 32 OS threads
# while 0 / 1 / 32 / 100 RPM devices dribble a vitals body at 1 byte per 3 s.
# At 32 devices we capture WHERE each server is stuck.
set -u
cd /pulsely

measure() { # server-label port path devices
  label=$1; port=$2; path=$3; devices=$4
  if [ "$devices" -gt 0 ]; then
    node dist/labs/ch04/slow-device.js --conns "$devices" --interval 3000 --port "$port" >/tmp/devices.json &
    DEV=$!
    sleep 2 # let every device connect and start dribbling
  fi
  r=$(node dist/labs/tools/loadgen.js load --conns 16 --duration 8 --close 1 --timeout 2000 --port "$port" --path "$path" 2>/dev/null)
  echo "$r" | node -e '
    const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const f = r.failures;
    console.log(`  ${process.argv[1].padEnd(9)} slow devices=${String(process.argv[2]).padStart(3)}  rps=${String(r.rps).padStart(8)}  p50=${String(r.latencyMs.p50).padStart(7)}ms  p99=${String(r.latencyMs.p99).padStart(8)}ms  completed=${String(r.completed).padStart(6)}  requestTimeouts=${f.requestTimeouts}  connectTimeouts=${f.connectTimeouts}`);
  ' "$label" "$devices"
  if [ "$devices" = "32" ]; then where_stuck "$label" "$port"; fi
  if [ "$devices" -gt 0 ]; then kill "$DEV" 2>/dev/null; wait "$DEV" 2>/dev/null; fi
  sleep 1
}

where_stuck() { # label port
  echo "  ── where is $1 stuck? (32 devices dribbling, healthy load running)"
  node dist/labs/tools/loadgen.js load --conns 16 --duration 3 --close 1 --timeout 2000 --port "$2" >/dev/null 2>&1 &
  BG=$!
  sleep 1.5
  if [ "$1" = "blocking" ]; then
    JPID=$(pgrep -f BlockingHttpServer | head -1)
    total=$(jstack "$JPID" | grep -c '"pool-1-thread-')
    inread=$(jstack "$JPID" | grep -A12 '"pool-1-thread-' | grep -c 'NioSocketImpl.read(')
    echo "     pool threads: $total, of which blocked in a socket read: $inread"
    echo "     one pool thread's stack (top frames):"
    jstack "$JPID" | grep -A8 '"pool-1-thread-1"' | sed 's/^/       /' | head -9
    echo "     kernel wait channel of pool threads (/proc/<pid>/task/*/wchan):"
    for t in /proc/"$JPID"/task/*; do [ "$(cat "$t"/comm)" = "pool-1-thread-1" ] || case "$(cat "$t"/comm)" in pool-1-thread-*) ;; *) continue;; esac; cat "$t"/wchan; echo; done | sort | uniq -c | sed 's/^/       /'
    echo "     accepted connections with UNREAD request bytes in their receive queue (Recv-Q > 0):"
    ss -tn state established "( sport = :$2 )" | awk 'NR>1 && $1>0 {n++} END {print "       " n+0 " connections"}'
  else
    VPID=$(pgrep -f 'dist/src/v0/main.js' | head -1)
    echo "     v0 threads: $(ls /proc/"$VPID"/task | wc -l); main thread state/wchan: $(awk '{print $3}' /proc/"$VPID"/task/"$VPID"/stat)/$(cat /proc/"$VPID"/task/"$VPID"/wchan)"
    echo "     open fds: $(ls /proc/"$VPID"/fd | wc -l)  (each dribbling device holds one)"
    echo "     accepted connections with UNREAD bytes in their receive queue (Recv-Q > 0):"
    ss -tn state established "( sport = :$2 )" | awk 'NR>1 && $1>0 {n++} END {print "       " n+0 " connections"}'
  fi
  wait "$BG" 2>/dev/null
}

echo "## (A) Pulsely v0: event loop, timeouts disabled"
PULSELY_QUIET=1 PULSELY_HEADERS_TIMEOUT_MS=0 PULSELY_REQUEST_TIMEOUT_MS=0 PULSELY_KEEPALIVE_TIMEOUT_MS=0 \
  node dist/src/v0/main.js >/tmp/v0.log 2>&1 &
V0=$!
sleep 1
for d in 0 1 32 100; do measure v0 3000 /patients/p-1001 "$d"; done
kill "$V0"; wait "$V0" 2>/dev/null

echo
echo "## (B) blocking server: thread-per-connection, fixed pool of 32 OS threads"
java labs/ch04/BlockingHttpServer.java 3100 pool 32 >/tmp/java.log 2>&1 &
JV=$!
sleep 4
for d in 0 1 32 100; do measure blocking 3100 / "$d"; done
kill "$JV"; wait "$JV" 2>/dev/null
