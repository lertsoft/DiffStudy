# DiffStudy 🔍

**Interactive git diff learning tool with LLM-powered explanations**

DiffStudy helps developers understand code changes through an interactive terminal UI with AI-powered explanations. Navigate diffs with keyboard controls, click on changes to ask questions, and get instant AI insights.

![Demo](DiffStudy_Demo.gif)

## Features

- **🎨 Interactive Diff Viewer** - Red/green syntax highlighting with keyboard navigation
- **💬 Click-to-Ask** - Select any change and ask questions about it
- **🚀 Unified Dashboard** - View local, staged, and history on one screen in the terminal
- **🔀 Commit Comparison** - Select any two commits in Web or CLI to see and analyze the diff between them
- **🌐 Remote Web UI** - Beautiful local web interface with comparison support and AI chat
- **🆓 Use Your Subscriptions** - Works with Gemini CLI, Claude Code, Cursor (no API fees!)
- **🤖 API Support** - Native support for OpenAI, Anthropic, and Google AI APIs
- **🔌 MCP Server** - Full integration with Cursor, Claude Code, and other MCP clients (stdio **and** stateless Streamable HTTP, MCP spec `2026-07-28`)
- **📁 Multi-Repo** - Point DiffStudy at any local clone with `--repo` / `$DIFFSTUDY_REPO`, or a per-request `repo` argument — no `cd` required
- **⌨️ Keyboard First** - Full scrolling and windowing support for large diffs and histories

### Deciding between the GO version or Typescript version

- CPU Time is fairly lower on the GO version compared to the Typescript version (it is also far less interactive):
<img width="1018" height="92" alt="diffstudy-cpu" src="https://github.com/user-attachments/assets/79d7ddfc-2edd-4f25-89e3-1c314492db77" />

- Memory consumption has a huge difference, if I were in a resource constraint machine GO would be my go to:
<img width="1108" height="113" alt="diffstudy-memory" src="https://github.com/user-attachments/assets/65d4441f-5a34-408e-9a81-7e74fc0753e7" />

- Disk usage, I do not know why it is higher as I did the same thing... maybe it just node doing node things?
<img width="622" height="97" alt="diffstudy-readandwrite" src="https://github.com/user-attachments/assets/61c2d4d7-9d04-4f7d-b163-8ab6e05c3e1a" />


## Getting Started

### One-Line Install (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/lertsoft/DiffStudy/master/install.sh | bash
```

### Manual Installation

```bash
# Clone and install
git clone https://github.com/lertsoft/DiffStudy.git
cd DiffStudy
bun install

# Run directly
bun run dev

# Or expose the `diffstudy` command globally (run from the repository root)
bun link
```

Verify a manual install with `bun run smoke:install`, which links the repository
in a throwaway directory and runs `diffstudy --version`.

### Development

This repository is a Bun workspaces monorepo:

| Package | Path | Purpose |
| --- | --- | --- |
| `@diffstudy/shared` | `packages/shared` | Git parsing, LLM client, config |
| `@diffstudy/local` | `packages/local` | CLI, MCP, local API, web UI |
| `@diffstudy/hosted` | `packages/hosted` | Public hosted web service |

```bash
# Clone and install
git clone https://github.com/lertsoft/DiffStudy.git
cd DiffStudy
bun install

# Local CLI / web UI
bun run dev
bun run web

# Hosted server (local)
bun run hosted
bun run hosted:dev

# Run tests, lint, typecheck
bun test
bun run lint
bun run typecheck
```


## Quick Start

```bash
# 🌐 Launch the Web UI (recommended!)
diffstudy web

# Terminal: View local changes interactively
diffstudy local

# View staged changes only
diffstudy local --staged

# Compare commits
diffstudy commit abc123
diffstudy commit abc123 --compare def456

# Compare branches
diffstudy branch main feature/new-auth

# Quick AI explanations (non-interactive)
diffstudy explain
diffstudy review
diffstudy summary

