# DiffStudy 🔍

**Understand and check code changes: explanations, study guides, diagrams, quizzes, and pre-merge checks**

DiffStudy turns a git diff, or a whole project, into understanding. Use it from the terminal, a local Web UI, an MCP server, or from inside your AI app, with the AI you already pay for. Every surface uses the same names, the same targets, and one shared library of saved results.

![Demo](DiffStudy_Demo.gif)

## Features

- **🎯 Two goals** - **Understand** explains a change and offers deeper follow-ups (study guide, visual diagram, quiz). **Check** runs a code review plus the security and state checks the diff calls for, in parallel, and ends with a one-line verdict.
- **🧭 Any target** - Local changes (including untracked files), staged changes, one commit, two commits, a branch or pull request from its merge base, or the whole project.
- **🖥️ Terminal dashboard** - Local, Staged and History views, a chat input with slash commands, and the library one key away.
- **🌐 Web workspace** - A reading route through the diff, Understand and Check side by side, and a Library of saved results, served locally by `diffstudy web`.
- **🆓 Use Your Subscriptions** - Works with Claude Code, Codex, Cursor, Antigravity, and Pi, running your installed CLI headless and read-only.
- **🤖 API Support** - Native support for OpenAI, Anthropic, and Google AI APIs, plus local models through Ollama and LM Studio.
- **🔌 MCP Server** - 13 tools for Cursor, Claude Code, Claude Desktop and other MCP clients, over stdio **and** stateless Streamable HTTP (MCP spec `2026-07-28`)
- **📁 Multi-Repo** - Point DiffStudy at any local clone with `--repo` / `$DIFFSTUDY_REPO`, or a per-request `repo` argument, without changing directories
- **🧩 Works From Any AI App** - One command installs a `diffstudy` skill into Claude Code, Codex, Cursor, Gemini CLI, OpenCode and Claude Desktop, so their own model builds study guides, diagrams and checks from a DiffStudy brief
- **⌨️ Keyboard First** - The same keys in the terminal and the Web UI; large diffs are trimmed to a line budget that lists what was left out

## See How It Works

![From a git diff to understanding](packages/local/src/web/guide/visuals/01-architecture-isometric.svg)

![DiffStudy Web workspace anatomy](packages/local/src/web/guide/visuals/02-workspace-anatomy.svg)

<details>
<summary><strong>Feature visuals &amp; screenshots</strong> — Reading route, Branch compare, Live Check, Study guide, Visual diagram, Library &amp; AI apps</summary>

### 1. Three-column Web workspace &amp; Reading route
Files are ordered **Source → Tests → Docs &amp; config** with lockfiles and generated code placed under **Left out**. Move with `j`/`k` and mark stations read with `Space`.

![Three-column Web workspace](packages/local/src/web/guide/screenshots/01-workspace-overview.png)
![How the reading route works](packages/local/src/web/guide/visuals/07-reading-route-stations.svg)

### 2. Branch comparison (`base...head` vs `base..head`)
Compare a branch like a pull request from its merge base, or compare two branch tips directly, without touching your working tree.

![Branch comparison picker](packages/local/src/web/guide/screenshots/02-branch-compare.png)
![Two ways to compare branches](packages/local/src/web/guide/visuals/03-branch-compare-modes.svg)

### 3. Live streaming Check &amp; verdict
Check fans out to **Code review** plus whichever of **Security check** and **State &amp; workflow check** the diff calls for. Each part settles as soon as it finishes, marks affected stations with yellow dots on the route, and sets one verdict at the top.

![Check live streaming](packages/local/src/web/guide/screenshots/04-check-streaming.png)
![Completed Check verdict and findings](packages/local/src/web/guide/screenshots/05-check-verdict.png)
![Check flow diagram](packages/local/src/web/guide/visuals/05-premerge-check.svg)

### 4. Understand, Ask routing, Study guide &amp; Visual diagram
Start with **Understand** or ask in plain English (`"Is this safe?"`, `"Can this race?"`, `"Draw how this works"`), then open standalone HTML Study guides and interactive Visual diagrams (the real files and symbols, Before / After, and scenarios you step through) in the sandboxed viewer.

![Understand and routed Ask](packages/local/src/web/guide/screenshots/03-understand-and-ask.png)
![Study guide viewer](packages/local/src/web/guide/screenshots/06-study-guide-viewer.png)
![Visual diagram viewer](packages/local/src/web/guide/screenshots/07-visual-diagram-viewer.png)
![Ask in your own words](packages/local/src/web/guide/visuals/04-skill-routing-flow.svg)

### 5. Shared Library, Terminal CLI &amp; AI app briefs
Every saved result lands in `~/.diffstudy/artifacts` and opens from the Web UI (`l` / `o`), CLI (`diffstudy library`), or MCP. Or let Claude Code, Codex, Cursor, or Claude Desktop do the work from a brief with zero extra API cost.

![Library drawer](packages/local/src/web/guide/screenshots/08-library-drawer.png)
![CLI Check output](packages/local/src/web/guide/screenshots/09-cli-tui.png)
![One Library across every door](packages/local/src/web/guide/visuals/08-library-and-artifacts.svg)
![Use DiffStudy from your AI app](packages/local/src/web/guide/visuals/09-ai-app-brief-loop.svg)

</details>

### Deciding between the Go version or TypeScript version

