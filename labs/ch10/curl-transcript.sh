#!/usr/bin/env bash
# Ch 10: record the contract's behaviour end to end against a running v1.
#   PORT=3199 HOST=127.0.0.1 PULSELY_QUIET=1 npm run start:v1 &
#   bash labs/ch10/curl-transcript.sh http://127.0.0.1:3199 > docs/chapters/evidence/chapter-10/curl-transcript.md
set -euo pipefail
B="${1:-http://127.0.0.1:3199}"
R='Cookie: pulsely_session=sess-reyes'
N='Cookie: pulsely_session=sess-nakamura'
O='Cookie: pulsely_session=sess-okafor'

show() {
  echo
  echo '```'
  printf '$'; printf ' %q' "$@"; echo
  "$@" 2>&1 | grep -viE '^(date|connection|keep-alive):' | tr -d '\r'
  echo
  echo '```'
}

echo "# Ch 10 curl transcript"
echo
echo "Against \`npm run start:v1\` (node:http, in-memory stores) at $B, $(date -u +%FT%TZ), node $(node --version)."
echo "Synthetic data. Date/Connection/Keep-Alive headers omitted. Produced by \`labs/ch10/curl-transcript.sh\`."

echo; echo "## 201 + Location + ETag"
show curl -si -X POST "$B/encounters" -H "$R" -H 'Content-Type: application/json' \
  -d '{"patientId":"p-1001","reason":"Follow-up: BP check","durationMinutes":20,"scheduledFor":"2026-12-01T09:00:00-05:00"}'
ENC=$(curl -s "$B/encounters?patientId=p-1001" -H "$R" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).items[0].id))')

echo; echo "## READ path: If-None-Match → 304"
show curl -si "$B/encounters/$ENC" -H "$R" -H 'If-None-Match: "v1"'

echo; echo '## WRITE path: Dr. Reyes If-Match "v1" → 200 "v2"; the covering clinician, still on "v1" → 412'
EDIT='{"reason":"Follow-up: BP check","durationMinutes":20,"scheduledFor":"2026-12-01T09:00:00-05:00","note":"BP 148/92. Increase lisinopril."}'
OTHER='{"reason":"Follow-up: BP check","durationMinutes":20,"scheduledFor":"2026-12-01T09:00:00-05:00","note":"No change."}'
show curl -si -X PUT "$B/encounters/$ENC" -H "$R" -H 'Content-Type: application/json' -H 'If-Match: "v1"' -d "$EDIT"
show curl -si -X PUT "$B/encounters/$ENC" -H "$N" -H 'Content-Type: application/json' -H 'If-Match: "v1"' -d "$OTHER"

echo; echo "## POST /claims + Idempotency-Key: first (201), retry (201 replayed), same key + different body (422)"
KEY='Idempotency-Key: 4f1a2c3e-0000-4000-8000-000000009b22'
CLAIM="{\"encounterId\":\"$ENC\",\"cptCode\":\"99213\",\"units\":1,\"chargeAmountCents\":9000}"
CLAIM2="{\"encounterId\":\"$ENC\",\"cptCode\":\"99214\",\"units\":1,\"chargeAmountCents\":9000}"
show curl -si -X POST "$B/claims" -H "$R" -H 'Content-Type: application/json' -H "$KEY" -d "$CLAIM"
show curl -si -X POST "$B/claims" -H "$R" -H 'Content-Type: application/json' -H "$KEY" -d "$CLAIM"
show curl -si -X POST "$B/claims" -H "$R" -H 'Content-Type: application/json' -H "$KEY" -d "$CLAIM2"

echo; echo "## 404 for an encounter you may not see (existence is PHI)"
show curl -si "$B/encounters/$ENC" -H "$O"

echo; echo "## 409 slot-unavailable: two front-desk staff, one slot"
show curl -si -X PUT "$B/appointment-slots/slot-0001/booking" -H "$R" -H 'Content-Type: application/json' -d '{"patientId":"p-1001"}'
show curl -si -X PUT "$B/appointment-slots/slot-0001/booking" -H "$N" -H 'Content-Type: application/json' -d '{"patientId":"p-1003"}'

echo; echo "## 405 + Allow; 406"
show curl -si -X DELETE "$B/claims" -H "$R"
show curl -si "$B/appointment-slots/slot-0001" -H 'Accept: text/html'

echo; echo "## /metrics: responses by ROUTE TEMPLATE × status family; idempotency outcomes"
show curl -s "$B/metrics"
