---
name: DiffStudy
description: A transit-signage reading workspace for git changes; the route through a diff, where you are, and what is left.
colors:
  band: "#141414"
  ground: "#ffffff"
  rail: "#f4f3ef"
  hunk: "#f7f6f2"
  hover: "#eceae4"
  select: "#e3dfd2"
  rule: "#e2e0da"
  rule-strong: "#c4c1b8"
  ink: "#141414"
  muted: "#5d5b56"
  gutter: "#6b6862"
  left: "#c9c6bd"
  u: "#0b4fa8"
  c: "#f2b600"
  on-c: "#141414"
  band-ink: "#ffffff"
  band-muted: "#cfcdc7"
  band-rule: "#44433f"
  add-bg: "#e9f4ec"
  add-ink: "#1d6b35"
  del-bg: "#fbeceb"
  del-ink: "#9a2a22"
  note-bg: "#fff8dc"
  note-rule: "#e8d48a"
  scrim: "rgb(20 20 20 / 0.45)"
  band-dark: "#000000"
  ground-dark: "#1b1a18"
  rail-dark: "#23221f"
  hunk-dark: "#211f1c"
  hover-dark: "#2b2925"
  select-dark: "#433f37"
  rule-dark: "#3a3833"
  rule-strong-dark: "#4f4b44"
  ink-dark: "#efece6"
  muted-dark: "#aca79c"
  gutter-dark: "#9a958a"
  left-dark: "#5c5850"
  u-dark: "#5f92e8"
  band-rule-dark: "#3a3833"
  add-bg-dark: "#1e2a1f"
  add-ink-dark: "#9ed4a6"
  del-bg-dark: "#35211d"
  del-ink-dark: "#f2aaa2"
  note-bg-dark: "#2b2515"
  note-rule-dark: "#6b5a2a"
  scrim-dark: "rgb(0 0 0 / 0.6)"
typography:
  guide-title:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.015em"
  headline:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  wordmark:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "19px"
    fontWeight: 700
    letterSpacing: "-0.01em"
  title-lg:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.35
  title:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 700
    letterSpacing: "-0.005em"
  body:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
    fontFeature: "\"tnum\""
  body-prose:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 700
    lineHeight: 1.2
  ui:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
  caption:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
  group-label:
    fontFamily: "\"Helvetica Neue\", Helvetica, Arial, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 700
    letterSpacing: "0.06em"
  code:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.6
  number:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 700
    lineHeight: 1
  number-lg:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "15px"
    fontWeight: 700
    lineHeight: 1
rounded:
  none: "0px"
  bar: "3px"
  sm: "4px"
  md: "6px"
  pill: "999px"
  full: "50%"
spacing:
  hair: "4px"
  tight: "6px"
  sm: "8px"
  snug: "10px"
  md: "12px"
  cozy: "14px"
  lg: "16px"
  gutter: "20px"
  station: "28px"
