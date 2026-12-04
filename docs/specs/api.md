# REST API

Status: implemented in `src/api/server.ts`, tested in `tests/api.test.ts` and
`tests/api-security.test.ts`. Names, targets, errors and the no-provider
behavior follow [surface-cohesion.md](./surface-cohesion.md).

The server binds to loopback by default. Requests with a non-loopback `Origin`
(including the opaque `null` origin) get `403` unless the origin is listed in
`DIFFSTUDY_ALLOWED_ORIGINS`. `repo` must sit inside the server's own repository
or a root in `DIFFSTUDY_ALLOWED_REPO_ROOTS`; anything else gets `403`.

## Envelope

```json
{ "success": true, "data": { } }
{ "success": false, "error": "One sentence.", "hint": "Next step.", "code": "machine-code" }
```

`hint` and `code` are present when known. Errors are always one line; raw git
output and stack traces are never returned.

## Targets

Every endpoint that reads a diff takes the same parameters: query string for
`GET`, JSON body for `POST`. Flags accept `1`, `true`, `yes`, `on` (or JSON booleans).

| Parameter | Meaning |
|---|---|
| none | Local changes (not yet staged, including untracked files) |
| `staged` | Index vs `HEAD` |
| `commit` | One commit (`<sha>^..<sha>`) |
| `commit` + `compare` | `commit..compare`; `commit` is the older one |
| `base` [+ `head`] [+ `direct`] | `base...head` (merge base); `head` defaults to `HEAD`; `direct` uses `base..head` |
| `project` | The whole project; no diff |
| `repo` | Repository path (`~` is expanded); defaults to the server's repository |

Exactly one of `staged`, `commit`, `base`, `project`. Conflicts and half targets
(`compare` without `commit`, `head`/`direct` without `base`) are `400`.

A target, as echoed back in responses:

```ts
type DiffTarget =
  | { kind: 'local' } | { kind: 'staged' } | { kind: 'project' }
  | { kind: 'commit'; commit: string; compare?: string }
  | { kind: 'branch'; base: string; head: string; direct: boolean };
```

## Errors

| Status | `code` | When |
|---|---|---|
| 400 | `target-conflict`, `target-incomplete` | Bad target parameters |
| 400 | `not-a-repo`, `repo-not-found` | `repo` is not a git checkout, or does not exist |
| 400 | `empty-diff` | Model endpoints and `/brief` on a target with no changes |
| 400 | `unknown-skill` | `skill` is not an id, command or label |
| 400 | `project-needs-agent` | A model endpoint got `project` while a provider is set up (use `POST /brief`) |
| 400 | `project-needs-diff` | Check, review or a check brief got `project` |
| 400 | `invalid-artifact-name` | Library name with a path separator, leading dot, or other extension |
| 403 | `repo-not-allowed`, `artifact-outside-library` | Outside the allowed roots or the library |
| 403 | none | Origin not allowed |
| 404 | `ref-not-found` | Unknown commit or branch |
| 404 | `artifact-not-found` | No such saved result |
| 409 | `confirm-required` | Branch switch without `confirm: true` |
| 409 | `preview-changed` | Branch switch whose `expect` token no longer matches the repository |
| 500 | none | Anything else (one line) |

## Endpoints that do not call a model

### `GET /status`

```ts
{
  version: string;
  repo: string;            // absolute path
  repoName: string;
  llm: { available: boolean; provider: string; model: string; providerSource: 'chosen' | 'detected' | 'default' };
  notice?: UnavailableNotice; // only when llm.available is false
  skillsBackground: 'off' | 'suggest' | 'auto';
}
```

`UnavailableNotice` is `{ title, reason?, found: [{ id, name, status, usable }], foundLine, fix, fixCommand }`.

### `GET /folders?path=`

```ts
{
  path: string | null;     // the folder listed; null lists the allowed roots
  parent: string | null;   // where "up" leads; null is the list of allowed roots
  roots: string[];         // the default repository, then DIFFSTUDY_ALLOWED_REPO_ROOTS
  folders: { name: string; path: string; repo: boolean }[];
  truncated: boolean;      // more than 500 subfolders
}
```

Feeds the Repository dialog's folder picker. Lists subfolders (hidden ones
skipped, `repo` set when the folder holds `.git`) only inside the allowed roots;
a `path` outside them answers 403 `repo-not-allowed`.