The Go build (`go-source/`) implements the same terminal commands, target flags, Web UI, REST API, MCP server, skills, briefs, Check, Library, and `harness` installer as the TypeScript build (see [`go-source/README.md`](go-source/README.md) and [`docs/specs/surface-cohesion.md`](docs/specs/surface-cohesion.md)). The only small differences are that Go's `config` prints status or saves a provider with `--use <provider>` (no interactive wizard), and `skills <name>` prints Go's extracted skill path. Release binaries (and the one-line install below) are built from the TypeScript code.

On resource-constrained machines, the Go build uses much less CPU and memory:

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

The binary is self-contained: the bundled skills (Study guide, Visual diagram, Quiz me,
Security check, and State & workflow check) are built in and unpacked to
`~/.diffstudy/skills/` on first use, so agents can open their toolkits and scripts by path.
Set `DIFFSTUDY_SKILLS_DIR` to use your own copy instead.

### Manual Installation

```bash
# Clone and install
git clone https://github.com/lertsoft/DiffStudy.git
cd DiffStudy
bun install

# Run directly
bun run dev

# Or install globally
bun link
```

### Development

```bash
# Clone and install
git clone https://github.com/lertsoft/DiffStudy.git
cd DiffStudy
bun install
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
# Terminal dashboard on your local changes (same as `diffstudy view`)
diffstudy

# The Web UI
diffstudy web

# Understand
diffstudy explain                          # plain explanation in the terminal
diffstudy explain --commit HEAD
diffstudy study --base main --open         # Study guide: walkthrough, diagrams, short quiz (HTML)
diffstudy diagram --staged --open          # Visual diagram: an interactive picture of the change (HTML)
diffstudy quiz --commit HEAD               # Quiz me: one question at a time
diffstudy ask "can this race?"             # questions that call for a skill run it

# Check
diffstudy check --base main                # code review + the checks the diff needs, with a verdict
diffstudy review --staged                  # code review only
diffstudy security-check --save            # Security check, saved to the library
diffstudy state-check --commit abc123      # State & workflow check

# Library
diffstudy library                          # saved results, newest first
diffstudy library --open latest

# Let your AI app do the work with its own model (no model call from DiffStudy)
diffstudy brief check --base main
```

## Tutorials & Documentation

Start from the **[Documentation Hub](docs/README.md)**, or jump straight to a 3–4 minute walkthrough:

- **[Tutorial 1: Review a branch before merging](docs/tutorials/01-review-a-branch.md)** — Branch compare, reading route (`j`/`k`/`Space`), local signals, and live streaming **Check** with yellow finding dots.
- **[Tutorial 2: Understand unfamiliar code](docs/tutorials/02-understand-unfamiliar-code.md)** — **Understand**, HTML **Study guides**, interactive **Visual diagrams**, **Quiz me**, `--project`, and the shared **Library**.
- **[Tutorial 3: Use DiffStudy from your AI app](docs/tutorials/03-use-with-your-ai-app.md)** — `diffstudy harness install --mcp`, the zero-extra-API-cost `brief` loop, and MCP tools.
- **[Tutorial 4: Terminal & CLI workflows](docs/tutorials/04-terminal-and-cli-workflows.md)** — Terminal dashboard, slash commands, multi-repo (`-C`), JSON/Markdown scripting, and the Go build.
- **[Guide: Providers & server security](docs/guides/providers-and-security.md)** — Subscription CLIs, Ollama/LM Studio, API keys, `config --status`, and loopback/origin rules.
- **[Guide: Skills, routing & budgets](docs/guides/skills-and-routing.md)** — Skill labels vs. ids, plain-English routing, `DIFFSTUDY_SKILLS_BACKGROUND`, caching, and diff line budgets.
- **Specs:** [Surface cohesion](docs/specs/surface-cohesion.md) · [REST API](docs/specs/api.md) · [Harness discovery](docs/specs/harness-discovery.md)

> **Inside the Web UI:** Run `diffstudy web` and click **Guide** in the top bar (or press `?` / visit `/guide`) for three 2-minute interactive tutorials on a built-in Demo PR, recorded walkthrough videos, diagrams, and an 8-step tour.

### Choosing a diff

Every command that reads a diff takes the same target flags. Use at most one.

| Target | Flags |
| --- | --- |
| Local changes, including untracked files (default) | none |
| Staged changes | `--staged` |
| One commit | `--commit <sha>` |
| Two commits | `--commit <older> --compare <newer>` |
| A branch or pull request, from the merge base | `--base <ref> [--head <ref>]` (`--direct` compares `base..head`) |
| The whole project, no diff | `--project` (`brief` only) |
| Another repository | `-C, --repo <path>` before the command |

Conflicting flags are an error ("Choose one target: --staged, --commit, --base or --project."), never a silent fallback.

### Same names everywhere

The CLI, the terminal UI, the Web UI, MCP, and the agent skill share one vocabulary. People
see the label; `--skill`, JSON and MCP arguments also accept the id. The full contract is in
[`docs/specs/surface-cohesion.md`](docs/specs/surface-cohesion.md).

| Label | CLI command and `/slash` | Id | Goal |
| --- | --- | --- | --- |
| Study guide | `study` | `explain-diff` | Understand |
| Visual diagram | `diagram` | `visualize-diff` | Understand |
| Quiz me | `quiz` | `socratic-tutor` | Understand |
| Security check | `security-check` | `security-audit` | Check |
| State & workflow check | `state-check` | `audit-state-machines` | Check |

