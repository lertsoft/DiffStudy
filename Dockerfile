# Multi-stage build for the hosted DiffLearn web service.
#
# Only the hosted server runs here. The CLI, the Ink TUI, and the MCP servers are
# not entry points in this image: they operate on a local working tree and spawn
# local LLM CLIs, neither of which belongs in a public container.

FROM oven/bun:1-alpine AS deps
WORKDIR /app

# Dependencies are installed from the lockfile in their own layer so a source
# change does not invalidate the (slow) install step.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-alpine AS runtime
WORKDIR /app

# git is not needed by the hosted server (it reads diffs over the GitHub API),
# but curl gives the platform a health probe without shipping a shell script.
RUN apk add --no-cache curl \
    && addgroup -S difflearn \
    && adduser -S -G difflearn difflearn

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src/config.ts src/net.ts src/version.ts ./src/
COPY src/git ./src/git
COPY src/llm ./src/llm
COPY src/hosted ./src/hosted

USER difflearn

ENV NODE_ENV=production \
    PORT=8080 \
    DIFFLEARN_BIND_HOST=0.0.0.0 \
    DIFFLEARN_TRUST_PROXY=true

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/healthz > /dev/null || exit 1

CMD ["bun", "run", "src/hosted/index.ts"]