### `GET /settings`, `POST /settings { provider, model?, effort? }`

```ts
{
  provider: string;        // '' when the saved provider is unknown or removed
  providerError?: string;  // why the saved provider cannot be used; pick another and POST to replace it
  providerSource: 'chosen' | 'detected' | 'default';
  model: string;           // '' is the provider's default (a CLI's own; for an API or local server, the first model it lists)
  effort: string;          // '' is the provider's default thinking level
  editable: boolean;       // false off loopback: POST answers 403 settings-locked
  configFile: string;
  shellOverrides: string[]; // DIFFSTUDY_* settings the shell sets, which win over the file
  providers: { id: string; label: string; kind: 'cli' | 'api' | 'local'; efforts: string[] | null }[];
  warning?: string;        // POST only: saved values the shell overrides
}
```

`POST` writes `DIFFSTUDY_LLM_PROVIDER`, `DIFFSTUDY_MODEL` and `DIFFSTUDY_EFFORT`
to the config file (an empty `model` or `effort` removes the key) and applies
them to the running server. It answers 400 for an unknown provider, a model id
that could read as a flag, or a thinking level the provider does not take.

### `GET /models?provider=&refresh=`

```ts
{ models: { id: string; label?: string; default?: boolean; efforts?: string[] }[]; source: 'cli' | 'api' | 'builtin' | 'none'; error?: string }
```

Models for the settings picker. CLIs are asked (`agent models`, `codex debug
models`, `pi --list-models`, `agy models`); Claude Code gets its aliases; API and
local providers are asked for their model list (`GET /models` on the API or
local server), the first one marked default: with no model set, that is the one
DiffStudy uses. Kept five minutes; `refresh=1` asks again, and a new first
model becomes the default runs use from then on. API keys saved only in the
config file are used. Off loopback, subscription CLI providers answer 403
`settings-locked`: listing their models runs the operator's own account.

### `GET /harnesses`, `POST /harnesses/refresh`

`{ provider: string | null, harnesses: HarnessSnapshot[] }`. Coding-agent CLIs
DiffStudy can use, with version and sign-in state. No account details.

### `GET /diff?<target>&format=json|markdown`

```ts
{ target: DiffTarget; scope: string; files: ParsedDiff[]; stats: { files: number; additions: number; deletions: number }; commitSubject?: string }
```

No budget: the Web renders files lazily. `commitSubject` is set for a single
commit. `format=markdown` returns `text/markdown` instead of JSON.

### `GET /history?limit=&repo=`

`CommitInfo[]` (`{ hash, date, message, author, files }`), newest first.
`limit` defaults to 20, max 200.

### `GET /branches?repo=`

`{ currentBranch: string, branches: BranchEntry[] }`, locals then remotes.
`BranchEntry` is `{ name, ref, kind: 'local' | 'remote', current, remote, localName, needsLocalization, commit }`.

### `POST /branches/switch { branch, confirm?, expect?, autoStash?, repo? }`

Without `confirm: true`, nothing changes and the response is `409`:

```ts
{ success: false, error: message, hint, code: 'confirm-required',
  preview: { branch: string; currentBranch: string; wouldStash: boolean; changedFiles: number; willFetch: boolean;
             message: string; token: string } }
```

`token` covers the branch and its commit, the current branch, `autoStash`, and
the working tree, including staged, unstaged, and untracked file contents. Confirm with
`{ confirm: true, expect: preview.token }`. If anything changed since the
preview (a new edit, another checkout, the branch moved), nothing is switched
or stashed and the response is `409` `preview-changed` with the new `preview`;
show it and ask again.

With a matching token: `{ previousBranch, currentBranch, stashCreated, stashMessage, localizedBranch, messages }`.
Switching to a different branch stashes uncommitted work unless `autoStash: false`; remote branches are fetched first. Selecting the current branch leaves the working tree alone.

### `GET /skills`

Registry entries: `{ id, label, icon, summary, name, command, artifactKind, goal, output, cost, background, description, references }[]`,
plus `backgroundMode` next to `data`.

### `GET /skills/:skill?reference=`

One skill by id, command or label, with its instructions as `body`; or one of
its reference files as `{ skill, reference, content }`.

