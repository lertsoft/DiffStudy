# Guide: Skills, Routing & Diff Budgets

DiffStudy organizes every analysis around two goals—**Understand** and **Check**—backed by five bundled skills, local signal detection, natural-language routing, in-memory caching, and a shared diff budget.

## 1. Skill Vocabulary

People see the **Label** and type the **Command** (identical in the CLI and `/slash` chat). Machines (`--skill`, JSON, MCP) accept the **Id**, command, or label case-insensitively.

| Label | CLI & `/slash` | Machine id | Library kind | Goal |
| --- | --- | --- | --- | --- |
| Study guide | `study` | `explain-diff` | `study-guide` | Understand |
| Visual diagram | `diagram` | `visualize-diff` | `diagram` | Understand |
| Quiz me | `quiz` | `socratic-tutor` | none (chat) | Understand |
| Security check | `security-check` | `security-audit` | `security-check` | Check |
| State & workflow check | `state-check` | `audit-state-machines` | `state-check` | Check |

Inspect bundled skills and their unpacked paths (`~/.diffstudy/skills/` by default; override with `DIFFSTUDY_SKILLS_DIR`):

```bash
diffstudy skills              # list all skills
diffstudy skills study        # inspect one skill's metadata and path
diffstudy skills study --raw  # print the full SKILL.md instructions
```

## 2. Natural-Language Routing

In the Web UI ask box, terminal dashboard chat, `diffstudy ask`, and MCP `ask_about_diff`, plain-English questions are matched locally before any model call:

![Ask in your own words](../../packages/local/src/web/guide/visuals/04-skill-routing-flow.svg)

| Phrase examples | Routed to |
| --- | --- |
| `"is this safe?"`, `"any security issues?"` | **Security check** |
| `"can this race?"`, `"can this get stuck?"` | **State & workflow check** |
| `"is this safe to merge?"`, `"can we merge this?"` | **Check** (Code review + needed audits + verdict) |
| `"walk me through it"`, `"make a study guide"` | **Study guide** |
| `"draw how this works"`, `"visualize this"` | **Visual diagram** |
| `"quiz me"`, `"test my understanding"` | **Quiz me** |
| Any other question | Standard contextual Q&A (includes the station you are reading) |

Every routed answer states which skill answered it and which phrase matched. Over REST (`POST /ask`) or MCP (`ask_about_diff`), pass `route: false` to bypass routing and force a plain answer.

## 3. Local Signals & Background Policy

Whenever a diff loads (or you run `diffstudy suggest`), DiffStudy scans the changed lines locally—zero model tokens spent—and suggests audits only when concrete evidence exists (`path:line`):

- **Security check signals:** authentication/session handling, secrets/tokens, request/URL parsing, shell execution, SQL queries, CORS headers, filesystem path handling.
- **State & workflow check signals:** status/phase enums or fields, state transitions, retry/backoff loops, locks/mutexes/CAS guards.

Control suggestion and pre-run behavior with `DIFFSTUDY_SKILLS_BACKGROUND` (in your shell or `~/.diffstudy/config`):

| Value | Behavior |
| --- | --- |
| `suggest` (default) | Show suggestions with `path:line` evidence; run skills only when you click or ask. |
| `auto` | Also pre-run background-eligible checks (**Security check** and **State & workflow check**) quietly on diffs with `≤ 400` changed lines so results are ready when you click. Spends model tokens. |
| `off` | Hide suggestions and never pre-run. |

**Study guide**, **Visual diagram**, and **Quiz me** never run automatically in the background.

## 4. In-Memory Cache & Persistent Library

- **Per-diff session cache:** While the Web/API server or terminal dashboard is running, results are keyed by diff hash + skill. Asking again returns the earlier result immediately (marked `cached` in the provenance footer) instead of spending tokens. Over REST, pass `refresh: true` to force a fresh run. One-shot CLI commands run in a fresh process each time.
- **Persistent Library (`~/.diffstudy/artifacts`):** Study guides and Visual diagrams are saved automatically; `explain`, `check`, `review`, `security-check`, and `state-check` save when passed `--save` (or automatically in the Web UI / MCP `save_artifact`). Each saved file has a `.json` sidecar storing skill, label, repo, scope, focus, timestamp, and model.

## 5. Diff Ranking & Line Budgets

Large pull requests (50+ files, 10,000+ lines) are handled by one shared budgeter (`src/git/budget.ts`):

1. **File ranking:** **Source** first, then **Tests**, then **Docs & config**.
2. **Always excluded from prompts & briefs:** Lockfiles, generated files, minified bundles, vendored dependencies, and binary files appear under **Left out** in the Reading route and are never inlined into prompts.
3. **Budget limits (counted as rendered lines including context and headers):**

| Consumer | Default line budget | Override |
| --- | --- | --- |
| CLI `brief` (saved to `~/.diffstudy/briefs/`) | `1,500` lines | `--max-diff-lines <n>` |
| MCP results, prompts, and resources | `800` lines | tool arguments / `files` filter |
| DiffStudy's own model runs (all surfaces) | `3,000` lines | — |
| Web UI diff viewer | Lazy per-station rendering (no hard line cap) | — |

Any file trimmed by the budget keeps its `+/-` header and appears in a **Left out** list along with the exact `git diff` command to inspect it.
