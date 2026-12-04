# Spec: One engine, four doors

Status: implementing. Source: the cross-surface UX audit of the CLI and terminal
UI, the Web UI, the MCP server, and the agent skill (December 2026).

DiffStudy is used through four surfaces. They share one engine (skills, router,
signals, brief, library) and must agree on names and behavior. They are allowed
to differ in how things are rendered and operated. This spec is the contract.
It is a clean break: old names are removed, not aliased.

## 1. Names

### Skills

Users see the **label**. Machines pass the **id**. People type the **command**,
which is the same word in the CLI and as a slash command.

| id (machine value) | Label (user-facing) | Command (CLI and `/slash`) | Library file kind | Goal |
|---|---|---|---|---|
| `explain-diff` | Study guide | `study` | `study-guide` | Understand |
| `visualize-diff` | Visual diagram | `diagram` | `diagram` | Understand |
| `socratic-tutor` | Quiz me | `quiz` | none (chat) | Understand |
| `security-audit` | Security check | `security-check` | `security-check` | Check |
| `audit-state-machines` | State & workflow check | `state-check` | `state-check` | Check |

- `resolveSkill(input)` accepts an id, a command (with or without `/`), or a
  label, case-insensitively. Every surface resolves through it, so
  `diffstudy brief study`, `--skill security-audit` and `skill: "Quiz me"` all work.
- The only other alias is `anatomy`, the Visual diagram's id before 2026-12,
  so saved results and scripts from older releases still resolve. Slash
  autocomplete lists commands only.
- Prose never says "Socratic tutor", "visualize-diff", or "audit-state-machines" to a
  person. Ids appear only where a machine value is shown (`--skill`, JSON, MCP).

### Goals and actions

| Goal | CLI | Slash | MCP | Agent brief | Web |
|---|---|---|---|---|---|
| Understand | `explain` | `/explain` | `explain_changes` | `brief study` | **Understand** (primary) |
| Go deeper (after Understand) | `study`, `diagram`, `quiz` | same | `run_skill` | `brief <skill>` | follow-up chips |
| Check | `check` | `/check` | `run_check` | `brief check` | **Check** (primary) |
| Ask in your own words | `ask "<question>"` | free text | `ask_about_diff` | (host model) | chat |
| Code review only | `review` | `/review` | via `run_check` | via `brief check` | overflow menu |
| Summary | `summary` | `/summary` | none | none | overflow menu |

Check always runs a code review plus whichever audits the diff calls for, in
parallel, and ends with a one-line verdict. Every part gives its own verdict
and the most severe wins (`ready` < `small-fixes` < `needs-changes`). A part
that failed or gave no verdict makes the check **incomplete**, which never
reads as "Ready to merge". Every surface reports the same `verdictLevel`.

### Library

The collection is the **Library**. An item is a **saved result** in prose and an
`artifact` in machine names.

| | CLI | MCP | Web | Terminal UI |
|---|---|---|---|---|
| List | `library` | `list_artifacts` | Library drawer | `l` |
| Open | `library --open <file\|latest\|path>` | `open_artifact` | click | `o` (latest), `l` (pick) |
| Save | `save`, `--save` | `save_artifact` | automatic | automatic |

A saved result is named by its **file name** (or its `artifact://<name>` link)
on every surface, plus `latest`. Lists show no position numbers: positions move
as new results arrive, so `1` is rejected rather than guessed. Every read checks
that the file really is in the library (no symlinks out).

A check where every part failed is never saved, even with `--save`: there is
nothing worth keeping. The CLI says `Not saved: every part of the check failed.`
and exits 1.

## 2. Choosing a diff (targets)

One vocabulary and one validator (`src/git/target.ts`) for every surface.

| Target | CLI | MCP argument | REST query | Meaning |
|---|---|---|---|---|
| Local changes (default) | none | none | none | Changes not yet staged, **including untracked files** |
| Staged | `--staged` | `staged: true` | `staged=1` | Index vs `HEAD` |
| One commit | `--commit <sha>` | `commit` | `commit=` | `<sha>^..<sha>`; a merge commit shows its first-parent diff (what it brought in) |
| Two commits | `--commit <a> --compare <b>` | `commit`, `compare` | `commit=&compare=` | `a..b`; `a` is the base (older) |
| Branch | `--base <ref> [--head <ref>] [--direct]` | `base`, `head`, `direct` | `base=&head=&direct=1` | `base...head` (merge base, like a pull request); `head` defaults to `HEAD`; `--direct` uses `base..head` |
| Whole project | `--project` | `project: true` | `project=1` | No diff; the code as it is |
| Repository | `-C, --repo <path>` | `repo` | `repo=` | `~` is expanded everywhere |

