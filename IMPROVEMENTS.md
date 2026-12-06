# Improvements for commit `8f14ab9`

Review target: committed changes in `origin/webapp...HEAD` (116 files, 2,922 additions, 795 deletions).

## P1 — Restore installation and update continuity

The committed rename points cloning, installation, and update checks at `lertsoft/DiffStudy`, but that GitHub repository does not currently exist. The configured remote and published `v0.4.0` release are still under `lertsoft/DiffLearn`.

Affected locations include:

- `README.md:39`, `README.md:46`, and `README.md:69`
- `install.sh:8`
- `packages/local/src/update.ts:9`
- `go-source/internal/update/update.go:13`
- `package.json:52`

Impact:

- The recommended one-line installer returns a 404.
- Manual clone instructions fail.
- Both update checkers can no longer discover releases.
- Existing release assets are named `difflearn-<platform>`, while the new installer requests `diffstudy-<platform>`.

Improvement:

1. Either rename/transfer the GitHub repository before shipping this commit, or temporarily retain the old repository URLs.
2. Publish a release containing all `diffstudy-<platform>` assets before switching the installer.
3. Add a release smoke test that downloads the exact URL constructed by `install.sh`.

## P1 — Migrate existing user configuration

The TypeScript and Go implementations now read only `~/.diffstudy` and only the new `DIFFSTUDY_*` variables. Existing users with `~/.difflearn` or `DIFFLEARN_*` settings silently lose their provider, model, base URL, temperature, and token-limit configuration after upgrading.

Affected locations:

- `packages/shared/src/config.ts:145-175` and `packages/shared/src/config.ts:237-267`
- `packages/local/src/cli/components/ConfigWizard.tsx`
- `go-source/internal/config/config.go`

Improvement:

- Prefer the new names, but fall back to the old file and variables for at least one release cycle.
- Offer to copy `~/.difflearn` to `~/.diffstudy`, preserving permissions and leaving the old file intact.
- Emit one concise deprecation notice when a legacy setting is used.
- Add migration tests for file-only, environment-only, and mixed old/new configurations.

## P1 — Preserve existing server environment contracts

The rename also removes support for `DIFFLEARN_HOST`, `DIFFLEARN_ALLOWED_ORIGINS`, `DIFFLEARN_REPO`, and `DIFFLEARN_ALLOWED_REPO_ROOTS`. Existing deployments can unexpectedly bind to loopback or reject repositories and browser origins that were previously allowed.

Affected locations:

- `packages/shared/src/net.ts:28-66`
- `packages/shared/src/git/repo.ts:13-71`

Improvement:

- Resolve each `DIFFSTUDY_*` variable first, then its `DIFFLEARN_*` alias.
- Log a deprecation warning without exposing configured paths or origins.
- Add upgrade tests that start the local API with the legacy variables.

## P1 — Harden production client identity

`packages/hosted/src/config.ts:299` enables proxy trust automatically in production. Client quotas are then keyed from the left-most `X-Forwarded-For` value, which can be client-controlled when a proxy preserves and appends the inbound header. Attackers can rotate a forged value to bypass HTTP, AI, and concurrency limits.

Improvement:

- Do not enable generic proxy trust solely from `NODE_ENV`.
- Prefer a verified platform header such as `Fly-Client-IP`, or parse the forwarded chain from right to left using an explicit trusted-proxy count/list.
- Add integration tests with forged inbound `X-Forwarded-For` values for each supported hosting platform.

## P2 — Make the documented global link command work

`README.md:53-55` tells source-install users to run `bun link` at the repository root. The root package is private and has no `bin` entry; the `diffstudy` executable is declared only in `packages/local/package.json:6-8`.

Improvement:

- Expose a root-level `bin` entry or change the instructions to link the local workspace package explicitly.
- Add a clean-environment smoke test that follows the manual installation instructions and executes `diffstudy --version`.

## P2 — Correct the MCP configuration path

The stdio MCP example still uses the pre-monorepo path:

`README.md:453` points to `/path/to/DiffStudy/src/mcp/server.ts`, which no longer exists.

Improvement:

