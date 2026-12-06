# Tutorial 2: Understand Unfamiliar Code

**Time:** 4 minutes · **AI provider:** Any configured provider, the built-in Demo PR, or your AI app via `diffstudy brief`

Reviewing code you did not write—whether a teammate's commit, an AI agent's edits, or a repository you just cloned—requires building a mental model, not just reading a list of bugs. This tutorial walks through the **Understand** workflow: plain explanations, HTML Study guides, interactive Visual diagrams, Quiz me, whole-project study, and the shared Library.

![DiffStudy three-column workspace](../../packages/local/src/web/guide/screenshots/01-workspace-overview.png)

## Step 1: Start with Understand

Open any target—local changes, staged changes, one commit (`--commit HEAD`), or two commits (`--commit <a> --compare <b>`)—and click **Understand** in the Study panel (or type `/explain`).

- **Understand** returns a plain-language explanation of what changed and why, with a provenance line (`provider/model · elapsed · tokens`).
- Underneath the explanation, DiffStudy offers **Go deeper** chips: **Study guide**, **Visual diagram**, and **Quiz me**.

You can also ask about the station you are reading in plain English—press `/` to focus the ask box. Questions that clearly call for a skill route to it locally before a model is called:

![Ask in your own words](../../packages/local/src/web/guide/visuals/04-skill-routing-flow.svg)

![Understand explanation and routed ask](../../packages/local/src/web/guide/screenshots/03-understand-and-ask.png)

## Step 2: Generate a Study guide

Click **Study guide** under **Go deeper** (or ask `"walk me through it"`, or type `/study`).

DiffStudy generates a standalone HTML Study guide with background context, a before-and-after example, a walkthrough of the changed code, diagrams, and quick self-check questions. It saves automatically to your Library and opens in a sandboxed viewer with **Open in tab** and **Download**.

![Study guide in the sandboxed viewer](../../packages/local/src/web/guide/screenshots/06-study-guide-viewer.png)

From the CLI:

```bash
diffstudy study --commit HEAD --open
# Focus on one part of the change:
diffstudy study --base main --focus "token validation and retry backoff" --open
```

## Step 3: Draw an interactive Visual diagram

Click **Visual diagram** under **Go deeper** (or ask `"draw how this works"`, or type `/diagram`).

Visual diagram draws the main behavior change as a labeled diagram of the real files and symbols: added and changed parts are marked, a Before / After toggle shows the old path next to the new one, and 2–4 scenarios (the main path, an edge case, a failure) step through the code with toy values and `path:line` citations. It picks a flow, state machine, pipeline, structure, or UI view to fit the change.

![Visual diagram in the sandboxed viewer](../../packages/local/src/web/guide/screenshots/07-visual-diagram-viewer.png)

From the CLI:

```bash
diffstudy diagram --staged --theme dark --open
```

## Step 4: Test your understanding with Quiz me

Click **Quiz me** under **Go deeper** (or ask `"quiz me"`, or type `/quiz`).

- Quiz me runs as a session, not a one-off answer: it asks **one question at a time** (predict behavior, spot an edge case, explain a failure mode), checks your answer, and adapts.
- Say `"harder"`, `"easier"`, or `"just tell me"` at any point.
- In the Web UI, a banner sits above the results while a quiz is active; click **End** or type `/end` to leave.
- In the CLI (`diffstudy quiz --commit HEAD`), `exit` or `Ctrl-D` ends the quiz cleanly, `Ctrl-C` exits with code 130, and a transient model failure keeps the session alive so you can resend your answer. Add `--once` to print just the first question.

## Step 5: Reopen results anytime in the shared Library

Every Study guide, Visual diagram, and saved report (`--save`) lands in `~/.diffstudy/artifacts` with a stable file name and a `.json` metadata sidecar. Nothing is ever overwritten—a second run gets `-2`, `-3`.

![One Library across every door](../../packages/local/src/web/guide/visuals/08-library-and-artifacts.svg)

- **Web UI:** Press `l` (or click **Library**) to browse and filter by kind and project; press `o` to immediately open the newest saved result.
- **CLI:**
  ```bash
  diffstudy library                          # newest first
  diffstudy library --skill diagram          # filter by kind
  diffstudy library --open latest            # open the newest result
  ```

![Library drawer](../../packages/local/src/web/guide/screenshots/08-library-drawer.png)

## Bonus: Study a whole project (no diff)

To learn a codebase you just cloned without a diff, use the **Project** target (`--project`). DiffStudy does not send an entire repository to its own model; instead, it prepares a structured brief for your AI app (`Claude Code`, `Codex`, `Cursor`, etc.):

```bash
diffstudy brief study --project --focus "request routing"
diffstudy brief diagram --project --focus "worker queue lifecycle"
```

## Same Task Across All Four Surfaces

| Action | Web UI | CLI / TUI | MCP | AI app brief |
| --- | --- | --- | --- | --- |
| Plain explanation | **Understand** or `/explain` | `diffstudy explain` | `explain_changes` | `diffstudy brief study` |
| Study guide | Go deeper chip or `/study` | `diffstudy study --open` | `run_skill` (`explain-diff`) | `diffstudy brief study` |
| Visual diagram | Go deeper chip or `/diagram` | `diffstudy diagram --open` | `run_skill` (`diagram`) | `diffstudy brief diagram` |
| Quiz me | Go deeper chip or `/quiz` | `diffstudy quiz` | `ask_about_diff` (`skill: "quiz"`, `history`) | `diffstudy brief quiz` |
| Browse Library | `l` or **Library** (`o` for latest) | `diffstudy library --open latest` | `list_artifacts` / `open_artifact` | `diffstudy library` |

## Next Step

- Continue to [Tutorial 3: Use DiffStudy from your AI app](03-use-with-your-ai-app.md) to run Study guides, Visual diagrams, and Checks with your AI app's own model.
