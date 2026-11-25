#!/bin/sh
# Ch 6 Exercise 3: head-of-line blocking, HTTP/1.1 vs HTTP/2 vs HTTP/3
# (host-side runner; the edge stack and lab client must be up).
#
# "A patient's document-heavy chart timeline" = 24 synthetic scanned documents
# of 128 KiB each (3 MiB). Network: +20 ms each way (40 ms RTT), then also 2 %
# loss each way. netem on the client's egress, and on the EDGE's egress toward
# the client (a sidecar sharing the edge's network namespace, filtered to the
# client's IP so edge→app traffic is untouched).
set -u
cd "$(dirname "$0")/../.."
DC="docker compose -f infrastructure/edge/compose.yaml"
C="$DC exec -T client"
TRIALS=${TRIALS:-5}

URLS=""
for i in $(seq 1 24); do URLS="$URLS https://api.pulsely.local:8443/patients/p-1001/documents/d-$i"; done

impair() { # netem-args
  $C tc qdisc add dev eth0 root netem $1
  docker run --rm --net container:pulsely-edge-edge-1 --cap-add NET_ADMIN pulsely-lab-ch06 sh -c "
    tc qdisc add dev eth0 root handle 1: prio &&
    tc qdisc add dev eth0 parent 1:3 handle 30: netem $1 &&
    tc filter add dev eth0 protocol ip parent 1:0 prio 3 u32 match ip dst 10.60.0.100/32 flowid 1:3"
}
heal() {
  $C tc qdisc del dev eth0 root 2>/dev/null
  docker run --rm --net container:pulsely-edge-edge-1 --cap-add NET_ADMIN pulsely-lab-ch06 tc qdisc del dev eth0 root 2>/dev/null
}

run() { # label curl-flags
  # One line per document per trial: "<trial> <http_version> <num_connects> <time_total> <code>".
  # --max-time 60: a lost QUIC/TLS handshake must not hang a trial forever.
  OUTS=""; for i in $(seq 1 24); do OUTS="$OUTS -o /dev/null"; done
  $C sh -c "
    for t in \$(seq 1 $TRIALS); do
      s=\$(date +%s%N)
      curl -s --max-time 60 --cacert /certs/ca.pem $2 --parallel $OUTS \
        -w \"\$t %{http_version} %{num_connects} %{time_total} %{http_code}\n\" $URLS
      e=\$(date +%s%N)
      echo \"WALL \$t \$(( (e - s) / 1000000 ))\"
    done" | node labs/ch06/hol-summary.mjs "$1"
}

echo "### all 24 documents, $TRIALS trials per protocol"
echo "## A. 40 ms RTT, no loss"
impair "delay 20ms"
run "h1.1x6" "--http1.1 --parallel-max 6"
run "h2" "--http2 --parallel-max 24"
run "h3" "--http3-only --parallel-max 24"
heal

echo "## B. 40 ms RTT + 2% packet loss in each direction"
impair "delay 20ms loss 2%"
run "h1.1x6" "--http1.1 --parallel-max 6"
run "h2" "--http2 --parallel-max 24"
run "h3" "--http3-only --parallel-max 24"
heal