components:
  signage-band:
    backgroundColor: "{colors.band}"
    textColor: "{colors.band-ink}"
    height: "56px"
    padding: "0 20px"
  sub-band:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.muted}"
    typography: "{typography.ui}"
    height: "44px"
    padding: "0 20px"
  target-tab:
    backgroundColor: "{colors.band}"
    textColor: "{colors.band-muted}"
    typography: "{typography.ui}"
    padding: "7px 12px"
  target-tab-selected:
    backgroundColor: "{colors.band-ink}"
    textColor: "{colors.band}"
    typography: "{typography.label}"
    padding: "7px 12px"
  ai-pill:
    backgroundColor: "{colors.band}"
    textColor: "{colors.band-ink}"
    rounded: "{rounded.pill}"
    padding: "5px 12px"
  library-button:
    backgroundColor: "{colors.band-ink}"
    textColor: "{colors.band}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
  demo-plate:
    backgroundColor: "{colors.c}"
    textColor: "{colors.on-c}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "5px 10px"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
    height: "34px"
  button-primary-hover:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.ground}"
  button-secondary:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
    height: "34px"
  button-secondary-hover:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink}"
  button-small:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
    height: "28px"
  button-danger:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.del-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
    height: "34px"
  button-danger-hover:
    backgroundColor: "{colors.del-bg}"
    textColor: "{colors.del-ink}"
  button-danger-solid:
    backgroundColor: "{colors.del-ink}"
    textColor: "{colors.ground}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "6px 8px"
  button-ghost-hover:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink}"
  icon-button:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    size: "32px"
  rail:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink}"
    width: "300px"
  rail-station:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.ui}"
    padding: "4px 16px 4px 12px"
    height: "30px"
  rail-station-here:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
  station-bullet:
    backgroundColor: "{colors.u}"
    rounded: "{rounded.full}"
    size: "16px"
  station-bullet-here:
    backgroundColor: "{colors.ink}"
    rounded: "{rounded.full}"
    size: "22px"
  station-bullet-left:
    backgroundColor: "{colors.left}"
    rounded: "{rounded.full}"
    size: "16px"
  transfer-dot:
    backgroundColor: "{colors.c}"
    rounded: "{rounded.full}"
    size: "10px"
  station-big-bullet:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
    typography: "{typography.number-lg}"
    rounded: "{rounded.full}"
    size: "40px"
  station-title:
    textColor: "{colors.ink}"
    typography: "{typography.headline}"
  diff-block:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
  diff-hunk-header:
    backgroundColor: "{colors.hunk}"
    textColor: "{colors.muted}"
    padding: "6px 12px"
  diff-line-add:
    backgroundColor: "{colors.add-bg}"
    textColor: "{colors.ink}"
  diff-line-del:
    backgroundColor: "{colors.del-bg}"
    textColor: "{colors.ink}"
  study-panel:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    width: "380px"
  goal-button:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "12px"
  goal-button-hover:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink}"
  goal-bullet-understand:
    backgroundColor: "{colors.u}"
    textColor: "{colors.band-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    size: "28px"
  goal-bullet-check:
    backgroundColor: "{colors.c}"
    textColor: "{colors.on-c}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    size: "28px"
  no-provider-card:
    backgroundColor: "{colors.note-bg}"
    textColor: "{colors.ink}"
    typography: "{typography.ui}"
    rounded: "{rounded.md}"
    padding: "14px"
  check-rows:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
  check-row:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    padding: "9px 12px"
  check-row-hover:
    backgroundColor: "{colors.rail}"
  verdict:
    textColor: "{colors.ink}"
    typography: "{typography.title-lg}"
  chip:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "5px 12px 5px 6px"
  chip-hover:
    backgroundColor: "{colors.rail}"
  evidence-tag:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "2px 6px"
  input-ask:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "9px 12px"
  input-field:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "7px 10px"
  error-line:
    backgroundColor: "{colors.del-bg}"
    textColor: "{colors.ink}"
    typography: "{typography.ui}"
    rounded: "{rounded.md}"
    padding: "12px 14px"
  menu:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "4px"
  dialog:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    width: "min(560px, calc(100vw - 24px))"
  library-drawer:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    width: "min(480px, 100vw)"
  library-item:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    padding: "12px 20px"
  bottom-sheet:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "min(84dvh, 760px)"
  kbd:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.caption}"
    rounded: "{rounded.sm}"
    padding: "1px 6px"
---

# Design System: DiffStudy

## Overview

**Creative North Star: "The Wayfinding Program"**

DiffStudy is drawn as a 1970s transit signage program applied to reading code. A big diff is a journey, so the workspace is a line map: a near-black signage band names where you are, a warm grey rail lists every station on the route in reading order, the center pane is the station you are standing in, and the Study panel is the information booth. Station bullets carry state the way a transit map does: a filled bullet is a station you have read, a hollow bold bullet is one you have not, and a black ringed bullet is where you are.

The program is dense and calm. It is built for a developer reading next to their editor for ten minutes to an hour, often on a large monitor, sometimes in a narrow side pane. One grotesk family at a tight range of sizes, weight doing the hierarchy, hairline rules doing the separation, and exactly two saturated route inks. Cobalt belongs to Understand and to the reading route; signal yellow belongs to Check and to attention. Everything else is ink on white and warm greys. There are no shadows, no gradients, and no decorative imagery inside the tool.

At night the same program runs on a warm charcoal ground with warm rules; the signage band steps down to pure black so it still reads as the band, signal yellow stays the same, and cobalt lifts a step so it holds contrast on charcoal.

