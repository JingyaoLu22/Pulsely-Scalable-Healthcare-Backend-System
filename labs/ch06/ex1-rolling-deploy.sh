#!/bin/sh
# Ch 6 Exercise 1 (last bullet): "Confirm a deploy of one instance doesn't drop
# traffic (draining works)." 32 TLS clients load the edge while instances are
# restarted. Three scenarios:
#   A. rolling deploy, readiness flip + 3 s delay (the configured behaviour)
#   B. rolling deploy, NO readiness delay (stop accepting at once)
#   C. a CRASH (SIGKILL) of one instance under load
set -u
cd "$(dirname "$0")/../.."
DC="docker compose -f infrastructure/edge/compose.yaml"

wait_healthy() {
  for _ in $(seq 1 60); do
    n=$(curl -s http://127.0.0.1:9901/clusters | grep -c 'health_flags::healthy')
    [ "$n" = 2 ] && return 0
    sleep 0.5
  done
  echo "  !! instances did not become healthy"
}

load() { # duration-seconds
  $DC exec -T client sh -c "cd /pulsely && node dist/labs/tools/loadgen.js load --conns 32 --duration $1 --timeout 5000 \
    --tls 1 --ca /certs/ca.pem --servername api.pulsely.local --host 10.60.0.2 --port 8443 --path /patients/p-1001" 2>/dev/null
}

summarize() { # json
  echo "$1" | node -e '
    const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const ok = r.statuses["200"] || 0, total = Object.values(r.statuses).reduce((a, b) => a + b, 0);
    const f = r.failures;
    console.log(`  completed=${r.completed} rps=${r.rps} p99=${r.latencyMs.p99}ms max=${r.latencyMs.max}ms`);
    console.log(`  statuses=${JSON.stringify(r.statuses)} non-200=${total - ok}  dropped=${f.dropped} requestTimeouts=${f.requestTimeouts} refused=${f.refused}`);'
}

edge_errors() { # since
  $DC logs edge --since "$1" 2>/dev/null | grep '\[edge\]' | grep -v ' -> 200 ' | grep -oE '(-> [0-9]+ flags=[A-Z,-]+)' | sort | uniq -c | sed 's/^/    edge non-200: /'
}

roll() { # label
  echo "## $1"
  wait_healthy
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  load 24 >/tmp/pulsely-roll.json &
  L=$!
  sleep 3;  echo "  t≈3s  stop app1 (SIGTERM)";  $DC stop -t 20 app1 >/dev/null 2>&1
  echo "  app1 stopped; start it again";        $DC start app1 >/dev/null 2>&1; wait_healthy
  echo "  stop app2 (SIGTERM)";                 $DC stop -t 20 app2 >/dev/null 2>&1
  echo "  app2 stopped; start it again";        $DC start app2 >/dev/null 2>&1
  wait "$L"
  summarize "$(cat /tmp/pulsely-roll.json)"
  edge_errors "$since"
  $DC logs app1 app2 --since "$since" 2>/dev/null | grep '\[shutdown\]' | sed -E 's/^(app[12])-1 *\| /    \1: /'
}

echo "################ A. rolling deploy WITH readiness flip (+3 s) then drain"
roll "A: PULSELY_READINESS_DRAIN_DELAY_MS=3000"
echo

echo "################ B. rolling deploy WITHOUT the readiness delay"
PULSELY_READINESS_DRAIN_DELAY_MS=0 $DC up -d --force-recreate app1 app2 >/dev/null 2>&1
roll "B: PULSELY_READINESS_DRAIN_DELAY_MS=0"
$DC up -d --force-recreate app1 app2 >/dev/null 2>&1   # back to the configured 3 s
echo

echo "################ C. CRASH: SIGKILL app1 under load (no drain at all)"
wait_healthy
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
load 12 >/tmp/pulsely-crash.json &
L=$!
sleep 4; echo "  t≈4s  kill -9 app1"; $DC kill -s SIGKILL app1 >/dev/null 2>&1
sleep 3; $DC start app1 >/dev/null 2>&1
wait "$L"
summarize "$(cat /tmp/pulsely-crash.json)"
edge_errors "$since"