- Point the example to `packages/local/src/mcp/server.ts`, or preferably document the installed `diffstudy` command so users do not depend on the repository layout.
- Validate documentation commands in CI.

## P2 — Restore a clean lint result

`bun run lint` currently exits with six errors:

- `packages/local/src/api/server.ts:355,393,434,475,521`
- `packages/local/src/mcp/http.ts:256`

All are `@typescript-eslint/no-unnecessary-type-assertion` failures.

Improvement:

- Remove the unnecessary assertions (or adjust the response typing if an assertion is genuinely required).
- Make lint a required CI check so a large file move cannot land with a failing quality gate.

The base revision linted successfully; the lockfile update to TypeScript ESLint 8.67 exposes these failures, so dependency updates should run the full lint suite before being committed.

## P2 — Preserve qualified refs in cross-fork comparisons

`packages/hosted/src/server.ts:401-404` resolves both compare refs through the base repository's commit endpoint. Routes accept qualified refs such as `upstream:main...contributor:feature`, but a contributor ref commonly exists only in the fork and fails before the GitHub compare endpoint can process it.

Improvement:

- Pass qualified refs to GitHub's compare endpoint and derive immutable SHAs from the compare response, or resolve each qualified ref against its corresponding fork.
- Add an integration test covering a real cross-fork pull/compare pair.

## P2 — Cancel hosted AI work when the request disconnects

`AiService.run` accepts an abort signal, but `packages/hosted/src/server.ts:485-492` does not pass `c.req.raw.signal`. A visitor navigating away can leave model work consuming a global slot and operator budget until the 90-second timeout.

Improvement:

- Pass the request signal into `ai.run`.
- Handle signals that are already aborted before the provider call starts.
- Add a server-level disconnect test that verifies the provider request and concurrency slot are released.

## P3 — Continue commit navigation at the scan boundary

`packages/hosted/src/neighbors.ts:113-123` falls back to a commit's first parent only when the current commit is absent from the fetched list. If the current commit is the last item in the bounded list, navigation stops even when `parents[0]` identifies the next older commit.

Improvement:

- Use the first parent when the current commit is absent **or is the last item in a potentially truncated list**.
- Add a test for a current commit at `maxNeighborScan - 1`.

## P3 — Normalize manifest names in file ranking

`packages/hosted/src/highlights.ts:79-92` lowercases `basename`, but compares it with mixed-case entries `Cargo.toml` and `Gemfile`. Those manifests are classified as source files, distorting category counts and AI ordering.

Improvement:

- Store all manifest names in lowercase or normalize both sides before comparison.
- Add classification tests for Cargo, Ruby, and other case-sensitive manifest names.

## P3 — Migrate hosted browser preferences

`packages/hosted/src/web/app.js:24-25` switches local-storage keys from `difflearn.*` to `diffstudy.*` without migration. Returning users lose their theme and recent-repository list.

Improvement:

- When a new key is absent, read the legacy key and write it under the new name.
- Remove the old key only after the new value has been saved successfully.
- Add browser tests for legacy, new, and mixed storage states.

## P3 — Update the architecture documentation

`README.md:535-554` still shows the deleted single-package `src/` tree rather than the new `packages/local`, `packages/shared`, and `packages/hosted` layout.

Improvement:

- Replace the tree with the actual workspace structure and identify each runtime entrypoint.

## Verification and residual gaps

Passed:

- `bun test`: 654 tests, 0 failures
- `bun run typecheck`: all three workspaces
- `bun run build`: local package bundle
- `go test ./...`
- `git diff --check`

Failed:

- `bun run lint`: six errors listed above

Not verified:

- The hosted Docker image could not be built locally because Docker's configured `docker-credential-desktop` helper is unavailable. Run the image build in CI and start it long enough to probe `/healthz`.

## Suggested implementation order

1. Fix repository/release URLs and asset publication.
2. Harden hosted client identity.
3. Add backward-compatible user and server configuration migration.
4. Fix cross-fork compares and propagate AI cancellation.
5. Repair manual install, MCP, and architecture documentation.
6. Fix lint and require tests, typecheck, lint, local build, Go tests, and Docker build in CI.
7. Address navigation, ranking, and browser-storage improvements.