**Key Characteristics:**
- A pure signage band (56px) over a quieter sub band (44px), then three columns: route rail, station, Study panel.
- Two reserved route inks (cobalt, signal yellow); all other color is ink, warm greys, and the quiet diff tints.
- Circles mean stations, goals, and state; 6px rectangles mean controls and containers.
- Flat: hairline rules and tonal steps, never shadows.
- Numbers are tabular everywhere; station numbers, line numbers and hashes are bold monospace.
- Light and dark are one program; dark follows the OS unless the person picks a theme.

## Colors

Ink on white with warm, slightly yellowed greys, and two signal colors that are only ever spent on the two goals and on things you can act on.

### Primary
- **Understand Cobalt** (`u`): the Understand goal bullet, the reading-route line and its station bullets, the route progress fill, the quiz-in-progress banner rule, follow-up chip bullets, and the focus ring on the target tabs. In dark mode it lifts to `u-dark` and filled cobalt bullets take dark text.

### Secondary
- **Check Signal Yellow** (`c`): the Check goal bullet, Check-finding transfer dots on the rail, Check report row dots, the Demo PR plate, warning dots in AI status, the AI pill's status value, and the tour's spotlight ring. Text on it is always `on-c` ink. It does not change between light and dark.

### Tertiary
- **Quiet Add Green** (`add-bg` tint, `add-ink` text): added diff lines and `+` counts; also the ready dot in AI status.
- **Quiet Delete Red** (`del-bg` tint, `del-ink` text): deleted diff lines and `−` counts, the error line, the danger zone, and the destructive confirm dialog's keyline.
- **Notice Cream** (`note-bg` with `note-rule`): the one no-provider card, and the brief flash when a Check row updates in place.

### Neutral
- **Signage Black** (`band`): the signage band and the Guide's head; pure black (`band-dark`) at night.
- **Band White** (`band-ink`) and **Band Grey** (`band-muted`, `band-rule`): type, unselected tabs, and hairlines on the band.
- **Reading White** (`ground`): the station pane, the Study panel, dialogs, the current station row.
- **Rail Grey** (`rail`): the route rail, hover fills on light controls, code spans, the station note.
- **Hunk Grey** (`hunk`) and **Hover Grey** (`hover`): diff hunk headers and "load more"; station row hover.
- **Ink** (`ink`) and **Muted Ink** (`muted`): primary text and borders of controls; secondary text, counts, meta.
- **Gutter Grey** (`gutter`): diff line numbers.
- **Hairline** (`rule`) and **Firm Hairline** (`rule-strong`): every divider; input and kbd borders, scrollbars.
- **Left-out Grey** (`left`): bullets and dotted route line for stations left out of the route.
- **Selection Grey** (`select`): text selection.
- **Scrim** (`scrim`): dialog backdrop and the tour spotlight.

### Named Rules
**The Two Route Inks Rule.** Cobalt means Understand and the reading route; signal yellow means Check and attention. No third saturated hue appears in the chrome, and neither ink is used as decoration on a surface that offers no action or state.

**The Ink Keyline Rule.** Signal yellow never sits bare on a light ground: it carries ink text (the Check bullet, the Demo plate) or a 2px ink keyline (transfer dots, Check row dots, warning dots).

**The Route Never Edits the Code Rule.** Route inks stay out of diff content. Changed lines use only the add and delete tints, always paired with a `+` or `−` glyph, and deleted code is also struck through, so color is never the only signal.

**The Night Program Rule.** Dark mode is the same program at night: warm charcoal ground and rail with warm rules, the band one visible step darker at pure black, yellow unchanged, cobalt lifted. Dark tokens are a full parallel set, applied by an explicit theme choice or by the OS setting.

## Typography

**Display Font:** Helvetica Neue (with Helvetica, Arial, system-ui)
**Body Font:** Helvetica Neue (with Helvetica, Arial, system-ui)
**Label/Mono Font:** ui-monospace (with SFMono-Regular, Menlo, Consolas)

**Character:** The signage grotesk of the transit programs, used plainly: bold for names and actions, regular for reading, medium for quiet emphasis. The system monospace carries code, line numbers, station numbers and hashes. No web fonts are loaded; the tool makes no network fetches.

