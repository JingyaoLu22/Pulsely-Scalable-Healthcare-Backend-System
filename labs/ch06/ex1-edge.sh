#!/bin/sh
# Ch 6 Exercise 1: verify the edge, bullet by bullet (host-side runner).
# Prereqs: certs generated, `npm run build`, and
#   docker compose -f infrastructure/edge/compose.yaml --profile lab up -d
set -u
cd "$(dirname "$0")/../.."
DC="docker compose -f infrastructure/edge/compose.yaml"
C="$DC exec -T client"
CURL="curl -s --cacert /certs/ca.pem"
URL=https://api.pulsely.local:8443

echo "### A. plain HTTP → permanent redirect to HTTPS"
$C sh -c 'curl -sI http://api.pulsely.local:8080/patients/p-1001 | grep -iE "^HTTP|^location"'

echo; echo "### B. TLS terminates at the edge; ALPN negotiates h2 (verbose handshake, abridged)"
$C sh -c "$CURL -v --http2 $URL/patients/p-1001 -o /dev/null 2>&1 | grep -E 'ALPN|SSL connection|subject:|issuer:|subjectAltName|< HTTP/|< strict-transport|< alt-svc'"

echo; echo "### C. the same URL over each HTTP version (semantics identical, framing differs)"
for v in --http1.1 --http2 --http3-only; do
  $C sh -c "$CURL $v -o /dev/null -w '  curl $v → negotiated HTTP/%{http_version}, status %{http_code}\n' $URL/patients/p-1001"
done
echo "  edge access log (protocol per request):"
$DC logs edge --since 5s 2>/dev/null | grep '\[edge\]' | grep -oE '(HTTP/[0-9.]+) GET /patients/p-1001 -> [0-9]+' | sed 's/^/    /'

echo; echo "### D. L7 round-robin across two instances"
for i in 1 2 3 4 5 6; do $C sh -c "$CURL -o /dev/null $URL/" ; done
sleep 0.5
$DC logs edge --since 3s 2>/dev/null | grep '\[edge\].* GET / ' | grep -oE 'upstream=[0-9.:]+' | sed 's/^/    /'

echo; echo "### E. X-Forwarded-* : trusted ONLY from the edge"
echo "  (1) via the edge, with a SPOOFED X-Forwarded-For/Proto from the client:"
$C sh -c "$CURL -o /dev/null -H 'X-Forwarded-For: 6.6.6.6' -H 'X-Forwarded-Proto: http' $URL/patients/p-1002?via=edge"
sleep 0.5
$DC logs app1 app2 --since 3s 2>/dev/null | grep 'via=edge' | sed -E 's/.*(GET .*)/    v0 logged: \1/'
$DC logs edge --since 3s 2>/dev/null | grep 'via=edge' | grep -oE 'xff="[^"]*"' | sed 's/^/    edge forwarded: /'
echo "  (2) DIRECT to app1 (bypassing the edge), same spoofed headers:"
$C sh -c "node -e '
const t = require(\"node:tls\"), fs = require(\"node:fs\");
const s = t.connect({ host: \"10.60.0.11\", port: 3443, ca: fs.readFileSync(\"/certs/ca.pem\"), servername: \"pulsely-v0.internal\" }, () =>
  s.end(\"GET /patients/p-1003?via=direct HTTP/1.1\\r\\nHost: x\\r\\nX-Forwarded-For: 6.6.6.6\\r\\nX-Forwarded-Proto: http\\r\\nConnection: close\\r\\n\\r\\n\"));
s.on(\"data\", () => {});'"
sleep 0.5
$DC logs app1 --since 3s 2>/dev/null | grep 'via=direct' | sed -E 's/.*(GET .*)/    v0 logged: \1/'

echo; echo "### F. the internal hop is RE-ENCRYPTED: sniff app1's interface while fetching a chart"
docker run --rm --net container:pulsely-edge-app1-1 pulsely-lab-ch06 \
  sh -c 'tcpdump -i eth0 -nn -U --immediate-mode -s 0 -w /tmp/internal.pcap "tcp port 3443" 2>/dev/null & TD=$!; sleep 5; kill $TD; sleep 0.3; \
         echo "    packets on edge→app1 hop: $(tcpdump -nn -r /tmp/internal.pcap 2>/dev/null | wc -l)"; \
         echo "    plaintext hits for the patient MRN on that hop: $(tcpdump -nn -A -r /tmp/internal.pcap 2>/dev/null | grep -c MRN-0000)"; \
         echo "    TLS versions negotiated on that hop (ServerHello supported_versions; 0x0304 = TLS 1.3):"; \
         tshark -r /tmp/internal.pcap -d tcp.port==3443,tls -Y "tls.handshake.type == 2" -T fields -e tls.handshake.extensions.supported_version 2>/dev/null | sort | uniq -c | sed "s/^/      /"; \
         echo "    TLS record types (23 = application_data; TLS 1.3 disguises everything after the handshake as 23):"; \
         tshark -r /tmp/internal.pcap -d tcp.port==3443,tls -Y tls -T fields -e tls.record.content_type 2>/dev/null | tr "," "\n" | sort | uniq -c | sed "s/^/      /"' > /tmp/pulsely-sniff.txt 2>&1 &
SNIFF=$!
sleep 1.5
for i in 1 2 3 4; do $C sh -c "$CURL -o /dev/null -H 'Cookie: pulsely_session=sess-reyes' $URL/patients/p-1001/chart"; done
wait $SNIFF
cat /tmp/pulsely-sniff.txt
echo "  for contrast, what the edge sends the APP is a chart (decrypted at the edge, then re-encrypted):"
$C sh -c "$CURL -H 'Cookie: pulsely_session=sess-reyes' $URL/patients/p-1001/chart" | cut -c1-110 | sed 's/^/    /'

echo; echo "### G. the statelessness pitfall: v0 keeps vitals IN MEMORY, per instance"
$C sh -c "$CURL -o /dev/null -X POST -H 'Content-Type: application/json' -d '{\"type\":\"heart_rate\",\"value\":64,\"unit\":\"bpm\"}' $URL/patients/p-1003/vitals"
for i in 1 2 3 4; do $C sh -c "$CURL $URL/patients/p-1003/vitals | node -e 'let b=\"\";process.stdin.on(\"data\",d=>b+=d).on(\"end\",()=>console.log(\"    GET vitals → \"+JSON.parse(b).items.length+\" item(s)\"))'"; done
