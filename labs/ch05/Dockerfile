# Ch 5 lab image: Node 26 + the network observability tools the chapter names
# (tcpdump, tshark for "Follow TCP Stream", dig, ss, curl). A LAB TOOL.
FROM node:26-bookworm-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      tcpdump tshark dnsutils iproute2 procps curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /pulsely
