# Product

<!-- impeccable:product-schema 1 -->

Facts marked _(inferred)_ come from the repository and the December 2026 UX
audit rather than a product interview; confirm or correct them.

## Platform

web

## Users

Developers who need to understand code they did not write, or did not write
by hand: reviewing a teammate's pull request, catching up on a branch after
time away, reading changes an AI coding agent made before committing them, or
learning an unfamiliar project among the many repositories they have cloned.
They work at a desk with a terminal, an editor, and usually an AI coding agent
(Claude Code, Codex, Cursor, Antigravity, Pi, Gemini CLI) open at the same
time. _(inferred)_

## Product Purpose

DiffStudy turns a git diff, or a whole project, into understanding: plain
explanations, guided study guides, visual diagrams, quizzes that run until the
reader has mastered the change, and a pre-merge check (code review plus the
security and state audits the diff calls for) that ends with a verdict.
Success is a developer who can explain the change in their own words and
merge, or push back, with confidence. _(inferred)_

## Positioning

DiffStudy is a learning tool for code changes, not only a reviewer. It runs
on any local diff with the AI the developer already pays for (coding-agent
subscriptions or API keys), and it works from inside their AI app: the app's
own model builds the explainer from DiffStudy's skills and briefs, and every
result lands in one library shared by the CLI, terminal UI, Web UI, and MCP.
_(inferred from README and harness design)_

## Operating Context

- Four surfaces over one engine: the CLI and terminal dashboard, the local Web
  UI (`diffstudy web`, loopback only), the MCP server, and an Agent Skill
  installed into coding agents. See `docs/specs/surface-cohesion.md`.
- Two builds ship the same four surfaces: the TypeScript build (Bun) and the
  Go port in `go-source/`. The Go build serves a synced copy of the Web UI,
  skills and MCP catalog, and drift tests keep the copies identical
  (`go-source/README.md`).
- The Web UI is a companion opened next to the editor on `localhost`, often on
  a large monitor, sometimes in a narrow side pane. _(inferred)_
- Developers jump between many local repositories; DiffStudy is pointed at one
  with `--repo` instead of `cd`.
- First run very often has no AI provider configured; the product must stay
  useful and honest in that state (demo, briefs for the user's AI app).

## Capabilities and Constraints

- Targets: local changes (including untracked files), staged changes, one
  commit, two commits, a branch against a base, or the whole project.
- Skills (user-facing names): Study guide, Visual diagram, Quiz me, Security
  check, State & workflow check. Goals: Understand and Check. Vocabulary is
  fixed by `docs/specs/surface-cohesion.md`.
- Diffs can be large (50+ files, 10,000+ lines); everything that shows or
  sends a diff uses the shared budget.
- Saved results (HTML study guides and diagrams, Markdown reports) live in
  the library at `~/.diffstudy/artifacts` with metadata.
- Servers bind loopback and reject foreign origins; HTML results render in a
  sandbox without same-origin access.
- The Web UI is plain HTML, CSS and JavaScript served by the API server, with
  no build step; the REST contract is `docs/specs/api.md`.
- Subscription providers may never be exposed beyond the user's machine.

## Brand Commitments

- Name: DiffStudy.
- Voice: plain, direct, specific; no hype words, no marketing tone inside the
  tool. _(inferred from the audit's copy findings)_
- Honesty rule: a run that did not happen is never presented as an answer, and
  DiffStudy never spends tokens without the user asking.

## Evidence on Hand

- Demo fixture: `src/web/guide/demo-fixture.json` (synthetic sample PR).
- Sample outputs: `src/web/guide/samples/study-guide-sample.html`,
  `src/web/guide/samples/anatomy-sample.html`.
- Recorded demos: `src/web/guide/demos/*.webm`, re-recorded with
  `npm run demos:record` against a throwaway repository and home folder (the
  terminal clip shows captured CLI output); illustrations:
  `src/web/guide/visuals/*.svg`; `DiffStudy_Demo.gif`.
- No user counts, testimonials, or benchmarks exist; do not invent them.

## Product Principles

1. Understanding over output: every surface helps the reader build a mental
   model, not just receive text.
2. One engine, four doors: the same names, targets, and results everywhere;
   only rendering and interaction differ.
3. Never pretend: unavailable, skipped, cached, and left-out are always said
   plainly.
4. The user's model, the user's choice: DiffStudy's own model runs only when
   asked; the user's AI app can always do the work from a brief.
5. Local and private by default.

## Accessibility & Inclusion

Keyboard-first on every surface; the Web UI targets WCAG 2.2 AA, including
contrast for diff colors, reduced motion, and screen-reader-correct state.
_(inferred)_
