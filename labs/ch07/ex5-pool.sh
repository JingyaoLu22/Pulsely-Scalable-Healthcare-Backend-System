#!/bin/sh
# Ch 7 Exercise 5: pool tuning. Hammer the pbkdf2 endpoint (async crypto → the
# libuv pool) at concurrency 8 with UV_THREADPOOL_SIZE=4, 8, 16 (8-core container).
set -u
cd /pulsely
for size in 4 8 16; do
  UV_THREADPOOL_SIZE=$size PULSELY_QUIET=1 PULSELY_LAB_ROUTES=1 PULSELY_PBKDF2_ITERATIONS=1000000 PORT=3100 node dist/src/v1/main.js >/tmp/v1.log 2>&1 &
  S=$!
  sleep 1
  node -e "fetch('http://127.0.0.1:3100/lab/pbkdf2').then(r=>r.text())"   # warm-up
  node dist/labs/tools/loadgen.js load --conns 8 --duration 8 --port 3100 --path /lab/pbkdf2 2>/dev/null >/tmp/pb.json &
  L=$!
  sleep 3
  t1=$(awk '{print $14+$15}' /proc/"$S"/stat); sleep 2; t2=$(awk '{print $14+$15}' /proc/"$S"/stat)
  wait "$L"
  lag=$(node -e "fetch('http://127.0.0.1:3100/metrics').then(r=>r.json()).then(m=>console.log(m.loopLag.p99Ms))")
  kill "$S"; wait "$S" 2>/dev/null
  node -e '
    const r = JSON.parse(require("fs").readFileSync("/tmp/pb.json", "utf8"));
    const [size, cpu, lag] = process.argv.slice(1);
    console.log(`UV_THREADPOOL_SIZE=${size.padEnd(3)} concurrency=8  rps=${String(r.rps).padStart(6)}  p50=${String(r.latencyMs.p50).padStart(7)}ms  p99=${String(r.latencyMs.p99).padStart(7)}ms  server CPU=${cpu}% of one core  loop-lag p99=${lag}ms`);
  ' "$size" "$(( (t2 - t1) * 100 / (2 * $(getconf CLK_TCK)) ))" "$lag"
done
