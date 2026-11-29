#!/usr/bin/env bash
# Ch 13 (reused in Ch 14): whatever service infrastructure/edge/compose.yaml runs
# (Express in Ch 13, NestJS since Ch 14) behind the Ch 6 edge (Envoy, TLS 1.3,
# re-encrypted hop to app1/app2 as pulsely-api.internal).
#
#   sh infrastructure/edge/certs/make-certs.sh && npm run build
#   bash labs/ch13/edge-drill.sh
#
#   1. the pipeline's headers and rulings, through the edge
#   2. a cursor minted on one instance verifies on the other (shared secret, Ch 11)
#   3. per-INSTANCE token buckets behind a round-robin edge (Ch 11's caveat, measured)
#   4. rolling restart under load: ADR-008's drain on the Express server
#
# The cursor secret is generated per run and only ever lives in this shell's env.
set -u
cd "$(dirname "$0")/../.."
DC="docker compose -f infrastructure/edge/compose.yaml"
CURL=(curl -s --cacert infrastructure/edge/certs/out/ca.pem --resolve api.pulsely.local:8443:127.0.0.1)
BASE=https://api.pulsely.local:8443
REYES='cookie: pulsely_session=sess-reyes'
export PULSELY_CURSOR_SECRET="${PULSELY_CURSOR_SECRET:-$(openssl rand -hex 32)}"

wait_healthy() {
  for _ in $(seq 1 60); do
    n=$(curl -s http://127.0.0.1:9901/clusters | grep -c 'health_flags::healthy')
    [ "$n" = 2 ] && return 0
    sleep 0.5
  done
  echo "  !! instances did not become healthy"
}
up() { # extra env assignments are passed through the environment
  $DC --profile lab up -d --force-recreate >/dev/null 2>&1
  wait_healthy
}
probe() { # label, curl args...
  local label=$1; shift
  printf '  %-44s %s\n' "$label" "$("${CURL[@]}" -o /dev/null -w '%{http_version} %{response_code} %{content_type}' "$@")"
}

echo "################ 1. the service's pipeline through the edge ($(grep -oE 'dist/src/[a-z0-9]+/main.js' infrastructure/edge/compose.yaml))"
PULSELY_RATE_LIMIT=1 up
probe 'GET /v1/appointment-slots (public)'          "$BASE/v1/appointment-slots"
probe 'GET /v1/patients (no session)'               "$BASE/v1/patients"
probe 'GET /v1/patients (session)'                  -H "$REYES" "$BASE/v1/patients"
probe 'GET /v1/encounters?sort=bogus (no session)'  "$BASE/v1/encounters?sort=bogus"
probe 'GET /v1/nope'                                "$BASE/v1/nope"
probe 'DELETE /v1/appointment-slots'                -X DELETE "$BASE/v1/appointment-slots"
probe 'OPTIONS /v1/encounters (preflight, allowed)' -X OPTIONS -H 'origin: https://app.pulsely.example' -H 'access-control-request-method: POST' "$BASE/v1/encounters"
probe 'GET /graphql'                                "$BASE/graphql"
probe 'GET /healthz (v0 route, delegated)'          "$BASE/healthz"
probe 'GET /reference/formulary (v0 route)'         "$BASE/reference/formulary"
probe 'POST /v1/claims, unsigned encounter'         -X POST -H "$REYES" -H 'content-type: application/json' -H "idempotency-key: drill-$RANDOM-$RANDOM" --data '{"encounterId":"01a1f82f-1e80-7000-8000-000000000000","cptCode":"99213","units":1,"chargeAmountCents":15000}' "$BASE/v1/claims"
echo "  response headers on the 401 (security + correlation survive the problem writer; HSTS once, from the edge):"
"${CURL[@]}" -D - -o /dev/null "$BASE/v1/patients" | tr -d '\r' | grep -iE '^(content-type|x-request-id|content-security-policy|x-content-type-options|x-frame-options|strict-transport-security|ratelimit-limit|server|x-powered-by):' | sed 's/^/    /'
rid=$("${CURL[@]}" -D - -o /dev/null -H 'x-request-id: client-chosen' "$BASE/v1/patients" | tr -d '\r' | grep -i '^x-request-id:' | cut -d' ' -f2)
sleep 0.5
echo "  one correlation id, minted by the EDGE (the client's 'client-chosen' is not trusted), adopted by the app:"
$DC logs edge 2>/dev/null | grep "rid=$rid" | grep -oE '\[edge\].*' | sed -E 's/ client=[^ ]+ xff="[^"]*"//; s/^/    /'
$DC logs app1 app2 2>/dev/null | grep "requestId=$rid" | sed -E 's/^(app[12])-1 *\| /    \1: /'
echo

echo "################ 2. a cursor minted by app1 verifies on app2 (PULSELY_CURSOR_SECRET shared)"
# Straight to each instance from inside the network, over the internal TLS hop: through the
# edge, which instance serves a request is up to Envoy (round-robin state is per worker thread).
direct() { # instance-ip, path → body, then the status on the last line
  $DC exec -T client curl -s --cacert /certs/ca.pem --resolve "pulsely-api.internal:3443:$1" -H "$REYES" -w '\n%{response_code}' "https://pulsely-api.internal:3443$2"
}
summary() { # page json → "N items, first <id>, nextCursor yes/no"
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(`${j.items.length} items, first ${j.items[0]?.id ?? "-"}, nextCursor ${j.nextCursor ? "yes" : "no"}`)})'
}
cursor_of() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).nextCursor ?? ""))'; }
p1=$(direct 10.60.0.11 '/v1/encounters?limit=5')
echo "  app1 GET /v1/encounters?limit=5            → $(echo "$p1" | tail -1): $(echo "$p1" | sed '$d' | summary)"
cursor=$(echo "$p1" | sed '$d' | cursor_of)
p2=$(direct 10.60.0.12 "/v1/encounters?limit=5&cursor=$cursor")
echo "  app2 GET /v1/encounters?limit=5&cursor=…   → $(echo "$p2" | tail -1): $(echo "$p2" | sed '$d' | summary)"
tampered="${cursor%?}$([ "${cursor: -1}" = A ] && echo B || echo A)"
p3=$(direct 10.60.0.12 "/v1/encounters?limit=5&cursor=$tampered")
echo "  app2 same cursor, last character changed   → $(echo "$p3" | tail -1): $(echo "$p3" | sed '$d' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).detail))')"
echo

