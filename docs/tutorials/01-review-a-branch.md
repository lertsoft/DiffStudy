# Tutorial 1: Review a Branch Before Merging

**Time:** 4 minutes · **AI provider:** Optional (try every step on the built-in Demo PR with none configured, or run against your own branch)

In this tutorial you compare a feature branch the way a pull request shows it, walk through changed files in reading order, inspect local risk signals before spending any tokens, and run a live streaming **Check** that ends with a verdict.

![Two ways to compare branches](../../packages/local/src/web/guide/visuals/03-branch-compare-modes.svg)

## Step 1: Open the branch target

Compare what your feature branch added since it split from `main` (`base...head`). Comparing never modifies your working tree.

- **Web UI:** Run `diffstudy web`, click **Branch** in the top signage band (or press `]`), pick **Base** (`main`) and **Head** (your branch), leave **Since they split** selected, and click **Compare**.
- **CLI:**
  ```bash
  diffstudy view --base main --head feature/session-guard
  ```
  Add `--direct` if you want a tip-to-tip comparison (`base..head`) that also shows changes made on `main` after the split.

![Branch comparison picker](../../packages/local/src/web/guide/screenshots/02-branch-compare.png)

> **No branch handy?** Click **Guide** in the top bar and choose **Try the demo** (or start the interactive **Run a live Check & trace findings** tutorial). It loads a 5-file Demo PR with prepared answers and spends zero tokens.

## Step 2: Walk the reading route

DiffStudy orders changed files into numbered stations so you read application logic before boilerplate: **Source**, then **Tests**, then **Docs & config**. Lockfiles, generated, minified, vendored, and binary files are placed under **Left out** without a station number and excluded from model prompts and briefs.

![How the reading route works](../../packages/local/src/web/guide/visuals/07-reading-route-stations.svg)

Move through the route with the keyboard:
- `j` / `k` (or `↓` / `↑`): next or previous station
- `Space`: mark the current station read and advance to the next one

Hollow cobalt bullets are unread; filled cobalt bullets are read; the ringed mark is your current station. Read marks persist in your browser until that file's diff changes.

## Step 3: Check local suggestions first (no model call)

Before calling any model, DiffStudy scans changed lines locally and lists suggested checks under **Suggested for this diff** with exact `path:line` evidence chips:

- **Security check** triggers on authentication, secrets, request parsing, shell execution, SQL, CORS, or path handling.
- **State & workflow check** triggers on status fields, transitions, retries, or locks.

Click any `path:line` evidence chip in the Web UI to jump directly to that line in the diff. From the terminal, run the same local scan:

```bash
diffstudy suggest --base main
```

## Step 4: Run Check and watch parts stream in

Click **Check** in the Study panel (or type `/check` in the ask box). DiffStudy runs **Code review** plus whichever audits the diff calls for in parallel:

![Check: is this ready to merge?](../../packages/local/src/web/guide/visuals/05-premerge-check.svg)

As each part finishes, its row updates in place to **Done** and marks affected stations in the Reading route with a small yellow transfer dot—you do not have to wait for the slowest audit to start reading findings.

![Live Check streaming progress](../../packages/local/src/web/guide/screenshots/04-check-streaming.png)

When every part completes, the most severe part sets the one-line **Verdict** at the top of the report. Skipped audits are listed explicitly with the reason they were skipped.

![Completed Check report with verdict](../../packages/local/src/web/guide/screenshots/05-check-verdict.png)

Expand any row to inspect its `path:line` evidence, smallest recommended fix, and regression test suggestion, then follow the yellow dots in the Reading route to verify each station.

From the CLI, run and save the full report to your Library:

```bash
diffstudy check --base main --save
# Force every audit even without a local signal:
diffstudy check --base main --all --save
```

## Same Task Across All Four Surfaces

| Surface | How to run it |
| --- | --- |
| **Web UI** | **Branch** tab → walk route (`j`/`k`/`Space`) → **Check** button (or `/check`) |
| **CLI / TUI** | `diffstudy check --base main --save` · or `diffstudy view --base main` and `/check` |
| **MCP** | `suggest_skills` then `run_check` (DiffStudy's model) or `get_skill_brief` with `skill: "check"` (host model) |
| **AI app brief** | `diffstudy brief check --base main` (no DiffStudy model call) |

## Next Step

- Continue to [Tutorial 2: Understand unfamiliar code](02-understand-unfamiliar-code.md) to build interactive Study guides, Visual diagrams, and Quiz sessions.
- See [Guide: Skills, routing & budgets](../guides/skills-and-routing.md) to learn how `DIFFSTUDY_SKILLS_BACKGROUND=auto` pre-runs checks on small diffs.
