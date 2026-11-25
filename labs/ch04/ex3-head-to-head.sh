#!/bin/sh
# Ch 4 Exercise 3: thread-per-connection vs event loop, head to head
# (run INSIDE the ch04 lab container: 8 cores).
#  (a) 5,000 mostly-idle keep-alive connections + a small active load
#  (b) a CPU-bound handler (/cpu, ~30 ms of xorshift32 per request)
set -u
cd /pulsely
# Clean up any leftover lab servers. (Patterns are matched against OTHER
# processes' command lines; this script's own cmdline is just its path.)
pkill -f 'dist/labs/ch04/loop' 2>/dev/null; pkill -f 'BlockingHttpServer.java' 2>/dev/null; sleep 1

threads() { cat /proc/"$1"/status | awk '/^Threads:/ {print $2}'; }
rss_mb() { awk '/^VmRSS:/ {printf "%.0f", $2/1024}' /proc/"$1"/status; }
ctxsw() { # total voluntary+involuntary context switches across ALL threads
  cat /proc/"$1"/task/*/status 2>/dev/null | awk '/ctxt_switches/ {s+=$2} END {print s+0}'
}
active_load() { # port
  node dist/labs/tools/loadgen.js load --conns 16 --duration 5 --port "$1" 2>/dev/null | node -e '
    const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(`rps=${r.rps} p50=${r.latencyMs.p50}ms p99=${r.latencyMs.p99}ms`);'
}

idle_test() { # label port pid
  label=$1; port=$2; pid=$3
  printf '  %-26s baseline: threads=%-5s rss=%sMB | active load alone: %s\n' "$label" "$(threads "$pid")" "$(rss_mb "$pid")" "$(active_load "$port")"
  t0=$(date +%s%3N)
  node dist/labs/tools/loadgen.js hold --conns 5000 --port "$port" >/tmp/hold.json 2>/dev/null &
  H=$!
  for _ in $(seq 1 600); do [ -s /tmp/hold.json ] && break; sleep 0.1; done
  t1=$(date +%s%3N)
  c0=$(ctxsw "$pid")
  load=$(active_load "$port")
  c1=$(ctxsw "$pid")
  printf '  %-26s +5000 idle: held=%s in %sms threads=%-5s rss=%sMB | active load: %s | ctx switches during load: %s\n' \
    "$label" "$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/tmp/hold.json","utf8")).holding)')" "$((t1 - t0))" \
    "$(threads "$pid")" "$(rss_mb "$pid")" "$load" "$((c1 - c0))"
  kill "$H"; wait "$H" 2>/dev/null; rm -f /tmp/hold.json; sleep 1
}

cpu_test() { # label port
  for c in 1 8 32; do
    node dist/labs/tools/loadgen.js load --conns "$c" --duration 6 --path /cpu --port "$2" 2>/dev/null | node -e '
      const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
      console.log(`  ${process.argv[1].padEnd(28)} concurrency=${String(process.argv[2]).padStart(2)}  rps=${String(r.rps).padStart(7)}  p50=${String(r.latencyMs.p50).padStart(8)}ms  p99=${String(r.latencyMs.p99).padStart(8)}ms`);' "$1" "$c"
  done
}

cpu_util() { # pid → % of ONE core used by the process over 3 s under 32-way /cpu load
  node dist/labs/tools/loadgen.js load --conns 32 --duration 4 --path /cpu --port "$2" >/dev/null 2>&1 &
  L=$!
  sleep 0.5
  a=$(awk '{print $14+$15}' /proc/"$1"/stat); sleep 3; b=$(awk '{print $14+$15}' /proc/"$1"/stat)
  wait "$L"
  echo "  $3 CPU over 3 s at concurrency 32: $(( (b - a) * 100 / (3 * $(getconf CLK_TCK)) ))% of one core"
}

echo "## (a) 5,000 mostly-idle keep-alive connections"
PORT=3200 node dist/labs/ch04/loop-server.js >/tmp/loop.log 2>&1 &
LOOP=$!
java -Xss1m labs/ch04/BlockingHttpServer.java 3100 unbounded >/tmp/java.log 2>&1 &
JAVA=$!
sleep 5
JPID=$(pgrep -f BlockingHttpServer | head -1)
idle_test "event loop (v0 server)" 3200 "$LOOP"
idle_test "thread-per-connection" 3100 "$JPID"
kill "$LOOP" "$JAVA"; wait 2>/dev/null

echo
echo "## (b) CPU-bound handler: /cpu (~30 ms of work per request)"
PORT=3200 node dist/labs/ch04/loop-server.js >/tmp/loop.log 2>&1 &
LOOP=$!
java labs/ch04/BlockingHttpServer.java 3100 pool 32 >/tmp/java.log 2>&1 &
JAVA=$!
WORKERS=8 PORT=3300 node dist/labs/ch04/loop-cluster.js >/tmp/cluster.log 2>&1 &
CL=$!
sleep 5
JPID=$(pgrep -f BlockingHttpServer | head -1)
cpu_test "event loop (1 process)" 3200
cpu_test "thread pool (32 threads)" 3100
cpu_test "event loop x8 (node:cluster)" 3300
cpu_util "$LOOP" 3200 "event loop (1 process):"
cpu_util "$JPID" 3100 "thread pool (32 threads):"
kill "$LOOP" "$JAVA" "$CL"; wait 2>/dev/null

