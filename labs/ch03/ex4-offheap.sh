#!/bin/sh
# Ch 3 Exercise 4: force the off-heap surprise (run INSIDE the lab container).
# 40 concurrent 8 MiB "scanned intake form" uploads; the last byte of each is
# held back for 3 s, so the server buffers all 40 bodies at the same time.
# Run once with a 16 MiB body cap (uploads accepted → buffered) and once with
# the default 1 MiB cap (uploads refused with 413 before buffering).
set -eu
cd /pulsely

run() {
  label=$1; cap=$2
  LOG=/tmp/ex4-$label.log
  PULSELY_QUIET=1 PULSELY_MAX_BODY_BYTES=$cap PULSELY_STATS_INTERVAL_MS=200 node dist/src/v0/main.js >"$LOG" 2>&1 &
  SPID=$!
  sleep 1
  node dist/labs/tools/loadgen.js upload --conns 40 --bytes 8388608 --hold-last 3000 2>/dev/null
  sleep 1.5
  kill "$SPID"; wait "$SPID" 2>/dev/null || true
  # summarize the [stats] timeline: baseline (first sample) vs peak of each meter
  grep '\[stats\]' "$LOG" | sed 's/^\[stats\] //' | node -e '
    const rows = require("fs").readFileSync(0, "utf8").trim().split("\n").map(JSON.parse);
    const keys = ["rssKB", "heapUsedKB", "heapTotalKB", "externalKB", "arrayBuffersKB"];
    const base = rows[0], peak = {};
    for (const k of keys) peak[k] = Math.max(...rows.map(r => r[k]));
    const mb = (kb) => (kb / 1024).toFixed(1) + " MB";
    console.log("cap=" + process.argv[1] + " samples=" + rows.length);
    for (const k of keys) console.log("  " + k.padEnd(15) + " baseline " + mb(base[k]).padStart(9) + "   peak " + mb(peak[k]).padStart(9) + "   delta " + mb(peak[k] - base[k]).padStart(9));
  ' "$cap"
}

echo "## A. body cap 16 MiB: the 8 MiB uploads are accepted and buffered in memory"
run uncapped 16777216
echo
echo "## B. body cap 1 MiB (the default): uploads refused with 413 before buffering"
run capped 1048576
