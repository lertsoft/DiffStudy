# Spec: Harness discovery

Status: implemented in the TypeScript CLI and the Go port (rollout steps 1 to
4). See "Implementation notes" at the end.

## Summary

DiffStudy should know, at any moment, which coding-agent CLIs ("harnesses") the
user has installed, which version each one is, whether it is signed in, and
whether DiffStudy can use it within the provider's terms. Today it only checks
whether a binary is on `PATH`, and one of those checks is already broken.

This spec copies the approach T3 Code uses (a per-provider status snapshot built
from cheap official CLI commands, cached and refreshed) and adapts it to a CLI
tool that has to stay fast.

Harnesses in scope: Claude Code (`claude`), Codex (`codex`), Cursor
(`agent` / `cursor-agent`), Google Antigravity (`agy`), and Pi (`pi`). These are
the `useCLI` providers in `src/config.ts`.

## Goals

1. One registry that answers "which harnesses are present and usable" for every
   part of DiffStudy: the config wizard, `config --status`, the no-provider
   path, error messages, the web UI, and the skill/MCP installer in
   `src/harness/install.ts`.
2. Status comes only from each harness's own official commands (`--version`,
   `auth status`, `login status`, ...). DiffStudy never reads a harness's
   credential files or keychain entries.
3. Fast: probing all five harnesses takes about the slowest single probe
   (around 1 s on a typical machine), and the hot path (`diffstudy explain`)
   runs no probes at all unless a call fails.
4. Works when DiffStudy is launched by a GUI app (for example Claude Desktop
   starting the MCP server) with a bare `PATH`.

## Non-goals

- Installing or updating harnesses for the user. T3 does this for Codex and
  Antigravity; DiffStudy points to install docs instead.
- Auto-selecting a subscription harness without the user choosing it (see
  "Consent" below).
- Model catalogs, usage limits, and slash-command discovery. T3 does these; we
  do not need them.
- Go port parity in the first version.

## What T3 Code does

Read from `pingdotgg/t3code`, mainly `apps/server/src/provider/` and
`packages/provider-core/src/server/snapshotProbe.ts`.

- **A snapshot per provider instance.** Every driver produces the same shape:
  `installed`, `version`, `status` (`ready` / `warning` / `error` /
  `disabled`), `auth` (`authenticated` / `unauthenticated` / `unknown`, plus
  optional `type`, `label`, `email`), `message`, and `checkedAt`. The UI renders
  only this shape, so adding a provider never touches the UI.
- **An ordered probe pipeline with a message for every failure.** Claude, for
  example: disabled, binary not found on `PATH`, `--version` timed out,
  `--version` exited non-zero, signed out ("Run `claude auth login`"), then ready
  with account metadata. Each branch sets `installed` honestly; a binary that
  exists but fails is `installed: true, status: error`.
- **Timeouts per stage.** 4 s for version probes, 10 s for auth probes,
  extendable per provider through `T3CODE_<PROVIDER>_PROBE_TIMEOUT_MS`. A probe
  that ignores SIGTERM is force-killed after 1 s. Output is capped (8 MB) so a
  broken wrapper cannot flood memory.
- **Probe environment.** Probes run with `MISE_OFFLINE=1` so a mise shim for a
  missing tool does not start a download on every refresh.
- **"Unknown" is a real answer.** Antigravity has no cheap auth command in T3's
  setup, so it reports `auth: unknown` with "Antigravity is installed. Google
  account access is not checked yet." until a real session proves otherwise.
- **Pending and cached snapshots.** Before the first probe a provider shows a
  "not checked yet" snapshot. Results are cached on disk per instance and
  hydrated on startup (only when instance id and driver both match), then
  refreshed in the background.
- **PATH repair for GUI launches.** When the app starts from Finder, `PATH` is
  `/usr/bin:/bin:/usr/sbin:/sbin`. T3 reads `PATH` from the user's login shell
  (`$SHELL -ilc`, 5 s timeout), falls back to `launchctl getenv PATH`, and as a
  last resort appends `/opt/homebrew/bin`, `/usr/local/bin`, and
  `~/.local/bin`. When `PATH` changes, it rebuilds providers that were missing.
