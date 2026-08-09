# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:22-slim
FROM ${NODE_IMAGE} AS base
WORKDIR /app

# Pinned Cursor Agent CLI version. The agentc subprocess bundle is glibc-only;
# that is why the runtime base is Debian slim, not Alpine. Bump this ARG (and
# rebuild) to refresh the bundled agent — the download URL pins to this tag.
# Find the current tag via: curl -fsS https://cursor.com/install | grep -oE '20[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]+'
ARG CURSOR_AGENT_VERSION=2026.08.04-aaa8809

FROM base AS builder

# build-essential: native deps (better-sqlite3) need a C toolchain.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN --mount=type=cache,target=/root/.npm \
  npm install

COPY . ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# --- Cursor Agent CLI installer stage (kept off the final image) ---
FROM base AS cursor-agent
ARG CURSOR_AGENT_VERSION
ARG TARGETARCH
# BuildKit auto-sets TARGETARCH (amd64|arm64) on multi-arch builds. The github
# publish workflow passes --platform, so this is set there. Cursor's download
# path uses "x64" for amd64 — map that here. Do NOT use uname -m at build time:
# on the arm64 runner uname reports aarch64, which the Cursor endpoint 403s on.
RUN case "${TARGETARCH:-$(dpkg --print-architecture 2>/dev/null || uname -m)}" in \
      x86_64|amd64) ARCH=x64 ;; \
      aarch64|arm64) ARCH=arm64 ;; \
      *) echo "unsupported arch: ${TARGETARCH:-$(uname -m)}"; exit 1 ;; \
    esac && \
  echo "cursor-agent arch=${ARCH} (TARGETARCH=${TARGETARCH:-unset})" && \
  apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && \
  rm -rf /var/lib/apt/lists/* && \
  mkdir -p /opt/cursor-agent && \
  curl -fsSL "https://downloads.cursor.com/lab/${CURSOR_AGENT_VERSION}/linux/${ARCH}/agent-cli-package.tar.gz" \
  | tar --strip-components=1 -xzf - -C /opt/cursor-agent

FROM ${NODE_IMAGE} AS runner
WORKDIR /app

LABEL org.opencontainers.image.title="9router"

ENV NODE_ENV=production
ENV PORT=20128
ENV HOSTNAME=0.0.0.0
ENV NEXT_TELEMETRY_DISABLED=1
ENV DATA_DIR=/app/data
# Tell the cursor-api executor where the agentc binary lives so it does not
# depend on $PATH (the container process runs under a minimal env).
ENV CURSOR_AGENT_BIN=/usr/local/bin/agent

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/custom-server.js ./custom-server.js
COPY --from=builder /app/open-sse ./open-sse
# Next file tracing can omit sibling files; MITM runs server.js as a separate process.
COPY --from=builder /app/src/mitm ./src/mitm
# Standalone node_modules may omit deps only required by the MITM child process.
COPY --from=builder /app/node_modules/node-forge ./node_modules/node-forge
# Ensure `next` is available at runtime in case tracing did not include it.
COPY --from=builder /app/node_modules/next ./node_modules/next

# Cursor Agent CLI for the cursor-api provider (ACP-over-stdio executor).
# The bundle ships its own glibc node, so it runs as-is on Debian slim.
COPY --from=cursor-agent /opt/cursor-agent /opt/cursor-agent
RUN ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/agent && \
  ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent

RUN mkdir -p /app/data && chown -R node:node /app && \
  mkdir -p /app/data-home && chown node:node /app/data-home && \
  ln -sf /app/data-home /root/.9router 2>/dev/null || true

# Fix permissions at runtime (handles mounted volumes). gosu: Alpine's su-exec
# equivalent on Debian.
RUN apt-get update && apt-get install -y --no-install-recommends gosu ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && printf '#!/bin/sh\nchown -R node:node /app/data /app/data-home 2>/dev/null\nexec gosu node "$@"\n' > /entrypoint.sh \
  && chmod +x /entrypoint.sh

EXPOSE 20128

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "custom-server.js"]
