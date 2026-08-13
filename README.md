# DiffLearn 🔍

**Interactive git diff learning tool with LLM-powered explanations**

DiffLearn helps developers understand code changes through an interactive terminal UI with AI-powered explanations. Navigate diffs with keyboard controls, click on changes to ask questions, and get instant AI insights.

![Demo](DiffLearn_Demo.gif)

## Features

- **🎨 Interactive Diff Viewer** - Red/green syntax highlighting with keyboard navigation
- **💬 Click-to-Ask** - Select any change and ask questions about it
- **🚀 Unified Dashboard** - View local, staged, and history on one screen in the terminal
- **🔀 Commit Comparison** - Select any two commits in Web or CLI to see and analyze the diff between them
- **🌐 Remote Web UI** - Beautiful local web interface with comparison support and AI chat
- **🆓 Use Your Subscriptions** - Works with Gemini CLI, Claude Code, Cursor (no API fees!)
- **🤖 API Support** - Native support for OpenAI, Anthropic, and Google AI APIs
- **🔌 MCP Server** - Full integration with Cursor, Claude Code, and other MCP clients (stdio **and** stateless Streamable HTTP, MCP spec `2026-07-28`)
- **📁 Multi-Repo** - Point DiffLearn at any local clone with `--repo` / `$DIFFLEARN_REPO`, or a per-request `repo` argument — no `cd` required
- **⌨️ Keyboard First** - Full scrolling and windowing support for large diffs and histories

### Deciding between the GO version or Typescript version

- CPU Time is fairly lower on the GO version compared to the Typescript version (it is also far less interactive):
<img width="1018" height="92" alt="difflearn-cpu" src="https://github.com/user-attachments/assets/79d7ddfc-2edd-4f25-89e3-1c314492db77" />

- Memory consumption has a huge difference, if I were in a resource constraint machine GO would be my go to:
<img width="1108" height="113" alt="difflearn-memory" src="https://github.com/user-attachments/assets/65d4441f-5a34-408e-9a81-7e74fc0753e7" />

- Disk usage, I do not know why it is higher as I did the same thing... maybe it just node doing node things?
<img width="622" height="97" alt="difflearn-readandwrite" src="https://github.com/user-attachments/assets/61c2d4d7-9d04-4f7d-b163-8ab6e05c3e1a" />


## Getting Started

### One-Line Install (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/lertsoft/DiffLearn/master/install.sh | bash
```

### Manual Installation

```bash
# Clone and install
git clone https://github.com/lertsoft/DiffLearn.git
cd DiffLearn
bun install

# Run directly
bun run dev

# Or install globally
bun link
```

### Development

```bash
# Clone and install
git clone https://github.com/lertsoft/DiffLearn.git
cd DiffLearn
bun run dev

# Launch web UI
bun run web

# Run tests
bun test

# Run lint
bun run lint

# Auto-fix lint
bun run lint:fix
```


## Quick Start

```bash
# 🌐 Launch the Web UI (recommended!)
difflearn web

# Terminal: View local changes interactively
difflearn local

# View staged changes only
difflearn local --staged

# Compare commits
difflearn commit abc123
difflearn commit abc123 --compare def456

# Compare branches
difflearn branch main feature/new-auth

# Quick AI explanations (non-interactive)
difflearn explain
difflearn review
difflearn summary

# Interactive Compare
difflearn local       # Use Tab to switch to History, then Enter to select
difflearn web         # Click '+' buttons next to commits to compare two SHAs
```

### Working Across Multiple Repos

DiffLearn is designed to jump between the many repos you've downloaded from GitHub, GitLab, etc. without changing directories:

```bash
# Point any command at a specific repo
difflearn --repo ~/code/some-clone local
difflearn -C ~/code/another-repo history -n 20
difflearn --repo ~/code/some-clone web       # serve the web UI for that repo