### `GET /skills/suggest?<target>`

```ts
{ mode; diffHash: string | null; llmAvailable: boolean;
  suggestions: Array<{ skillId; label; icon; name; kind; reason; evidence: string[]; autoRun: boolean;
                       command: string;        // diffstudy [-C repo] security-check --base main
                       briefCommand: string }> } // diffstudy [-C repo] brief security-check --base main
```

### `GET /skills/cached?<target>`

Results already generated for this exact diff in this server process:

```ts
{ diffHash: string | null;
  results: Array<{ skillId; label; icon; name; format; createdAt: string;
                   artifact?: Artifact; content?: string; html?: string }> }
```

`artifact` when the result was saved (HTML); otherwise `content` (and `html` for unsaved HTML).

### `POST /brief { skill, target…, focus?, format?, theme?, include? }`

A brief for an AI app to build the result with its own model. `skill` is an
id, command, label, or `check`. Works with `project: true` (except `check`).
`include` (check only): audits to run even without a matching signal, as an
array or comma-separated names.

```ts
{ skillId: string; title: string; text: string; command: string; outputPath?: string;
  include?: string[]; omittedFiles: OmittedFile[] }
```

`text` carries the diff under the brief budget (1,500 lines). `command` is the
CLI that prints the same brief: `diffstudy [-C repo] brief <name> [target flags] [--all | --include …] [--focus '…']`.
`outputPath` is a suggested name; the brief tells the agent to add `-2`, `-3`…
rather than overwrite an existing file. (The CLI reserves its name; the server
does not, since a Web brief may never be run.)

`OmittedFile` is `{ file, reason, lines, untracked? }`. `reason` also covers
files that were never read: `too-large` (an untracked file over 256 KB) and
`file-limit` (past the first 300 untracked files). A brief or prompt that left
files unread says its input is incomplete.

## Endpoints that call DiffStudy's model

All take the target parameters plus `refresh?: boolean` to skip the cache. Each
diff goes through the shared budget (3,000 lines) and result cache.

### Provenance

```ts
{ provider: string; model: string; durationMs?: number; cached: boolean;
  usage?: { inputTokens: number; outputTokens: number };
  text: string } // "openai/gpt-4o · 41s · 12.3k in / 3.1k out" or "openai/gpt-4o · cached"
```

### Artifact

```ts
{ name: string; path: string; url: '/artifacts/<name>'; label: string } // label: "Study guide"
```

### `POST /explain { target…, focus? }`

```ts
{ llmAvailable: true; content: string; cached: boolean; provenance;
  followUps: Array<{ id; label; icon; name; summary }> } // Study guide, Visual diagram, Quiz me
```

### `POST /run { skill, target…, focus?, format?, theme?, refresh? }`

`skill`: id, command or label. `format`: `html` | `markdown` (default from the
skill). `theme`: `light` | `dark` (diagrams).

```ts
{ llmAvailable: true; skillId; label; content: string; html?: string; artifact?: Artifact;
  cached: boolean; provenance; quiz?: true }
```

HTML pages and Markdown reports are saved to the library automatically
(sidecar metadata: `source: 'diffstudy'`, model, repo, project, scope, focus).
Quiz turns are not. A cached result returns the same artifact rather than
saving a copy.

### `POST /check { target…, include?, refresh? }`

`include`: skills to run even without a matching signal.

```ts
{ llmAvailable: true; plan: { run: string[]; skipped: Array<{ id; label; reason }> };
  verdict: string | null;  // "Needs changes — token in URL (Security check)"
  verdictLevel: 'ready' | 'small-fixes' | 'needs-changes' | 'incomplete' | null;
  incomplete: string[];    // labels of parts that failed or gave no verdict
  sections: Array<{ id; label; icon; content; cached; verdict?; error? }>; // "review" first
  artifact?: Artifact;     // the report, saved as Markdown
  provenance }
```

Every part ends with its own verdict line, and the most severe one wins. A
part that failed or gave no verdict makes the check `incomplete`: it never
says "Ready to merge" then (`needs-changes` still wins over `incomplete`).

**Each part as it finishes.** Send `Accept: application/x-ndjson` to get the
check as a stream of events, one JSON object per line
(`Content-Type: application/x-ndjson`), instead of waiting for every part:

