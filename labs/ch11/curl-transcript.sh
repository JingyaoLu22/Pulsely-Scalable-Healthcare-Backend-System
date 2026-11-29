#!/usr/bin/env bash
# Ch 11: record the evolved contract end to end against a running v1.
#   PULSELY_CURSOR_SECRET=$(openssl rand -hex 32) PORT=3199 HOST=127.0.0.1 PULSELY_QUIET=1 npm run start:v1 &
#   bash labs/ch11/curl-transcript.sh http://127.0.0.1:3199 > docs/chapters/evidence/chapter-11/curl-transcript.md
set -euo pipefail
B="${1:-http://127.0.0.1:3199}"
R='Cookie: pulsely_session=sess-reyes'
A='Cookie: pulsely_session=sess-acme-labs'

show() {
  echo
  echo '```'
  printf '$'; printf ' %q' "$@"; echo
  "$@" 2>&1 | grep -viE '^(date|connection|keep-alive|content-length):' | tr -d '\r'
  echo
  echo '```'
}
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);console.log(process.argv[1].split(".").reduce((o,k)=>o[k],v))})' "$1"; }

echo "# Ch 11 curl transcript"
echo
echo "Against \`npm run start:v1\` at $B (default rate policy, a cursor secret set for the run), $(date -u +%FT%TZ), node $(node --version)."
echo "Synthetic data. Date/Connection/Keep-Alive/Content-Length omitted. Produced by \`labs/ch11/curl-transcript.sh\`."

echo; echo "## The Ch 10 path still works, and says it is deprecated (and what replaces it)"
show curl -sI "$B/appointment-slots/slot-0001"

echo; echo "## /v1: the same contract, no deprecation; RateLimit-* on every response"
show curl -sI "$B/v1/appointment-slots/slot-0001"

echo; echo "## Keyset pages: an opaque, signed cursor (orders, newest first, limit 2)"
show curl -s "$B/v1/orders?limit=2&kind=lab" -H "$R"
CURSOR=$(curl -s "$B/v1/orders?limit=2&kind=lab" -H "$R" | json nextCursor)
show curl -s "$B/v1/orders?limit=2&kind=lab&cursor=$CURSOR" -H "$R"

echo; echo "## The same cursor with OTHER filters, or edited by hand: 400 (and counted)"
show curl -s "$B/v1/orders?limit=2&kind=prescription&cursor=$CURSOR" -H "$R"
TAMPERED="$(printf '%s' "$CURSOR" | cut -d. -f1 | rev).$(printf '%s' "$CURSOR" | cut -d. -f2)"
show curl -s "$B/v1/orders?limit=2&kind=lab&cursor=$TAMPERED" -H "$R"

echo; echo "## Validation at the boundary: limit cap, sort allow-list, no offset pagination"
show curl -s "$B/v1/encounters?limit=99999" -H "$R"
show curl -s "$B/v1/encounters?sort=ssn" -H "$R"
show curl -s "$B/v1/orders?page=4200" -H "$R"

echo; echo "## An integration partner: only the orders routed to it; nothing clinical"
show curl -s "$B/v1/orders?limit=1" -H "$A"
show curl -s "$B/v1/encounters" -H "$A"

echo; echo "## Search costs 5 tokens: a tight loop of patient searches meets the wall (first 429 shown)"
for i in $(seq 1 60); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/search/patients?q=jose" -H "$R")
  if [ "$CODE" = "429" ]; then echo; echo "(search #$i was the first 429)"; break; fi
done
show curl -si "$B/v1/search/patients?q=jose" -H "$R"

echo; echo "## /metrics: versions, rate limiting, cursor failures, deprecated-field reads"
show curl -s "$B/metrics"
