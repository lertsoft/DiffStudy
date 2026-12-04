/**
 * DiffStudy Guide content. Names and commands follow docs/specs/surface-cohesion.md.
 * Inline `code` and **bold** are the only markup; everything else is plain text.
 */
window.DIFFSTUDY_GUIDE_DATA = {
  sections: [
    {
      id: 'overview',
      title: 'Start here',
      summary: 'DiffStudy turns a git diff, or a whole project, into understanding: plain explanations, study guides, visual diagrams, quizzes, and a pre-merge check that ends with a verdict. It runs on your machine with the AI you already use, and it stays useful with none set up.',
      keywords: ['start', 'overview', 'demo', 'tour', 'what is diffstudy', 'quick start', 'web'],
      visual: {
        src: '/guide/visuals/01-architecture-isometric.svg',
        alt: 'What you pick (local, staged, one or two commits, a branch, the whole project) goes through DiffStudy on your machine to two goals, Understand and Check, through four doors that share one Library',
        caption: 'One engine on your machine, four doors: Web UI, terminal, MCP and the agent skill.',
      },
      tryActions: [
        { label: 'Try the demo', action: 'demo-diff', primary: true },
        { label: 'Take the tour', action: 'start-tour' },
      ],
      highlights: [
        { title: 'Read in route order', body: 'Files appear as stations on a reading route: source first, then tests, then docs and config. Lockfiles, generated and binary files are listed under **Left out**.' },
        { title: 'Two goals', body: '**Understand** explains the change and offers Study guide, Visual diagram and Quiz me. **Check** runs a code review plus the security and state checks the diff calls for, and ends with a verdict.' },
        { title: 'No AI provider yet?', body: 'Every action offers a brief to paste into your AI app (Claude Code, Codex, Cursor, Gemini CLI). Its model does the work; DiffStudy spends nothing.' },
        { title: 'One Library', body: 'Study guides, diagrams and reports are saved to `~/.diffstudy/artifacts` under a file name that never changes. The CLI, terminal UI, Web UI and MCP all read the same Library.' },
      ],
      commands: [
        { label: 'Open the Web UI', code: 'diffstudy web' },
        { label: 'Open the terminal view', code: 'diffstudy' },
        { label: 'Set up an AI provider', code: 'diffstudy config' },
        { label: 'Point at another local clone', code: 'diffstudy web -C ~/code/other-project' },
      ],
    },
    {
      id: 'targets',
      title: 'Choosing what to read',
      summary: 'Pick one target: local changes (including untracked files), staged changes, one commit, two commits, a branch against a base, or the whole project. The same six targets work in the Web UI, the CLI, MCP and the REST API.',
      keywords: ['local', 'staged', 'commit', 'compare', 'project', 'target', 'history', 'repo', 'export', 'untracked'],
      tryActions: [
        { label: 'Try the demo', action: 'demo-diff', primary: true },
      ],
      highlights: [
        { title: 'Local and Staged', body: 'Local is everything not yet staged, new files included. Staged is the index against `HEAD`.' },
        { title: 'Commit and Compare', body: 'Commit opens a list of recent commits with their subjects. Compare takes two commits and always reads from the older one (Base) to the newer one (Target).' },
        { title: 'Project', body: 'No diff: the code as it is. DiffStudy offers briefs for your AI app instead of running its own model.' },
        { title: 'Another repository', body: 'Click the repository name in the top band, add `?repo=/path/to/clone` to the address, or start with `diffstudy web -C <path>`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Target bar: Local · Staged · Commit · Compare · Branch · Project. `[` and `]` step between them.' },
        { surface: 'CLI', how: '`--staged` · `--commit <sha>` · `--commit <a> --compare <b>` · `--base <ref> [--head <ref>] [--direct]` · `--project` · `-C, --repo <path>`' },
        { surface: 'MCP', how: '`get_diff` and every diff tool take `staged`, `commit`, `compare`, `base`, `head`, `direct`, `project` and `repo`.' },
        { surface: 'REST', how: '`GET /diff?staged=1` · `GET /diff?commit=a&compare=b` · `GET /history`' },
      ],
      commands: [
        { label: 'Read one commit in the terminal', code: 'diffstudy view --commit HEAD' },
        { label: 'Read two commits as one change', code: 'diffstudy view --commit abc1234 --compare def5678' },
        { label: 'Export staged changes as Markdown', code: 'diffstudy export --staged --format markdown' },
      ],
    },
    {
      id: 'branches',
      title: 'Branches',
      summary: 'Compare a branch the way a pull request shows it (what head added since it split from base), or compare the two branch tips directly. Comparing never touches your working tree; checking out a branch is a separate action with a preview.',
      keywords: ['branch', 'branches', 'merge base', 'pull request', 'direct', 'checkout', 'check out', 'switch', 'stash', 'remote'],
      visual: {
        src: '/guide/visuals/03-branch-compare-modes.svg',
        alt: 'Commit graph contrasting base...head from the merge base with base..head between the two tips',
        caption: '`base...head` reads what head added since the split. `base..head` reads every difference between the tips.',
      },
      highlights: [
        { title: 'Since they split (default)', body: 'Shows only the commits on head since it left base, like GitHub and GitLab pull requests.' },
        { title: 'Direct', body: 'Compares the two tips. Changes made on base after the split show up too, in reverse.' },
        { title: 'Check out, with a preview', body: 'In the Branch picker, **Check out a branch** sits in its own danger area. DiffStudy first shows what will happen (fetch, stash, switch) and runs nothing until you confirm. Uncommitted work is stashed; get it back with `git stash pop`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Branch tab: pick Base and Head, choose how to compare, then **Compare**.' },
        { surface: 'CLI', how: '`diffstudy view --base main --head feature/auth` · add `--direct` for tip to tip' },
        { surface: 'MCP', how: '`get_diff` with `base`, `head` and `direct`' },
        { surface: 'REST', how: '`GET /diff?base=main&head=feature` · `GET /branches` · `POST /branches/switch` (needs `confirm: true`)' },
      ],
      commands: [
        { label: 'Read a feature branch like a pull request', code: 'diffstudy view --base main --head feature/new-auth' },
        { label: 'Check a branch before merging', code: 'diffstudy check --base main' },
      ],
    },
    {
      id: 'route',
      title: 'The reading route',
      summary: 'A big diff is read station by station. The route orders files the way DiffStudy\u2019s budget ranks them, keeps your place, and shows what is left.',
      keywords: ['route', 'station', 'read', 'unread', 'progress', 'left out', 'lockfile', 'generated', 'keys', 'j', 'k', 'space'],
      highlights: [
        { title: 'Stations', body: 'Each changed file is a numbered station. Numbers stay the same for a given diff, so "station 07" means the same file to everyone reading it.' },
        { title: 'Read marks', body: 'A hollow, bold station is unread and stays lit until you open it. Mark a station read with **Mark read** or `Space`; read stations fill in. Marks are kept in this browser and reset when a file\u2019s changes change.' },
        { title: 'Check findings', body: 'After a Check, stations that a finding mentions carry a small yellow dot.' },
        { title: 'Left out', body: 'Lockfiles, generated, minified, vendored and binary files are listed last without a number. They are also left out of briefs and model runs.' },
      ],
      triggers: [
        { surface: 'Keys', how: '`j` / `k` or `\u2193` / `\u2191` move between stations · `Space` marks read and moves on' },
        { surface: 'Narrow windows', how: 'The route becomes a strip of stations under the top band; swipe or use the keys.' },
      ],
    },
    {
      id: 'ask-routing',
      title: 'Ask in your own words',
      summary: 'Type a question about the change. Questions that match a skill are answered by it, and the answer says so: "Answered with Security check (matched \u201cis this safe\u201d)".',
      keywords: ['ask', 'chat', 'question', 'routing', 'natural language', 'slash', 'explain', 'understand', 'summary'],
      visual: {
        src: '/guide/visuals/04-skill-routing-flow.svg',
        alt: 'Plain questions routed to Security check, State and workflow check, Study guide, Visual diagram and Quiz me; local signals suggest skills without a model',
        caption: 'What you type picks the skill. Routing runs locally, before any model is called.',
      },
      tryActions: [
        { label: 'Try Understand in the demo', action: 'demo-explain', primary: true },
        { label: 'Ask \u201cis this safe?\u201d in the demo', action: 'demo-security' },
      ],
      highlights: [
        { title: 'Examples', body: '"is this safe?" goes to Security check. "can this race?" goes to State & workflow check. "can we merge this?" runs Check. "walk me through it" builds a Study guide, "draw how this works" a Visual diagram, and "quiz me" starts Quiz me.' },
        { title: 'About the current station', body: 'The ask box knows which station you are reading and includes it with your question.' },
        { title: 'Slash commands', body: 'Type `/` commands in the ask box: `/explain /check /study /diagram /quiz /security-check /state-check /review /summary /export /library /history /local /staged /compare /web /config /update /skills /guide /help /clear /end`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: '`/` focuses the ask box. Answers show which skill ran and a provenance line.' },
        { surface: 'CLI', how: '`diffstudy ask "is this safe?"`' },
        { surface: 'REST', how: '`POST /ask` (send `route: false` to skip routing)' },
        { surface: 'MCP', how: '`ask_about_diff`' },
      ],
    },
    {
      id: 'signals-cache',
      title: 'Suggestions for a diff',
      summary: 'When a diff loads, DiffStudy scans the changed lines locally, without a model, and suggests the checks it calls for. Each suggestion lists its evidence as `path:line` so you can see why.',
      keywords: ['signals', 'suggest', 'suggestions', 'evidence', 'background', 'auto', 'cache', 'diffstudy_skills_background'],
      highlights: [
        { title: 'Security and state signals', body: 'Changes to authentication, secrets, shell, SQL, CORS or paths suggest a Security check. Status fields, transitions, retries and locks suggest a State & workflow check.' },
        { title: 'Background modes', body: '`DIFFSTUDY_SKILLS_BACKGROUND` is `suggest` (the default: show suggestions only), `auto` (also pre-run the skills marked for background use on diffs up to 400 changed lines, when a provider is set up), or `off`.' },
        { title: 'Results are reused', body: 'Results for the same diff are cached while the server runs, so asking again is instant.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'Study panel, under **Suggested for this diff**. Evidence links jump to the line.' },
        { surface: 'CLI', how: '`diffstudy suggest` (add any target flag)' },
        { surface: 'REST', how: '`GET /skills/suggest` · `GET /skills/cached`' },
        { surface: 'MCP', how: '`suggest_skills`' },
      ],
      commands: [
        { label: 'See suggestions without a model', code: 'diffstudy suggest' },
        { label: 'Pre-run background checks on small diffs', code: 'export DIFFSTUDY_SKILLS_BACKGROUND=auto' },
      ],
    },
    {
      id: 'premerge-check',
      title: 'Check',
      summary: 'Check runs a code review plus whichever of Security check and State & workflow check the diff calls for, in parallel, shows each part as soon as it finishes, and ends with a one-line verdict. Skipped checks are listed with the reason.',
      keywords: ['check', 'pre-merge', 'review', 'verdict', 'security', 'security-check', 'security-audit', 'state', 'state-check', 'audit-state-machines', 'race'],
      visual: {
        src: '/guide/visuals/05-premerge-check.svg',
        alt: 'Check fans out to Code review, Security check and State and workflow check, then merges them into one report with a verdict',
        caption: 'One report: the verdict first, then one row per part of the check.',
      },
      tryActions: [
        { label: 'Run Check in the demo', action: 'demo-check', primary: true },
        { label: 'Try State & workflow check', action: 'demo-state' },
      ],
      highlights: [
        { title: 'Security check', body: 'Machine id `security-audit`, command `security-check`. A read-only review of trust boundaries with `path:line` evidence, the smallest fix, and a regression test.' },
        { title: 'State & workflow check', body: 'Machine id `audit-state-machines`, command `state-check`. Finds the state machines in the change, missing transitions and races, with a counterexample trace when it finds one.' },
        { title: 'Run every check', body: '`diffstudy check --all` runs all of them even without a matching signal. Over REST, pass `include` to `POST /check`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: '**Check** in the Study panel, or `/check` in the ask box' },
        { surface: 'CLI', how: '`diffstudy check [--all] [--save]` · `diffstudy security-check` · `diffstudy state-check`' },
        { surface: 'REST', how: '`POST /check` · `POST /review` for the code review alone' },
        { surface: 'MCP', how: '`run_check`' },
      ],
      commands: [
        { label: 'Check and save the report', code: 'diffstudy check --save' },
        { label: 'Security check of staged changes', code: 'diffstudy security-check --staged --save' },
        { label: 'State & workflow check of a branch', code: 'diffstudy state-check --base main --save' },
      ],
    },
    {
      id: 'study-visuals',
      title: 'Study guide and Visual diagram',
      summary: 'Two HTML results you open in DiffStudy\u2019s viewer: a Study guide walks through the change with diagrams and a short quiz, and a Visual diagram draws the mechanism as an interactive isometric figure.',
      keywords: ['study', 'study guide', 'explain-diff', 'diagram', 'visual', 'anatomy', 'isometric', 'html', 'viewer', 'library'],
      tryActions: [
        { label: 'Open a sample Study guide', action: 'demo-study', primary: true },
        { label: 'Open a sample Visual diagram', action: 'demo-diagram' },
      ],
      highlights: [
        { title: 'Study guide', body: 'Machine id `explain-diff`, command `study`. Background, a before-and-after example, a walkthrough of the code, and questions with feedback.' },
        { title: 'Visual diagram', body: 'Machine id `anatomy`, command `diagram`. One mechanism from the change drawn as a physical object you can interact with, in light or dark.' },
        { title: 'Where they go', body: 'Both are saved to the Library automatically and open in a sandboxed viewer with **Open in tab** and **Download**.' },
      ],
      triggers: [
        { surface: 'Web UI', how: 'After **Understand**, pick **Study guide** or **Visual diagram** under Go deeper, or type `/study` or `/diagram`.' },
        { surface: 'Plain English', how: '"walk me through this" builds a Study guide · "draw how this works" builds a Visual diagram' },
        { surface: 'CLI', how: '`diffstudy study --open` · `diffstudy diagram --theme dark --open`' },
        { surface: 'MCP', how: '`run_skill` with `skill: "explain-diff"` or `skill: "anatomy"` · `get_skill_brief` to build it with your own model' },
      ],
      commands: [
        { label: 'Build and open a Study guide', code: 'diffstudy study --open' },
        { label: 'Build and open a Visual diagram', code: 'diffstudy diagram --theme dark --open' },
        { label: 'Open the latest saved result', code: 'diffstudy library --open latest' },
      ],
    },
    {
      id: 'quiz',
      title: 'Quiz me',
      summary: 'Quiz me asks one question at a time about the change, checks your answer, and keeps going until you know it. It starts by finding out what you already know.',
      keywords: ['quiz', 'quiz me', 'socratic-tutor', 'learn', 'practice', 'mastery', 'end'],
      tryActions: [
        { label: 'Try a quiz in the demo', action: 'demo-quiz', primary: true },
      ],
      highlights: [
        { title: 'One question at a time', body: 'Predict what the code does, spot the flaw, reason about an edge case. Say "harder", "easier" or "just tell me" at any point.' },
        { title: 'A session, not a chat', body: 'While a quiz runs, a banner sits above the results and your next message is your answer. End it with **End** or `/end`.' },
        { title: 'Machine id', body: 'The skill id is `socratic-tutor`; people type `quiz`.' },
      ],
      triggers: [
        { surface: 'Web UI', how: '**Quiz me** under Go deeper, "quiz me" in the ask box, or `/quiz`' },
        { surface: 'CLI', how: '`diffstudy quiz` (add `--once` for the first question only)' },
        { surface: 'MCP', how: '`ask_about_diff` with `skill: "quiz"` and `history`, one turn per call' },
      ],
      commands: [
        { label: 'Quiz yourself on the latest commit', code: 'diffstudy quiz --commit HEAD' },
      ],
    },
    {
      id: 'library',
      title: 'Library',
      summary: 'Every saved result in one place, newest first, with a stable number. Results built by your AI app through MCP land here too.',
      keywords: ['library', 'saved', 'result', 'artifact', 'open', 'latest', 'ds-'],
      highlights: [
        { title: 'Names', body: 'Refer to a saved result by its file name. It is the same in the Web UI, `diffstudy library --open <name>` and MCP `open_artifact`; list positions move as new results arrive.' },
        { title: 'Filters', body: 'Filter by kind (Study guide, Visual diagram, Security check, State & workflow check, Check) and by project.' },
        { title: 'Files', body: 'Each result is a file in `~/.diffstudy/artifacts` with a `.json` sidecar that records the skill, repository, scope and model. Nothing is overwritten.' },
      ],
      triggers: [
        { surface: 'Web UI', how: '**Library** in the top band or `l`; `o` opens the latest result' },
        { surface: 'CLI', how: '`diffstudy library [--skill diagram] [--project api] [--open latest]` · `diffstudy save <file>`' },
        { surface: 'MCP', how: '`list_artifacts` · `open_artifact` · `save_artifact`' },
        { surface: 'REST', how: '`GET /artifacts` · `GET /artifacts/latest`' },
      ],
    },
    {
      id: 'providers-mcp',
      title: 'AI providers, your AI app, and MCP',
      summary: 'DiffStudy can use a coding-agent CLI you are signed in to, a local model, or an API key. Or your AI app does the work: it reads DiffStudy\u2019s brief and builds the result with its own model.',
      keywords: ['provider', 'config', 'claude', 'codex', 'cursor', 'gemini', 'ollama', 'lm studio', 'openai', 'anthropic', 'mcp', 'harness', 'brief', 'security', 'loopback', 'api key'],
      visual: {
        src: '/guide/visuals/06-providers-mcp.svg',
        alt: 'DiffStudy uses a coding-agent CLI, a local model or an API key, or hands a brief to your AI app through the agent skill or MCP; local servers bind to loopback',
        caption: 'Servers bind to 127.0.0.1 and reject browser origins that are not loopback.',
      },
      highlights: [
        { title: 'The status pill', body: 'The pill in the top band shows the provider. Click it to see which coding-agent CLIs are installed and signed in.' },
        { title: 'No provider', body: 'Every model action shows one card: what was found, how to set one up (`diffstudy config`), **Copy brief for your AI app**, and **Try the demo**. Nothing pretends to be an answer.' },
        { title: 'Agent skill', body: '`diffstudy harness install` adds the DiffStudy skill to Claude Code, Cursor and Codex; add `--mcp` to register the MCP server too. Your agent runs `diffstudy brief <skill>` and uses its own model.' },
        { title: 'MCP tools', body: '`diffstudy_status`, `get_diff`, `list_commits`, `suggest_skills`, `get_skill`, `get_skill_brief`, `save_artifact`, `list_artifacts`, `open_artifact`, and the model tools `explain_changes`, `run_skill`, `run_check`, `ask_about_diff`.' },
      ],
      triggers: [
        { surface: 'Setup', how: '`diffstudy config` · `diffstudy config --status`' },
        { surface: 'Agent skill', how: '`diffstudy harness install [--mcp]` · `diffstudy harness status`' },
        { surface: 'MCP', how: '`diffstudy serve --mcp` (stdio) · `diffstudy serve --mcp-http` (Streamable HTTP, port 3333)' },
        { surface: 'REST', how: '`diffstudy serve --api` (port 3000; also serves this page)' },
      ],
      commands: [
        { label: 'Install the skill and MCP server into your AI apps', code: 'diffstudy harness install --mcp' },
        { label: 'A brief for your AI app (no DiffStudy model call)', code: 'diffstudy brief study --project' },
        { label: 'Start the Streamable HTTP MCP server', code: 'diffstudy serve --mcp-http' },
        { label: 'See the provider and every CLI', code: 'diffstudy config --status' },
      ],
    },
    {
      id: 'cli-tui',
      title: 'Terminal and keys',
      summary: 'The same targets, goals and Library from a terminal: `diffstudy` opens the terminal view, and every action is also a command you can script.',
      keywords: ['cli', 'tui', 'terminal', 'commands', 'keys', 'shortcuts', 'view'],
      highlights: [
        { title: 'Shared keys', body: '`/` ask · `o` open the latest result · `l` Library · `Esc` back or close · `j` / `k` and arrows move · `[` / `]` previous and next view · `?` keyboard help. The terminal adds `q` to quit and `Tab`.' },
        { title: 'Shortcuts pause', body: 'Keys never fire while you type, inside a form control, or behind an open dialog.' },
      ],
      triggers: [
        { surface: 'Understand', how: '`diffstudy explain` · `study` · `diagram` · `quiz` · `ask` · `summary`' },
        { surface: 'Check', how: '`diffstudy check` · `review` · `security-check` · `state-check`' },
        { surface: 'View and Library', how: '`diffstudy view` · `history` · `export` · `web` · `library` · `save`' },
        { surface: 'AI apps and setup', how: '`diffstudy brief` · `suggest` · `skills` · `serve` · `config` · `update` · `harness`' },
      ],
      commands: [
        { label: 'Open the terminal view', code: 'diffstudy' },
        { label: 'Explain staged changes', code: 'diffstudy explain --staged' },
        { label: 'List skills', code: 'diffstudy skills' },
      ],
    },
  ],
  tourSteps: [
    {
      selector: '#targetBar',
      fallback: '#targetSelect',
      title: 'Choose what to read',
      body: 'Local, Staged, a commit, two commits, a branch, or the whole project. [ and ] step between them.',
    },
    {
      selector: '#routeRail',
      title: 'The reading route',
      body: 'Every changed file is a numbered station: source, then tests, then docs and config. Hollow stations are unread. j and k move; Space marks read.',
    },
    {
      selector: '#stationPane',
      title: 'The current station',
      body: 'The diff for one station at a time, with old and new line numbers. Mark it read when you are done.',
    },
    {
      selector: '#btnUnderstand',
      fallback: '#studyToggle',
      title: 'Understand',
      body: 'A plain explanation of the change, then Go deeper: Study guide, Visual diagram, or Quiz me.',
    },
    {
      selector: '#btnCheck',
      fallback: '#studyToggle',
      title: 'Check',
      body: 'A code review plus the security and state checks this diff calls for, with a verdict on top.',
    },
    {
      selector: '#askInput',
      fallback: '#studyToggle',
      title: 'Ask in your own words',
      body: '"Is this safe?" or "can this race?" go to the right check. Press / to type.',
    },
    {
      selector: '#aiStatus',
      fallback: '#bandMenuBtn',
      title: 'AI status',
      body: 'Shows the provider. Click it to see which coding-agent CLIs are signed in. With none, every action offers a brief for your AI app.',
    },
    {
      selector: '#libraryBtn',
      fallback: '#bandMenuBtn',
      title: 'Library',
      body: 'Every saved result, numbered and newest first. l opens it; o opens the latest result.',
    },
  ],
};
