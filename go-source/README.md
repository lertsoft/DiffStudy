# DiffStudy Go Port

This folder contains a Go port of DiffStudy, designed to run alongside the original Bun/TypeScript source.

The Go build has the terminal commands `local`, `commit`, `branch`, `explain`,
`review`, `summary`, `export`, `history`, `web`, `config`, `serve-mcp`, and `update`.
Its terminal commands do not yet have skills, briefs, the library, or `harness`,
nor the TypeScript build's newer commands and target flags (`view`, `check`,
`study`, `--base`, `--project`, and so on).

`diffstudy web` serves the same Web UI as the TypeScript build, with the same
REST contract ([`docs/specs/api.md`](../docs/specs/api.md)): targets, branch
switching with a preview token, Understand and Check, skills, briefs, and the
library. Release binaries are built from the TypeScript code; see the
[main README](../README.md) and
[`docs/specs/surface-cohesion.md`](../docs/specs/surface-cohesion.md) for the
current product.

## Keeping the copies in sync

`go-source/web/` is a copy of `src/web/`, and `internal/skills/bundled/` is a
copy of `skills/` (embedded into the binary). Do not edit them here. After
changing either source, run from the repository root:

```bash
npm run sync:go        # or: node scripts/sync-web.mjs
```

`tests/go-sync.test.ts` fails when a copy has drifted (`npm run sync:go:check`
shows what differs).

## Run

```bash
cd go-source
go mod tidy
go run ./cmd/diffstudy
```

## Test

```bash
cd go-source
go test ./...
```

## Commands

- `diffstudy` (interactive dashboard)
- `diffstudy local [--staged]`
- `diffstudy commit <sha> [--compare <sha2>]`
- `diffstudy branch <branch1> <branch2>`
- `diffstudy explain [--staged]`
- `diffstudy review [--staged]`
- `diffstudy summary [--staged]`
- `diffstudy export --format markdown|json|terminal [--staged]`
- `diffstudy history [-n 10]`
- `diffstudy web [-p 3000]`
- `diffstudy config [--refresh] [--json]` (provider plus every installed coding-agent CLI)
- `diffstudy config --use <provider>` (save a provider, e.g. `codex`, `claude-code`, `ollama`)
- `diffstudy serve-mcp`
- `diffstudy update`

The Go port shares its config with the TypeScript CLI: `~/.diffstudy/config` (or
`$DIFFSTUDY_HOME/config`), with the same environment variables. An older single
`~/.diffstudy` file is moved to `~/.diffstudy/config` automatically.

## Coding-agent CLIs

Like the TypeScript CLI, the Go port runs the user's own Claude Code, Codex,
Cursor (`agent`), Antigravity (`agy`), and Pi installs, headless and read-only.
It never reads their credential files.

- **Status:** `diffstudy config` shows each CLI's version, sign-in state, and
  billing method, from each CLI's own status command. Results are cached in
  `~/.diffstudy/cache/harnesses.json`, the same file the TypeScript CLI uses.
- **Hints:** with no provider configured, `explain`, `review`, and `summary` name
  the CLIs found. A failed run says what is wrong: a signed-out account, a
  missing binary, or a CLI too old for DiffStudy's flags.
- **GUI launches:** when started by a GUI app with a bare `PATH`, the Go port
  also searches the login shell's `PATH` and common install folders.
- **Pi:** Pi is refused on a Claude subscription login or Pi's older Google
  logins, which those providers only allow in their own CLIs.
- **Overrides:** `DIFFSTUDY_<NAME>_PATH` (`CLAUDE`, `CODEX`, `CURSOR`,
  `ANTIGRAVITY`, `PI`) picks a specific binary.
  `DIFFSTUDY_<NAME>_PROBE_TIMEOUT_MS` allows a slow CLI more time.

## Web server security

`diffstudy web` binds to `127.0.0.1` unless `DIFFSTUDY_HOST` says otherwise. It
rejects browser origins that are not loopback, which blocks other websites and
DNS rebinding; add origins with `DIFFSTUDY_ALLOWED_ORIGINS`. It refuses to bind
beyond loopback while a subscription CLI provider is configured.
`GET /harnesses` and `POST /harnesses/refresh` return the CLI status for the older
web UI's 🧩 panel.
