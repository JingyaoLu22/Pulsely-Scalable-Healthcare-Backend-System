#!/bin/sh
# Ch 3 Exercise 1: the per-connection budget, measured from /proc (run INSIDE
# the Linux lab container; see docs/chapters/chapter-03.md).
#
# Holds 1, 100, 1000 (and 5000) idle keep-alive connections against Pulsely v0
# and records VmRSS / FDSize / Threads / open fds / process.memoryUsage().
# The keep-alive idle timeout is disabled so the idle connections stay open.
set -eu
cd /pulsely
LOG=/tmp/ex1-server.log
PULSELY_QUIET=1 PULSELY_KEEPALIVE_TIMEOUT_MS=0 node --expose-gc dist/src/v0/main.js >"$LOG" 2>&1 &
SPID=$!
sleep 1

measure() {
  kill -USR2 "$SPID"; sleep 0.5   # gc() + stats line in the server log
  status=$(grep -E '^(VmSize|VmRSS|FDSize|Threads):' /proc/"$SPID"/status | tr -s ' \t' ' ' | tr '\n' ' ')
  fds=$(ls /proc/"$SPID"/fd | wc -l)
  stats=$(grep '\[stats\]' "$LOG" | tail -1 | sed 's/^\[stats\] //')
  sock=$(grep '^TCP:' /proc/net/sockstat)
  echo "{\"label\":\"$1\",\"proc\":\"$status\",\"fds\":$fds,\"sockstat\":\"$sock\",\"stats\":$stats}"
}

measure "baseline (0 conns)"
for N in 1 100 1000 5000; do
  node dist/labs/tools/loadgen.js hold --conns "$N" >/tmp/hold.json 2>/dev/null &
  LPID=$!
  # wait until the generator reports it is holding all connections
  for _ in $(seq 1 100); do [ -s /tmp/hold.json ] && break; sleep 0.1; done
  sleep 1
  measure "N=$N"
  if [ "$N" = "1000" ]; then
    echo "# ss -tmn for two server-side sockets (skmem: r=rcv alloc, rb=rcv buf limit, t=snd alloc, tb=snd buf limit)"
    ss -tmn state established '( sport = :3000 )' | head -5
  fi
  kill "$LPID"; wait "$LPID" 2>/dev/null || true
  rm -f /tmp/hold.json
  sleep 2
done
kill "$SPID"
