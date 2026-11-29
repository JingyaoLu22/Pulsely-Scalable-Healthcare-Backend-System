#!/usr/bin/env bash
# Ch 13 §7 / Ch 14 §7 (tradeoffs): what does the framework COST per request? The
# same use cases behind the hand-written node:http dispatch (src/v1/main.ts), the
# Express pipeline (src/express/main.ts) and NestJS (src/nest/main.ts, Ch 14):
# same route, same machine, same load.
# Plain HTTP on loopback, rate limiter off, quiet logs; 3 alternating rounds.
#
#   npm run build && bash labs/ch13/transport-bench.sh [path]
set -u
cd "$(dirname "$0")/../.."
PATH_UNDER_TEST="${1:-/v1/appointment-slots}"
CONNS=16
SECS=8

run() { # label, entry, port
  PORT=$3 HOST=127.0.0.1 PULSELY_QUIET=1 PULSELY_RATE_LIMIT=0 node "$2" >/dev/null 2>&1 &
  local pid=$!
  for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$3/healthz" && break; sleep 0.1; done
  node dist/labs/tools/loadgen.js load --conns 2 --duration 2 --port "$3" --path "$PATH_UNDER_TEST" >/dev/null 2>&1 # warm up (JIT)
  node dist/labs/tools/loadgen.js load --conns $CONNS --duration $SECS --port "$3" --path "$PATH_UNDER_TEST" 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);const bad=Object.entries(r.statuses).filter(([k])=>k!=="200").reduce((a,[,v])=>a+v,0);console.log(`  ${process.argv[1].padEnd(9)} rps=${String(r.rps).padStart(9)}  p50=${r.latencyMs.p50}ms  p99=${r.latencyMs.p99}ms  non-200=${bad}`)})' "$1"
  kill -TERM "$pid"; wait "$pid" 2>/dev/null
}

echo "transport bench · node $(node -v) · GET $PATH_UNDER_TEST · $CONNS conns × ${SECS}s · $(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -m)"
for round in 1 2 3; do
  echo "round $round"
  run node:http dist/src/v1/main.js 3181
  run express dist/src/express/main.js 3182
  [ "${WITH_NEST:-1}" = 1 ] && run nest dist/src/nest/main.js 3183
done
