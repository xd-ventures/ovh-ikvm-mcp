# Stage 1 — Install production dependencies
FROM docker.io/oven/bun:1.5.0 AS base
FROM base AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

# Stage 2 — Runtime
FROM base
WORKDIR /app

LABEL org.opencontainers.image.title="ovh-ikvm-mcp" \
      org.opencontainers.image.description="MCP server for bare metal iKVM/IPMI console access" \
      org.opencontainers.image.source="https://github.com/xd-ventures/ovh-ikvm-mcp" \
      org.opencontainers.image.licenses="Apache-2.0"

RUN groupadd --system --gid 1001 app && \
    useradd --system --uid 1001 --gid app --no-create-home app

COPY --chown=app:app --from=deps /app/node_modules ./node_modules
COPY --chown=app:app package.json ./
COPY --chown=app:app src ./src

ENV MCP_HOST=0.0.0.0
EXPOSE 3001
USER app

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:3001/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]

ENTRYPOINT ["bun", "run", "src/index.ts"]