| Action | CLI | Terminal / Web | MCP | Agent brief |
| --- | --- | --- | --- | --- |
| Understand | `explain` | `/explain`, **Understand** | `explain_changes` | `brief study` |
| Go deeper | `study`, `diagram`, `quiz` | same as slash commands, follow-up chips | `run_skill` | `brief <skill>` |
| Check | `check` | `/check`, **Check** | `run_check` | `brief check` |
| Ask in your own words | `ask "<question>"` | free text | `ask_about_diff` | your app's model |
| List saved results | `library` | `l` | `list_artifacts` | `diffstudy library` |
| Open a saved result | `library --open latest` | `o` (latest), `l` (pick) | `open_artifact` | `diffstudy library --open latest` |

### Skills Work in the Background

You don't need to learn the skill commands. In the Web UI, the terminal dashboard, `diffstudy ask`, and the MCP `ask_about_diff` tool:

- **Ask in your own words.** Questions that clearly call for a skill are answered with it, and the answer says which one was used: "is this safe?" runs the Security check, "is this safe to merge?" runs Check, "can this race?" the State & workflow check, "quiz me" starts a quiz, "walk me through it" builds a study guide, and "draw how this works" builds a visual diagram. Everything else gets a normal answer.
- **Suggestions from the diff itself.** When you open a diff, DiffStudy scans the changed lines locally (no model call) and suggests a skill only when it fits, e.g. *"Security check? Touches request parsing and shell execution"*. `diffstudy suggest` prints the same suggestions.
- **Two goals instead of many buttons.** **Understand** explains the change and offers "Go deeper" follow-ups (study guide, visual diagram, quiz). **Check** runs a code review plus whichever audits the diff calls for, in parallel, as one report with a verdict.
- **Results are reused while DiffStudy is running.** The Web server and the terminal dashboard keep skill and check results in memory per diff, so asking again for the same diff returns the earlier result (marked `cached`) instead of spending tokens. Each CLI command is a fresh process and runs again. HTML results are also saved to the library; press `o` to open the latest one.

Set `DIFFSTUDY_SKILLS_BACKGROUND` (env or `~/.diffstudy/config`) to control suggestions:

| Value | Behavior |
| --- | --- |
| `suggest` (default) | Show suggestions; skills only run when you click or ask. |
| `auto` | Also run the Security check and State & workflow check quietly on small diffs (≤ 400 changed lines) so results are ready when you click. Uses model tokens. |
| `off` | No suggestions. |

Quiz me and Visual diagram never run on their own; they only start when you ask for them.

### Working Across Multiple Repos

DiffStudy is designed to jump between the many repos you've downloaded from GitHub, GitLab, etc. without changing directories:

```bash
# Point any command at a specific repo
diffstudy --repo ~/code/some-clone view
diffstudy -C ~/code/another-repo history -n 20
diffstudy --repo ~/code/some-clone web       # serve the web UI for that repo

# Or set a default for the session
export DIFFSTUDY_REPO=~/code/some-clone
diffstudy explain
```

The web/API server and MCP server can also serve **many** repos at once: pass a
`?repo=/abs/path` query param (or a `repo` field in POST bodies) to REST endpoints, or a
`repo` argument to any MCP tool. `~` is expanded everywhere. HTTP callers are limited to
the default repo and its descendants unless you explicitly allow more roots with
`DIFFSTUDY_ALLOWED_REPO_ROOTS` (colon-separated on macOS/Linux, semicolon-separated on Windows).

## Use DiffStudy From Any AI App

