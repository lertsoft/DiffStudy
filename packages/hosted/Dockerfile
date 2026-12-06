# Multi-stage build for the hosted DiffStudy web service.
#
# Only the hosted server runs here. The CLI, the Ink TUI, and the MCP servers are
# not entry points in this image: they operate on a local working tree and spawn
# local LLM CLIs, neither of which belongs in a public container.

FROM oven/bun:1.2-alpine AS deps
WORKDIR /app

# Workspace manifests are copied first so dependency installs stay cached.
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/
COPY packages/local/package.json packages/local/
COPY packages/hosted/package.json packages/hosted/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.2-alpine AS runtime
WORKDIR /app

# git is not needed by the hosted server (it reads diffs over the GitHub API),
# but curl gives the platform a health probe without shipping a shell script.
RUN apk add --no-cache curl \
    && addgroup -S diffstudy \
    && adduser -S -G diffstudy diffstudy

COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY packages/hosted ./packages/hosted
COPY go-source/web/docs ./go-source/web/docs

USER diffstudy

ENV NODE_ENV=production \
    PORT=8080 \
    DIFFSTUDY_BIND_HOST=0.0.0.0 \
    DIFFSTUDY_TRUST_PROXY=true

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/healthz > /dev/null || exit 1

CMD ["bun", "run", "packages/hosted/src/index.ts"]