Rules:

- Exactly one target. Conflicts are errors, never silent fallbacks:
  "Choose one target: --staged, --commit, --base or --project."
- `--compare` requires `--commit`. `--head` and `--direct` require `--base`.
- Anything that prints a follow-up command rebuilds it from the actual target
  and repo (`targetToCliArgs`), so `suggest --base main` prints
  `diffstudy brief security-check --base main`.
- The Web compare picker always passes the older commit as `commit`.
- The interactive viewers (`local`, `commit`, `branch`) are replaced by
  `diffstudy view [target flags]`; bare `diffstudy` is `view`.

## 3. Diff budget

One budgeter (`src/git/budget.ts`) for everything that sends or shows a diff.

- Lines are counted as rendered (context and headers included), so a budget of
  1,500 means about 1,500 lines of output.
- Files are ranked: source, then tests, then docs and config. Lockfiles,
  generated, minified, vendored and binary files are never inlined.
- Files that do not fit keep a header with their `+/-` counts and appear in a
  "Left out" list with the command that shows them (`git diff -- <file>` for
  tracked files; untracked files are named for the agent to read directly).
- Untracked files are read only inside the repository: a symlink is shown as
  its target path, like git, never the file it points to. Files over 256 KB and
  files past the first 300 are listed as **not read**, and the brief says its
  input is incomplete.

| Consumer | Default budget |
|---|---|
| CLI `brief` (written to a file) | 1,500 lines |
| MCP results, prompts and resources | 800 lines |
| DiffStudy's own model (all surfaces) | 3,000 lines |
| No-provider fallbacks | never a raw prompt; the budgeted brief is offered to copy (see 4) |
| Web diff view | renders files lazily; no cap, collapsed beyond the first screen |

CLI `brief` writes the full brief to `~/.diffstudy/briefs/<name>.md` and prints
a short header (subject, deliver steps, save path, brief path). `--stdout`
prints the whole brief instead; the printed retry command keeps `-C`, the
focus, and the forced audits (`brief check --all` or `--include <checks>`).
Two briefs for the same subject never share a file: the CLI reserves both the
brief and its output name. MCP briefs are returned inline, under the MCP
budget, because some MCP hosts cannot read local files.

## 4. No AI provider

Every surface uses `buildUnavailableNotice()` (`src/llm/unavailable.ts`):

```
No AI provider is set up yet.
Found Codex (signed in) and Claude Code (signed out).
Set one up: diffstudy config
Or let your AI app do it: diffstudy brief security-check
```

- The notice never mentions an API key unless the selected provider uses one.
- Loading config never prints warnings; the notice is the only message.
- A run that did not happen is never labelled as an answer. Routed asks say
  "Matched Security check, not run".

| Surface | Behavior |
|---|---|
| CLI | Notice on stderr, exit code 78. `--print-prompt` prints the (budgeted) prompt to stdout and exits 0. |
| Terminal UI | The input is always shown. AI actions show the notice inline; commands that need no model keep working. |
| Web | One renderer for `llmAvailable: false`: the notice, the matched skill, **Copy brief for your AI app**, and **Try the demo**. The status pill opens the coding-agent CLI dialog. |
| MCP | `isError: true`, the notice, and "Build it yourself: call `get_skill_brief` with the same arguments." |
| Agent skill | Not affected; the host model does the work. |

## 5. MCP catalog (13 tools)

Every tool has a `title` and annotations. Tools that run DiffStudy's model say
so first in their description: "Runs DiffStudy's configured model (spends
tokens or subscription). Use only when the user asks DiffStudy to run it;
otherwise use get_skill_brief." All diff-reading tools take the target
arguments from section 2.