Keep working in Claude Code, Codex, Cursor, Claude Desktop, or any app that supports
[Agent Skills](https://agentskills.io) or MCP, and ask it to *"use diffstudy to explain my
changes"*, *"draw how this project's auth works"*, or *"quiz me on the last commit in
~/code/api"*. Your app's own model builds the result from DiffStudy's skills and diffs,
and the result lands in one library you can reopen from any app.

```bash
diffstudy harness install          # install the diffstudy skill into the apps found on this machine
diffstudy harness install --mcp    # ...and register the DiffStudy MCP server with them
diffstudy harness status           # see where the skill and MCP server are installed
```

| App | Skill | MCP server (`--mcp`) |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/diffstudy` (link) | `claude mcp add --scope user` |
| Codex, Gemini CLI, OpenCode & other Agent Skills apps | `~/.agents/skills/diffstudy` | `codex mcp add` for Codex |
| Cursor | Reads `~/.claude/skills`; `--target cursor` adds `~/.cursor/skills` | `~/.cursor/mcp.json` |
| Claude Desktop / claude.ai | Upload `~/.diffstudy/diffstudy-skill.zip` (also `diffstudy harness pack`) | `claude_desktop_config.json` |

The skill is written once to `~/.agents/skills/diffstudy` and linked everywhere else, so
re-running `harness install` after an upgrade updates every app. Existing entries named
`diffstudy` are never overwritten without `--force`. Use `--dry-run` to preview,
`--dir <path>` to also install into a project's skills folder, and `harness uninstall
[--mcp]` to remove it all.

**How the app drives DiffStudy.** The skill teaches the app this loop. Nothing in it calls
DiffStudy's own model, so no provider needs to be configured:

```bash
diffstudy brief diagram --staged --focus "the retry loop"       # write a brief: instructions + diff + where to save
diffstudy brief study --project --focus "request routing"       # whole project, no diff
diffstudy -C ~/code/api brief check --base main                 # review + the checks the diff needs
diffstudy suggest                                               # which skills this diff calls for (no model)
diffstudy save explainer.html --skill diagram --open            # file a result in the library
diffstudy library --open latest                                 # list or reopen saved results
```

`diffstudy brief` writes the full brief to `~/.diffstudy/briefs/` and prints a short header
with the subject, the deliver steps, where to save the result, and the brief's path
(`--stdout` prints the whole brief instead). The app then reads the brief and the
surrounding code, writes the HTML or Markdown result, saves it to the path the brief gives,
and renders it inline when it can (Claude artifacts, preview panes) or opens it in the
browser. Apps without a shell use the MCP tools `get_skill_brief`, `save_artifact`,
`list_artifacts`, and `open_artifact`. Large diffs are trimmed to about 1,500 rendered lines
by default (`--max-diff-lines`; MCP briefs use 800); the brief lists the files it left out
and the git command that shows them. The app can still hand a run to DiffStudy's configured
model when the user asks, with `diffstudy study --open` and the other skill commands.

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
- **Sandboxed results.** Saved HTML results are served with a sandboxing
  Content-Security-Policy: their scripts run, but without same-origin access
  or network.

| Variable | Purpose |
| --- | --- |
| `DIFFSTUDY_HOST` | Address to bind. Set `0.0.0.0` to expose a server on your network (API-key and local-model providers only; see below). |
| `DIFFSTUDY_ALLOWED_ORIGINS` | Comma-separated browser origins to allow in addition to loopback. `*` disables the check. |
| `DIFFSTUDY_ALLOWED_REPO_ROOTS` | Extra directory roots HTTP callers may read repos from. |

Exposing a server beyond loopback means anyone who can reach it can read those
repositories, so pair `DIFFSTUDY_HOST` with an explicit origin allowlist and
your own authentication in front.

Servers refuse to bind beyond loopback while a subscription CLI provider
(`claude-code`, `codex`, `cursor-cli`, `antigravity`, `pi`) is
configured. Those plans are for your own use, and serving them on a network
would let other people's requests spend your subscription.

## Hosted Mode (public web service)

Hosted mode is a **separate server** (`@diffstudy/hosted`) for running DiffStudy as a public website,
where visitors browse repositories straight from GitHub by swapping `github.com`
for your host:

```
https://github.com/oven-sh/bun/pull/38237
https://diff.study/oven-sh/bun/pull/38237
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

### Deploying on Cloudflare Workers

The repository ships a root [`wrangler.jsonc`](wrangler.jsonc) and Worker entrypoint at
[`packages/hosted/src/worker.ts`](packages/hosted/src/worker.ts):

```bash
bun run hosted:build
npx wrangler deploy
```

Set secrets in the Cloudflare dashboard (**Workers & Pages → Settings → Variables and Secrets**) or with `npx wrangler secret put`:
- `GITHUB_TOKEN` — raises GitHub API quota from 60/hr to 5000/hr
- One of `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GOOGLE_AI_API_KEY` for AI features
- Optional WorkOS AuthKit + Pipes secrets: `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, `WORKOS_COOKIE_PASSWORD` (plus `DIFFSTUDY_AUTH_ENABLED=true`)
- Optional `DIFFSTUDY_PUBLIC_HOST` if you attach a custom domain (otherwise derived from the incoming request URL)

### Deploying on Render or Fly.io

A multi-stage Docker image at [`packages/hosted/Dockerfile`](packages/hosted/Dockerfile), a [`render.yaml`](render.yaml) blueprint, and [`fly.toml`](fly.toml) are also included.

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
daily quota, a concurrency cap, and a hard daily spend ceiling.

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

## Web UI

`diffstudy web` opens the Web UI in your browser on port 3433 (`-p` picks another port).

> **Why 3433:** it spells "DIFF" on a phone keypad. It also stays clear of 3000, which many dev servers use.

- **Targets.** Tabs across the top pick what to read: Local, Staged, Commit, Compare (two commits), Branch, or Project. The **Repo** button opens another local clone.
- **Reading route.** The changed files are listed as stations in reading order: source, then tests, then docs and config. Lockfiles, generated, minified, vendored and binary files are listed under "Left out". Mark a station read with `Space`; read marks are kept in the browser until that file's changes change.
- **Understand and Check.** The study panel has the two goals. Understand explains the change, then offers Study guide, Visual diagram and Quiz me as "Go deeper" chips. Check shows the verdict first, then the code review and each audit as its own section, and says which checks it skipped and why. The **More** menu has Summary, Code review, Export Markdown, and copy-a-brief actions. The ask box takes questions and the same slash commands as the terminal.
- **No AI provider?** Actions show which provider CLIs DiffStudy found and how to set one up, with **Copy brief for your AI app** (paste it into Claude, ChatGPT, Cursor or any other app) and **Try the demo**. Nothing is presented as an answer unless a model actually ran. The AI status pill opens the list of coding-agent CLIs.
- **Library.** The **Library** button opens every saved result, filterable by kind and project. Results open in an in-app viewer, sandboxed, with "Open in tab" and "Download".
- **Onboarding, interactive tutorials, demos and Guide.** On a first visit, DiffStudy greets you with a workspace map and an optional 2-minute hands-on tutorial on a prepared Demo PR (no AI setup needed, nothing spent). Click **Guide** in the top bar (or press `?` / visit `/guide`) anytime to replay any of the three interactive tutorials, take the quick 8-step tour, watch the recorded demos, or inspect diagrams and screenshots. Repository and theme parameters still allow the welcome screen on a first visit. Links that choose a view, open a result, or start an action go directly there.

| Key | Action |
|-----|--------|
| `j` / `k` or `↓` / `↑` | Next or previous station |
| `Space` | Mark the station read and go to the next one |
| `[` / `]` | Previous or next view (Local, Staged, Commit…) |
| `/` | Ask about this change |
| `o` | Open the latest saved result |
| `l` | Open the Library |
| `Esc` | Close or go back |
| `?` | Keyboard shortcuts, Guide, tour and demo |

Shortcuts pause while you type or while a dialog is open.

## Terminal UI

`diffstudy` (or `diffstudy view [target flags]`) opens the dashboard: Local, Staged and History views, a view for the target you passed, and the chat.

| Key | Action |
|-----|--------|
| `/` | Ask a question or type a command |
| `Esc` | Leave the input, go back, or close |
| `j` / `k` or `↑` / `↓` | Move in lists, scroll diffs and chat |
| `PgUp` / `PgDn` | Scroll a page |
| `Enter` | Open the selected file, commit, or result |
| `Tab` / `]` | Next view |
| `[` | Previous view |
| `o` | Open the latest saved result |
| `l` | Library: pick a saved result |
| `?` | Keys and commands |
| `q` | Quit |

Shortcuts are off while you type. Without an AI provider the input still works: AI actions show the setup notice inline, and commands that need no model keep working.

### Slash Commands (type `/` in chat)

Shortcuts for power users; asking in your own words reaches the same skills. The Web UI's ask box accepts the same commands.

| Command | Description |
|---------|-------------|
| `/explain` | Plain-language explanation of the changes |
| `/check` | Code review plus the audits this diff needs, with a verdict |
| `/study` | Study guide: walkthrough, examples, diagrams, and a short quiz |
| `/diagram` | Visual diagram: an interactive picture of how the change works |
| `/quiz` | Quiz me: one question at a time; `/end` stops it |
| `/security-check` | Security check: read-only security review |
| `/state-check` | State & workflow check: invalid states, missing transitions, races |
| `/review` | Code review with concrete suggestions |
| `/summary` | A short summary of the changes |
| `/export` | Save this diff as Markdown in `~/Downloads` |
| `/library` | Pick a saved result to open |
| `/history` | Browse recent commits |
| `/local` | Local changes, including new files |
| `/staged` | Staged changes |
| `/compare` | Compare this commit with another, or this branch with another branch |
| `/web` | Open the Web UI in your browser |
| `/config` | Show the AI provider, or re-check after running `diffstudy config` |
| `/update` | Check for a newer DiffStudy |
| `/skills` | What DiffStudy can make for these changes |
| `/guide` | Quick guide and things to ask |
| `/help` | Keyboard shortcuts and commands |
| `/clear` | Clear the conversation |
| `/end` | End the quiz session |

## LLM Configuration

![Where the model comes from](packages/local/src/web/guide/visuals/06-providers-mcp.svg)

### Quick Setup (Recommended)

The easiest way to configure DiffStudy is with the interactive wizard:

```bash
diffstudy config
```

This will:
- Show available providers (CLI-based and API-based)
- Guide you through authentication
- Save configuration securely to `~/.diffstudy/config`

### CLI-Based Providers (Use your current Subscription!)

Use your existing AI subscriptions without extra API costs:

| Provider | Requirement |
|----------|-------------|
| **Claude Code** | [Install claude](https://docs.anthropic.com/en/docs/claude-code) |
| **OpenAI Codex** | [Install codex](https://github.com/openai/codex) |
| **Cursor** | [Install Cursor CLI](https://cursor.com/docs/cli/overview) |
| **Google Antigravity** | [Install the Antigravity CLI (`agy`)](https://antigravity.google) |
| **Pi** | [Install Pi](https://pi.dev) |

The old `gemini-cli` provider was removed; Google's coding subscription now
runs through the Antigravity CLI, so use `antigravity` instead.

Login commands (provider-specific):

```bash
# Claude Code
claude auth login

# OpenAI Codex
codex login

# Cursor CLI
agent login

# Google Antigravity (interactive, sign in with Google)
agy

# Pi (interactive, then type /login), or: pi auth login <provider>
pi
```

Each CLI runs its own default model unless you pick one. Choose the CLI, model
and thinking level in the Web UI's **AI status** dialog (it lists the models
each CLI offers and saves to the config file), or set them yourself:
`DIFFSTUDY_MODEL` (passed as `--model`; for Pi, `<provider>/<model>` such as
`openai/gpt-5`) and `DIFFSTUDY_EFFORT` (Claude Code and Antigravity take
`low`…`max` as `--effort`, Codex takes `minimal`…`max` as
`model_reasoning_effort`, Pi takes `off`…`max` as `--thinking`). Cursor puts the
thinking level in the model id, so pick a variant such as `gpt-5.6-sol-high`.

Pi can sign in to
other providers' subscriptions itself, and not all of them allow that. Before
each run DiffStudy asks Pi which account it will use (`pi auth check`, which
never prints the credential). It refuses to run through Pi on a Claude
subscription login, or on Pi's older Google Antigravity and Gemini CLI logins.
Use `claude-code` or `antigravity` for those plans, or give Pi an API key.

#### How DiffStudy calls your CLI

DiffStudy integrates with subscription CLIs only in the ways their terms allow:

- **It runs your installed, unmodified CLI.** DiffStudy never reads, copies,
  or replays a CLI's login tokens and never calls a provider's backend with
  them. You sign in through the CLI's own flow, and the CLI makes every request.
- **Headless and read-only.** Each call is one documented headless run with
  the prompt on stdin: `claude -p` limited to read-only tools,
  `codex exec --sandbox read-only --ephemeral`, `agent -p --mode ask`, `agy`
  with slash commands disabled, and `pi -p --no-session` with read-only tools.
  Runs use an empty working directory, because the diff is already in the prompt.
- **Your plan, only for you.** No account pooling or switching, and servers
  stay on loopback while a subscription provider is configured.
- **No silent API billing.** API keys saved in `~/.diffstudy/config` for the API
  providers are not passed to the CLI, so `claude -p` won't quietly bill
  `ANTHROPIC_API_KEY` instead of your plan. Keys you export in your shell are
  passed through.
- **Background runs are opt-in.** Skills run only when you ask, unless you set
  `DIFFSTUDY_SKILLS_BACKGROUND=auto`.

#### Checking your CLIs

`diffstudy config --status` lists every supported CLI with its version, whether
it is signed in, and how it would bill, using each CLI's own status command:

```text
Coding-agent CLIs (checked 4s ago; --refresh to re-check)
  ✗ Claude Code  2.1.332     signed out
      Signed out: run `claude auth login` to sign in.
  ✓ Codex        0.172.0     signed in (ChatGPT)  ← selected
  ✓ Cursor       2026.11.22  signed in (Cursor account)
  ✗ Antigravity  1.5.23      signed out
      Signed out: run `agy` to sign in.
  ✓ Pi           1.7.0       signed in (ai-gw-logical API key)
```

- **Only official commands.** DiffStudy runs `claude auth status`, `codex login
  status`, `agent status`, `agy usage`, and `pi auth check`. It never reads a
  CLI's credential files or keychain entries, and it keeps only the sign-in
  state and billing method: no emails, account ids, or tokens.
- **Checked in parallel, remembered briefly.** All CLIs are checked at once. Results are
  cached in `~/.diffstudy/cache/harnesses.json` for 10 minutes (1 minute when
  something is wrong). Use `--refresh` to re-check now, or `--json` for scripts.
- **Shown where it helps.** The config wizard shows the same details and skips
  the login step for CLIs that are already signed in. When no provider is
  configured, DiffStudy names the CLIs it found; it never picks one for you.
  When a CLI run fails, the error says what is wrong, such as a signed-out
  account or a CLI too old for the flags DiffStudy uses.
- **Found even from GUI apps.** When an app such as Claude Desktop starts
  DiffStudy with a bare `PATH`, DiffStudy also searches your login shell's
  `PATH` and common install folders (`/opt/homebrew/bin`, `/usr/local/bin`,
  `~/.local/bin`, `~/.volta/bin`, `~/.bun/bin`).

| Variable | Purpose |
| --- | --- |
| `DIFFSTUDY_CLAUDE_PATH`, `DIFFSTUDY_CODEX_PATH`, `DIFFSTUDY_CURSOR_PATH`, `DIFFSTUDY_ANTIGRAVITY_PATH`, `DIFFSTUDY_PI_PATH` | Use a specific binary instead of the one on `PATH`. |
| `DIFFSTUDY_<NAME>_PROBE_TIMEOUT_MS` | Allow a slow CLI longer than the default status-check timeouts (4 s for the version, 10 s for sign-in). |

```bash
# Check which providers are available
diffstudy config --status

# Example: Use Antigravity
export DIFFSTUDY_LLM_PROVIDER=antigravity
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
# Use Ollama (without DIFFSTUDY_MODEL, the first model Ollama lists is used)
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

# Optional: Pick a model. Without one, DiffStudy asks the API which models
# your key can use and takes the first (for OpenAI, the newest chat model).
export DIFFSTUDY_MODEL=gpt-4o-mini

# Optional: Send requests through a proxy or gateway instead of the public API
export OPENAI_BASE_URL=https://gateway.example.com/v1
export ANTHROPIC_BASE_URL=https://gateway.example.com
```

`DIFFSTUDY_BASE_URL` applies only to Ollama and LM Studio.

### Configuration File

DiffStudy stores config in `~/.diffstudy/config` (set `DIFFSTUDY_HOME` to use
another folder). The `~/.diffstudy` folder also holds the library of saved results
(`artifacts/`), briefs (`briefs/`), unpacked skills, and caches. An older single
`~/.diffstudy` file is moved to `~/.diffstudy/config` automatically.

```bash
# ~/.diffstudy/config
DIFFSTUDY_LLM_PROVIDER=antigravity
OPENAI_API_KEY=sk-...
```

Environment variables override the config file.

### Without an AI provider

DiffStudy stays useful without a provider. Commands that need no model (`view`, `history`,
`export`, `brief`, `suggest`, `library`, `save`, `skills`) work as usual. Commands that need
one print a short notice on stderr naming the CLIs it found and how to set one up, and exit
with code 78:

```text
No AI provider is set up yet.
Found Codex (signed in) and Claude Code (signed out).
Set one up: diffstudy config
Or let your AI app do it: diffstudy brief security-check
```

Add `--print-prompt` to any model command to print the (trimmed) prompt instead, for pasting
into any AI tool, or use `diffstudy brief` so your AI app does the whole job.

## MCP Integration

DiffStudy ships two MCP transports:

- **stdio** — the widely-supported classic transport, backed by the official `@modelcontextprotocol/sdk`.
- **Stateless Streamable HTTP** — implements the [`2026-07-28` MCP spec](https://blog.modelcontextprotocol.io/posts/2026-07-28/): no `initialize`/session handshake, `MCP-Protocol-Version` + `Mcp-Method`/`Mcp-Name` header routing, an optional `server/discover` RPC, and cacheable (`ttlMs`/`cacheScope`) list results. Any request can land on any instance behind a plain load balancer.

### Cursor / Claude Code (stdio)

`diffstudy harness install --mcp` registers the server for you. To add it by hand:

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

From a source checkout, use `"command": "bun"` with `"args": ["run", "/path/to/DiffStudy/src/mcp/server.ts"]`.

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
  -H 'Mcp-Method: tools/call' -H 'Mcp-Name: get_diff' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_diff","arguments":{"repo":"/abs/path/to/repo","format":"markdown"}}}'
```

### Available MCP Tools

Diff-reading tools take the target arguments `staged`, `commit` (+ `compare`), or `base`
(+ `head`, `direct`); none means local changes. Every tool that touches a repository accepts
an optional `repo` argument (absolute path) so one server can serve many repos.

Without DiffStudy's model (no tokens spent):

- `diffstudy_status` - Provider and model, whether DiffStudy can run, coding-agent CLIs found, library folder, budgets
- `get_diff` - The diff for a target as Markdown, JSON or raw (`stat: true` for the file list, `files` for specific files)
- `list_commits` - Recent commits with short SHAs
- `suggest_skills` - Which skills a diff calls for, with evidence and ready-made `get_skill_brief` arguments
- `get_skill` - List the skills, or read one skill's instructions or reference files
- `get_skill_brief` - Everything your own model needs to run a skill or `check`: instructions, the diff (or `project: true` for a whole codebase), and how to save the result
- `save_artifact` - Save an HTML or Markdown result to the library (never overwrites; `open: true` opens it)
- `list_artifacts` - Saved results across every project, newest first (filter by `skill`, `project`)
- `open_artifact` - Find a saved result by `latest`, number, name or path; `read: true` returns its content

With DiffStudy's configured model (only when the user asks DiffStudy to run it):

- `explain_changes` - Plain explanation, with follow-up suggestions
- `run_skill` - Run one skill: `study`, `diagram`, `quiz`, `security-check`, or `state-check`
- `run_check` - Code review plus the checks the diff needs, in parallel, starting with a verdict
- `ask_about_diff` - Ask a question; skill-shaped questions run the matching skill (`route: false` opts out); `skill: "quiz"` with `history` continues a quiz

Without a provider, model tools return `isError: true` with the setup notice and a pointer
to `get_skill_brief`. The server sends usage instructions during the handshake, so MCP
clients know to pair `get_skill_brief` with `save_artifact`.

Prompts are named after the skills (`study`, `diagram`, `quiz`, `security-check`,
`state-check`, and `check`) and return a brief. Resources: `diff://local`, `diff://staged`,
`skill://<id>`, `skill://<id>/references/<name>`, and `artifact://<name>`.

## REST API

`diffstudy serve --api` (or `diffstudy web`) serves the REST API and the Web UI. The full
contract, including response shapes and error codes, is in [`docs/specs/api.md`](docs/specs/api.md).

Every endpoint that reads a diff takes the same target parameters (query string for GET,
JSON body for POST): `staged`, `commit` (+ `compare`), `base` (+ `head`, `direct`), `project`,
and `repo`.

```bash
# Start API server
diffstudy serve --api   # default port 3433

# No model call
GET  /status                        # Version, repo, provider, and the setup notice when there is none
GET  /harnesses                     # Installed coding-agent CLIs: version, sign-in state, usability
POST /harnesses/refresh             # Re-check every CLI now
GET  /diff                          # The diff for a target (format=json|markdown)
GET  /history                       # Recent commits (?limit=, max 200)
GET  /branches                      # Local and remote branches
POST /branches/switch               # Check out a branch (needs confirm: true)
GET  /skills                        # Skills with labels, commands and background policy
GET  /skills/:skill                 # One skill by id, command or label (?reference=<name>)
GET  /skills/suggest                # Model-free suggestions for a diff
GET  /skills/cached                 # Results already generated for this diff
POST /brief                         # A brief for your AI app (skill or check; works with project)
GET  /artifacts                     # The library (?skill=&project=&limit=)
GET  /artifacts/:name               # One saved result, or latest (sandboxed HTML)
GET  /artifacts/:name/meta          # Its metadata

# DiffStudy's model (refresh: true skips the cache)
POST /explain                       # Explanation plus Go deeper follow-ups
POST /run                           # Run one skill
POST /check                         # Code review + the checks the diff needs, with a verdict
POST /review                        # Code review only
POST /summary                       # Short summary
POST /ask                           # Ask; routes skill-shaped questions (route: false opts out)
```

Without a provider, model endpoints return `200` with `llmAvailable: false`, the setup
notice, and a ready-made brief, never a model prompt or a fake answer.

## CLI Commands

Commands that read a diff take the [target flags](#choosing-a-diff). Model commands also
take `--print-prompt`.

| Command | Description |
|---------|-------------|
| `view` (or bare `diffstudy`) | Open the terminal dashboard on a diff |
| `history [-n count] [--json]` | List recent commits |
| `export [-f markdown\|json\|terminal]` | Print a diff |
| `web [-p port]` | Open the Web UI in your browser |
| `explain [--save] [-o path]` | Explain what changed and why, in the terminal |
| `study [--focus] [--format html\|markdown\|notion] [--open]` | Study guide (HTML, saved to the library) |
| `diagram [--focus] [--theme light\|dark] [--open]` | Visual diagram (HTML, saved to the library) |
| `quiz [--focus] [--once]` | Quiz me: one question at a time |
| `ask "<question>" [--save] [--open]` | Ask about a diff; skill-shaped questions run the matching skill |
| `summary` | Two or three sentences on what changed |
| `check [--all] [--save] [--json]` | Code review plus the checks the diff needs, ending with a verdict |
| `review [--save]` | Code review only, by severity |
| `security-check [--focus] [--save]` | Security check: read-only review with evidence, fixes and tests |
| `state-check [--focus] [--save]` | State & workflow check: invalid states, missing transitions, races |
| `library [--skill] [--project] [-n count] [--open latest\|<n>\|<name>\|<path>]` | List saved results, newest first, or open one |
| `save [file] [--skill] [--label] [--scope] [--focus] [--open]` | Save a result to the library (reads stdin without a file) |
| `brief <skill> [--project] [--focus] [--max-diff-lines] [--stdout]` | Write a brief so your AI app builds the result (`skill`: `study`, `diagram`, `quiz`, `security-check`, `state-check`, or `check`) |
| `suggest [--json]` | Which skills this diff calls for, with evidence (no model call) |
| `skills [name] [--raw] [--json]` | List the skills, or show one |
| `serve --mcp\|--mcp-http\|--api [-p port]` | Run an MCP server (stdio or HTTP) or the REST API and Web UI |
| `config [--status] [--refresh] [--json]` | Choose the AI provider, or show the setup |
| `update [--json]` | Check for a newer DiffStudy release |
| `harness install\|status\|uninstall\|pack` | Let Claude Code, Codex, Cursor, Claude Desktop and other AI apps use DiffStudy |

> **Global option:** `-C, --repo <path>` goes before the command and targets a specific local repository (falls back to `$DIFFSTUDY_REPO`, then the current directory).


## Architecture

```
packages/
├── shared/src/                # @diffstudy/shared — shared library (no runtime entrypoint)
│   ├── config.ts              # Provider/model resolution, ~/.diffstudy/config loading
│   ├── env.ts                 # DIFFSTUDY_* reads with DIFFLEARN_* fallback
│   ├── net.ts                 # Bind host, origin allowlist, port parsing
│   ├── docs.ts                # Embedded offline guide assets
│   ├── version.ts             # Single source of the version string
│   ├── git/
│   │   ├── extractor.ts       # Git operations
│   │   ├── target.ts          # One target vocabulary, validator and error messages
│   │   ├── budget.ts          # Diff line budget and "Left out" lists
│   │   ├── parser.ts          # Diff parsing
│   │   ├── formatter.ts       # Output formatting
│   │   └── repo.ts            # Multi-repo path resolution, cached extractors, mutation lock
│   ├── skills/
│   │   ├── registry.ts        # Skill ids, labels and commands
│   │   ├── router.ts          # Routes free-form questions to skills
│   │   ├── signals.ts         # Model-free skill suggestions
│   │   ├── runner.ts          # Runs skills with DiffStudy's model
│   │   └── artifacts.ts       # The library of saved results
│   ├── llm/
│   │   ├── client.ts          # LLM providers
│   │   ├── prompts.ts         # Prompt templates
│   │   ├── provenance.ts      # provider/model · time · tokens footer
│   │   └── unavailable.ts     # The no-provider notice
│   └── harness/
│       ├── brief.ts           # Skill briefs other AI apps execute with their own model
│       ├── install.ts         # Installs the diffstudy skill + MCP server into AI apps
│       └── registry.ts        # Coding-agent CLI detection and status
│
├── local/src/                 # @diffstudy/local — your machine
│   ├── cli/
│   │   ├── index.tsx          # ENTRYPOINT: the `diffstudy` command
│   │   ├── slashCommands.ts   # Slash commands shared with the dashboard
│   │   └── components/
│   │       ├── UnifiedDashboard.tsx  # Terminal dashboard (views, chat, library)
│   │       └── ConfigWizard.tsx      # Provider setup wizard
│   ├── mcp/
│   │   ├── tools.ts           # The MCP tool catalog
│   │   ├── server.ts          # ENTRYPOINT: MCP server (stdio, official SDK)
│   │   └── http.ts            # ENTRYPOINT: stateless Streamable-HTTP MCP server
│   ├── api/
│   │   └── server.ts          # ENTRYPOINT: REST API and Web UI server (loopback)
│   ├── update.ts              # GitHub release check
│   └── web/                   # Local Web UI (plain HTML, CSS and JS; no build step)
│
└── hosted/src/                # @diffstudy/hosted — public web service
    ├── index.ts               # ENTRYPOINT: Bun hosted server
    ├── worker.ts              # ENTRYPOINT: Cloudflare Workers handler
    ├── server.ts              # Routes, middleware, SPA shell
    ├── routes.ts              # URL parsing and ref/owner validation
    ├── github.ts              # Bounded GitHub REST client
    ├── auth.ts                # WorkOS AuthKit sessions & Pipes GitHub access
    ├── ai.ts                  # Pinned-model AI with caching and budgets
    ├── quota.ts               # Rate, concurrency, spend, client identity
    ├── highlights.ts          # Deterministic file ranking
    ├── neighbors.ts           # Prev/next navigation
    ├── cache.ts               # TTL cache with scoped keys
    └── web/                   # Hosted client (no innerHTML, CSP-strict)
```

The Go port lives in [`go-source/`](go-source) and mirrors the local CLI, API, MCP server, and Web UI.

## License

MIT
