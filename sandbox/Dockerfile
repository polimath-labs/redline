FROM debian:trixie-slim

LABEL org.opencontainers.image.source="https://github.com/polimath-labs/redline"
LABEL org.opencontainers.image.description="Lightweight sandbox image for Redline pull request review agents"
LABEL org.opencontainers.image.licenses="MIT"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    jq \
    python3 \
    ripgrep \
    unzip \
  && rm -rf /var/lib/apt/lists/* \
  && useradd -m -u 1001 -d /home/redline -s /bin/sh redline

ENV HOME=/home/redline
ENV PATH="/home/redline/.local/bin:/home/redline/.bun/bin:/home/redline/.cargo/bin:/home/redline/go/bin:/home/redline/bin:${PATH}"

USER redline
WORKDIR /repo
