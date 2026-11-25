#!/bin/sh
# Ch 4 Exercise 3 extension: what thread-per-connection costs when the
# connections are ACTIVE (runnable threads >> 8 cores), not idle.
set -u
cd /pulsely
pkill -f 'dist/labs/ch04/loop' 2>/dev/null; pkill -f 'BlockingHttpServer.java' 2>/dev/null; sleep 1
threads() { awk '/^Threads:/ {print $2}' /proc/"$1"/status; }
ctxsw() { cat /proc/"$1"/task/*/status 2>/dev/null | awk '/ctxt_switches/ {s+=$2} END {print s+0}'; }
echo
echo "## (a') extension: 1,000 ACTIVE keep-alive connections (runnable threads >> 8 cores)"
PORT=3200 node dist/labs/ch04/loop-server.js >/tmp/loop.log 2>&1 &
LOOP=$!
java labs/ch04/BlockingHttpServer.java 3100 unbounded >/tmp/java.log 2>&1 &
JAVA=$!
sleep 5
JPID=$(pgrep -f BlockingHttpServer | head -1)
for target in "event loop:3200:$LOOP" "thread-per-connection:3100:$JPID"; do
  label=${target%%:*}; rest=${target#*:}; port=${rest%%:*}; pid=${rest#*:}
  node dist/labs/tools/loadgen.js load --conns 1000 --duration 8 --port "$port" >/tmp/r.json 2>/dev/null &
  L=$!
  sleep 3   # all 1,000 connections (and, for Java, their threads) are now live
  th=$(threads "$pid"); c0=$(ctxsw "$pid"); a=$(awk '{print $14+$15}' /proc/"$pid"/stat)
  sleep 3   # sample window: 3 s in the middle of the run
  c1=$(ctxsw "$pid"); b=$(awk '{print $14+$15}' /proc/"$pid"/stat)
  wait "$L"
  node -e '
    const r = JSON.parse(require("fs").readFileSync("/tmp/r.json", "utf8"));
    const [label, threads, cs, cpu] = process.argv.slice(1);
    console.log(`  ${label.padEnd(22)} threads(live)=${threads.padEnd(5)} rps=${r.rps}  p50=${r.latencyMs.p50}ms  p99=${r.latencyMs.p99}ms  max=${r.latencyMs.max}ms  ctx-switches/s=${Math.round(cs/3)}  server CPU=${cpu}% of one core`);
  ' "$label" "$th" "$((c1 - c0))" "$(( (b - a) * 100 / (3 * $(getconf CLK_TCK)) ))"
done
kill "$LOOP" "$JAVA"; wait 2>/dev/null
