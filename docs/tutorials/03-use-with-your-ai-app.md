# Tutorial 3: Use DiffStudy From Your AI App (Zero Extra API Cost)

**Time:** 3 minutes · **AI provider in DiffStudy:** Not required

If you already work inside **Claude Code**, **Codex**, **Cursor**, **Gemini CLI**, **OpenCode**, or **Claude Desktop**, you do not need to configure a separate LLM provider inside DiffStudy. One command installs the `diffstudy` Agent Skill and MCP server so your AI app fetches DiffStudy's briefs, builds Study guides, Visual diagrams, and Checks with its own model, and saves the results into the same Library (`~/.diffstudy/artifacts`).

![Use DiffStudy from your AI app](../../packages/local/src/web/guide/visuals/09-ai-app-brief-loop.svg)

## Step 1: Install the skill and MCP server

Run one command from any directory:

```bash
diffstudy harness install --mcp
```

This writes the skill once to `~/.agents/skills/diffstudy`, links it into each detected AI app, and registers `diffstudy serve --mcp`:

| App | Skill location | MCP registration (`--mcp`) |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/diffstudy` (symlink) | `claude mcp add --scope user` |
| Codex, Gemini CLI, OpenCode & other Agent Skills apps | `~/.agents/skills/diffstudy` | `codex mcp add` (for Codex) |
| Cursor | Reads `~/.claude/skills` (`--target cursor` adds `~/.cursor/skills`) | `~/.cursor/mcp.json` |
| Claude Desktop / claude.ai | Upload `~/.diffstudy/diffstudy-skill.zip` (`diffstudy harness pack`) | `claude_desktop_config.json` |

Check installation status at any time (use `--dry-run` before installing or `harness uninstall --mcp` to remove):

```bash
diffstudy harness status
```

Restart any open AI apps so they pick up the newly registered MCP server.

## Step 2: Ask your AI app naturally

From inside Claude Code, Codex, Cursor, or Claude Desktop, ask in plain language:

- *"Use diffstudy to explain my local changes."*
- *"Use diffstudy to build a study guide for branch `feature/auth` against `main`."*
- *"Draw how this project's job retry loop works using diffstudy."*
- *"Is this branch safe to merge? Run a diffstudy check against `main`."*
- *"Quiz me on the latest commit in `~/code/api`."*

Your app follows the installed skill instructions automatically:

1. **Calls `diffstudy brief <skill>`** (when it has a shell) or **`get_skill_brief`** (over MCP). DiffStudy extracts the target diff (or whole-project brief when `--project` / `project: true` is passed), enforces the line budget (`1,500` lines for CLI briefs, `800` for MCP), lists any omitted files with the git command to inspect them, and includes the skill's instructions plus the exact save path.
2. **Builds the result with its own model**, reading surrounding repository files as needed.
3. **Saves the result to your Library** via `diffstudy save` or MCP `save_artifact`, then previews it inline or opens it in your browser.

## Step 3: Drive the brief loop manually (or without an AI provider)

Even without configuring a provider in DiffStudy or installing the MCP server, you can generate a brief from the CLI or Web UI and paste it into any AI app (ChatGPT, claude.ai, Cursor, etc.):

```bash
# Write a brief to ~/.diffstudy/briefs/ and print its short header + path
diffstudy brief check --base main
diffstudy brief study --project --focus "authentication flow"
diffstudy -C ~/code/api brief diagram --staged --focus "retry state machine"

# Print the full brief to stdout (handy for piping to pbcopy / xclip)
diffstudy brief security-check --stdout | pbcopy

# Save an HTML or Markdown result produced by another app into the Library
diffstudy save explainer.html --skill study --open
```

In the **Web UI**, when no provider is configured, every model action displays an honest no-provider card showing which coding-agent CLIs were found, a **Copy brief for your AI app** button, and **Try the demo**. You can also copy a brief anytime from **More → Copy brief: Study guide / Check** in the Study panel.

## Step 4: Connect via Stateless Streamable HTTP MCP (Optional)

In addition to classic stdio (`diffstudy serve --mcp`), DiffStudy ships a stateless Streamable HTTP MCP server implementing the `2026-07-28` MCP spec:

```bash
diffstudy serve --mcp-http -p 3333
```

Because it is stateless (no `initialize` handshake required, `MCP-Protocol-Version: 2026-07-28` + `Mcp-Method`/`Mcp-Name` headers, optional `server/discover`), it works cleanly with curl, scripts, and load-balanced HTTP clients.

### Choosing Between Host-Model vs. DiffStudy-Model MCP Tools

| Category | MCP tools | Uses DiffStudy's model? |
| --- | --- | --- |
| **Default (host model does the work)** | `diffstudy_status`, `get_diff`, `list_commits`, `suggest_skills`, `get_skill`, `get_skill_brief`, `save_artifact`, `list_artifacts`, `open_artifact` | **No** (0 tokens spent by DiffStudy) |
| **Explicit DiffStudy run** | `explain_changes`, `run_skill`, `run_check`, `ask_about_diff` | **Yes** (only when you ask DiffStudy itself to run them) |

All repository-aware MCP tools accept an optional absolute `repo` argument so one server can handle multiple clones.

## Next Step

- Continue to [Tutorial 4: Terminal & CLI workflows](04-terminal-and-cli-workflows.md) for keyboard-first TUI navigation, multi-repo scripting, and CI-friendly flags.
- See [Guide: Providers & server security](../guides/providers-and-security.md) if you also want DiffStudy to call your subscription CLI, Ollama/LM Studio, or API key directly.
