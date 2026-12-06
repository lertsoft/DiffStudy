# Go build vs. TypeScript build: Web UI parity

Audited on top of `v0.4.0` plus the uncommitted working tree. The Go build lives in `go-source/`.

## Result

The Go Web UI is at parity with the TypeScript one. Five small server differences turned up in this audit and are now fixed.

- **Static assets.** `go-source/web/` matches `src/web/` exactly (`bun run sync:go:check`, `tests/go-sync.test.ts`). `go-source/web/assets.go` embeds them.
- **API routes.** Every route in `src/api/server.ts` has a Go handler in `go-source/internal/api/`: `/status`, `/folders`, `/settings`, `/models`, `/harnesses`, `/diff`, `/history`, `/branches`, `/branches/switch`, `/skills*`, `/brief`, `/explain`, `/run`, `/check` (JSON or NDJSON), `/review`, `/summary`, `/ask`, `/artifacts*` and the `/guide/*` assets.
- **Features ported alongside the TypeScript work:**
  - AI settings, model and effort picker (`settings.go`, `harness/models.go`, `config`, `llm`).
  - Folder browser (`ListAllowedFolders`).
  - Back-to-back commit stacks (`parent` on `/history`).
  - Resizable panels.
  - Auto-mark-read on Next.
  - Default port 3433.
  - Streaming Check.
  - Guide and tutorials.

## Differences found and fixed

| Difference | Fix | Test |
|---|---|---|
| Anthropic API requests omitted `temperature`; the TypeScript client sends it. | `internal/llm/client.go` | `TestAnthropicSendsTemperature` |
| `/guide/*` ignored `Range` headers, so the demo videos could not be seeked. | `serveGuide` uses `http.ServeContent` | `TestGuideAssetsAnswerRangeRequests` |
| The browser URL for a wildcard or IPv6 host was invalid (`http://0.0.0.0:…`, `http://::1:…`). | `browserHost` plus `net.JoinHostPort` | `TestBrowserHost` |
| CORS preflight always answered `Allow-Headers: Content-Type`; Hono's `cors()` reflects `Access-Control-Request-Headers`. | `NewHandler` | `TestPreflightReflectsRequestedHeaders` |
| An unknown or removed `DIFFSTUDY_LLM_PROVIDER` silently fell back to `openai`; the TypeScript `loadConfig()` throws. | `Config.Err` is set by `LoadConfig`. The API (`/status`, `/harnesses`, model routes), `config`, the CLI's `requireProvider` and the MCP tools return that error, and so do `web`/`serve` off loopback. On loopback the server starts, `GET /settings` answers with `providerError` and an empty provider, and `POST /settings` replaces it, so the dialog can repair a bad saved provider, as in the TypeScript build. | `TestLoadConfigRejectsUnknownAndRemovedProviders`, `TestUnknownProviderIsAnError` |

Tests were also added for the `/folders` route, `parent` on `/history`, and `/js/resize.js` being served. `package.json` gained `bun run build:go` (`dist/diffstudy-go`).

## Known differences left in place

- **Terminal dashboard.** `go-source/internal/cli/tui.go` is simpler than the TypeScript Ink dashboard. This was not compared in detail because it is not part of the Web UI.
- **Release binaries.** `dist/diffstudy-macos` and the release builds come from `bun build --compile`, not Go. Use `bun run build:go` for a Go binary.

## Keeping it in sync

Run `bun run sync:go` after any change under `src/web/`, `skills/`, the MCP tool definitions or the CLI help. Then run `bun run sync:go:check`, `cd go-source && go test -race ./...` and `bun test`. When a route or setting changes in `src/api/server.ts`, change `go-source/internal/api/` in the same commit.
