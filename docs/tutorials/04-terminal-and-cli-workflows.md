# Tutorial 4: Terminal & CLI Workflows

**Time:** 3 minutes · **AI provider:** Optional (viewing, history, export, suggest, brief, and library all work with no model)

Everything in DiffStudy works from the terminal—either interactively in the dashboard (`diffstudy`) or as composable one-shot commands you can run against any local repository.

![DiffStudy CLI check output](../../packages/local/src/web/guide/screenshots/09-cli-tui.png)

## Step 1: Launch the terminal dashboard

Run bare `diffstudy` (an alias for `diffstudy view`) on your local changes, or pass any standard target flag:

```bash
diffstudy                                    # local changes (including untracked files)
diffstudy view --staged                      # staged changes
diffstudy view --commit HEAD                 # one commit
diffstudy view --commit abc123 --compare def456
diffstudy view --base main --head feature/x  # branch diff from merge base
```

### Keyboard navigation

The terminal dashboard shares its core keymap with the Web UI. Shortcuts pause automatically while typing in the chat input.

| Key | Action |
| --- | --- |
| `j` / `k` or `↓` / `↑` | Move through lists, scroll diffs and chat |
| `PgUp` / `PgDn` | Scroll a full page |
| `Enter` | Open the selected file, commit, or saved result |
| `Tab` / `]` and `[` | Switch views (Local, Staged, History, opened target, Chat) |
| `/` | Focus the chat input to ask a question or run a `/command` |
| `o` | Open the latest saved result from the Library |
| `l` | Open the Library picker |
| `?` | Show all keys and commands |
| `Esc` | Leave the input, go back, or close |
| `q` | Quit |

### Slash commands inside chat

Press `/` and type a plain-English question (`"can this race?"`, `"is this safe?"`) or any slash command:

- **Understand:** `/explain`, `/study`, `/diagram`, `/quiz` (`/end` stops a quiz), `/summary`
- **Check:** `/check`, `/review`, `/security-check`, `/state-check`
- **Navigation & tools:** `/local`, `/staged`, `/history`, `/compare`, `/library`, `/export`, `/skills`, `/web`, `/config`, `/update`, `/guide`, `/help`, `/clear`

## Step 2: Work across multiple repositories without `cd`

Pass `-C, --repo <path>` **before** the command (or export `DIFFSTUDY_REPO`) to target any clone on your machine. `~` is expanded everywhere:

```bash
diffstudy -C ~/code/payments suggest --base main
diffstudy --repo ~/code/payments check --base main --save
diffstudy -C ~/code/payments web

# Or pin a repo for the whole shell session
export DIFFSTUDY_REPO=~/code/payments
diffstudy history -n 15
diffstudy explain --commit HEAD
```

## Step 3: Scriptable, pipe-friendly CLI commands

Most commands support structured output or clean non-interactive execution:

```bash
# Machine-readable JSON output
diffstudy suggest --json
diffstudy check --base main --json
diffstudy history -n 20 --json
diffstudy config --status --json
diffstudy skills --json

# Export a diff as Markdown, JSON, or terminal text
diffstudy export --staged --format markdown > staged-diff.md

# Inspect the exact budgeted prompt without spending tokens (exits 0)
diffstudy explain --base main --print-prompt

# Disable ANSI colors in logs or CI
NO_COLOR=1 diffstudy suggest --base main
```

When no AI provider is configured, commands that need a model print the short setup notice (including any coding-agent CLIs found on your machine) to `stderr` and exit with code **78** (`EX_CONFIG`). Commands that need no model (`view`, `history`, `export`, `brief`, `suggest`, `library`, `save`, `skills`) continue to work normally.

## Step 4: TypeScript vs. Go builds

Both the TypeScript build (used for official release binaries and `install.sh`) and the Go port (`go-source/`) implement the same CLI commands, target flags, Web UI, REST API, MCP server, skills, briefs, Library, and `harness` installer.

The two small differences in the Go build:
- `diffstudy config` shows status or saves a provider via `--use <provider>` (no interactive wizard).
- `diffstudy skills <name>` prints the path to Go's extracted skill copy.

## Next Step

- Read [Guide: Providers & server security](../guides/providers-and-security.md) to configure your preferred coding-agent CLI, local model, or API key.
- Read [Guide: Skills, routing & budgets](../guides/skills-and-routing.md) to tune background suggestions and diff budgets.
