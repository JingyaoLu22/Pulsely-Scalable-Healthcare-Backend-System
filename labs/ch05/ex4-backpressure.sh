#!/bin/sh
# Ch 5 Exercise 4: TCP backpressure, respected vs ignored, then applied to
# Pulsely v0 (run INSIDE the ch05 lab container).
set -u
cd /pulsely
# stop any servers left over from other exercises (this script's own cmdline doesn't match)
pkill -f 'dist/src/v0/main.js' 2>/dev/null; pkill -f 'dist/labs/ch05/backpressure.js' 2>/dev/null; sleep 1

raw() { # mode
  node dist/labs/ch05/backpressure.js receiver --port 5000 --rate 2000000 >/tmp/recv.log 2>&1 &
  R=$!
  sleep 0.5
  node dist/labs/ch05/backpressure.js sender --port 5000 --mode "$1" --seconds 8 >/tmp/send-"$1".jsonl 2>&1 &
  S=$!
  sleep 4
  echo "--- t≈4 s: kernel view (ss -tmn). Receiver Recv-Q = bytes the slow app hasn't read; sender Send-Q = bytes not yet ACKed"
  ss -tmn "( sport = :5000 or dport = :5000 )"
  echo "--- t≈4 s: 1 s of tcpdump on :5000. How many segments advertise a ZERO window (receiver buffer full)?"
  timeout 1 tcpdump -i lo -nn --immediate-mode "tcp port 5000" 2>/dev/null >/tmp/td.txt
  echo "segments captured: $(wc -l </tmp/td.txt), with 'win 0': $(grep -c 'win 0,' /tmp/td.txt)"
  grep 'win 0,' /tmp/td.txt | head -2
  wait "$S"
  kill "$R"; wait "$R" 2>/dev/null
  echo "--- sender samples (every 500 ms)"
  cat /tmp/send-"$1".jsonl
}

echo "################ A1. sender RESPECTS write() === false"
raw respect
echo
echo "################ A2. sender IGNORES write() === false (the §6 pitfall)"
raw ignore
echo

v0() { # label backpressure-env
  PULSELY_QUIET=1 PULSELY_BACKPRESSURE=$2 PULSELY_STATS_INTERVAL_MS=1000 PORT=3000 node dist/src/v0/main.js >/tmp/v0.log 2>&1 &
  V=$!
  sleep 1
  node dist/labs/ch05/slow-reader.js --port 3000 --requests 200000 --seconds 6
  kill "$V"; wait "$V" 2>/dev/null
  echo "--- v0 [stats] timeline (rss / heapUsed / external, KB)"
  grep '\[stats\]' /tmp/v0.log | sed 's/^\[stats\] //' | node -e '
    for (const l of require("fs").readFileSync(0, "utf8").trim().split("\n")) {
      const r = JSON.parse(l);
      console.log(`  ${r.t.slice(11, 19)}  rss=${String(r.rssKB).padStart(7)}  heapUsed=${String(r.heapUsedKB).padStart(7)}  external=${String(r.externalKB).padStart(7)}`);
    }'
}
echo "################ B1. Pulsely v0, backpressure IGNORED (PULSELY_BACKPRESSURE=0): a slow reader pipelines 200,000 GETs"
v0 ignored 0
echo
echo "################ B2. Pulsely v0, backpressure RESPECTED (default): the same slow reader"
v0 respected 1
