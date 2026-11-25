#!/bin/sh
# Ch 6 Exercise 2: handshake archaeology (host-side runner; the edge stack and
# the lab client must be up). The client's egress gets a 50 ms delay, so each
# round trip is visible in curl's timers (+ ~50 ms per RTT).
set -u
cd "$(dirname "$0")/../.."
C="docker compose -f infrastructure/edge/compose.yaml exec -T client"

echo "### 1. openssl s_client: protocol, cipher, ALPN, and the certificate CHAIN the edge sends"
$C sh -c 'echo | openssl s_client -connect 10.60.0.2:8443 -servername api.pulsely.local -alpn h2,http/1.1 -CAfile /certs/ca.pem -showcerts 2>/dev/null' \
  | grep -E '^ *[0-9] s:|^ *i:|^New, |^Protocol|^ *Cipher *:|^ALPN|^Verify return|Server Temp Key|Peer signature type'

echo; echo "### 2. the ClientHello, decoded by tshark: cipher list, SNI, ALPN offer, versions, key share"
$C sh -c 'tcpdump -i eth0 -nn -U --immediate-mode -s 0 -w /tmp/hello.pcap "tcp port 8443" 2>/dev/null & TD=$!; sleep 1;
          curl -s -o /dev/null --cacert /certs/ca.pem https://api.pulsely.local:8443/; sleep 0.5; kill $TD; sleep 0.3;
          tshark -r /tmp/hello.pcap -Y "tls.handshake.type == 1" -V 2>/dev/null \
            | grep -E "Cipher Suites \(|Cipher Suite: |Server Name: |ALPN Next Protocol: |Supported Version: |Key Share Entry: Group" | sed "s/^ */  /"'

echo; echo "### 3. count the round trips: TLS 1.3 vs TLS 1.2 (client egress delayed by 50 ms)"
$C tc qdisc add dev eth0 root netem delay 50ms
for v in "1.3" "1.2"; do
  $C sh -c "for i in 1 2 3 4 5; do curl -s -o /dev/null --cacert /certs/ca.pem --tlsv$v --tls-max $v \
     -w '%{time_connect} %{time_appconnect} %{time_starttransfer}\n' https://api.pulsely.local:8443/patients/p-1001; done" \
  | awk -v v="$v" '{tcp+=$1; tls+=($2-$1); ttfb+=$3; n++} END {printf "  TLS %s: TCP connect %.0f ms | TLS handshake %.0f ms | time to first byte %.0f ms   (mean of %d)\n", v, 1000*tcp/n, 1000*tls/n, 1000*ttfb/n, n}'
done
$C tc qdisc del dev eth0 root

echo; echo "### 4. on the wire: is the server certificate visible to an eavesdropper?"
for v in "1.3" "1.2"; do
  $C sh -c "tcpdump -i eth0 -nn -U --immediate-mode -s 0 -w /tmp/v.pcap 'tcp port 8443' 2>/dev/null & TD=\$!; sleep 1;
            curl -s -o /dev/null --cacert /certs/ca.pem --tlsv$v --tls-max $v https://api.pulsely.local:8443/; sleep 0.5; kill \$TD; sleep 0.3;
            echo \"  TLS $v: handshake messages tshark can read in clear: \$(tshark -r /tmp/v.pcap -Y tls.handshake -T fields -e tls.handshake.type 2>/dev/null | tr '\n' ' ')\";
            echo \"           certificate subjects visible: \$(tshark -r /tmp/v.pcap -Y tls.handshake.certificate -T fields -e x509sat.uTF8String -e x509sat.printableString 2>/dev/null | tr '\n\t' '  ' | tr -s ' ')\""
done
echo "  (handshake types: 1 ClientHello, 2 ServerHello, 11 Certificate, 12 ServerKeyExchange, 14 ServerHelloDone, 16 ClientKeyExchange, 20 Finished)"

echo; echo "### 5. the incomplete-chain pitfall (§6): verify the leaf WITHOUT and WITH the intermediate"
$C sh -c 'openssl verify -CAfile /certs/ca.pem /certs/edge.pem 2>&1 | tail -1 | sed "s/^/  leaf only:          /";
          openssl verify -CAfile /certs/ca.pem -untrusted /certs/intermediate.pem /certs/edge.pem 2>&1 | sed "s/^/  leaf + intermediate: /"'
