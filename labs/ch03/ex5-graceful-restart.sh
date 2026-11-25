#!/bin/sh
# Ch 3 Exercise 5: prove graceful shutdown saves in-flight requests
# (run INSIDE the lab container).
#
# 50 virtual users POST vitals as SLOW uploads (head, then the body 200 ms
# later), so ~50 requests are always in flight. At t=3 s the server gets
# SIGTERM; a replacement instance starts 0.3 s later ("a restart").
#   PULSELY_GRACEFUL=0 → no SIGTERM handler: the default action kills the process
#   PULSELY_GRACEFUL=1 → stop accepting, finish in-flight, exit
# The load generator counts:
#   dropped = requests that were IN FLIGHT when their connection died
#   refused = connect() attempts while no process was listening (not requests;
#             the gap a load balancer + readiness flip closes, Ch 6/8)
set -eu
cd /pulsely
BODY='{"type":"heart_rate","value":72,"unit":"bpm"}'

trial() {
  graceful=$1; n=$2
  PULSELY_QUIET=1 PULSELY_GRACEFUL=$graceful node dist/src/v0/main.js >/tmp/ex5-old.log 2>&1 &
  OLD=$!
  sleep 1
  node dist/labs/tools/loadgen.js load --conns 50 --duration 7 --gap 200 \
    --method POST --path /patients/p-1001/vitals --body "$BODY" >/tmp/ex5-load.json 2>/dev/null &
  LG=$!
  sleep 3
  kill -TERM "$OLD"
  T_SIGTERM=$(date +%s%3N)
  sleep 0.3
  PULSELY_QUIET=1 node dist/src/v0/main.js >/tmp/ex5-new.log 2>&1 &
  NEW=$!
  wait "$LG"
  wait "$OLD" 2>/dev/null && OLD_EXIT=0 || OLD_EXIT=$?
  kill "$NEW"; wait "$NEW" 2>/dev/null || true
  printf 'graceful=%s trial=%s old-process-exit=%s\n' "$graceful" "$n" "$OLD_EXIT"
  sed 's/^/  old: /' /tmp/ex5-old.log | grep -v '^  old: limits' || true
  node -e '
    const r = JSON.parse(require("fs").readFileSync("/tmp/ex5-load.json", "utf8"));
    console.log("  load: completed=" + r.completed + " statuses=" + JSON.stringify(r.statuses) +
      " DROPPED_IN_FLIGHT=" + r.failures.dropped + " refusedConnects=" + r.failures.refused +
      " p99=" + r.latencyMs.p99 + "ms");'
}

for n in 1 2 3; do trial 0 "$n"; done
for n in 1 2 3; do trial 1 "$n"; done
