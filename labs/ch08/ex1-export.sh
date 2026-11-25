#!/bin/sh
# Ch 8 Exercise 1: the bounded export vs the naive one (host-side runner).
# Prereqs: lab Postgres up + seeded (infrastructure/lab, db/lab/ch08_*.sql),
# `npm run build`, images node:26-bookworm-slim and pulsely-lab-ch06 (curl).
#
#   A. streaming export of 5,000,000 rows from a 512 MB container: sample RSS
#   B. the same export to a SLOW client (curl --limit-rate): what Postgres sees
#   C. the NAIVE export (db.query + JSON.stringify), default heap      → V8 heap OOM
#   D. the NAIVE export with --max-old-space-size ABOVE the container   → kernel OOMKill (137)
set -u
cd "$(dirname "$0")/../.."
NET=pulsely-lab_default
DB=postgres://pulsely:devpassword@postgres:5432/pulsely
REYES='Cookie: pulsely_session=sess-reyes'

start_v1() { # name extra-node-args...
  name=$1; shift
  docker rm -f "$name" >/dev/null 2>&1
  docker run -d --name "$name" --network "$NET" --memory 512m --memory-swap 512m \
    -v "$PWD":/pulsely:ro -w /pulsely \
    -e DATABASE_URL="$DB" -e PULSELY_QUIET=1 -e PULSELY_LAB_ROUTES=1 \
    -e PULSELY_EXPORT_MAX_ROWS=0 -e PULSELY_EXPORT_TIME_CAP_MS=600000 -e PULSELY_DRAIN_DEADLINE_MS=700000 \
    node:26-bookworm-slim node "$@" dist/src/v1/main.js >/dev/null
  sleep 2
}
sample() { # name → "rssMB cgroupMB"
  docker exec "$1" sh -c 'echo "$(awk "/^VmRSS/ {printf \"%d\", \$2/1024}" /proc/1/status) $(( $(cat /sys/fs/cgroup/memory.current) / 1048576 ))"' 2>/dev/null
}
client() { docker run --rm --network "$NET" pulsely-lab-ch06 "$@"; }

echo "################ A. streaming export, 5,000,000 rows, container limit 512 MB"
start_v1 pulsely-v1
echo "  before:            rssMB cgroupMB = $(sample pulsely-v1)"
client sh -c "curl -s -H '$REYES' -H 'Accept-Encoding: gzip' -o /tmp/out.gz -w 'HTTP %{http_code}, %{size_download} gzip bytes in %{time_total} s\n' http://pulsely-v1:3100/exports/encounters && echo \"  rows received: \$(gunzip -c /tmp/out.gz | wc -l)\"" &
C=$!
max=0
t0=$(date +%s)
while kill -0 "$C" 2>/dev/null; do
  s=$(sample pulsely-v1); echo "  t+$(( $(date +%s) - t0 ))s rssMB cgroupMB = $s"; r=${s%% *}; [ "${r:-0}" -gt "$max" ] && max=$r
  sleep 2
done
wait "$C"
echo "  PEAK RSS during the export: ${max} MB"
docker exec pulsely-v1 true && echo "  container still running: $(docker inspect -f '{{.State.Status}}' pulsely-v1)"

echo; echo "################ B. a SLOW client (1 MB/s): backpressure reaches Postgres"
client sh -c "curl -s --limit-rate 1M -H '$REYES' -o /dev/null --max-time 8 http://pulsely-v1:3100/exports/encounters" &
C=$!
sleep 5
echo "  server: rssMB cgroupMB = $(sample pulsely-v1)"
echo "  Postgres's view of the export session (pg_stat_activity):"
docker exec pulsely-lab-postgres-1 psql -U pulsely -d pulsely -At -F ' | ' -c \
  "SELECT state, wait_event_type, wait_event, left(query, 60) FROM pg_stat_activity WHERE query LIKE 'SELECT id, patient_id%' OR query LIKE 'FETCH%'" | sed 's/^/    /'
wait "$C" 2>/dev/null
docker rm -f pulsely-v1 >/dev/null

echo; echo "################ C. NAIVE export (default V8 heap) in the same 512 MB container"
start_v1 pulsely-v1-naive
client sh -c "curl -s -H '$REYES' -o /dev/null -w '  client: HTTP %{http_code} after %{time_total} s\n' --max-time 300 http://pulsely-v1-naive:3100/lab/exports/encounters/naive" || true
sleep 2
echo "  container: status=$(docker inspect -f '{{.State.Status}}' pulsely-v1-naive) exitCode=$(docker inspect -f '{{.State.ExitCode}}' pulsely-v1-naive) OOMKilled=$(docker inspect -f '{{.State.OOMKilled}}' pulsely-v1-naive)"
docker logs pulsely-v1-naive 2>&1 | grep -E 'FATAL|heap|Allocation' | head -3 | sed 's/^/  log: /'
docker rm -f pulsely-v1-naive >/dev/null

echo; echo "################ D. NAIVE export with --max-old-space-size=4096 (heap limit ABOVE the 512 MB container)"
start_v1 pulsely-v1-naive --max-old-space-size=4096
client sh -c "curl -s -H '$REYES' -o /dev/null -w '  client: HTTP %{http_code} after %{time_total} s\n' --max-time 300 http://pulsely-v1-naive:3100/lab/exports/encounters/naive" || true
sleep 2
echo "  container: status=$(docker inspect -f '{{.State.Status}}' pulsely-v1-naive) exitCode=$(docker inspect -f '{{.State.ExitCode}}' pulsely-v1-naive) OOMKilled=$(docker inspect -f '{{.State.OOMKilled}}' pulsely-v1-naive)"
docker rm -f pulsely-v1-naive >/dev/null