# Or set a default for the session
export DIFFLEARN_REPO=~/code/some-clone
difflearn explain
```

The web/API server and MCP server can also serve **many** repos at once: pass a
`?repo=/abs/path` query param to REST endpoints, or a `repo` argument to any MCP tool.
HTTP callers are limited to the default repo and its descendants unless you explicitly
allow more roots with `DIFFLEARN_ALLOWED_REPO_ROOTS` (colon-separated on macOS/Linux,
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
  descendants unless you widen `DIFFLEARN_ALLOWED_REPO_ROOTS`.

| Variable | Purpose |
| --- | --- |
| `DIFFLEARN_HOST` | Address to bind. Set `0.0.0.0` to expose a server on your network. |
| `DIFFLEARN_ALLOWED_ORIGINS` | Comma-separated browser origins to allow in addition to loopback. `*` disables the check. |
| `DIFFLEARN_ALLOWED_REPO_ROOTS` | Extra directory roots HTTP callers may read repos from. |

Exposing a server beyond loopback means anyone who can reach it can read those
repositories, so pair `DIFFLEARN_HOST` with an explicit origin allowlist and
your own authentication in front.

## Hosted Mode (public web service)

Hosted mode is a **separate server** for running DiffLearn as a public website,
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

### Deploying

The repository ships a multi-stage `Dockerfile` and a `fly.toml`:

```bash
fly launch --no-deploy
fly secrets set GITHUB_TOKEN=ghp_... OPENAI_API_KEY=sk-...
fly deploy
```

Set `NODE_ENV=production`, which turns on HSTS and trusts the proxy's forwarded
client address for rate limiting. Set `DIFFLEARN_PUBLIC_HOST` to your real
domain so canonical URLs and the CORS origin match what visitors use.

### Configuration

Everything is read from the environment at startup. An invalid value fails the
boot rather than falling back silently, so a limit you thought you set is never
quietly ignored.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on. |
| `DIFFLEARN_BIND_HOST` | `0.0.0.0` | Bind address. Containers need all interfaces. |
| `DIFFLEARN_PUBLIC_HOST` | `localhost:8080` | Public host used for canonical URLs and same-origin checks. |
| `DIFFLEARN_PUBLIC_SCHEME` | `https` in production | Scheme for canonical URLs. |
| `DIFFLEARN_TRUST_PROXY` | on in production | Trust `x-forwarded-for` for client identity. Only enable behind a proxy that sets it. |
| `GITHUB_TOKEN` | — | GitHub token. Without one you get 60 requests/hour, which is unusable in public. |
| `DIFFLEARN_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |
| `DIFFLEARN_METRICS_ENABLED` | `false` | Serve counters and timings at `/metrics`. |

Limits, all overridable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DIFFLEARN_MAX_DIFF_BYTES` | 1 MiB | Largest diff body read from GitHub, which caps its own raw diffs at 1 MB anyway. |
| `DIFFLEARN_MAX_JSON_BYTES` | 8 MiB | Largest metadata or listing response read from GitHub. |
| `DIFFLEARN_MAX_FILES` | 300 | Largest number of files in one response. |
| `DIFFLEARN_MAX_DIFF_LINES` | 20000 | Largest number of diff lines in one response. |
| `DIFFLEARN_MAX_FILE_DIFF_BYTES` | 512 KiB | Per-file cap, so one generated file cannot crowd out the rest. |
| `DIFFLEARN_MAX_MODEL_INPUT_BYTES` | 200 KiB | Prompt budget handed to the model. |
| `DIFFLEARN_MAX_REQUEST_BYTES` | 64 KiB | Largest accepted request body. |
| `DIFFLEARN_MAX_QUESTION_CHARS` | 2000 | Largest accepted free-text question. |
| `DIFFLEARN_MAX_LIST_LIMIT` | 100 | Ceiling for the `limit` query on list endpoints. |
| `DIFFLEARN_RPM_PER_IP` | 120 | Requests per minute per client. |
| `DIFFLEARN_GITHUB_TIMEOUT_MS` | 60000 | GitHub request timeout. |
| `DIFFLEARN_LLM_TIMEOUT_MS` | 90000 | Model call timeout. |

### AI in hosted mode

AI is optional and off unless a provider is configured. Because a public
endpoint spends the operator's money, the server pins the model, re-fetches the
diff itself instead of trusting text from the request, and enforces a per-IP
daily quota, a concurrency cap, and a hard daily spend ceiling. A request that
fails or times out is refunded, and identical questions about the same commit
are served from cache.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DIFFLEARN_AI_ENABLED` | `true` | Set `false` to disable AI without removing keys. |
| `DIFFLEARN_HOSTED_PROVIDER` | detected | `openai`, `anthropic`, `google`, `ollama`, or `lmstudio`. |
| `DIFFLEARN_HOSTED_MODEL` | cheap default per provider | Model to pin. |
| `DIFFLEARN_BASE_URL` | provider default | Endpoint for a local provider. |
| `DIFFLEARN_AI_PER_DAY_PER_IP` | 5 | Daily AI requests per client. `0` disables AI. |
| `DIFFLEARN_AI_CONCURRENCY` | 8 | Server-wide concurrent model calls. |
| `DIFFLEARN_AI_CONCURRENCY_PER_IP` | 2 | Concurrent model calls per client. |
| `DIFFLEARN_DAILY_AI_SPEND_USD` | 5 | Hard daily spend ceiling. `0` refuses every call. |

