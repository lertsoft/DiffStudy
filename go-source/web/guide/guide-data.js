/**
 * DiffStudy In-App Guide & Demos — Structured Documentation Data
 * Shared by both TypeScript (src/web) and Go (go-source/web) web UIs.
 */
window.DIFFSTUDY_GUIDE_DATA = {
  sections: [
    {
      id: 'overview',
      icon: '🚀',
      title: 'Quick Start & Overview',
      badge: 'Start Here',
      summary: 'DiffStudy turns git diffs into interactive explanations, isometric diagrams, Socratic quizzes, and evidence-backed security & state audits — in your browser, terminal, or AI coding app.',
      keywords: ['start', 'overview', 'architecture', 'demo', 'tour', 'what is diffstudy', 'quick start'],
      visual: {
        src: '/guide/visuals/01-architecture-isometric.svg',
        alt: 'DiffStudy architecture from git sources through local signal scanning and routing to outputs',
        caption: 'DiffStudy runs locally: git diffs feed a zero-LLM signal scanner and natural-language router, then reach Web UI, TUI/CLI, and MCP.',
      },
      tryActions: [
        { label: '▶ Launch Interactive Demo Diff (0 tokens)', action: 'demo-diff', primary: true },
        { label: '🧭 Start 4-Step UI Tour', action: 'start-tour' },
      ],
      highlights: [
        { title: 'Zero-setup Demo Mode', body: 'Explore a realistic multi-file diff with pre-baked explanations, tabbed audits, interactive HTML study guides, and isometric diagrams — no API key needed.' },
        { title: 'Ask in your own words', body: 'No commands to memorize. Ask "is this safe?", "can this race?", "walk me through it", "draw how this works", or "quiz me" and DiffStudy picks the right skill.' },
        { title: 'Works without an API key', body: 'Use existing CLI subscriptions (Claude Code, Codex, Cursor, Antigravity, Pi), local models (Ollama, LM Studio), API keys, or copy ready-made skill prompts.' },
        { title: 'Multi-repo ready', body: 'Target any clone via `diffstudy --repo /path`, `$DIFFSTUDY_REPO`, `?repo=/abs/path` on REST calls, or a `repo` argument on any MCP tool.' },
      ],
      commands: [
        { label: 'Launch Web UI', code: 'diffstudy web' },
        { label: 'Launch Terminal Dashboard', code: 'diffstudy' },
        { label: 'Configure LLM Provider', code: 'diffstudy config' },
        { label: 'Target another repo', code: 'diffstudy --repo ~/code/my-app web' },
      ],
    },
    {
      id: 'browse-compare',
      icon: '🔀',
      title: 'Diff Browsing & Commit Compare',
      badge: 'Core Workflow',
      summary: 'Inspect unstaged local edits, staged changes, commit history, and two-commit comparisons in one keyboard-first 3-pane workspace.',
      keywords: ['local', 'staged', 'history', 'commit', 'compare', 'shortcuts', 'keyboard', 'navigation', 'export'],
      visual: {
        src: '/guide/visuals/02-workspace-anatomy.svg',
        alt: 'Annotated 3-pane DiffStudy Web UI workspace anatomy',
        caption: 'Left: views & commit compare · Center: syntax-highlighted diff, hunk Ask & smart hints · Right: natural-language chat.',
      },
      demoVideo: {
        src: '/guide/demos/demo-browse-compare.webm',
        title: 'Demo: Switching views, comparing two commits with +, and browsing branches',
      },
      tryActions: [
        { label: '▶ Load Sample Diff in Workspace', action: 'demo-diff', primary: true },
      ],
      highlights: [
        { title: 'Four sidebar views', body: 'Switch seamlessly between Local Changes, Staged, History, and Branches with clicks or `a` / `d` (`←` / `→`).' },
        { title: 'Two-commit compare (+)', body: 'In History, click `+` beside any two commits to diff `sha1..sha2` and analyze the combined changes in chat.' },
        { title: 'One-click Markdown export', body: 'Click **Export** (or run `/export` / `diffstudy export --format json|markdown`) to save a clean diff bundle.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Sidebar tabs · `+` compare buttons · `w/s` & `a/d` keys' },
        { surface: 'Chat Slash', how: '`/local`, `/staged`, `/history`, `/branches`, `/export`' },
        { surface: 'CLI', how: '`diffstudy local [--staged]` · `diffstudy commit <sha> --compare <sha2>`' },
        { surface: 'MCP Tool', how: '`get_local_diff`, `get_commit_diff`, `get_commit_history`' },
      ],
      commands: [
        { label: 'Compare two commits in CLI', code: 'diffstudy commit abc1234 --compare def5678' },
        { label: 'Export staged diff as Markdown', code: 'diffstudy export --staged --format markdown' },
      ],
    },
    {
      id: 'branches',
      icon: '🌿',
      title: 'Branch Comparison & Switching',
      badge: 'Git Tools',
      summary: 'Compare local or remote branches using PR-style merge-base (`...`) or direct tip (`..`) diffs, and switch branches safely with automatic stashing.',
      keywords: ['branch', 'branches', 'triple dot', 'double dot', 'merge-base', 'switch', 'stash', 'remote', 'origin'],
      visual: {
        src: '/guide/visuals/03-branch-compare-modes.svg',
        alt: 'Commit graph comparing base...target merge-base mode vs base..target direct tip diff',
        caption: 'Use `merge-base...target` to review a feature branch like a Pull Request, or `base..target` to compare exact branch tips.',
      },
      highlights: [
        { title: 'merge-base...target (default)', body: 'Shows only the commits introduced on your target branch since it diverged from base — matching GitHub/GitLab PR diffs.' },
        { title: 'base..target', body: 'Compares the exact tip snapshot of base against the exact tip snapshot of target.' },
        { title: 'Remote branch auto-localization', body: 'Selecting a remote branch like `origin/feature` automatically fetches and creates a local tracking branch before diffing or switching.' },
        { title: 'Safe Switch with Auto-Stash', body: 'Switching branches in the Web UI automatically stashes uncommitted work so edits are never lost.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Sidebar **Branches** tab → select Base/Target → **Compare Branches** or **Switch**' },
        { surface: 'CLI', how: '`diffstudy branch main feature/auth` · `diffstudy check -b main...feature/auth`' },
        { surface: 'REST API', how: '`GET /diff/branch?base=main&target=feature&mode=triple` · `POST /branch/switch`' },
        { surface: 'MCP Tool', how: '`get_branch_diff`' },
      ],
      commands: [
        { label: 'Review PR branch diff', code: 'diffstudy branch main feature/new-auth' },
        { label: 'Pre-merge check on a PR range', code: 'diffstudy check --branch main...feature/new-auth' },
      ],
    },
    {
      id: 'ask-routing',
      icon: '💬',
      title: 'Click-to-Ask & Natural Routing',
      badge: 'AI Chat',
      summary: 'Ask targeted questions on any hunk or ask broad questions in plain English — DiffStudy automatically routes matching questions to the right specialized skill.',
      keywords: ['ask', 'chat', 'hunk', 'routing', 'natural language', 'slash', 'explain', 'understand', 'summary'],
      visual: {
        src: '/guide/visuals/04-skill-routing-flow.svg',
        alt: 'Diagram of natural-language phrases routing automatically to DiffStudy skills and local signal detection',
        caption: 'Questions route automatically based on intent; every answer tells you which skill ran and offers one-click "Go deeper" follow-ups.',
      },
      demoVideo: {
        src: '/guide/demos/demo-ask-and-routing.webm',
        title: 'Demo: Hovering a hunk to Ask and automatic routing from "is this safe?" to Security Check',
      },
      tryActions: [
        { label: '💡 Try "Understand" in Demo Mode', action: 'demo-explain', primary: true },
        { label: '🛡️ Ask "Is this safe?" in Demo Mode', action: 'demo-security' },
      ],
      highlights: [
        { title: 'Click-to-Ask on any hunk', body: 'Hover any `@@ ... @@` hunk header and click **💬 Ask** to pre-fill chat with that exact file & hunk context.' },
        { title: 'Two goals instead of button clutter', body: '**💡 Understand** explains the change and surfaces **Go deeper** chips (Study guide, Visual diagram, Quiz me). **✅ Check** runs review + needed audits.' },
        { title: 'Prompt-only fallback (no key)', body: 'When no LLM is configured, DiffStudy formats the complete skill prompt with a one-click **Copy Full Prompt** button for any AI tool.' },
      ],
      triggers: [
        { surface: 'Plain English', how: '"is this safe?", "can this race?", "walk me through it", "draw how this works", "quiz me"' },
        { surface: 'Web UI', how: 'Hover hunk → **💬 Ask** · Press `/` to focus chat · Quick Action buttons' },
        { surface: 'Slash Commands', how: '`/explain`, `/check`, `/review`, `/summarize`, `/study`, `/anatomy`, `/tutor`, `/security-audit` (`/security`), `/audit-state-machines` (`/state-audit`), `/guide`' },
        { surface: 'REST / MCP', how: '`POST /ask` (pass `route: false` to disable routing) · MCP `ask_about_diff`' },
      ],
    },
    {
      id: 'signals-cache',
      icon: '⚡',
      title: 'Smart Diff Signals & Caching',
      badge: 'Background UX',
      summary: 'Whenever you open a diff, DiffStudy scans changed lines locally (0 LLM tokens) to surface relevant audit suggestions and caches skill outputs per diff hash.',
      keywords: ['signals', 'hints', 'background', 'auto', 'suggest', 'cache', 'diffstudy_skills_background'],
      highlights: [
        { title: 'Local security & state detectors', body: 'Detects auth/secrets/shell/SQL/CORS/path changes (`🛡️ Security check`) and status/phase/retry/mutex workflows (`🔄 State & workflow check`) with exact `path:line` evidence.' },
        { title: 'Large diff detection', body: 'Diffs touching 6+ files or 300+ lines automatically suggest a guided `📖 Study guide` walkthrough.' },
        { title: 'Three background modes', body: 'Set `DIFFSTUDY_SKILLS_BACKGROUND` to `suggest` (default: hints only), `auto` (quietly pre-runs cheap audits on diffs ≤ 400 lines), or `off`.' },
        { title: 'Instant per-diff cache', body: 'Completed study guides, diagrams, and reports are cached by diff hash and reappear as green `✓ ready` chips.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Hint strip directly above Quick Actions (`?` = suggested, `✓ ready` = cached)' },
        { surface: 'CLI', how: '`diffstudy suggest [--staged|--commit|--branch]`' },
        { surface: 'REST / MCP', how: '`POST /skills/suggest` · MCP `suggest_skills`' },
      ],
      commands: [
        { label: 'Inspect diff signals without LLM tokens', code: 'diffstudy suggest' },
        { label: 'Enable quiet background audits (≤ 400 lines)', code: 'export DIFFSTUDY_SKILLS_BACKGROUND=auto' },
      ],
    },
    {
      id: 'premerge-check',
      icon: '✅',
      title: 'Pre-merge Check & Audits',
      badge: 'Quality Gate',
      summary: 'Run a parallel code review plus whichever security and state-machine audits your diff actually calls for — delivered in one tabbed, downloadable Markdown report.',
      keywords: ['check', 'pre-merge', 'review', 'security', 'security-audit', 'state machine', 'audit-state-machines', 'race', 'tla', 'bfs'],
      visual: {
        src: '/guide/visuals/05-premerge-check.svg',
        alt: 'Pre-merge check parallel execution fan-out into code review, security audit, and state audit tabs',
        caption: 'One command fans out Code Review + triggered Security & State Audits in parallel, then merges them into tabs.',
      },
      demoVideo: {
        src: '/guide/demos/demo-premerge-check.webm',
        title: 'Demo: Triggering Pre-merge Check, inspecting tabbed findings, and starting Socratic Tutor',
      },
      tryActions: [
        { label: '✅ Run Pre-merge Check in Demo Mode', action: 'demo-check', primary: true },
        { label: '🔄 Try State & Workflow Audit', action: 'demo-state' },
      ],
      highlights: [
        { title: 'Security Audit (`security-audit`)', body: 'Defensive, read-only review mapping trust boundaries, source-confirmed findings with `path:line` evidence, smallest effective fixes, and regression tests.' },
        { title: 'State & Workflow Audit (`audit-state-machines`)', body: 'Maps explicit & implicit state machines, checks `State × Event` gaps and races, and pairs with bundled TLA+ / Python BFS model checking (`verify_state_model.py`).' },
        { title: 'Force all audits anytime', body: 'Pass `--all` on CLI (`diffstudy check --all --save`) or `include: ["security-audit", "audit-state-machines"]` on `POST /check`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Click **✅ Check** or type `/check` in chat → download `.md` report' },
        { surface: 'CLI', how: '`diffstudy check [--all] [--save]` · `diffstudy security-audit` · `diffstudy audit-state-machines`' },
        { surface: 'REST / MCP', how: '`POST /check` · MCP `check_diff`, `security_audit_diff`, `audit_state_machines_diff`' },
      ],
      commands: [
        { label: 'Run pre-merge check & save report', code: 'diffstudy check --save' },
        { label: 'Standalone defensive security audit', code: 'diffstudy security-audit --staged --save' },
        { label: 'Audit state machines on a branch PR', code: 'diffstudy audit-state-machines -b main...feature --save' },
      ],
    },
    {
      id: 'study-visuals',
      icon: '📖',
      title: 'Study Guide & Visual Diagram',
      badge: 'Interactive HTML',
      summary: 'Generate rich self-contained HTML artifacts that open right inside DiffStudy’s preview modal: guided walkthroughs with interactive quizzes (`explain-diff`) and isometric machine figures (`anatomy`).',
      keywords: ['study', 'explain-diff', 'anatomy', 'visual', 'isometric', 'svg', 'diagram', 'artifact', 'html', 'quiz', 'modal'],
      demoVideo: {
        src: '/guide/demos/demo-skills-artifacts.webm',
        title: 'Demo: Opening interactive Study Guide and Isometric Visual Diagram inside the Artifact Modal',
      },
      tryActions: [
        { label: '📖 Open Live Sample Study Guide', action: 'demo-study', primary: true },
        { label: '⚙️ Open Live Sample Isometric Diagram', action: 'demo-anatomy' },
      ],
      highlights: [
        { title: 'Study Guide (`explain-diff`)', body: 'Four-part single-page HTML guide: skippable Background primer, Intuition before/after example, Code Walkthrough, and an interactive 5-question quiz with per-option feedback.' },
        { title: 'Visual Diagram (`anatomy`)', body: 'Explains a mechanism as a detailed isometric physical instrument (rails, pins, dial gauges, live readouts) in light or dark theme — interactive in your browser.' },
        { title: 'Sandboxed Artifact Modal & Library', body: 'Preview inline, pop out in a new tab, download `.html`, or browse all saved outputs anytime via `diffstudy artifacts --open latest`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Click **💡 Understand** → click **📖 Study guide** or **⚙️ Visual diagram** chip, or type `/study` / `/anatomy`' },
        { surface: 'Plain English', how: '"walk me through this" → Study guide · "draw how this works" → Visual diagram' },
        { surface: 'CLI', how: '`diffstudy study --open` · `diffstudy anatomy --theme dark --open` · `diffstudy artifacts --open latest`' },
        { surface: 'MCP Tool', how: '`explain_diff` (`skill: "explain-diff"`) · `anatomy_diff`' },
      ],
      commands: [
        { label: 'Build & open interactive study guide', code: 'diffstudy study --open' },
        { label: 'Build & open isometric SVG machine', code: 'diffstudy anatomy --theme dark --open' },
        { label: 'Re-open your latest saved artifact', code: 'diffstudy artifacts --open latest' },
      ],
    },
    {
      id: 'socratic-tutor',
      icon: '🎓',
      title: 'Socratic Tutor',
      badge: 'Active Mastery',
      summary: 'Instead of lecturing, the Socratic Tutor diagnoses what you already know, tracks a 0–5 ASCII skill map across subskills, and drills you one question at a time until mastery.',
      keywords: ['tutor', 'socratic', 'quiz', 'mastery', 'skill map', 'diagnostic', 'learn', 'practice'],
      tryActions: [
        { label: '🎓 Try 3-Turn Socratic Tutor Demo', action: 'demo-tutor', primary: true },
      ],
      highlights: [
        { title: 'One question at a time', body: 'Predict behavior, spot subtle flaws, and reason about edge cases before seeing the answer.' },
        { title: 'Live 0–5 Skill Map', body: 'Visual progress bars update per subskill (`[████████░░] 4/5`) as you answer; type `"show progress"`, `"harder"`, `"easier"`, or `"just tell me"` anytime.' },
        { title: 'Sticky Tutor Banner', body: 'While a quiz is active in Web UI or TUI, replies route straight into the tutor loop until you click **End** or type `/tutor-end`.' },
      ],
      triggers: [
        { surface: 'Web UI / Chat', how: 'Type `"quiz me"`, `"teach me"`, or `/tutor` · End with **End** button or `/tutor-end`' },
        { surface: 'CLI', how: '`diffstudy tutor [--staged|--commit|--branch]` (`--once` for single diagnostic turn)' },
        { surface: 'MCP Tool', how: '`socratic_tutor_diff`' },
      ],
      commands: [
        { label: 'Start interactive terminal tutoring session', code: 'diffstudy tutor' },
        { label: 'Tutor on a specific commit', code: 'diffstudy tutor --commit HEAD' },
      ],
    },
    {
      id: 'cli-tui',
      icon: '⌨️',
      title: 'Terminal TUI & CLI Reference',
      badge: 'Keyboard First',
      summary: 'Run the interactive Unified Dashboard right in your terminal, or script non-interactive explanations, checks, briefs, and exports in CI or shell workflows.',
      keywords: ['cli', 'tui', 'terminal', 'dashboard', 'commands', 'keys', 'go', 'binary', 'shortcuts'],
      demoVideo: {
        src: '/guide/demos/demo-cli-tui.webm',
        title: 'Demo: Terminal Unified Dashboard, diffstudy check, and diffstudy harness install',
      },
      highlights: [
        { title: 'Unified Terminal Dashboard (`diffstudy`)', body: 'Use `Tab` to switch Local / Staged / History, `↑/↓` to navigate, `Enter` to inspect, `/` or `i` to chat, and `o` to open the last generated HTML artifact or report.' },
        { title: 'TypeScript & Go single binary', body: 'Run via Bun/TypeScript for full interactive TUI + skills, or build the lightweight Go binary (`go-source/`) for minimal CPU & memory footprint with synced Web UI + Guide.' },
        { title: 'In-TUI `/guide` command', body: 'Type `/guide` (or `/help`) inside the terminal dashboard anytime for a compact cheatsheet.' },
      ],
      triggers: [
        { surface: 'Dashboard Keys', how: '`Tab` switch pane · `↑/↓` navigate/scroll · `Enter` inspect · `/`/`i` chat · `o` open artifact · `q` back/quit' },
        { surface: 'Quick AI CLI', how: '`diffstudy explain`, `review`, `summary`, `check`, `study`, `anatomy`, `tutor`, `suggest`' },
        { surface: 'Library CLI', how: '`diffstudy artifacts [--open latest]` · `diffstudy save [file] --open`' },
      ],
      commands: [
        { label: 'Open interactive terminal dashboard', code: 'diffstudy' },
        { label: 'Non-interactive explanation of staged diff', code: 'diffstudy explain --staged' },
        { label: 'List all bundled skills & toolkit paths', code: 'diffstudy skills' },
      ],
    },
    {
      id: 'providers-mcp',
      icon: '🔌',
      title: 'Providers, AI App Harness, MCP & Security',
      badge: 'Integrations',
      summary: 'Use your existing AI coding subscriptions or local models, install DiffStudy directly into Claude Code / Cursor / Codex / Claude Desktop, or connect via MCP and REST API.',
      keywords: ['provider', 'config', 'claude', 'codex', 'cursor', 'antigravity', 'pi', 'ollama', 'lmstudio', 'openai', 'anthropic', 'google', 'mcp', 'http', 'stdio', 'harness', 'brief', 'security', 'loopback'],
      visual: {
        src: '/guide/visuals/06-providers-mcp.svg',
        alt: 'Providers, AI app harness, MCP server, and loopback security boundary diagram',
        caption: 'Subscription CLIs run headless & read-only, servers bind 127.0.0.1 by default, and any AI app can drive DiffStudy via Harness or MCP.',
      },
      highlights: [
        { title: 'Subscription CLIs (zero API fees)', body: 'Works with **Claude Code** (`claude`), **OpenAI Codex** (`codex`), **Cursor CLI** (`agent`), **Google Antigravity** (`agy`), and **Pi** (`pi`) via documented read-only headless runs.' },
        { title: 'Local & Direct API Providers', body: 'Auto-detects downloaded **Ollama** and **LM Studio** models via `diffstudy config`, or uses `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_AI_API_KEY`.' },
        { title: 'AI App Harness (`diffstudy harness install`)', body: 'One command installs the `diffstudy` skill into Claude Code, Cursor, Codex, and packs a `.zip` for Claude Desktop — letting your agent call `diffstudy brief <skill>` using its own model.' },
        { title: 'MCP (stdio & Streamable HTTP) + Loopback Guard', body: 'Exposes 15+ tools, skill Resources, and Prompts over stdio or stateless HTTP (`2026-07-28` spec). Binds `127.0.0.1` with Origin & repo-root allowlisting.' },
      ],
      triggers: [
        { surface: 'Setup Wizard', how: '`diffstudy config` · Check status with `diffstudy config --status`' },
        { surface: 'AI App Harness', how: '`diffstudy harness install --mcp` · `diffstudy harness status` · `diffstudy brief explain-diff`' },
        { surface: 'MCP Servers', how: '`diffstudy serve --mcp` (stdio) · `diffstudy serve --mcp-http -p 3333` (Streamable HTTP)' },
        { surface: 'REST API', how: '`diffstudy serve --api -p 3000` (all endpoints accept `?repo=/abs/path` or `repo` body field)' },
      ],
      commands: [
        { label: 'Install DiffStudy skill + MCP into your AI apps', code: 'diffstudy harness install --mcp' },
        { label: 'Generate a skill brief for an external agent (0 DiffStudy LLM call)', code: 'diffstudy brief explain-diff --project' },
        { label: 'Start stateless Streamable-HTTP MCP server', code: 'diffstudy serve --mcp-http -p 3333' },
        { label: 'Check configured provider & status', code: 'diffstudy config --status' },
      ],
    },
  ],
  tourSteps: [
    {
      selector: '.view-selector',
      title: '1. Switch Diff Views & Compare',
      body: 'Jump between Local Changes, Staged, Commit History (click + on two commits to compare), and Branches (... or ..). Use a/d or ←/→ anytime.',
    },
    {
      selector: '#diffContent',
      title: '2. Inspect Diffs & Click-to-Ask',
      body: 'Hover any hunk header and click "Ask" to pre-fill chat with that exact file & hunk. On an empty working tree, try the built-in Demo Diff.',
    },
    {
      selector: '#chatPanel',
      title: '3. Ask in Plain English or Use Slash Commands',
      body: 'Type "is this safe?", "can this race?", "walk me through it", "draw how this works", or "quiz me" — DiffStudy routes to the matching skill automatically.',
    },
    {
      selector: '#guideBtn',
      title: '4. Open Guide, Visuals & Demos Anytime',
      body: 'Press ? or click the Guide button here to browse diagrams, recorded demos, CLI/MCP recipes, or launch zero-token Demo Mode.',
    },
  ],
};
