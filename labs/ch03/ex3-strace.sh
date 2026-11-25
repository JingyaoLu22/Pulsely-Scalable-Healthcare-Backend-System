#!/bin/sh
# Ch 3 Exercise 3: "strace the job description" (run INSIDE the lab container,
# started with --cap-add SYS_PTRACE). 50 keep-alive clients hammer GET / while
# strace counts every syscall the server makes for 10 seconds.
set -eu
cd /pulsely
PULSELY_QUIET=1 node dist/src/v0/main.js >/tmp/ex3-server.log 2>&1 &
SPID=$!
sleep 1

echo "# baseline: 10 s of load WITHOUT strace"
node dist/labs/tools/loadgen.js load --conns 50 --duration 10 2>/dev/null

echo "# the same load for 10 s WITH strace -c -f attached"
node dist/labs/tools/loadgen.js load --conns 50 --duration 11 >/tmp/ex3-load.json 2>/dev/null &
LPID=$!
sleep 0.5
# -c: summary table, -f: follow all threads (JS main thread, libuv pool, V8 workers)
timeout -s INT 10 strace -c -f -p "$SPID" 2>/tmp/ex3-strace.txt || true
wait "$LPID"
cat /tmp/ex3-load.json
echo "# strace -c -f -p <pid> (10 s)"
cat /tmp/ex3-strace.txt
echo "# threads of the server process (what -f followed)"
ls /proc/"$SPID"/task | while read -r t; do printf '%s %s\n' "$t" "$(cat /proc/"$SPID"/task/"$t"/comm)"; done
kill "$SPID"
