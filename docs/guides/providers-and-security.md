# Guide: Providers & Server Security

DiffStudy supports three ways to run models—your existing coding-agent CLI subscriptions, local models (Ollama / LM Studio), or direct API keys—plus a fourth zero-config option where your AI app executes DiffStudy briefs with its own model.

![Where the model comes from](../../packages/local/src/web/guide/visuals/06-providers-mcp.svg)

## 1. Quick Setup & Diagnostics

Run the interactive setup wizard (TypeScript build):

```bash
diffstudy config
```

Check every installed coding-agent CLI, its version, sign-in status, and billing method:

```bash
diffstudy config --status            # cached 10 min (1 min on error)
diffstudy config --status --refresh  # probe every CLI immediately
diffstudy config --status --json     # scriptable JSON snapshot
```

Configuration is saved to `~/.diffstudy/config` (override the base directory with `DIFFSTUDY_HOME`). Environment variables always override the config file—when you save a setting in `diffstudy config` that your current shell also exports, DiffStudy warns you that the shell variable wins and prints the `unset` command.

## 2. Subscription CLIs (No Extra API Billing)

| Provider (`DIFFSTUDY_LLM_PROVIDER`) | CLI binary | Sign-in command | Override path env var |
| --- | --- | --- | --- |
| `claude-code` | `claude` | `claude auth login` | `DIFFSTUDY_CLAUDE_PATH` |
| `codex` | `codex` | `codex login` | `DIFFSTUDY_CODEX_PATH` |
| `cursor-cli` | `agent` / `cursor-agent` | `agent login` | `DIFFSTUDY_CURSOR_PATH` |
| `antigravity` | `agy` | `agy` (interactive) | `DIFFSTUDY_ANTIGRAVITY_PATH` |
| `pi` | `pi` | `pi` (`/login`) or `pi auth login <provider>` | `DIFFSTUDY_PI_PATH` |

### How DiffStudy runs your CLI safely

- **Official commands only:** Status checks call each CLI's own status command (`claude auth status`, `codex login status`, `agent status`, `agy usage`, `pi auth check`). DiffStudy never reads credential files or keychains and never stores emails, account IDs, or tokens.
- **Headless and read-only:** Every invocation passes the prompt on stdin inside an empty working directory with read-only permissions (`claude -p`, `codex exec --sandbox read-only --ephemeral`, `agent -p --mode ask`, `agy` with slash commands disabled, `pi -p --no-session`).
- **No silent API billing:** API keys stored in `~/.diffstudy/config` are not forwarded to subscription CLIs. Keys explicitly exported in your shell environment are passed through.
- **Pi subscription guard:** Before running through `pi`, DiffStudy runs `pi auth check` and refuses to route through Pi on a Claude subscription login or Pi's older Google Antigravity/Gemini CLI logins—use `claude-code` or `antigravity` directly, or give Pi an API key.
- **Slow CLI probes:** Override default probe timeouts (4 s version, 10 s auth) with `DIFFSTUDY_<NAME>_PROBE_TIMEOUT_MS`.
- **GUI app `PATH` discovery:** When launched by an app like Claude Desktop with a minimal `PATH`, DiffStudy also checks your login shell `PATH` and common install folders (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.volta/bin`, `~/.bun/bin`).

For the full probe architecture, see [specs/harness-discovery.md](../specs/harness-discovery.md).

## 3. Local Models (Ollama & LM Studio)

Run completely offline with zero token costs:

```bash
# Ollama (default http://localhost:11434)
export DIFFSTUDY_LLM_PROVIDER=ollama
export DIFFSTUDY_MODEL=qwen2.5-coder

# LM Studio (default http://localhost:1234)
export DIFFSTUDY_LLM_PROVIDER=lmstudio

# Custom local endpoint
export DIFFSTUDY_BASE_URL=http://localhost:8080/v1
```

## 4. Direct API Providers

```bash
# OpenAI (default when OPENAI_API_KEY is set)
export OPENAI_API_KEY=sk-...
export OPENAI_BASE_URL=https://...      # optional custom OpenAI-compatible gateway

# Anthropic
export DIFFSTUDY_LLM_PROVIDER=anthropic
export ANTHROPIC_API_KEY=sk-ant-...
export ANTHROPIC_BASE_URL=https://...   # optional custom gateway

# Google AI
export DIFFSTUDY_LLM_PROVIDER=google
export GOOGLE_AI_API_KEY=...

# Optional model override
export DIFFSTUDY_MODEL=gpt-4o-mini
```

## 5. Server Security (Web UI, REST API & HTTP MCP)

Because `diffstudy web`, `diffstudy serve --api`, and `diffstudy serve --mcp-http` expose local git repositories and can spend model credits, four safeguards are enabled by default:

1. **Loopback binding (`127.0.0.1`):** Servers are only reachable from your machine unless you explicitly set `DIFFSTUDY_HOST`.
2. **Origin validation:** Browser requests with a non-loopback `Origin` (including the opaque `null` origin from sandboxed iframes or DNS rebinding attacks) receive `403 Forbidden`. Non-browser clients (`curl`, CLI, MCP clients) send no `Origin` header and work normally.
3. **Repository allowlisting:** HTTP callers can only access the server's default repository and its descendants unless you add roots to `DIFFSTUDY_ALLOWED_REPO_ROOTS` (colon-separated on macOS/Linux, semicolon-separated on Windows).
4. **Sandboxed HTML results:** Saved HTML Study guides and Visual diagrams are served with a strict Content-Security-Policy so their interactive scripts run without same-origin API access or network access.

| Variable | Purpose |
| --- | --- |
| `DIFFSTUDY_HOST` | Bind address (e.g., `0.0.0.0` to expose on a network—API-key and local-model providers only). |
| `DIFFSTUDY_ALLOWED_ORIGINS` | Comma-separated extra browser origins to allow (`*` disables origin checking). |
| `DIFFSTUDY_ALLOWED_REPO_ROOTS` | Extra directory roots HTTP callers may read repositories from. |

> **Subscription lock:** Servers refuse to bind beyond loopback while any subscription CLI provider (`claude-code`, `codex`, `cursor-cli`, `antigravity`, `pi`) is configured, preventing shared/network traffic from spending your personal plan.