| Tool | Title | Model? | Annotations |
|---|---|---|---|
| `diffstudy_status` | DiffStudy status | no | read-only |
| `get_diff` | Get a diff | no | read-only |
| `list_commits` | List recent commits | no | read-only |
| `suggest_skills` | Suggest skills for a diff | no | read-only |
| `get_skill` | Get skill instructions | no | read-only; no `skill` lists all |
| `get_skill_brief` | Get a skill brief (your model does the work) | no | read-only |
| `save_artifact` | Save a result to the library | no | writes, not destructive (never overwrites) |
| `list_artifacts` | List saved results | no | read-only |
| `open_artifact` | Open or read a saved result | no | read-only |
| `explain_changes` | Explain changes (DiffStudy's model) | yes | read-only, open world |
| `run_skill` | Run a skill (DiffStudy's model) | yes | read-only, open world |
| `run_check` | Pre-merge check (DiffStudy's model) | yes | read-only, open world |
| `ask_about_diff` | Ask about a diff (DiffStudy's model) | yes | read-only, open world; `history` continues quiz sessions |

Results carry `structuredContent` where the data is structured, HTML results are
saved to the library and returned as a path plus `resource_link`, and model
runs end with the provenance footer. Prompts use registry labels as titles and
return the MCP brief. Resources: `diff://local`, `diff://staged`,
`skill://<id>`, and `artifact://<name>`; unknown resources return -32002.

## 6. Errors

`src/git/target.ts` turns git failures into one line plus a next step:

| Cause | Message |
|---|---|
| Unknown commit or ref | `Commit or branch 'deadbeef' not found in <repo>.` + list commits hint |
| Not a repository | `<dir> is not a git repository.` + pass `--repo` / `repo` hint |
| Empty diff | `No changes in <scope>.` + try `--commit HEAD`, `--base`, or `--project` |

The hint uses the surface's own words (CLI flags, MCP argument names, Web
controls). Stack traces are never shown to users.

CLI parse errors use commander's wording, then point at the command's help:
`error: unknown option '--stagd'`, `(Did you mean --staged?)`,
`See the options: diffstudy explain --help`. Commands refuse words they do not
take (`too many arguments for 'history'`), and `diffstudy help <command>` shows
a command's help.

## 7. Provenance

Every result from DiffStudy's model carries one footer:
`provider/model · 41s · cached · 12.3k in / 3.1k out`. The CLI prints it on
stderr, the terminal UI and Web as a dim meta line, MCP as the last line and in
`structuredContent`.

## 8. Library files

- Names: `<date>-<kind>-<project>-<subject>[-<focus>].<ext>`, with refs resolved
  to short SHAs. A name that exists gets `-2`, `-3`; nothing is overwritten.
- Each file has a sidecar `<name>.json`: skill, label, repo, scope, focus,
  createdAt, and model when DiffStudy ran it.
- Listing supports `skill`, `project` and `limit` (0 means all), newest first.
- The Web/API server exposes `GET /artifacts` and `GET /artifacts/:name`.

## 9. Keys (terminal UI and Web)

Shared: `/` ask, `o` open the latest result, `l` library, `Esc` back or close,
`j`/`k` and arrows move in lists, `[`/`]` previous and next view, `?` keyboard
help. The terminal adds `q` quit and `Tab`. Shortcuts never fire while typing,
inside a form control, or behind an open dialog. WASD is removed.

## 10. What may differ

| | CLI / terminal UI | Web | MCP | Agent skill |
|---|---|---|---|---|
| Who runs the model | DiffStudy's | DiffStudy's | the host's by default | the host's |
| Output | text, exit codes, `--json` | panels, tabbed reports, artifact viewer | `structuredContent`, `isError` | file path, rendered by the host |
| Quiz | read-eval loop | chat with a banner | one turn per call with `history` | one question, then stop |
| Open a result | browser | in-app viewer | `open_artifact` | host renders or opens |

## 11. Go port

`go-source/` has the same commands, REST API, MCP server, skills, briefs,
library and `harness` as the TypeScript build. Release binaries are built from
the TypeScript code. Copies stay identical through `npm run sync:go`, and
`tests/go-sync.test.ts` fails on drift:

- `go-source/web/` and the bundled skills are copies of `src/web/` and `skills/`.
- `internal/mcp/catalog.json` is the MCP catalog, written from `src/mcp/`.
- `internal/cli/testdata/help.json` is the TypeScript CLI's help and parse
  errors. The Go test `TestHelpMatchesTheTypeScriptCLI` checks Go's against it.

The Go client calls the provider APIs directly instead of through the SDKs, so
it copies what the SDKs do: it reads `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL`,
gives each request ten minutes, and retries OpenAI-compatible and Anthropic
requests twice on connection errors, 408, 409, 429 and 5xx (Google's SDK does
not retry).

Both CLIs honor `NO_COLOR`. In the terminal quiz, `exit` or Ctrl-D ends the
quiz, Ctrl-C ends it with exit code 130, and a failed turn keeps the quiz going
so the answer can be sent again. Saving a setting the shell also sets (with
`diffstudy config`) warns that the shell value wins and prints the `unset`
command.

Known differences: Go's `config` has no interactive setup (it shows the status,
or saves a provider with `--use <provider>`), and `skills <name>` shows the path
of Go's extracted copy of the skill.
