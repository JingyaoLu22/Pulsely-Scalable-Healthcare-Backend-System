#!/bin/sh
# Pulsely dev edge: a LOCAL certificate authority and two leaf certificates.
#
#   root CA  ──signs──▶  intermediate CA  ──signs──▶  edge.pem       (api.pulsely.local: the PUBLIC edge)
#                                          ──signs──▶  internal.pem   (pulsely-api.internal: the re-encrypted hop)
#
# A real three-link chain (Ch 6 §3 chain-of-trust): clients trust only ca.pem,
# so servers must send leaf + intermediate (the *.fullchain.pem files).
# Ch 13: the upstream is the Express service; its name is pulsely-api.internal
# (pulsely-v0.internal stays in the SANs so the Part I v0 server can still be
# put behind the same edge).
# Local development only: production certificates come from ACME (Let's
# Encrypt, 90-day lifetimes, automated renewal), never from this script.
set -eu
OUT="${1:-$(cd "$(dirname "$0")" && pwd)/out}"
mkdir -p "$OUT"
cd "$OUT"
EC="-newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes"

printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n' >intermediate.ext
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:api.pulsely.local,DNS:pulsely.local,DNS:localhost\n' >edge.ext
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:pulsely-api.internal,DNS:pulsely-v0.internal,DNS:app1,DNS:app2\n' >internal.ext

# 1. root CA (self-signed). In real life it lives offline, in an HSM.
openssl req -x509 $EC -days 3650 -subj "/CN=Pulsely Dev Root CA (lab only)" -keyout ca.key -out ca.pem \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:1" -addext "keyUsage=critical,keyCertSign,cRLSign"

# 2. intermediate CA, signed by the root
openssl req $EC -subj "/CN=Pulsely Dev Intermediate CA (lab only)" -keyout intermediate.key -out intermediate.csr
openssl x509 -req -in intermediate.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1825 -extfile intermediate.ext -out intermediate.pem

# 3. leaves, signed by the intermediate. 90 days, like Let's Encrypt.
for name in edge internal; do
  cn=$([ "$name" = edge ] && echo api.pulsely.local || echo pulsely-api.internal)
  openssl req $EC -subj "/CN=$cn" -keyout "$name.key" -out "$name.csr"
  openssl x509 -req -in "$name.csr" -CA intermediate.pem -CAkey intermediate.key -CAcreateserial -days 90 -extfile "$name.ext" -out "$name.pem"
  cat "$name.pem" intermediate.pem >"$name.fullchain.pem" # leaf FIRST, then the intermediate
done

rm -f ./*.csr ./*.ext ./*.srl
# Throwaway lab keys must be readable by the envoy container's user (uid 101).
# A real deployment keeps keys 0600, owned by the service user (or in a KMS/HSM).
chmod 644 ./*.key
openssl verify -CAfile ca.pem -untrusted intermediate.pem edge.pem internal.pem
