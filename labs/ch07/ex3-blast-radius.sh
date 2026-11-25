#!/bin/sh
# Ch 7 Exercise 3: load-and-observe the blast radius (run INSIDE a Linux
# container with the repo at /pulsely, after `npm run build`).
# 4 clients hammer /panel?mode=block from t=5 s to t=15 s while an independent
# probe samples /healthz latency and loop-lag p99 every 250 ms for 20 s.
set -u
cd /pulsely
PULSELY_QUIET=1 PULSELY_PANEL_ITERATIONS=300000000 PORT=3100 node dist/src/v1/main.js >/tmp/v1.log 2>&1 &
S=$!
sleep 1
node dist/labs/ch07/probe.js --port 3100 --interval 250 --duration 20 >/tmp/probe.jsonl &
P=$!
sleep 5
node dist/labs/tools/loadgen.js load --conns 4 --duration 10 --port 3100 --path '/panel?mode=block' --timeout 60000 2>/dev/null >/tmp/panel.json
wait "$P"
kill "$S"
cat /tmp/probe.jsonl
echo "PANEL $(cat /tmp/panel.json)"