The CLI-subscription providers (`claude-code`, `gemini-cli`, `codex`,
`cursor-cli`) are refused here: they spawn a process using your local
credentials, which on a shared host would run a stranger's request as you.

## Web UI Accessibility & Controls

The Web Interface (`difflearn web`) is fully accessible and keyboard-friendly:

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

The easiest way to configure DiffLearn is with the interactive wizard:

```bash
difflearn config
```

This will:
- Show available providers (CLI-based and API-based)
- Guide you through authentication
- Save configuration securely to `~/.difflearn`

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
difflearn config --status

# Example: Use Gemini CLI
export DIFFLEARN_LLM_PROVIDER=gemini-cli
```

### Local LLM Providers (Free & Private!)

Run AI locally on your machine with no API costs and full privacy:

| Provider | Default URL | Setup |
|----------|-------------|-------|
| **Ollama** | `localhost:11434` | [Install Ollama](https://ollama.com) + `ollama pull llama3.2` |
| **LM Studio** | `localhost:1234` | [Install LM Studio](https://lmstudio.ai) + start local server |

The easiest way to configure is with the wizard, which detects your downloaded models:

```bash
difflearn config
# Select Ollama or LM Studio, then choose from your available models
```

Or set environment variables directly:

```bash
# Use Ollama
export DIFFLEARN_LLM_PROVIDER=ollama
export DIFFLEARN_MODEL=llama3.2

# Use LM Studio
export DIFFLEARN_LLM_PROVIDER=lmstudio

# Custom base URL (if not using default port)
export DIFFLEARN_BASE_URL=http://localhost:8080/v1
```

### API-Based Providers

For direct API access (pay-per-use):

```bash
# Option 1: OpenAI (default)
export OPENAI_API_KEY=sk-...

# Option 2: Anthropic
export ANTHROPIC_API_KEY=sk-ant-...
export DIFFLEARN_LLM_PROVIDER=anthropic

# Option 3: Google AI
export GOOGLE_AI_API_KEY=...
export DIFFLEARN_LLM_PROVIDER=google

# Optional: Custom model
export DIFFLEARN_MODEL=gpt-4o-mini
```

### Configuration File

DiffLearn stores config in `~/.difflearn`:

```bash
# ~/.difflearn
DIFFLEARN_LLM_PROVIDER=gemini-cli
OPENAI_API_KEY=sk-...
```

Environment variables override the config file.

> **Note:** DiffLearn works without an API key! When no LLM is configured, it outputs formatted prompts you can use with any AI tool.

## MCP Integration

DiffLearn ships two MCP transports:

- **stdio** — the widely-supported classic transport, backed by the official `@modelcontextprotocol/sdk`.
- **Stateless Streamable HTTP** — implements the [`2026-07-28` MCP spec](https://blog.modelcontextprotocol.io/posts/2026-07-28/): no `initialize`/session handshake, `MCP-Protocol-Version` + `Mcp-Method`/`Mcp-Name` header routing, an optional `server/discover` RPC, and cacheable (`ttlMs`/`cacheScope`) list results. Any request can land on any instance behind a plain load balancer.

### Cursor / Claude Code (stdio)

Add to your MCP configuration:

```json
{
  "mcpServers": {
    "difflearn": {
      "command": "bun",
      "args": ["run", "/path/to/DiffLearn/src/mcp/server.ts"]
    }
  }
}
```

### Stateless HTTP server (spec 2026-07-28)

```bash
# Start the stateless Streamable-HTTP MCP server (default port 3333)
difflearn serve --mcp-http -p 3333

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
difflearn serve --api --port 3000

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

> **Global option:** `-C, --repo <path>` works on every command to target a specific local repository (falls back to `$DIFFLEARN_REPO`, then the current directory).


## Architecture

```
src/
├── cli/
│   ├── index.tsx         # CLI entry point
│   └── components/
│       ├── App.tsx       # Main app component
│       ├── DiffViewer.tsx # Interactive diff viewer
│       └── ChatPanel.tsx  # Q&A chat panel
├── git/
│   ├── extractor.ts      # Git operations
│   ├── parser.ts         # Diff parsing
│   ├── formatter.ts      # Output formatting
│   └── repo.ts           # Multi-repo path resolution + cached extractors
├── llm/
│   ├── client.ts         # LLM providers
│   └── prompts.ts        # Prompt templates
├── mcp/
│   ├── server.ts         # MCP server (stdio, official SDK)
│   └── http.ts           # Stateless Streamable-HTTP MCP server (spec 2026-07-28)
└── api/
    └── server.ts         # REST API
```

## License

MIT