- **Per-instance binary path override.** Each provider instance has a
  `binaryPath` setting for installs that are not on `PATH`.
- **Version compatibility policy.** Ranges per driver map versions to
  supported or broken, with a recommended version and an upgrade message.
- **Terms metadata.** The auth record carries fields such as
  `subscriptionSharing`, and T3 deliberately has no multi-account switcher.

## Where DiffStudy is today

| Area | Today | Problem |
| --- | --- | --- |
| Install check | `isCLIAvailable(cmd)` spawns `which` | No version, no auth, one subprocess per check. |
| Cursor check | `isCursorAgentAvailable()` requires `agent --version` output to contain "cursor" | **Broken.** Cursor 2026.11.22 prints only `2026.11.22-e9042b2`, so the wizard reports Cursor as not installed. |
| Auth | Only after the wizard runs a login flow, using text matching on status output | No auth state anywhere else. Claude was signed out on this machine and nothing said so until a call failed. |
| `config --status` | Prints provider, model, "CLI-based", "LLM Available: Yes" | "Available" is always Yes for CLI providers, even when the binary is missing. |
| No provider configured | `loadConfig` falls back to `openai` with no key | The user's installed harnesses are never mentioned. `detectCLIProvider()` exists but nothing calls it. |
| Skill/MCP installer | `src/harness/install.ts` treats a harness as present when `~/.claude`, `~/.codex`, or `~/.cursor` exists | A second, separate detection. A leftover folder makes an uninstalled harness look installed. |
| GUI-launched MCP | Spawns `claude`, `codex`, ... by bare name | Claude Desktop starts MCP servers with a minimal `PATH`, so `~/.local/bin` and Volta installs are not found. |
| Versions | None | DiffStudy relies on recent flags (`--tools`, `--no-session-persistence`, `--mode ask`, `--trust`, `--ephemeral`, `--sandbox read-only`, `--disable-slash-commands`, `--no-approve`, `--no-mcp`). An old harness fails with an opaque "unknown option" error. |

## Probes available per harness

Measured on macOS with the versions shown, run from the harness scratch
directory with `harnessEnv()`. Timings are a single warm run.

| Harness | Find the binary | Version | Auth check | Signed-out signal |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | `claude --version` → `2.1.332 (Claude Code)`, about 0.3 s | `claude auth status --json` → `{ loggedIn, authMethod, apiProvider, ... }`, about 0.4 s | `loggedIn: false`, exit 1 |
| Codex | `codex` | `codex --version` → `codex-cli 0.172.0`, about 0.7 s | `codex login status` → `Logged in using ChatGPT`, about 0.6 s | Non-zero exit or "Not logged in" |
| Cursor | `cursor-agent` first; otherwise `agent` whose real path contains `cursor-agent` | `agent --version` → `2026.11.22-e9042b2`, about 1.1 s | `agent status --format json` → `{ status, isAuthenticated, ... }`, about 0.75 s | `isAuthenticated: false` |
| Antigravity | `agy` | `agy --version` → `1.5.23`, about 0.6 s | `agy usage`, about 1 s when signed out | Exit 1, "Please sign in to view account usage" |
| Pi | `pi` | `pi --version` → `1.7.0`, about 0.2 s | `pi auth check --provider <default> --json --no-refresh` → `{ status, provider, authType }`, about 0.2 s | `status: not_ready` |

Notes:

- **Use only status fields.** `agent status --format json` returns
  `userInfo.email`, names, and team ids, and `claude auth status --json` returns
  local paths. The parsers keep only the sign-in state and auth method. Nothing
  personal is stored or cached.
- **`agy usage` reads quota.** T3 notes that each such read launches `agy`,
  which can be slow when signed in. Give it the 10 s auth timeout, report
  `unknown` on timeout, and measure the signed-in cost before shipping.
