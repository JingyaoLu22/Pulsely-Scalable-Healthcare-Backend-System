#!/bin/sh
# Ch 3 Exercise 2: reproduce EMFILE on purpose (run INSIDE the lab container).
# v0 runs with `ulimit -n 64`; a client then tries to hold 100 connections.
set -eu
cd /pulsely
LOG=/tmp/ex2-server.log
# `exec` so the shell's pid becomes node's pid (the ulimit applies to it).
sh -c 'ulimit -n 64; PULSELY_QUIET=1 PULSELY_KEEPALIVE_TIMEOUT_MS=0 exec node dist/src/v0/main.js' >"$LOG" 2>&1 &
SPID=$!
sleep 1
echo "# /proc/$SPID/limits (the cap THIS process actually got):"
grep 'Max open files' /proc/"$SPID"/limits

echo "# client tries to hold 100 idle keep-alive connections"
node dist/labs/tools/loadgen.js hold --conns 100 >/tmp/hold.json 2>/dev/null &
HPID=$!
for _ in $(seq 1 100); do [ -s /tmp/hold.json ] && break; sleep 0.1; done
cat /tmp/hold.json

echo "# the 2 a.m. signature: fds pinned at the cap, CPU idle, RSS small"
echo "open fds: $(ls /proc/"$SPID"/fd | wc -l)"
ps -o pid,%cpu,rss,cmd -p "$SPID"
grep MemAvailable /proc/meminfo
echo "accept errors logged by v0: $(grep -c accept-error "$LOG" || true)"
echo "fd watchdog lines:"; grep fd-pressure "$LOG" || true
grep accept-error "$LOG" | head -2 | cut -c1-200

echo "# a NEW client during exhaustion"
node dist/labs/tools/loadgen.js load --conns 1 --duration 2

echo "# release the held connections → the server recovers on its own (EMFILE is transient)"
kill "$HPID"; wait "$HPID" 2>/dev/null || true
sleep 1
echo "open fds: $(ls /proc/"$SPID"/fd | wc -l)"
node dist/labs/tools/loadgen.js load --conns 1 --duration 1
sleep 1.2; echo "fd watchdog lines after recovery:"; grep fd-pressure "$LOG" || true
kill "$SPID"