# Interactive Compare
diffstudy local       # Use Tab to switch to History, then Enter to select
diffstudy web         # Click '+' buttons next to commits to compare two SHAs
```

### Working Across Multiple Repos

DiffStudy is designed to jump between the many repos you've downloaded from GitHub, GitLab, etc. without changing directories:

```bash
# Point any command at a specific repo
diffstudy --repo ~/code/some-clone local
diffstudy -C ~/code/another-repo history -n 20
diffstudy --repo ~/code/some-clone web       # serve the web UI for that repo

# Or set a default for the session
export DIFFSTUDY_REPO=~/code/some-clone
diffstudy explain
```

The web/API server and MCP server can also serve **many** repos at once: pass a
`?repo=/abs/path` query param to REST endpoints, or a `repo` argument to any MCP tool.
HTTP callers are limited to the default repo and its descendants unless you explicitly
allow more roots with `DIFFSTUDY_ALLOWED_REPO_ROOTS` (colon-separated on macOS/Linux,
semicolon-separated on Windows).

## Server Security

The API/web server and the HTTP MCP server hand out the contents of local
repositories, can check out branches, and can spend your LLM credits, so both
are locked down to your machine by default:

- **Loopback only.** They bind `127.0.0.1`, not every interface.
- **Origin validation.** Browser requests are only accepted from loopback
  origins, so a page you merely visit cannot drive the server — including via
  DNS rebinding, where an attacker's hostname resolves to `127.0.0.1` but the
  `Origin` header still gives them away. Non-browser clients (curl, MCP
  clients, the CLI) send no `Origin` and are unaffected.
- **Repo allowlisting.** HTTP callers can only reach the default repo and its
  descendants unless you widen `DIFFSTUDY_ALLOWED_REPO_ROOTS`.

| Variable | Purpose |
| --- | --- |
| `DIFFSTUDY_HOST` | Address to bind. Set `0.0.0.0` to expose a server on your network. |
| `DIFFSTUDY_ALLOWED_ORIGINS` | Comma-separated browser origins to allow in addition to loopback. `*` disables the check. |
| `DIFFSTUDY_ALLOWED_REPO_ROOTS` | Extra directory roots HTTP callers may read repos from. |

Exposing a server beyond loopback means anyone who can reach it can read those
repositories, so pair `DIFFSTUDY_HOST` with an explicit origin allowlist and
your own authentication in front.

## Hosted Mode (public web service)

Hosted mode is a **separate server** for running DiffStudy as a public website,
where visitors browse repositories straight from GitHub by swapping `github.com`
for your host:

```
https://github.com/oven-sh/bun/pull/38237
https://your-host/oven-sh/bun/pull/38237
```

```bash
# Run it locally
GITHUB_TOKEN=ghp_... PORT=8080 bun run hosted

