#!/bin/sh
# Ch 8 Exercise 2: validate ADR-008 (host-side; lab Postgres on 127.0.0.1:5433; `npm run build` first).
set -u
cd "$(dirname "$0")/../.."
H="node dist/labs/ch08/drain-hammer.js"
echo "################ A. ADR-008 policy: readiness window 1500 ms (≥ export p99), deadline 30 s"
$H --workers 16 --sigterm-at 3000 --readiness-delay 1500
echo; echo "################ B. short readiness window (300 ms < export duration): the listener closes with requests in flight"
$H --workers 16 --sigterm-at 3000 --readiness-delay 300
echo; echo "################ C. the race: NO readiness window and a client that ignores readiness (stop-accepting first)"
$H --workers 16 --sigterm-at 3000 --readiness-delay 0 --ignore-readiness
echo; echo "################ D. the backstop: MISCONFIGURED export time cap (600 s) > drain deadline (2 s); 5,000,000-row exports take ~150 s"
$H --workers 2 --provider reyes --sigterm-at 3000 --readiness-delay 300 --deadline 2000 --time-cap 600000
