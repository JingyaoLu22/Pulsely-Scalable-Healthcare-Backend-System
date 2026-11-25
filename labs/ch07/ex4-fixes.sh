#!/bin/sh
# Ch 7 Exercise 4: mitigate the /panel block three ways and measure each
# (run INSIDE a Linux container with procps, repo at /pulsely, after build).
# Per mode: fresh server, warm-up, an open-loop probe for 20 s, and 8 clients
# on /panel?mode=<mode> from t=5 s to t=15 s. Pools: 4 threads / 4 processes.
set -u
cd /pulsely
for mode in block chunk worker process; do
  PULSELY_QUIET=1 PULSELY_PANEL_ITERATIONS=300000000 PULSELY_PANEL_POOL_SIZE=4 PORT=3100 node dist/src/v1/main.js >/tmp/v1.log 2>&1 &
  S=$!
  sleep 1
  for _ in 1 2; do node -e "fetch('http://127.0.0.1:3100/panel?mode=$mode').then(r=>r.text())"; done   # warm-up (JIT, pool spawn)
  node dist/labs/ch07/probe.js --port 3100 --interval 250 --duration 20 >/tmp/probe-$mode.jsonl &
  P=$!
  sleep 5
  node dist/labs/tools/loadgen.js load --conns 8 --duration 10 --port 3100 --path "/panel?mode=$mode" --timeout 60000 2>/dev/null >/tmp/panel-$mode.json &
  L=$!
  sleep 5   # mid-load: CPU over a 2 s window (/proc ticks, server + children) and memory
  ticks() { for p in "$S" $(ps -o pid= --ppid "$S"); do awk '{print $14+$15}' /proc/"$p"/stat; done | awk '{s+=$1} END {print s+0}'; }
  t1=$(ticks); sleep 2; t2=$(ticks)
  cpu=$(( (t2 - t1) * 100 / (2 * $(getconf CLK_TCK)) ))
  rss=$(ps -o rss= -p "$S" | tr -d ' ')
  kids=$(ps -o pid= --ppid "$S" | wc -l); kidrss=$(ps -o rss= --ppid "$S" | awk '{s+=$1} END {print s+0}')
  threads=$(ls /proc/"$S"/task | wc -l)
  wait "$L"; wait "$P"
  kill "$S"; wait "$S" 2>/dev/null
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(`PANEL ${process.argv[2].padEnd(8)} rps=${r.rps} p50=${r.latencyMs.p50}ms p99=${r.latencyMs.p99}ms completed=${r.completed}`);' /tmp/panel-$mode.json "$mode"
  echo "PROC  $(printf %-8s $mode) cpu (server+children, 2 s window)=${cpu}% of one core | server rss=$((rss/1024))MB threads=${threads} | children n=${kids} rss=$((kidrss/1024))MB"
  node labs/ch07/summarize.mjs /tmp/probe-$mode.jsonl "$mode" 5 15 | grep 'under load'
  cp /tmp/probe-$mode.jsonl /tmp/out-probe-$mode.jsonl
done
