#!/bin/sh
# Host-side runner for Ch 5 Exercise 2. Starts the mock DNS hierarchy and adds
# a 20 ms delay to the resolver's UPSTREAM packets only (dst 10.53.0.0/29 =
# root/TLD/auth), so each iterative hop of a cold lookup costs a visible round
# trip while answers from the resolver's cache to the client stay instant.
# Then it runs the in-client checks.
set -eu
cd "$(dirname "$0")/dns"
docker compose up -d --force-recreate >/dev/null 2>&1
sleep 2
docker compose exec -T resolver sh -c '
  tc qdisc add dev eth0 root handle 1: prio &&
  tc qdisc add dev eth0 parent 1:3 handle 30: netem delay 20ms &&
  tc filter add dev eth0 protocol ip parent 1:0 prio 3 u32 match ip dst 10.53.0.0/29 flowid 1:3'
echo "# resolver egress to root/TLD/auth (10.53.0.0/29): $(docker compose exec -T resolver tc qdisc show dev eth0 | grep netem)"
docker compose exec -T client sh /pulsely/labs/ch05/ex2-dns.sh
