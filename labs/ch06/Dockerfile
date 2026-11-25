# Ch 6 lab client: curl WITH HTTP/3 (Debian trixie: nghttp3 + OpenSSL 3.5 QUIC),
# openssl s_client, tcpdump/tshark, tc/netem, and Node 26 for the lab scripts.
# A LAB TOOL, not a deployment image.
FROM node:26-bookworm-slim AS node
FROM debian:trixie-slim
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      curl ca-certificates openssl tcpdump tshark iproute2 procps \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /pulsely