```ts
{ event: 'start'; plan; parts: Array<{ id; label; icon }> }         // "review" first
{ event: 'section'; section: { id; label; icon; content; cached; verdict?; error? }; done: number; total: number }
{ event: 'done'; success: true; data: /* the reply above */ }      // always last
{ event: 'done'; success: false; error; hint?; code? }              // the run itself failed
```

Parts finish in any order; `done` counts them. Errors found before the check
starts (a bad target, no provider) are plain JSON with their usual status, so
check `Content-Type` before reading lines. A client that leaves stops getting
events, but the check still finishes and is saved to the Library. The Web UI
uses this to show each part, and its findings, as soon as it is ready.

### `POST /review { target… }`

Code review only. Shares its cache entry with the review inside Check.

```ts
{ llmAvailable: true; skillId: 'review'; label: 'Code review'; content; verdict: string | null; cached; provenance }
```

### `POST /summary { target… }`

```ts
{ llmAvailable: true; skillId: 'summary'; label: 'Summary'; content; cached; provenance }
```

### `POST /ask { question, target…, route?, skill?, history?, theme? }`

- `route` (default `true`): send skill-shaped questions to the skill
  (`"Is this safe?"` → Security check, `"Can we merge this?"` → Check).
- `skill`: run this skill on the question and skip routing. Continue a quiz with
  `skill: "quiz"` and `history: [{ role: 'user' | 'assistant', content }]`; the
  question is the user's next answer.

```ts
{ llmAvailable: true;
  route: { kind: 'skill' | 'check'; skillId?: string; label: string; matched: string | null } | null; // matched is null for an explicit skill
  content: string; html?: string; artifact?: Artifact; provenance; quiz?: true;
  check?: { plan; verdict; verdictLevel; incomplete; sections } }  // when route.kind is 'check'
```

A routed skill result also carries `skillId`, `label` and `cached`.

A question routed to Check streams like `POST /check` when asked to; its
`start` event also carries `route`.

## No AI provider

When no provider is set up, every model endpoint returns `200` with:

```ts
{ llmAvailable: false;
  notice: UnavailableNotice & { matched?: string; briefCommand?: string };
  route?: Route | null;   // /ask only
  matched?: string;       // "Matched Security check, not run" (routed /ask only)
  brief?: { skillId: string; title: string; text: string; command: string } }
```

| Endpoint | Brief |
|---|---|
| `/explain` | Study guide |
| `/run` | that skill |
| `/check`, `/review` | Check (and `/check` adds `plan`) |
| `/ask` | the matched skill, Check for merge questions, Study guide focused on the question otherwise |
| `/summary` | none |

The response never contains a model prompt or an unbudgeted diff, and never a
`content` field: a run that did not happen is not an answer. Target and
empty-diff errors are reported before the provider check.

## Library

### `GET /artifacts?skill=&project=&limit=`

Saved results, newest first. `skill` takes an id, command, label, or `check`;
`limit` defaults to 20, `0` means all.

```ts
Array<{ name; path; url; format: 'html' | 'markdown'; size: number; modifiedAt: string; kind; skillId?; label;
        project?; repo?; scope?; focus?; source?: 'diffstudy' | 'agent' }>
```

### `GET /artifacts/:name`

The file itself. `:name` is a file name from the list, or `latest` (the newest
file that is really in the library). List positions are not accepted on any
surface: they move as new results arrive. Names with
path separators, a leading dot, or an extension other than `.html`/`.md` are
`400`; files that resolve outside the library (symlinks) are `403`.

HTML is served with `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; …; connect-src 'none'; frame-ancestors 'self'`
(scripts run, but with an opaque origin and no network), `X-Content-Type-Options: nosniff`,
and `Cache-Control: no-store`. Markdown is `text/markdown`.

### `GET /artifacts/:name/meta`

The list entry plus `metadata` (the `<name>.json` sidecar, or `null`).

## Static files

`/` and `/guide` serve `src/web/index.html`. `/guide/*` serves `src/web/guide/`.
Any other `GET` path serves the matching file under `src/web/` when its type is
known (`.js`, `.mjs`, `.css`, `.svg`, `.json`, `.html`, images, video, `.woff2`);
everything else is a JSON `404`.
