# syntax=docker/dockerfile:1.6
# StateGov paid MCP server (mcp.stategov.io). Portable: everything is env
# driven and nothing here is specific to one host.
#
# Serves the stateleg MCP tool surface (src/mcp/) over Streamable HTTP.
# Read-only: every tool is a substrate read (platform-api / media-api).
#
# Every POST /mcp must carry an issued credential (Authorization: Bearer, or
# ?key= for header-less connectors). Who decides is MCP_ENTITLEMENTS_MODE:
#   entitlements  the external service (ENTITLEMENTS_API_URL + ENTITLEMENTS_SERVICE_TOKEN)
#   shadow        Postgres decides (DATABASE_URL), the service is compared
#   legacy        Postgres only (DATABASE_URL)
# The process refuses to start without the store its mode needs.
# `GET /health` stays open and reports that store's reachability.
#
# Other env: STATELEG_API_BASE, STATELEG_MEDIA_API_BASE, STATELEG_FEED_TOKEN,
# ARKANSAS_WATCH_API_BASE, MCP_PUBLIC_ORIGIN, STATELEG_MCP_PORT (default 8765).
#
# Build and run:
#   docker build -t stategov-mcp .
#   docker run -p 8765:8765 --env-file .env stategov-mcp

# ─── build stage ─────────────────────────────────────────────────────────────
FROM node:22.23.4-slim AS build
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Manifest-first install; pnpm-workspace.yaml allows esbuild's build script.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .

# Bundle the MCP entrypoint (esbuild, --packages=external — node_modules
# stays the runtime dependency carrier for @modelcontextprotocol/sdk etc.).
RUN pnpm build

# Drop devDependencies; the runtime stage copies node_modules from here.
RUN pnpm prune --prod

# ─── runtime stage ───────────────────────────────────────────────────────────
FROM node:22.23.4-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r app && useradd -r -g app -u 10010 -m app

WORKDIR /app

COPY --from=build --chown=app:app /app/dist/mcp ./dist/mcp
COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/package.json ./package.json

ENV NODE_ENV=production \
    STATELEG_MCP_PORT=8765

EXPOSE 8765

# GET /health makes no substrate call; it does make ONE cached one-row read of
# the credential store, and answers 503 only after that store has been
# unreachable past MCP_HEALTH_DB_GRACE_MS (default 120s). The probe cache (5s)
# is what keeps a 30s interval from being 30s of extra query load.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${STATELEG_MCP_PORT:-8765}/health >/dev/null || exit 1

USER app

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/mcp/stateleg-mcp.js"]
