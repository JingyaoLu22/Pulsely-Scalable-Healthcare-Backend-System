#!/bin/sh
# Ch 5 Exercise 2: watch DNS resolve and rotate (run in the `client` container
# of labs/ch05/dns/compose.yaml, via labs/ch05/ex2-dns-run.sh, which adds a
# 20 ms delay to every UPSTREAM query the resolver makes).
set -u
q() { dig @10.53.0.10 "$1" +noall +answer +stats | grep -E 'IN\s+A|Query time' | tr -s ' \t' ' ' | tr '\n' ' '; echo; }

echo "### 1. the cache hierarchy, measured (resolver cache is empty at this point)"
echo "# a) api.pulsely.health, COLD: resolver walks root → .health → pulsely.health (3 upstream hops)"
q api.pulsely.health
echo "# b) portal.pulsely.health, a NEW name in the same zone: delegations already cached (1 upstream hop)"
q portal.pulsely.health
echo "# c) api.pulsely.health again, every 5 s: CACHED (0 upstream hops); the TTL counts down"
for i in 1 2 3; do sleep 5; q api.pulsely.health; done
echo
echo "### 2. dig +trace @10.53.0.2 api.pulsely.health   (the delegation walk, done by dig itself)"
dig +trace +nodnssec @10.53.0.2 api.pulsely.health
echo
echo "### 3. round-robin: dig +short x5 via the resolver (rotation of the SAME three records)"
for i in 1 2 3 4 5; do dig +short @10.53.0.10 api.pulsely.health | tr '\n' ' '; echo; done
echo "### 3b. which address comes FIRST over 300 queries (a client that takes the first answer goes there)"
for i in $(seq 1 300); do dig +short @10.53.0.10 api.pulsely.health | head -1; done | sort | uniq -c
echo
echo "### 4. Node: dns.lookup (OS path: honours /etc/hosts) vs dns.resolve4 (a real DNS query)"
grep api.pulsely.health /etc/hosts
node -e '
const dns = require("node:dns");
dns.lookup("api.pulsely.health", (e, addr) => console.log("dns.lookup   ->", e ? e.code : addr));
dns.resolve4("api.pulsely.health", { ttl: true }, (e, recs) => console.log("dns.resolve4 ->", e ? e.code : JSON.stringify(recs)));
'