### Hierarchy
- **Guide title** (700, 24px, 1.2, −0.015em): the topic title in the Guide's Read mode. The largest type in the product.
- **Headline** (700, 22px, 1.2, −0.01em): the current station's path in the station header, and empty-state headings. The directory part drops to 500 weight in muted ink. 17px on phones.
- **Wordmark** (700, 19px, −0.01em): "DiffStudy" in the band.
- **Title large** (700, 16px, 1.35): dialog titles, goal button labels, and the Check verdict line.
- **Title** (700, 15px): panel and popover headings (Reading route, Study, picker), and the scope name in the sub band.
- **Body** (400, 14px, 1.45, tabular numbers): the base for the whole app.
- **Body prose** (400, 14px, 1.55): rendered Markdown results; the Guide uses 15px at the same leading for its summary. Prose caps at 62–74ch.
- **Label** (700, 13px, 1.2): every button, Check row label, chip, field label.
- **UI** (400, 13px): sub band, menus, station rows, notes, Study notices.
- **Caption** (400, 12px): meta lines, legend, counts, kbd, hints.
- **Group label** (700, 12px, 0.06em, uppercase): the heading of a list group only, such as the rail's Source / Tests / Docs & config / Left out and the Suggestions list.
- **Code** (mono 400, 13px, 1.6): diff lines; 12px on phones. Inline code in prose is 12.5px.
- **Number** (mono 700, 12px, 1): station numbers, SHAs, saved-result numbers. **Number large** (mono 700, 15px) sits in the station header's big bullet.

### Named Rules
**The One Grotesk Rule.** One sans family; hierarchy comes from weight (400, 500, 700) and a 12–24px range. Nothing in the tool is set larger than 24px.

**The Tabular Numbers Rule.** All numbers are tabular so counts and progress don't jitter; numbers that name something (station, commit, saved result) are bold monospace.

**The Group Label Rule.** Uppercase tracked type heads a list of items and nothing else. It is never stacked above another heading.

## Layout

The app is a fixed-viewport grid: 56px signage band, 44px sub band, then a full-height main area (`100dvh`). On wide screens the main area has three columns: the route rail at 300px, the station pane flexible, and the Study panel at 380px. Each column scrolls on its own with contained overscroll. The station pane's content sits 28px from the rail and caps at 1180px; its header is sticky and gains a hairline only once the pane scrolls. Explanatory text inside a station is indented 54px to align with the path after the big bullet.

The rail is built to hold the whole route at 300 files: 30px station rows in a four-column grid (number, bullet, name, +/−), with long paths truncated from the left so the file name stays visible, and off-screen groups skipped by `content-visibility`.

Spacing moves in small even steps: 4, 6, 8, 10, 12, 14, 16, 20 and 28px. Panels pad 20px at the outer edge and 16px on the inner edge; rows pad 8–12px; controls sit 8px apart; band items sit 16px apart (10px on phones).

Responsive behavior, from the build:
- **Up to 1279px:** target tabs tighten, the "Repo" label hides, the progress bar shortens to 140px.
- **Up to 1179px:** the rail narrows to 280px, the target tabs become a select, and the Study panel becomes a bottom sheet that peeks 132px (the two goals) and opens to `min(84dvh, 760px)`.
- **Up to 900px:** repo, AI status, Library and help fold into one band menu; the Demo plate hides.
- **Up to 760px:** the band and sub band pad 12px, the rail becomes a 60px horizontal station scrubber with snap points (numbers only), the station header and diff gutters shrink, and dialogs and the viewer go full screen.

### Named Rules
**The Whole Route Rule.** The route always fits in one rail: one row per station, no nested trees, no pagination. On phones it becomes a horizontal line of the same bullets, not a different control.

## Elevation & Depth

The system is flat. Depth comes from tonal steps (band, ground, rail, hunk, hover) and 1px hairlines, never from shadows. Overlays (menus, picker, dialogs, the drawer, the bottom sheet) are separated by a 1px ink keyline and, for modal dialogs, a scrim. The only `box-shadow` in the product is the tour's spotlight: a zero-blur spread that dims everything outside the ringed element.

### Shadow Vocabulary
- **Tour spotlight** (`box-shadow: 0 0 0 100vmax var(--ds-scrim)`): around the tour ring only, paired with a 3px signal-yellow border.

### Named Rules
**The Hairline Not Shadow Rule.** Surfaces separate with a 1px rule or an ink keyline. Focus is a 2px ink outline offset 2px (band white on the band, cobalt inside the target tabs); it is the only lift anything gets.

