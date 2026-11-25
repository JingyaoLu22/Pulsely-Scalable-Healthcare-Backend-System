# Ch 4 lab image: JDK 25 (for the blocking thread-per-connection contrast
# server, the book's "enterprise lens") plus Node 26 (Pulsely v0, the lab
# tools), plus procps/strace for observing threads. A LAB TOOL, not a
# deployment image (that is Ch 36).
FROM node:26-bookworm-slim AS node
FROM eclipse-temurin:25-jdk-noble
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN apt-get update \
 && apt-get install -y --no-install-recommends procps strace iproute2 libatomic1 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /pulsely
