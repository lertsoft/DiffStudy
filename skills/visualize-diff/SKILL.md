---
name: visualize-diff
description: Draw a code change, diff, commit, branch, or pull request as an interactive, labeled diagram grounded in the real files and symbols. Shows what changed, how a request or piece of data now moves through the code, and how concrete scenarios play out before and after. Produces one self-contained HTML page, or Markdown with a Mermaid diagram.
---

# Visualize Diff

Show what changed and how it plays out when the code runs. A reader should be able to point at any box and know which file and symbol it is, whether the change touched it, and what happens there in a concrete scenario.

## Ground it first

- State what is being compared and sum the change up in one sentence: the behavior before, then the behavior after.
- Read the diff, and when you have tools, the callers, tests and surrounding code. Group the changed files by responsibility (route, state, UI, storage, tests, docs). Pick the behavior change that matters most. When the change has several independent parts, diagram the main one and list the others in the change map.
- Collect the real names: files, functions, types, endpoints, events, config keys, constants and thresholds. Every label in the diagram is one of them. Invent nothing. When you infer behavior the diff does not show, mark it "inferred".

## Pick the view that fits the change

Choose one primary view, and at most one secondary view:

| The change mostly… | Draw |
| --- | --- |
| moves a request, call or event through several components | **Flow**: components as boxes in call order, edges as calls or messages labeled with what passes |
| adds or changes states, statuses, retries or a lifecycle | **State machine**: states as nodes, transitions as edges labeled `event [guard]` |
| transforms data (parsing, mapping, validation, formatting) | **Pipeline**: stages left to right, with one toy input shown changing at each stage |
| reshapes structure (new module, moved code, new dependency, API surface) | **Structure**: modules or types as boxes, dependencies as edges, before and after side by side |
| changes what a user sees | **UI mock**: a simplified before and after screen in HTML and CSS, with the changed element highlighted |

Boxes, arrows and labels are the point. Never draw a physical machine, a metaphor, or a decorative illustration.

## Show the change, not just the system

- Mark every node and edge as **added**, **changed**, **removed** or **unchanged**, with unchanged context dimmed, and include a legend. Color is never the only signal: also use a badge, a dash pattern or a label.
- Add a **Before / After** toggle that swaps the diagram between the old and the new behavior. Removed paths appear only in Before, added ones only in After. For a brand-new feature, say there is no before and show After only.
- Each node shows its real name (`symbol` in `path/to/file`). Selecting it (click, Enter or Space) opens a detail panel with what it does, what changed in it in one or two sentences, and the key diff lines as a short escaped snippet with `path:line`.

## Play out scenarios

- Write 2–4 concrete scenarios that exercise the change: the main path, an edge case, and a failure or rejected path, plus a race or retry when the change involves concurrency or state. Use toy values (a specific request, input, user action or event) and name each one plainly, such as "Expired token is refreshed once" or "Empty list returns 204".
- A scenario is 3–8 steps. Each step highlights one node or edge, shows the toy value at that point, and says what the code does there, citing `path:line`. Where a step behaves differently before and after the change, show both.
- Controls: a scenario picker, Previous and Next buttons, a step counter, and the arrow keys. The current step's node or edge is highlighted and the rest dimmed. Auto-play is optional; it stops on any input and never runs under `prefers-reduced-motion`.
- End each scenario with its outcome (response, state, output or error) and what would have happened before the change.

## Change map and honesty

- A compact **change map**: the changed files grouped by responsibility with `+/-` counts, marking which ones the diagram covers and which it does not (tests, docs, unrelated refactors). Selecting a covered file highlights its nodes.
- A short **What to watch** list of 2–4 bullets: consequences a reviewer should know, such as edge cases, compatibility, and the behavior the tests do and do not cover. Ground each one in the code.
- If files were left out of your input, say the diagram may be incomplete and name them.

## Deliver the requested format

### HTML

One self-contained page, in this order:

1. Header: a title that names the behavior (not a file), the scope, and the one-sentence before → after summary.
2. Change map.
3. The diagram with its Before / After toggle, legend and detail panel.
4. Scenario player.
5. What to watch.

Build rules:

- Inline CSS and JavaScript, inline SVG or HTML and CSS for the diagram. No external fonts, scripts, images or requests.
- Keep it light. Hand-place nodes on a simple grid (columns for call order, rows for lanes), draw edges as straight or right-angled SVG paths with arrowheads, and keep the nodes, edges and scenarios in one small JavaScript object that drives the highlighting and the detail panel. Do not write a layout engine, a 3D projection or physics. Aim for under about 400 lines of JavaScript.
- Give the diagram the full content width and put the detail panel below it. Size boxes to their longest label, keep badges and edge labels clear of box text and of other edges, and leave room above the top row for badges.
- Readable at 390 px wide: the diagram scrolls sideways or stacks.
- Accessible: every control is a button or has `tabindex="0"` and a key handler, focus is visible, and the step text is in an `aria-live` region.
- Follow the requested light or dark theme, with colors in CSS variables.
- Escape every snippet and identifier embedded in the HTML, and put snippets in `<pre><code>`.

### Markdown

Give the before → after summary, the change map as a list, the primary view as a Mermaid diagram (`flowchart` or `stateDiagram-v2`) labeled with the real file and symbol names and with added or changed parts marked, then the scenarios as numbered steps citing `path:line`, then What to watch.
