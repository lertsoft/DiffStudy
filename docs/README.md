# DiffStudy Documentation

DiffStudy turns a git diff, or a whole project, into understanding: plain explanations, HTML study guides, interactive visual diagrams, one-question-at-a-time quizzes, and a streaming pre-merge check that ends with a verdict.

![From a git diff to understanding](../packages/local/src/web/guide/visuals/01-architecture-isometric.svg)

Every surface—CLI & terminal dashboard, Web UI (`diffstudy web`), MCP server, and the Agent Skill—uses the same names, target flags, and shared Library (`~/.diffstudy/artifacts`).

## Start by Goal

| If you want to… | Start here |
| --- | --- |
| Review a pull request or feature branch before merging | [Tutorial 1: Review a branch before merging](tutorials/01-review-a-branch.md) |
| Understand unfamiliar changes or a whole codebase | [Tutorial 2: Understand unfamiliar code](tutorials/02-understand-unfamiliar-code.md) |
| Let Claude Code, Codex, Cursor, or Claude Desktop do the work (no extra API cost) | [Tutorial 3: Use DiffStudy from your AI app](tutorials/03-use-with-your-ai-app.md) |
| Stay keyboard-first in the terminal or script across repos | [Tutorial 4: Terminal & CLI workflows](tutorials/04-terminal-and-cli-workflows.md) |
| Configure a subscription CLI, local model, API key, or network security | [Guide: Providers & server security](guides/providers-and-security.md) |
| Learn how natural-language routing, local signals, caching, and budgets work | [Guide: Skills, routing & budgets](guides/skills-and-routing.md) |

> **Prefer learning inside the app?** Run `diffstudy web` and click **Guide** in the top bar (or press `?` / visit `/guide`). Three 2-minute interactive tutorials run directly on a prepared Demo PR with no AI provider required.

## Tutorials

1. **[Review a branch before merging](tutorials/01-review-a-branch.md)** — Compare a branch (`base...head` vs `base..head`), walk the reading route with `j`/`k`/`Space`, inspect local suggestions, and run a live streaming **Check** with yellow finding dots.
2. **[Understand unfamiliar code](tutorials/02-understand-unfamiliar-code.md)** — Go from **Understand** to a **Study guide**, an interactive **Visual diagram**, **Quiz me**, whole-project briefs (`--project`), and the shared **Library**.
3. **[Use DiffStudy from your AI app](tutorials/03-use-with-your-ai-app.md)** — Install the skill and MCP server once (`diffstudy harness install --mcp`), drive the `brief` + `save` loop with your app's own model, and work smoothly with no DiffStudy provider configured.
4. **[Terminal & CLI workflows](tutorials/04-terminal-and-cli-workflows.md)** — Use the terminal dashboard (`diffstudy`), slash commands, multi-repo flags (`-C` / `DIFFSTUDY_REPO`), scripting (`--json`, `export`, `NO_COLOR`), and the Go port.

## Reference Guides

- **[Providers & server security](guides/providers-and-security.md)** — Subscription CLIs (`claude-code`, `codex`, `cursor-cli`, `antigravity`, `pi`), Ollama & LM Studio, API keys, `diffstudy config --status`, shell-override warnings, and loopback/origin enforcement.
- **[Skills, routing & budgets](guides/skills-and-routing.md)** — Skill labels vs. commands vs. machine ids, plain-English routing phrases, `DIFFSTUDY_SKILLS_BACKGROUND` modes (`suggest`, `auto`, `off`), caching, and diff line budgets.

## Engineering Specifications

- **[Surface cohesion](specs/surface-cohesion.md)** — Canonical names, targets, budgets, no-provider behavior, MCP catalog, keys, and Go port parity contract.
- **[REST API](specs/api.md)** — Endpoints, request/response envelopes, streaming Check NDJSON events, and error codes.
- **[Harness discovery](specs/harness-discovery.md)** — How DiffStudy probes coding-agent CLIs using official status commands without touching credentials.
