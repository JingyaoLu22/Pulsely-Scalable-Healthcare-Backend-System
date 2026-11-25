# Ch 3 lab image: a Linux userland with the OS observability tools the book
# names (/proc, strace, ss, vmstat). This is a LAB TOOL, not Pulsely's
# deployment image (that is Ch 36). v0 has no runtime dependencies, so the
# compiled dist/ is bind-mounted and run with plain `node`.
FROM node:26-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends strace procps iproute2 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /pulsely