# Or with reload on change
GITHUB_TOKEN=ghp_... bun run hosted:dev
```

It reads commits, pull requests, and comparisons through the GitHub REST API —
nothing is cloned — and it deliberately shares no handlers with the local server
above. There is no working-tree diff, no branch switching, and no `repo`
filesystem parameter, because none of those are safe to expose to strangers.

Supported URL shapes: `/:owner/:repo`, `/:owner/:repo/pull/:number`,
`/:owner/:repo/commit/:sha`, and `/:owner/:repo/compare/:base...:head`.
The JSON API lives under `/api/v1/*`, health at `/healthz`.

### Deploying on Render

The repository ships a multi-stage Docker image at
[`packages/hosted/Dockerfile`](packages/hosted/Dockerfile) and a
[`render.yaml`](render.yaml) blueprint.

1. Connect this repository in the [Render dashboard](https://dashboard.render.com/).
2. Create a **Blueprint** from `render.yaml`, or create a **Web Service** manually:
   - Runtime: Docker
   - Dockerfile path: `./packages/hosted/Dockerfile`
   - Docker context: repository root (`.`)
   - Health check path: `/healthz`
3. Set secrets in the Render dashboard:
   - `GITHUB_TOKEN` — raises GitHub API quota from 60/hr to 5000/hr
   - One of `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GOOGLE_AI_API_KEY` for AI features
   - Optional auth (see [Authentication](#authentication-workos-authkit--pipes) below):
     `DIFFSTUDY_AUTH_ENABLED=true`, `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`,
     `WORKOS_COOKIE_PASSWORD`, and optionally `DIFFSTUDY_GITHUB_PIPE_SLUG`
4. Set `DIFFSTUDY_PUBLIC_HOST` to your custom domain (for example `diffstudy.com`).
5. Add the domain under **Settings → Custom Domains** and point DNS (CNAME) at Render.

Render injects `$PORT` automatically; the server reads it at startup.

### Deploying on Fly.io (alternative)

A [`fly.toml`](fly.toml) is also provided for Fly.io:

```bash
fly launch --no-deploy
fly secrets set GITHUB_TOKEN=ghp_... OPENAI_API_KEY=sk-...
fly deploy
```

Set `NODE_ENV=production`, which turns on HSTS. Set `DIFFSTUDY_PUBLIC_HOST` to
your real domain so canonical URLs and the CORS origin match what visitors use.
Behind Fly or Render, also set `DIFFSTUDY_TRUST_PROXY=true` so per-client limits
key on the visitor rather than the proxy; see
[Client identity](#configuration) for the hop count.

### Configuration

Everything is read from the environment at startup. An invalid value fails the
boot rather than falling back silently, so a limit you thought you set is never
quietly ignored.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on. |
| `DIFFSTUDY_BIND_HOST` | `0.0.0.0` | Bind address. Containers need all interfaces. |
| `DIFFSTUDY_PUBLIC_HOST` | `localhost:8080` | Public host used for canonical URLs and same-origin checks. |
| `DIFFSTUDY_PUBLIC_SCHEME` | `https` in production | Scheme for canonical URLs. |
| `DIFFSTUDY_TRUST_PROXY` | `false` | Trust forwarded client-address headers. Enable **only** when every request arrives through your proxy. |
| `DIFFSTUDY_CLIENT_IP_HEADERS` | `fly-client-ip,cf-connecting-ip,true-client-ip` | Platform headers holding a verified client address, tried before the forwarded chain. |
| `DIFFSTUDY_TRUSTED_PROXY_HOPS` | `1` | Number of proxies in front of the server. `x-forwarded-for` is read this many entries from the right. |
| `GITHUB_TOKEN` | — | GitHub token. Without one you get 60 requests/hour, which is unusable in public. |
| `DIFFSTUDY_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |
| `DIFFSTUDY_METRICS_ENABLED` | `false` | Serve counters and timings at `/metrics`. |
| `DIFFSTUDY_AUTH_ENABLED` | `false` | Enable WorkOS AuthKit sign-in and private-repo browsing. |
| `WORKOS_API_KEY` | — | WorkOS API key (required when auth is enabled). |
| `WORKOS_CLIENT_ID` | — | WorkOS AuthKit client ID (required when auth is enabled). |
| `WORKOS_COOKIE_PASSWORD` | — | Seals session cookies; must be at least 32 characters. |
| `DIFFSTUDY_GITHUB_PIPE_SLUG` | `github` | WorkOS Pipes slug for the GitHub data integration. |

### Authentication (WorkOS AuthKit + Pipes)

Authentication is **off by default**. When disabled, the hosted service behaves exactly as
before: anonymous visitors can browse public repositories, and private repositories return
404. Enabling auth adds:

- A marketing landing page at `/` for signed-out visitors
- WorkOS AuthKit sign-in via `/auth/login`
- Opt-in GitHub connection via WorkOS Pipes for private repository access

**WorkOS dashboard setup**

1. Create a [WorkOS](https://workos.com/) account and enable **AuthKit**.
2. Add a redirect URI: `https://your-host/auth/callback` (and `http://localhost:8080/auth/callback` for local dev).
3. Generate a cookie password (32+ random characters) and set `WORKOS_COOKIE_PASSWORD`.
4. Set `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, and `DIFFSTUDY_AUTH_ENABLED=true`.

**GitHub Pipes setup (private repos)**

1. In WorkOS, create a **Pipes** data integration for GitHub (default slug: `github`).
2. Register a GitHub OAuth app with the **`repo`** scope so users can grant access to private repositories.
3. Set the Pipes redirect URI from the WorkOS dashboard on your GitHub OAuth app.
4. Set `DIFFSTUDY_GITHUB_PIPE_SLUG` if you used a non-default slug.

Sign-in and GitHub connection are separate steps: visitors sign in with AuthKit first, then
choose **Connect GitHub** to authorize Pipes. Tokens are stored and refreshed by WorkOS —
this service never persists credentials in a database.

**Client identity.** Rate, AI-quota, and concurrency limits are all keyed on the
client address, so getting this wrong makes every one of them bypassable. With
`DIFFSTUDY_TRUST_PROXY=false` (the default) the socket address is used. When you
enable it, a verified platform header is preferred, and `x-forwarded-for` is read
from the *right* using `DIFFSTUDY_TRUSTED_PROXY_HOPS` — never the left-most
entry, which a client can forge when a proxy appends to the inbound header. Set
the hop count to the number of proxies you actually run: too high and the server
safely falls back to the socket address, too low and a forged entry can be read
as the client.

Limits, all overridable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DIFFSTUDY_MAX_DIFF_BYTES` | 1 MiB | Largest diff body read from GitHub, which caps its own raw diffs at 1 MB anyway. |
| `DIFFSTUDY_MAX_JSON_BYTES` | 8 MiB | Largest metadata or listing response read from GitHub. |
| `DIFFSTUDY_MAX_FILES` | 300 | Largest number of files in one response. |
| `DIFFSTUDY_MAX_DIFF_LINES` | 20000 | Largest number of diff lines in one response. |
| `DIFFSTUDY_MAX_FILE_DIFF_BYTES` | 512 KiB | Per-file cap, so one generated file cannot crowd out the rest. |
| `DIFFSTUDY_MAX_MODEL_INPUT_BYTES` | 200 KiB | Prompt budget handed to the model. |
| `DIFFSTUDY_MAX_REQUEST_BYTES` | 64 KiB | Largest accepted request body. |
| `DIFFSTUDY_MAX_QUESTION_CHARS` | 2000 | Largest accepted free-text question. |
| `DIFFSTUDY_MAX_LIST_LIMIT` | 100 | Ceiling for the `limit` query on list endpoints. |
| `DIFFSTUDY_MAX_NEIGHBOR_SCAN` | 100 | Maximum sibling items scanned for previous/next navigation. |
| `DIFFSTUDY_RPM_PER_IP` | 120 | Requests per minute per client. |
| `DIFFSTUDY_GITHUB_TIMEOUT_MS` | 60000 | GitHub request timeout. |
| `DIFFSTUDY_LLM_TIMEOUT_MS` | 90000 | Model call timeout. |

### AI in hosted mode

AI is optional and off unless a provider is configured. Because a public
endpoint spends the operator's money, the server pins the model, re-fetches the
diff itself instead of trusting text from the request, and enforces a per-IP
daily quota, a concurrency cap, and a hard daily spend ceiling. A request that
fails or times out is refunded, and identical questions about the same commit
are served from cache.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DIFFSTUDY_AI_ENABLED` | `true` | Set `false` to disable AI without removing keys. |
| `DIFFSTUDY_HOSTED_PROVIDER` | detected | `openai`, `anthropic`, `google`, `ollama`, or `lmstudio`. |
| `DIFFSTUDY_HOSTED_MODEL` | cheap default per provider | Model to pin. |
| `DIFFSTUDY_BASE_URL` | provider default | Endpoint for a local provider. |
| `DIFFSTUDY_AI_PER_DAY_PER_IP` | 5 | Daily AI requests per client. `0` disables AI. |
| `DIFFSTUDY_AI_CONCURRENCY` | 8 | Server-wide concurrent model calls. |
| `DIFFSTUDY_AI_CONCURRENCY_PER_IP` | 2 | Concurrent model calls per client. |
| `DIFFSTUDY_DAILY_AI_SPEND_USD` | 5 | Hard daily spend ceiling. `0` refuses every call. |

The CLI-subscription providers (`claude-code`, `gemini-cli`, `codex`,
`cursor-cli`) are refused here: they spawn a process using your local
credentials, which on a shared host would run a stranger's request as you.

## Web UI Accessibility & Controls

The Web Interface (`diffstudy web`) is fully accessible and keyboard-friendly:

| Key | Action |
|-----|--------|
| `s`/`j`/`↓` | Select next commit in list |
| `w`/`k`/`↑` | Select previous commit in list |
| `Enter` | Select currently focused commit / Confirm comparison |
| `a`/`←` | Switch to previous view (e.g. History → Staged) |
| `d`/`→` | Switch to next view (e.g. Local → Staged) |
| `/` | Focus Chat Input |
| `Esc` | Close panels / Exit comparison mode |
| `+` (Web) | Click the '+' button next to commits to select for comparison (max 2) |

## CLI Interactive Controls

| Key | Action |
|-----|--------|
| `Tab` | Switch between Local Changes, Staged Changes, and History |
| `↑`/`↓` | Navigate history list or scroll long AI responses |
| `Enter` | View diff for selected commit or file |
| `/` / `i` | Focus AI Chat input |
| `Esc` | Exit chat/scrolling mode back to dashboard |
| `q` | Quit or go back from current view |
| `c` (Chat) | Clear current chat history |

### Slash Commands (type `/` in chat)

| Command | Description |
|---------|-------------|
| `/explain` | Get AI explanation of current changes |
| `/review` | Get AI code review with suggestions |
| `/summarize` | Get a quick summary of changes |
| `/update` | Check for updates |
| `/export` | Export diff as markdown |
| `/web` | Open web UI in browser |
| `/config` | Show LLM configuration status |

## LLM Configuration

### Quick Setup (Recommended)

The easiest way to configure DiffStudy is with the interactive wizard:

```bash
diffstudy config
```

This will:
- Show available providers (CLI-based and API-based)
- Guide you through authentication
- Save configuration securely to `~/.diffstudy`

### CLI-Based Providers (Use your current Subscription!)

Use your existing AI subscriptions without extra API costs:

| Provider | Requirement |
|----------|-------------|
| **Gemini CLI** | [Install gemini-cli](https://github.com/google-gemini/gemini-cli) |
| **Claude Code** | [Install claude](https://docs.anthropic.com/en/docs/claude-code) |
| **OpenAI Codex** | [Install codex](https://github.com/openai/codex) |
| **Cursor** | [Install Cursor CLI](https://cursor.com/docs/cli/overview) |

Login commands (provider-specific):

```bash
# Gemini CLI (interactive login selection)
gemini

# Claude Code (interactive, then type /login)
claude

# OpenAI Codex
codex login

# Cursor CLI
agent login
```

```bash
# Check which providers are available
diffstudy config --status

# Example: Use Gemini CLI
export DIFFSTUDY_LLM_PROVIDER=gemini-cli
```

### Local LLM Providers (Free & Private!)

Run AI locally on your machine with no API costs and full privacy:

| Provider | Default URL | Setup |
|----------|-------------|-------|
| **Ollama** | `localhost:11434` | [Install Ollama](https://ollama.com) + `ollama pull llama3.2` |
| **LM Studio** | `localhost:1234` | [Install LM Studio](https://lmstudio.ai) + start local server |

The easiest way to configure is with the wizard, which detects your downloaded models:

```bash
diffstudy config
# Select Ollama or LM Studio, then choose from your available models
```

Or set environment variables directly:

```bash
# Use Ollama
export DIFFSTUDY_LLM_PROVIDER=ollama
export DIFFSTUDY_MODEL=llama3.2

# Use LM Studio
export DIFFSTUDY_LLM_PROVIDER=lmstudio

# Custom base URL (if not using default port)
export DIFFSTUDY_BASE_URL=http://localhost:8080/v1
```

### API-Based Providers

For direct API access (pay-per-use):

```bash
# Option 1: OpenAI (default)
export OPENAI_API_KEY=sk-...

# Option 2: Anthropic
export ANTHROPIC_API_KEY=sk-ant-...
export DIFFSTUDY_LLM_PROVIDER=anthropic

# Option 3: Google AI
export GOOGLE_AI_API_KEY=...
export DIFFSTUDY_LLM_PROVIDER=google

# Optional: Custom model
export DIFFSTUDY_MODEL=gpt-4o-mini
```

### Configuration File

DiffStudy stores config in `~/.diffstudy`:

```bash
# ~/.diffstudy
DIFFSTUDY_LLM_PROVIDER=gemini-cli
OPENAI_API_KEY=sk-...
```

Environment variables override the config file.

> **Note:** DiffStudy works without an API key! When no LLM is configured, it outputs formatted prompts you can use with any AI tool.

### Upgrading from DiffLearn

DiffStudy was previously called DiffLearn. Nothing needs to change immediately:

- `~/.difflearn` is still read when a setting is missing from `~/.diffstudy`.
- Every `DIFFSTUDY_*` variable falls back to its `DIFFLEARN_*` name — including
  the server variables `DIFFLEARN_HOST`, `DIFFLEARN_ALLOWED_ORIGINS`,
  `DIFFLEARN_REPO`, and `DIFFLEARN_ALLOWED_REPO_ROOTS`, and every hosted-mode
  setting in the tables below (`DIFFLEARN_AI_ENABLED`, `DIFFLEARN_MAX_FILES`,
  `DIFFLEARN_DAILY_AI_SPEND_USD`, and the rest).
- The new name always wins when both are set, and one deprecation notice is
  printed per run. An empty value counts as unset, so `DIFFSTUDY_MAX_FILES=`
  does not mask a still-configured `DIFFLEARN_MAX_FILES`.

Run `diffstudy config` to copy `~/.difflearn` to `~/.diffstudy`; the original is
left untouched. The legacy names will stop working in a future release.

## MCP Integration

DiffStudy ships two MCP transports:

- **stdio** — the widely-supported classic transport, backed by the official `@modelcontextprotocol/sdk`.
- **Stateless Streamable HTTP** — implements the [`2026-07-28` MCP spec](https://blog.modelcontextprotocol.io/posts/2026-07-28/): no `initialize`/session handshake, `MCP-Protocol-Version` + `Mcp-Method`/`Mcp-Name` header routing, an optional `server/discover` RPC, and cacheable (`ttlMs`/`cacheScope`) list results. Any request can land on any instance behind a plain load balancer.

### Cursor / Claude Code (stdio)

If you installed DiffStudy (one-line installer or `bun link`), point your MCP
configuration at the command so it does not depend on the repository layout:

```json
{
  "mcpServers": {
    "diffstudy": {
      "command": "diffstudy",
      "args": ["serve", "--mcp"]
    }
  }
}
```

Running from a clone instead:

```json
{
  "mcpServers": {
    "diffstudy": {
      "command": "bun",
      "args": ["run", "/path/to/DiffStudy/packages/local/src/mcp/server.ts"]
    }
  }
}
```

### Stateless HTTP server (spec 2026-07-28)

```bash
# Start the stateless Streamable-HTTP MCP server (default port 3333)
diffstudy serve --mcp-http -p 3333

# Discover capabilities (no handshake required)
curl -s http://localhost:3333/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: server/discover' \
  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover"}'

# Call a tool against a specific repo
curl -s http://localhost:3333/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' -H 'Mcp-Name: get_local_diff' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_local_diff","arguments":{"repo":"/abs/path/to/repo","format":"markdown"}}}'
```

### Available MCP Tools

Every tool accepts an optional `repo` argument (absolute path) so one server can serve many repos.

- `get_local_diff` - Get uncommitted changes
- `get_commit_diff` - Get diff for a commit
- `get_branch_diff` - Compare branches
- `get_commit_history` - List recent commits
- `explain_diff` - AI explanation of changes
- `review_diff` - AI code review
- `ask_about_diff` - Ask questions about changes

## REST API

All GET endpoints accept an optional `?repo=/abs/path` query param; POST bodies accept a `repo` field — so one server can serve diffs from many local repos.

```bash
# Start API server
diffstudy serve --api --port 3000

# Endpoints (append ?repo=/abs/path to target another local repo)
GET  /diff/local                    # Local changes
GET  /diff/commit/:sha              # Single commit or comparison (using ?compare=sha2)
GET  /diff/branch/:b1/:b2          # Branch diff
GET  /history                       # Commit history with windowing support
POST /explain                       # AI explanation (supports commit/staged/compare)
POST /review                        # AI code review (supports commit/staged/compare)
POST /ask                           # Ask questions (supports commit/staged/compare)
POST /summary                       # Quick summary (supports commit/staged/compare)
```

## CLI Commands

| Command | Description |
|---------|-------------|
| `local [--staged]` | View local changes interactively |
| `commit <sha> [--compare <sha2>]` | View commit diff |
| `branch <b1> <b2>` | Compare branches |
| `explain [--staged]` | AI explanation |
| `review [--staged]` | AI code review |
| `summary [--staged]` | Quick summary |
| `export [--format json\|markdown]` | Export diff |
| `history [-n count]` | List commits |
| `web [-p port]` | Launch the web UI |
| `config [--status]` | Configure LLM provider |
| `serve --mcp\|--mcp-http\|--api` | Start MCP (stdio/HTTP) or REST/Web server |

> **Global option:** `-C, --repo <path>` works on every command to target a specific local repository (falls back to `$DIFFSTUDY_REPO`, then the current directory).


## Architecture

Three workspace packages. `shared` has no dependency on the other two, and
`local` and `hosted` never import from each other — the isolation is what keeps
working-tree access and branch switching out of the public service.

```
packages/
├── shared/src/               # @diffstudy/shared — no runtime entrypoint
│   ├── config.ts             # Provider/model resolution, ~/.diffstudy loading
│   ├── env.ts                # DIFFSTUDY_* reads with DIFFLEARN_* fallback
│   ├── net.ts                # Bind host, origin allowlist, port parsing
│   ├── version.ts            # Single source of the version string
│   ├── git/
│   │   ├── extractor.ts      # Git operations
│   │   ├── parser.ts         # Diff parsing
│   │   ├── formatter.ts      # Output formatting
│   │   └── repo.ts           # Multi-repo path resolution + cached extractors
│   └── llm/
│       ├── client.ts         # LLM providers
│       └── prompts.ts        # Prompt templates
│
├── local/src/                # @diffstudy/local — your machine
│   ├── cli/index.tsx         # ENTRYPOINT: the `diffstudy` command
│   ├── cli/components/       # Ink TUI (dashboard, diff viewer, chat, wizard)
│   ├── api/server.ts         # ENTRYPOINT: REST API + web UI (loopback)
│   ├── mcp/server.ts         # ENTRYPOINT: MCP over stdio (official SDK)
│   ├── mcp/http.ts           # ENTRYPOINT: stateless Streamable-HTTP MCP
│   ├── update.ts             # GitHub release check
│   └── web/                  # Local web UI assets
│
└── hosted/src/               # @diffstudy/hosted — public web service
    ├── index.ts              # ENTRYPOINT: starts the hosted server
    ├── server.ts             # Routes, middleware, SPA shell
    ├── routes.ts             # URL parsing and ref/owner validation
    ├── github.ts             # Bounded GitHub REST client
    ├── ai.ts                 # Pinned-model AI with caching and budgets
    ├── quota.ts              # Rate, concurrency, spend, client identity
    ├── highlights.ts         # Deterministic file ranking
    ├── neighbors.ts          # Prev/next navigation
    ├── cache.ts              # TTL cache with scoped keys
    └── web/                  # Hosted client (no innerHTML, CSP-strict)
```

The Go port lives in [`go-source/`](go-source) and mirrors the local CLI, API,
and MCP surface.

## License

MIT
