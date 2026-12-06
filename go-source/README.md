# DiffStudy Go Port

This folder contains a Go port of DiffStudy, designed to run alongside the original Bun/TypeScript source.

The Go build has the same terminal commands, Web UI, REST API, and MCP server
as the TypeScript build: skills, briefs, Check, the library, `harness`, and the
one set of target flags (`--staged`, `--commit`/`--compare`, `--base`/`--head`/
`--direct`, `--project`). The older `local`, `commit`, and `branch` commands were
replaced by `view`, as in the TypeScript build; running one names its
replacement. Release binaries are built from the TypeScript code; see the
[main README](../README.md) and
[`docs/specs/surface-cohesion.md`](../docs/specs/surface-cohesion.md) for the
current product.

## Keeping the copies in sync

These files are generated from the TypeScript source and embedded into the
binary. Do not edit them here:

- `go-source/web/` is a copy of `src/web/`.
- `internal/skills/bundled/` is a copy of `skills/`.
- `internal/install/skill/SKILL.md` is a copy of `harness/diffstudy/SKILL.md`.
- `internal/mcp/catalog.json` holds the MCP server's instructions, tool
  definitions, and prompt arguments, written from `src/mcp/`.
- `internal/cli/testdata/help.json` is the TypeScript CLI's help screens and
  parse errors. A Go test checks that the Go CLI prints the same text.

After changing any of those sources, run from the repository root:

```bash
npm run sync:go        # sync-web.mjs, sync-go-mcp.ts, then sync-go-help.ts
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

`diffstudy --help` lists them in groups; every command that reads a diff takes
the target flags above.

- **View:** `diffstudy` (dashboard), `view`, `history`, `export`, `web`
- **Understand:** `explain`, `study`, `diagram`, `quiz`, `ask`, `summary`
- **Check:** `check` (review plus the checks the diff needs, with a verdict),
  `review`, `security-check`, `state-check`
- **Library:** `library`, `save`
- **AI apps:** `brief`, `suggest`, `skills`, `serve --mcp | --mcp-http | --api`
- **Setup:** `config [--use <provider>]`, `update`,
  `harness install | status | uninstall | pack`

`-C, --repo <path>` (or `$DIFFSTUDY_REPO`) picks the repository. Errors are one
line plus a next step, never a stack trace. Commands that need a model exit 78
when no provider is set up and name the `diffstudy brief` command that hands the
work to your own AI app instead.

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

`diffstudy web` and `diffstudy serve --api` serve the same Web UI and REST
contract as the TypeScript build ([`docs/specs/api.md`](../docs/specs/api.md)).

`diffstudy web` binds to `127.0.0.1` unless `DIFFSTUDY_HOST` says otherwise. It
rejects browser origins that are not loopback, which blocks other websites and
DNS rebinding; add origins with `DIFFSTUDY_ALLOWED_ORIGINS`. It refuses to bind
beyond loopback while a subscription CLI provider is configured.
`GET /harnesses` and `POST /harnesses/refresh` return the CLI status for the older
web UI's 🧩 panel.

## MCP server

`diffstudy serve --mcp` speaks MCP over stdio, and `diffstudy serve --mcp-http
[-p 3333]` serves the stateless Streamable-HTTP transport at `POST /mcp`. Both
offer the TypeScript server's 13 tools, resources (`diff://`, `skill://`,
`artifact://`), and prompts, with the same results. The Go port has no MCP SDK;
`internal/mcp` implements JSON-RPC, protocol-version negotiation, progress
notifications, and the HTTP routing-header and origin checks itself. Over HTTP,
repositories outside the server's own need `DIFFSTUDY_ALLOWED_REPO_ROOTS`, and
`open_artifact` does not open a browser. `diffstudy harness install --mcp`
registers the stdio server with Claude Code, Codex, Cursor, and Claude Desktop.