echo "################ 3. per-instance buckets: 30 anonymous list reads (cost 2; anon read = 20 tokens, +2/s) in a burst"
echo "  through the edge (round-robin over app1 + app2):"
for i in $(seq 1 30); do "${CURL[@]}" -o /dev/null -w '%{response_code}\n' "$BASE/v1/appointment-slots"; done | sort | uniq -c | sed 's/^/    /'
echo "  straight at app1 only (from the client container, its own bucket):"
$DC exec -T client sh -c 'for i in $(seq 1 30); do curl -s -o /dev/null -w "%{response_code}\n" --cacert /certs/ca.pem --resolve pulsely-api.internal:3443:10.60.0.11 https://pulsely-api.internal:3443/v1/appointment-slots; done' | sort | uniq -c | sed 's/^/    /'
echo "  (each instance keeps its own buckets, so N instances admit about N times the budget: Ch 21 shares them)"
echo

echo "################ 4. rolling restart under load (32 TLS clients, GET /v1/appointment-slots, limiter OFF for the load test)"
PULSELY_RATE_LIMIT=0 up
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
$DC exec -T client sh -c "cd /pulsely && node dist/labs/tools/loadgen.js load --conns 32 --duration 24 --timeout 5000 \
  --tls 1 --ca /certs/ca.pem --servername api.pulsely.local --host 10.60.0.2 --port 8443 --path /v1/appointment-slots" \
  >/tmp/pulsely-ch13-roll.json 2>/dev/null &
L=$!
sleep 3;  echo "  t≈3s  stop app1 (SIGTERM)";  $DC stop -t 20 app1 >/dev/null 2>&1
echo "  app1 stopped; start it again";        $DC start app1 >/dev/null 2>&1; wait_healthy
echo "  stop app2 (SIGTERM)";                 $DC stop -t 20 app2 >/dev/null 2>&1
echo "  app2 stopped; start it again";        $DC start app2 >/dev/null 2>&1
wait "$L"
node -e '
  const r = JSON.parse(require("fs").readFileSync("/tmp/pulsely-ch13-roll.json", "utf8"));
  const ok = r.statuses["200"] || 0, total = Object.values(r.statuses).reduce((a, b) => a + b, 0), f = r.failures;
  console.log(`  completed=${r.completed} rps=${r.rps} p50=${r.latencyMs.p50}ms p99=${r.latencyMs.p99}ms max=${r.latencyMs.max}ms`);
  console.log(`  statuses=${JSON.stringify(r.statuses)} non-200=${total - ok}  dropped=${f.dropped} requestTimeouts=${f.requestTimeouts} refused=${f.refused}`);'
$DC logs edge --since "$since" 2>/dev/null | grep '\[edge\]' | grep -v ' -> 200 ' | grep -oE '(-> [0-9]+ flags=[A-Z,-]+)' | sort | uniq -c | sed 's/^/    edge non-200: /'
$DC logs app1 app2 --since "$since" 2>/dev/null | grep '\[shutdown\]' | sed -E 's/^(app[12])-1 *\| /    \1: /'
rm -f /tmp/pulsely-ch13-roll.json

PULSELY_RATE_LIMIT=1 up # leave the stack in its normal configuration