- **Pi needs its default.** Pi's auth check needs a provider or model. Reuse
  `piDefaultProviderSelector` (reads Pi's `settings.json`, not its credentials)
  or `DIFFSTUDY_MODEL`, and run the existing `piBackendViolation` terms check
  as part of the probe.
- **Cursor identity.** `agent` is a generic name. Accept it only when its real
  path contains `cursor-agent` or `agent status --format json` returns the
  Cursor shape. This replaces the broken "cursor" substring check.

## Design

### Module and types

New files under `src/harness/`, next to the existing installer:

- `src/harness/registry.ts`: the harness table, `probeHarness`,
  `probeAllHarnesses`, cache read and write.
- `src/harness/probes.ts`: one parser per harness, each a pure function
  from `{ code, stdout, stderr }` to a partial snapshot, so tests use recorded
  outputs.
- `src/harness/path.ts`: binary resolution and `PATH` repair.

```ts
export type HarnessId = 'claude-code' | 'codex' | 'cursor-cli' | 'antigravity' | 'pi';

export interface HarnessSnapshot {
    id: HarnessId;
    displayName: string;
    /** Absolute path that was found, or null when not installed. */
    binaryPath: string | null;
    installed: boolean;
    version: string | null;
    /** ready: usable now. warning: usable, but something to fix. error: not usable. */
    status: 'ready' | 'warning' | 'error';
    auth: {
        status: 'authenticated' | 'unauthenticated' | 'unknown';
        /** How requests would be billed. Never an email, id, or token. */
        method?: 'subscription' | 'api_key' | 'custom_endpoint' | 'unknown';
        label?: string; // e.g. "ChatGPT", "Claude subscription", "Pi: ai-gw-logical (API key)"
    };
    compatibility: 'supported' | 'outdated' | 'unknown';
    /** Set when DiffStudy must not use this harness as configured (terms). */
    blockedReason?: string;
    /** One sentence for the user: what is wrong and the command that fixes it. */
    message?: string;
    checkedAt: string;
}
```

`HarnessId` reuses the existing `LLMProvider` ids so a snapshot maps straight to
`DIFFSTUDY_LLM_PROVIDER`.

### Probe pipeline

For each harness, in order, stopping at the first failure:

1. **Resolve the binary.** `DIFFSTUDY_<ID>_PATH` override (for example
   `DIFFSTUDY_CLAUDE_PATH`) first, then `Bun.which` against the repaired
   `PATH`. Not found: `installed: false, status: error`, message "`claude` was
   not found on PATH. Install: <docs link>."
2. **Version.** Run `<bin> --version`, 4 s timeout. Timeout or non-zero exit:
   `installed: true, status: error` with "installed but failed to run" and the
   first line of stderr. Parse with a generic `\bv?(\d+\.\d+\.\d+)` matcher plus
   Cursor's date-style versions.
3. **Compatibility.** Compare against a known-good floor per harness (see open
   questions). Below the floor: `compatibility: outdated, status: warning`,
   message "Update claude (2.0.1 found; DiffStudy needs 2.1 or newer)".
4. **Auth.** Run the auth command above, 10 s timeout. Signed out:
   `status: error`, message with the harness's own login command
   (`getCLIAuthCommand`). Timeout or unparseable output: `auth: unknown,
   status: warning`.
5. **Terms.** Set `blockedReason` and `status: error` when DiffStudy must not
   use the harness as configured. Today that is Pi on a Claude subscription
   login or on Pi's old Google logins (`piBackendViolation`).
6. **Billing hints.** When `ANTHROPIC_API_KEY` is set in the user's shell, mark
   Claude `method: api_key` and warn "Claude will bill ANTHROPIC_API_KEY, not
   your subscription". This matches how `claude -p` behaves.

Probe execution rules, from T3:

- Run in `harnessWorkdir()` with `harnessEnv()` plus `MISE_OFFLINE=1`, stdin
  closed, using the existing `SpawnLike` injection for tests.
- On timeout send SIGTERM, then SIGKILL after 1 s. Cap stdout and stderr at
  1 MB each.
- Probe all harnesses in parallel. The two steps of one harness run in sequence.
- Per-harness timeout override: `DIFFSTUDY_<ID>_PROBE_TIMEOUT_MS`, which can
  only extend the defaults.

### Finding binaries when PATH is bare

`src/harness/path.ts` builds the `PATH` used for both probes and real runs:

1. The inherited `PATH`.
2. When any harness is missing and the process looks GUI-launched (stdin is not
   a TTY and `PATH` lacks the user's home), the login shell's `PATH`, captured
   once per process with `$SHELL -ilc 'printf "%s" "$PATH"'` (5 s timeout,
   detached, stdin ignored).
3. Existing fallback directories: `/opt/homebrew/bin`, `/usr/local/bin`,
   `~/.local/bin`, `~/.volta/bin`, `~/.bun/bin`.

Entries are de-duplicated in that order, so a user-chosen binary still wins.
Harness runs in `src/llm/client.ts` spawn the resolved absolute `binaryPath` and
pass the repaired `PATH`, because harnesses spawn their own helpers (Node, git).

### Caching

- **File.** `harnesses.json` in DiffStudy's state directory. It holds snapshots
  only, with no account details. Written atomically.
- **Freshness.** A `ready` snapshot is fresh for 10 minutes; `warning` and
  `error` snapshots for 1 minute.
- **Long-running processes** (TUI, web server, MCP server) use
  stale-while-revalidate: return the cached snapshot immediately and refresh in
  the background, as T3 does.
- **One-shot commands** never probe on the hot path. They read the cache only to
  improve an error message after a harness call fails.
- **Forcing a refresh.** `--refresh` on `config --status`, and `POST
  /harnesses/refresh` in the API.
- **Invalidation.** Any harness failure that looks like auth or a missing binary
  invalidates that harness's cache entry.

### Consumers

1. **`diffstudy config --status`.** Show a table of every harness: installed,
   version, signed in, usable, and which one is selected. `--json` prints the
   snapshots for scripts.
2. **Config wizard.** Replace `isCLIAvailable` and `isCursorAgentAvailable` with
   the registry. Show version and sign-in state next to each harness, skip the
   login step when already signed in, and run the auth probe after a login flow
   instead of matching text.
3. **No provider configured.** Keep the explicit choice, but replace the silent
   `openai` fallback message with the harnesses the registry found, for example
   "Found codex (signed in with ChatGPT) and Cursor (signed in). Run `diffstudy
   config` to use one." This should take one cached read, or a probe at most
   once per 10 minutes.
4. **Harness call failures.** When a call fails, append the snapshot's message,
   for example "claude 2.1.332 is installed but signed out. Run `claude auth
   login`."
5. **API and web UI.** `GET /harnesses` returns the snapshots and `POST
   /harnesses/refresh` refreshes them. Both are loopback-only, like the rest of
   the API. The web UI shows a provider panel with the same table.
6. **Skill/MCP installer.** `getSkillTargets` and `getMcpStatus` use the
   registry's `installed` for harnesses with a CLI. Folder-based checks remain
   only for targets without a CLI (Claude Desktop, the shared `~/.agents`
   folder).
7. **Network guard.** `assertHarnessNotExposed` can name the auth method in its
   refusal ("codex is signed in with a ChatGPT subscription").

### Consent and terms

- **Discovery never selects a harness.** Discovery only reports. An optional
  `DIFFSTUDY_LLM_PROVIDER=auto` could pick the first `ready` harness in a fixed
  order, but only when the user sets it explicitly. This keeps OpenAI's "express
  consent before background use" rule and matches T3.
- **No account switching.** DiffStudy never offers a multi-account switcher or
  rotates between accounts.
- **Never read credentials.** Do not read `~/.claude/.credentials.json`,
  `~/.codex/auth.json`, `~/.pi/agent/auth.json`, `~/.cursor` token files, or the
  macOS keychain. If a status cannot be learned from an official command, it is
  `unknown`.

## Testing

- **Parsers.** Unit tests per harness using recorded outputs: the signed-in,
  signed-out, and error cases captured for this spec, with personal fields
  replaced.
- **Pipeline.** Tests through the injected spawner: not found, version timeout,
  non-zero exit, outdated, signed out, auth unknown, Pi blocked.
- **Cursor identity.** `cursor-agent` present; `agent` symlinked into
  `cursor-agent/versions/...`; an unrelated `agent` on `PATH`.
- **PATH repair.** Temp directories with fake executables, and a fake login
  shell that prints a `PATH`.
- **Cache.** Freshness, invalidation on failure, and no personal fields written.
- **Smoke script.** A manual script that prints the live table on a developer
  machine.

## Rollout

1. **Registry and probes.** Add the registry, the probes, and the Cursor
   detection fix. Wire `config --status` and the wizard to them.
2. **Better messages.** Add the no-provider hint, failure diagnosis, and the
   cache.
3. **Wider use.** Add `PATH` repair for GUI launches, the API routes and web
   panel, and the switch of `src/harness/install.ts` to the registry.
4. **Go port parity.** Bring the Go port up to the same behavior.

## Open questions

1. **Version floors.** Which minimum version per harness? The flags DiffStudy
   uses are confirmed on Claude 2.1.332, Codex 0.172.0, Cursor 2026.11.22,
   `agy` 1.5.17+, and Pi 1.7.0. Proposal: treat these as known-good, mark older
   versions `outdated` (a warning, not a block), and also mark a harness
   `outdated` when a real run fails with an "unknown option" error.
2. **Signed-in `agy usage` cost.** How long does `agy usage` take when signed
   in? If it is slow, keep Antigravity at `auth: unknown` and learn sign-in
   state from the first real run instead.
3. **Showing the account.** Should the account email be shown in the status
   table? Proposal: no. Show the method only ("ChatGPT", "API key").
4. **State directory clash.** The rename made `~/.diffstudy` both the config
   file (`src/config.ts`) and the parent of the artifacts folder
   (`src/skills/artifacts.ts`); a path cannot be both. That needs fixing before
   adding a cache. One option is to keep config at `~/.diffstudy/config` and
   state under `~/.diffstudy/`, migrating an existing `~/.diffstudy` file.

## Implementation notes

Code: `src/harness/path.ts` (scratch directory, `PATH` repair, binary lookup),
`src/harness/probes.ts` (output parsers), `src/harness/registry.ts` (definitions,
probe pipeline, cache, diagnosis), `src/harness/pi.ts` (Pi terms check, moved from
`src/llm/client.ts`, which re-exports it). Tests: `tests/harness-registry.test.ts`.

How the open questions were settled:

1. **Version floors.** Claude 2.1.0, Codex 0.172.0, Cursor 2026.11.0, Antigravity
   1.5.0, Pi 1.7.0. Anything older is a warning, not a block. A run that fails
   with an "unknown option" style error is also reported as possibly too old.
2. **Signed-in `agy usage` cost.** Still unmeasured, because `agy` was signed out
   on the development machine. The 10 s auth timeout bounds it, and a timeout
   reports sign-in as `unknown`.
3. **Showing the account.** Only the billing method is shown ("ChatGPT", "API
   key"). Emails and ids are never kept.
4. **State directory clash.** Config now lives at `~/.diffstudy/config` (or
   `$DIFFSTUDY_HOME/config`). An old `~/.diffstudy` file is moved there on first
   use, and `updateConfigFile` keeps the file owner-only.

Differences from the design above:

- **Not built.** The optional `DIFFSTUDY_LLM_PROVIDER=auto` and naming the auth
  method in the network guard's refusal.
- **Tests stay out of the real home.** `bunfig.toml` preloads `tests/setup.ts`,
  which points `DIFFSTUDY_HOME` at a temp folder.
- **Go port.** `go-source/internal/harness` mirrors the TypeScript registry:
  the same probes, statuses, messages, and cache file. `ReadCache` and
  `WriteCache` use the TypeScript JSON shape, with millisecond `checkedAt`
  timestamps, so either CLI reuses the other's results. Go has no config wizard,
  so `diffstudy config --use <provider>` takes its place: it checks the harness
  and saves the choice. `go-source/internal/netguard` brings the TypeScript
  server rules (loopback binding, `DIFFSTUDY_HOST`, origin checks, the
  subscription guard) to `diffstudy web`, which previously sent
  `Access-Control-Allow-Origin: *`.
