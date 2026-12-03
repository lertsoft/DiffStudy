---
version: 1
slug: "src-web-index-html"
primary_target: "src/web/index.html"
related_targets: ["src/web/app.js","src/web/styles.css"]
---

# Surface: DiffStudy Web workspace

Scope: the local Web UI served by `diffstudy web` (`src/web/index.html`, `app.js`, `styles.css`, and the Guide under `src/web/guide/`). Mode: Operate (the Guide is Read).

Audience and job: a developer reading a change they did not write by hand, next to their editor, for 10 to 60 minutes; they want to know the route through a large diff, understand it, check it, and keep the results. Constraints: REST contract `docs/specs/api.md`, names and behavior `docs/specs/surface-cohesion.md`, plain HTML/CSS/JS with no build step and no network fetches, loopback only, works with no AI provider.

## Direction contract

THESIS: A big diff is a journey. The workspace shows the route through it, where you are, and what is left, instead of the category default of a file tree, a wall of diff, and a chat box.

OWN-WORLD: 1970s transit signage program. A near-black signage band with white grotesk type; a white reading ground and a warm grey rail; two reserved route inks, cobalt for Understand and signal yellow for Check, used only for those goals and for actionable or in-progress state; station bullets (filled = read, hollow and bold = unread, ringed black = here); diff add/delete in quiet green/red tints always paired with + and − glyphs; system grotesk and system monospace; 6 px radii, hairline rules, no shadows beyond focus. Dark adaptation (follows the OS setting or an explicit choice): the same program at night, a warm charcoal ground and rail with warm rules, a visible value step down to the pure black band, and the same two route inks.

STORY: The visitor sees which change they are looking at and how far through it they are, reads station by station in the recommended order, asks Understand or Check (or reads the honest no-provider card and copies a brief for their AI app, or tries the demo), and finds every result again in the Library.

FIRST VIEWPORT: Signage band 56 px: wordmark left, target segmented control (Local · Staged · Commit · Compare · Branch · Project), repo, then AI status pill, Library with count, and ? keyboard help on the right. Sub band 44 px: scope, file count, +/−, route progress "12 of 54 read" with bar. Below, three columns: reading route rail 300 px (stations grouped Source / Tests / Docs & config / Left out, numbered, Check-finding transfer dots), the current station's diff in the center with a station header (big numbered bullet, path, +/−, Mark read), and the Study panel 380 px with Understand and Check as the two primary actions, then the no-provider card or results thread, suggestions with visible evidence, and the ask input at the bottom. The primary action is Understand.

FORM: Wayfinding, candidate 3 of 7 on the grounded list. seed:9c3550a42833284a. Raises kept from the hand: unread stations stay lit until read (Gate Board); reserved route ink never edits the code (Orienteering); saturated colour only where something can be done (Warm App); stable numbers for stations and saved results (Factory Catalog); results update rows in place (Split-flap); the whole route fits one rail at 300 files (Convention Catalog).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Unresolved

- Whether the route order should ever follow the user's own reordering (not in this build).