## Shapes

Two forms carry all the meaning. Circles are stations, goals and state: station bullets (16px, 22px when here), the 40px station header bullet, 28px goal bullets, transfer dots, Check row dots, AI status dots. Rectangles with gently rounded corners (6px) are everything you operate or read inside: buttons, tabs, inputs, cards, the diff block, dialogs. Smaller inner pieces (kbd, inline code, menu items, evidence tags) round at 4px; progress bars and skeleton lines at 3px. Pills (999px) are reserved for the AI status pill and the follow-up chips. The Library drawer is square, docked flush to the right edge with a single ink keyline.

The route line itself is a 4px bar through the bullets; for left-out stations it becomes a 4px dotted line in left-out grey. Borders are 1px throughout; the goal buttons are the one 2px-bordered control, and the current-station bullet carries a 3px ink ring.

### Named Rules
**The Bullet Grammar Rule.** Filled means read, hollow and bold means unread, black and ringed means here, grey means left out. A circle never decorates; if it is round, it is a station, a goal, or a state.

## Components

### Signage band
Pure signage, white on black. Wordmark (a cobalt and a yellow disc, then "DiffStudy" at 19px bold) on the left, then the target control and the repo; on the right the AI status pill, the Library button (the band's one white plate, with its result count), and the `?` key. Band controls use band-rule hairlines and an 8% white hover wash; focus outlines turn band white.

### Target control
A segmented control on the band: Local · Staged · Commit · Compare · Branch · Project in one hairline-bordered 6px frame with hairline dividers. Unselected segments are band grey, 13px regular; the selected segment is a white plate with black bold type. Below 1180px it becomes a native select with a chevron, same band styling.

### Buttons
- **Shape:** gently rounded (6px), 34px tall, 13px bold, 8px × 12px padding, 6px gap for an icon.
- **Primary:** ink plate with white type; hover fades to muted ink. Used for Ask, Open, Next.
- **Secondary:** white with a 1px ink border; hover fills rail grey.
- **Small:** the secondary at 28px tall, 12px type.
- **Danger:** white with delete-red border and type; hover fills the delete tint; the solid variant is a delete-red plate.
- **Ghost / Icon:** no border until hover, then rail fill and a hairline; icon buttons are 32px squares.
- **Link:** bold underlined text, 1px underline offset 0.2em.
- **Disabled:** 55% opacity, not-allowed cursor. Transitions are color only, 160ms.

### Route rail
Warm grey column headed "Reading route" with a count, then numbered stations grouped Source / Tests / Docs & config / Left out under group labels. A 4px cobalt line runs through the bullets, starting and ending at the first and last bullet of each group. Unread stations are bold with hollow bullets (white fill, 4px cobalt ring); read stations are filled cobalt; the current station sits on a white row with a 22px black bullet in a white gap and a 3px ink ring. Left-out stations go grey with a dotted line. A yellow transfer dot with an ink keyline after the file name marks a Check finding. A legend at the foot explains every mark.

### Station header
Sticky at the top of the station pane: a 40px black bullet with the station number in bold mono, the path as the headline (directory muted, file name bold), the +/− counts, and a Mark read button that shows its `Space` key on fine pointers. A muted "why this station" line and an optional rail-grey note sit underneath, indented to the path. Changing station plays a 220ms arrive (fade from 40%, rise 4px).

### Diff
A unified diff in one hairline-bordered 6px block, 13px/1.6 mono. Hunk headers sit on hunk grey between hairlines. Each line is a grid of old and new line numbers (48px each, gutter grey, right-aligned, unselectable), a 20px sign column, and the code. Added lines take the add tint with a bold green `+`; deleted lines take the delete tint with a bold red `−` and a faint strikethrough. A targeted line gets a 2px ink inset outline. A "load more" foot sits on hunk grey.

### Study panel and goals
The right column (380px), headed "Study" with a More menu. Two goal buttons side by side, each a white card with a 2px ink border: a 28px bullet ("U" on cobalt, "C" on yellow with ink type), the goal name at 16px bold, and a muted one-line description. Hover fills rail grey, press drops 1px, and a running goal swaps its letter for a spinner inside the bullet. Results scroll below; the ask field (white, firm hairline, 6px) and a primary Ask button sit pinned at the bottom.

### No-provider card
The one honest card shown when no AI provider is set up: notice cream with a darker cream hairline, a 14px bold heading, plain lines in ink, a muted "found" line, actions as buttons, and a foot row (cream hairline above) holding the CLI command in mono with a copy action.

### Check report
The verdict comes first at 16px bold (muted and 14px regular while pending). Below it, a hairline-bordered 6px list of rows, each a 20px dot, a bold 13px label, and a muted state on the right. Dots are signal yellow with an ink keyline when a section has findings, hollow firm-hairline while pending, and delete red on error. Rows expand in place to their body; when a running Check updates a row, the row flashes notice cream for 220ms instead of the list re-rendering.

### Chips and evidence
Follow-up chips are white pills with an ink border, bold 13px, and a small hollow cobalt bullet at the left. Evidence tags under suggestions are 4px rail-grey tags in 12px mono with a hairline; clickable ones take an ink border on hover.

### Inputs / Fields
- **Style:** white, 1px firm hairline, 6px corners, 7px × 10px padding (9px × 12px for the ask field), muted placeholder at full opacity.
- **Focus:** the 2px ink outline (offset 0 on the ask field).
- **Choices:** radio and checkbox controls use `accent-color` ink; mode choices are hairline-bordered 6px rows that take an ink border when checked.
- **Error / Disabled:** errors are a delete-tint line with a delete-red border and icon; disabled follows the button rule.

### Menus, dialogs and drawer
Menus and the picker are popovers: white, 1px ink keyline, 6px corners, 4px inner padding, 4px-rounded rows that fill rail grey on hover or focus. Dialogs are 560px wide with a 1px ink keyline over the scrim; the head row has the 16px title and a close icon above a hairline; body text caps at 65ch. The destructive confirm dialog swaps its keyline to delete red. The Library is a 480px drawer docked right, full height, square, sliding in 24px over 220ms; its items are full-width rows with a 64px number column, a bold title, a muted sub line and a date. The artifact viewer is a near-full-screen dialog (up to 1240px) with HTML results in a sandboxed white frame.

### Bottom sheet
Below 1180px the Study panel docks to the bottom with a 1px ink top keyline and 6px top corners, peeking 132px so both goals stay visible (laid out as compact rows). It opens to `min(84dvh, 760px)` (88dvh on phones) with a 220ms slide; an "Ask and results" toggle opens it.

### Keys
Keyboard keys are drawn as `kbd`: white, firm hairline with a 2px bottom edge, 4px corners, 12px type, at least 22px wide. The help dialog lists them as a two-column table of hairline rows, followed by the theme choice (Match system, Light, Dark).

## Do's and Don'ts

### Do:
- **Do** spend cobalt only on Understand, the reading route and its progress, and signal yellow only on Check, Check findings and attention states.
- **Do** give signal yellow ink type or a 2px ink keyline every time it appears on a light ground.
- **Do** pair every add or delete tint with a `+` or `−` glyph, and strike through deleted code.
- **Do** separate surfaces with 1px hairlines and tonal steps; use a 1px ink keyline for overlays.
- **Do** use circles only for stations, goals and state, and 6px rectangles for controls and containers.
- **Do** set every number tabular, and set station numbers, SHAs and saved-result numbers in bold monospace.
- **Do** keep type in the 12–24px range and let weight carry hierarchy.
- **Do** read every color from the `--ds-*` tokens so the night program follows automatically.
- **Do** keep motion to color transitions (160ms) and short arrivals (220ms) on the `cubic-bezier(0.16, 1, 0.3, 1)` curve, and collapse it under reduced motion.

### Don't:
- **Don't** introduce a third saturated hue into the interface chrome.
- **Don't** put route inks on diff content or use them as decoration on surfaces with no action or state.
- **Don't** use drop shadows or gradients; the tour spotlight's spread is the only box-shadow.
- **Don't** set anything larger than 24px or load a web font.
- **Don't** use uppercase tracked labels except as the heading of a list group.
- **Don't** use emoji or text glyphs as icons; icons are inline SVG. The `+`, `−` and `?` key characters are type, not icons.
- **Don't** hard-code light-mode hex values in components; the band's white-on-black is the one surface that stays the same in both themes.
