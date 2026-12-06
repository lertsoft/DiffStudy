---
name: diffstudy
description: Turn code changes or a whole project into explainers and pre-merge checks with DiffStudy. Builds HTML study guides with diagrams and a quiz, interactive visual diagrams, quiz sessions, security checks, state and workflow checks, and a pre-merge check that ends with a verdict, for local changes, staged changes, a commit, two commits, a branch or pull request, or a whole repository, in this repo or any other local clone. Use when the user asks to explain, walk through, visualize, diagram, quiz them on, review, or check code, a diff, a commit, a branch, a PR, or a project, asks "is this safe to merge?", or mentions DiffStudy.
---

# DiffStudy

DiffStudy reads git and hands you a brief: a skill's instructions, the diff (or a pointer to the project), and where to save the result. You do the work with your own model. Results go to one library shared across projects.

<!-- cli-only -->
Run `diffstudy brief <name> [target]` in a shell, e.g. `diffstudy brief check --base main` for "is this branch safe to merge?". It only reads git: no model call, no network, fine in sandboxes. Add `-C <repo>` for another repository. Without a shell, or if a sandbox blocks writing files, use the `diffstudy` MCP tools and pass `repo` as an absolute path. If neither works, ask the user to install DiffStudy and run `diffstudy harness install --mcp`.
<!-- /cli-only -->
<!-- mcp-only -->
Use the `diffstudy` MCP tools. Pass `repo` as the absolute path of the repository on every call.
<!-- /mcp-only -->

If you don't know which repository the user means, ask them for its path. Never guess.

## Pick the skill

Use the first row that matches.

| The user says | Name | You produce |
| --- | --- | --- |
| "quiz me", "teach me", "drill me" | `quiz` | A chat session: ask one question, then stop and wait |
| "safe to merge?", "review my PR", "ready to ship?" | `check` | Markdown: code review plus the audits the diff needs, verdict first |
| "draw", "diagram", "visualize" | `diagram` | Self-contained HTML with an interactive diagram (dark theme on request) |
| "is this secure?", injection, secrets, auth | `security-check` | Markdown report with evidence, fixes, and tests |
| "can this race?", deadlocks, stuck states, retries | `state-check` | Markdown report with transition tables |
| "explain", "walk me through", anything else | `study` | Self-contained HTML: background, toy example, walkthrough, diagrams, 5-question quiz |

<!-- cli-only -->
Unsure? `diffstudy suggest [target]` names the skills the diff calls for, with evidence, without a model.
<!-- /cli-only -->
<!-- mcp-only -->
Unsure? `suggest_skills` names the skills the diff calls for, with evidence, without a model.
<!-- /mcp-only -->

## Pick the target

| Target | CLI | MCP |
| --- | --- | --- |
| Local changes, including untracked files (default) | none | none |
| Staged changes | `--staged` | `staged: true` |
| One commit | `--commit <sha>` | `commit` |
| Two commits | `--commit <older> --compare <newer>` | `commit`, `compare` |
| A branch or pull request | `--base main [--head feature]` | `base`, `head` |
| The whole project, no diff | `--project` | `project: true` |

Use exactly one. For a PR pass its base branch (`--base origin/main`): it compares from the merge base, like the PR page. Use the whole project when the user asks how code works rather than about a change, with their question as the focus. `check` needs a diff.

## Workflow

<!-- cli-only -->
1. **Get the brief:** `diffstudy brief <name> [target] [--focus "<the user's question>"]`. It writes the brief to a file under `~/.diffstudy/briefs/` and prints its path and where to save the result. Read the whole file; it holds the instructions and the diff.
<!-- /cli-only -->
<!-- mcp-only -->
1. **Get the brief:** call `get_skill_brief` with `skill`, `repo`, the target arguments, and `focus` set to the user's question. Read all of it.
<!-- /mcp-only -->
2. **Read the code** around the change: callers, tests, related modules. A trimmed brief lists the files it left out and the git command that shows them.
3. **Build it** as the instructions say. HTML is one self-contained file: inline CSS and JavaScript, no external requests.
4. **Deliver it as the brief's Deliver section says.**
<!-- cli-only -->
   Write it to the "Save to" path. If a sandbox blocks that, use the system temp directory (`$TMPDIR` or `/tmp`) and tell the user. Never write inside the repository.
<!-- /cli-only -->
<!-- mcp-only -->
   Call `save_artifact` with the arguments the brief gives and the whole document as `content`.
<!-- /mcp-only -->
5. **Show it.** Render the HTML if your app can (artifact, canvas, preview).
<!-- cli-only -->
   Otherwise run `diffstudy library --open latest`.
<!-- /cli-only -->
<!-- mcp-only -->
   Otherwise call `open_artifact` with the path `save_artifact` returned.
<!-- /mcp-only -->
6. **Reply briefly:** what it covers, two or three things worth noticing, and the path. Never paste HTML into chat; Markdown reports go in the chat.

For `check`, start with exactly one of `Verdict: Ready to merge`, `Verdict: Merge after small fixes`, or `Verdict: Needs changes before merge` and a short reason, then one section per part.

## Library

<!-- cli-only -->
Results live in `~/.diffstudy/artifacts/`. Look for an earlier one first: `diffstudy library` (`--skill <name>`, `--project <folder>`, `--open latest` or `--open <number>`). File a document made elsewhere with `diffstudy save <file> --skill <name>`.

Only when the user asks DiffStudy itself to run a skill (it spends their tokens): `diffstudy study --base main`, `diffstudy check --staged`, `diffstudy ask "can this race?"`. Without a provider these exit with code 78; use the brief instead.
<!-- /cli-only -->
<!-- mcp-only -->
Look for an earlier result with `list_artifacts` before building a new one, and open it with `open_artifact`.
<!-- /mcp-only -->

## Errors

<!-- cli-only -->
- **"No changes in …"**: ask whether they mean the last commit (`--commit HEAD`), a branch (`--base main`), or the project (`--project`).
- **"Commit or branch '…' not found"**: check the name with `diffstudy history` or `git branch -a`.
- **"… is not a git repository"**: pass the right folder with `-C <path>`, or ask the user.
- **`diffstudy: command not found`**: use the MCP tools, or ask the user to run `diffstudy harness install`.
<!-- /cli-only -->
<!-- mcp-only -->
- **"No changes in …"**: ask whether they mean the last commit (`commit: "HEAD"`), a branch (`base: "main"`), or the project (`project: true`).
- **"Commit or branch '…' not found"**: call `list_commits`.
- **"… is not a git repository"**: ask the user for the absolute path and pass it as `repo`.
<!-- /mcp-only -->
