#!/bin/sh
# Ch 6 Exercise 4: cache + safety drill. For each (cache policy × app headers)
# combination: is public reference data shared (it should be), and can one
# clinician's session pull back a chart cached for another (it must not)?
#   Dr. Reyes  (sess-reyes)  IS on p-1001's care team → 200
#   Dr. Okafor (sess-okafor) is NOT                    → must get 403
set -u
cd "$(dirname "$0")/cache"
DC="docker compose -f compose.yaml"

drill() { # VCL UNSAFE_APP label
  VCL=$1 UNSAFE_APP=$2 $DC up -d --force-recreate >/dev/null 2>&1
  sleep 2
  echo "## $3   (VCL=$1.vcl, app chart headers: $([ "$2" = 1 ] && echo 'public, max-age=60' || echo 'private, no-store + Vary: Cookie'))"
  $DC exec -T client sh -c '
    V=http://10.70.0.2:8080
    show() { curl -s -D /tmp/h -o /tmp/b "$@"; printf "%s %s cache-control=[%s] " "$(head -1 /tmp/h | cut -d" " -f2)" "$(grep -i ^x-cache /tmp/h | tr -d "\r" | cut -d" " -f2)" "$(grep -i ^cache-control /tmp/h | tr -d "\r" | cut -d" " -f2-)"; }
    for i in 1 2; do printf "  formulary #%s:                     " $i; show $V/reference/formulary; node -e "console.log(\"generatedAt=\"+JSON.parse(require(\"fs\").readFileSync(\"/tmp/b\")).generatedAt)"; done
    printf "  Dr. Reyes   GET /patients/p-1001/chart: "; show -H "Cookie: pulsely_session=sess-reyes" $V/patients/p-1001/chart; node -e "const b=JSON.parse(require(\"fs\").readFileSync(\"/tmp/b\"));console.log(b.viewer?\"viewer=\"+b.viewer:JSON.stringify(b))"
    printf "  Dr. Okafor  GET /patients/p-1001/chart: "; show -H "Cookie: pulsely_session=sess-okafor" $V/patients/p-1001/chart; node -e "const b=JSON.parse(require(\"fs\").readFileSync(\"/tmp/b\"));console.log(b.viewer?\"LEAK! got \"+b.patient.name+\"\x27s chart rendered for \"+b.viewer:JSON.stringify(b))"
    printf "  anonymous   GET /patients/p-1001/chart: "; show $V/patients/p-1001/chart; node -e "const b=JSON.parse(require(\"fs\").readFileSync(\"/tmp/b\"));console.log(b.viewer?\"LEAK! got \"+b.patient.name+\"\x27s chart rendered for \"+b.viewer:JSON.stringify(b))"
  '
  echo
}

drill safe   0 "1. correct cache + correct headers"
drill unsafe 0 "2. BROKEN cache config, correct headers (defense in depth)"
drill safe   1 "3. correct cache config, BROKEN headers"
drill unsafe 1 "4. BOTH broken: drop 'private' AND key without the auth cookie"
drill safe   0 "5. close it again"
$DC down >/dev/null 2>&1
