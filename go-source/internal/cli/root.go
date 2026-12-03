package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"diffstudy-go/internal/api"
	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/harness"
	"diffstudy-go/internal/install"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/mcp"
	"diffstudy-go/internal/skills"
	"diffstudy-go/internal/update"
)

var noRepoCommands = map[string]bool{"library": true, "save": true, "config": true, "harness": true, "skills": true, "update": true, "help": true}
var optionalRepoCommands = map[string]bool{"web": true, "serve": true}

// replacedCommands were removed in the clean break; they are not aliases.
var replacedCommands = map[string]string{
	"local":     "view",
	"commit":    "view --commit <sha>",
	"branch":    "view --base <ref>",
	"tutor":     "quiz",
	"artifacts": "library",
}

var helpGroups = []struct{ id, title string }{
	{"view", "View:"},
	{"understand", "Understand:"},
	{"check", "Check:"},
	{"library", "Library:"},
	{"apps", "AI apps:"},
	{"setup", "Setup:"},
}

const rootAfterHelp = `
Targets (every command that reads a diff):
  (none)                            local changes, including untracked files
  --staged                          staged changes
  --commit <sha> [--compare <sha>]  one commit, or two
  --base <ref> [--head <ref>]       a branch or pull request, from the merge base
                                    (--direct compares base..head)

Examples:
  diffstudy                              open the dashboard
  diffstudy explain --commit HEAD
  diffstudy check --base main            review plus the checks the diff needs, with a verdict
  diffstudy ask "can this race?"
  diffstudy study --base main --open     study guide, saved to the library
  diffstudy brief check --base main      let your AI app do it with its own model`

func topLevelName(cmd *cobra.Command) string {
	current := cmd
	for current.HasParent() && current.Parent().HasParent() {
		current = current.Parent()
	}
	if !current.HasParent() {
		return ""
	}
	return current.Name()
}

func editDistance(a, b string) int {
	row := make([]int, len(b)+1)
	for i := range row {
		row[i] = i
	}
	for i := 1; i <= len(a); i++ {
		diagonal := row[0]
		row[0] = i
		for j := 1; j <= len(b); j++ {
			above := row[j]
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			row[j] = min(above+1, row[j-1]+1, diagonal+cost)
			diagonal = above
		}
	}
	return row[len(b)]
}

// unknownCommandError is "Unknown command 'x'." plus the closest command, the
// replacement for a removed one, or `ask`.
func unknownCommandError(root *cobra.Command, words []string) error {
	word := words[0]
	lower := strings.ToLower(word)
	replacement := replacedCommands[lower]
	if replacement == "" {
		if entry := skills.ResolveSkill(lower); entry != nil {
			replacement = entry.Name
		}
	}
	if replacement != "" {
		return cliError(fmt.Sprintf("Unknown command '%s'. Use `diffstudy %s` instead.", word, replacement), "See every command: diffstudy --help")
	}
	closest, best := "", -1
	for _, sub := range root.Commands() {
		if sub.Hidden {
			continue
		}
		name := sub.Name()
		distance := editDistance(lower, name)
		if distance <= max(1, len(name)/3) && (best < 0 || distance < best) {
			closest, best = name, distance
		}
	}
	hint := "See every command: diffstudy --help"
	switch {
	case closest != "":
		hint = fmt.Sprintf("Did you mean `diffstudy %s`?", closest)
	case len(words) > 1 || strings.Contains(word, " ") || strings.HasSuffix(word, "?"):
		hint = "To ask about your changes: diffstudy ask " + git.ShellQuote(strings.Join(words, " "))
	}
	return cliError(fmt.Sprintf("Unknown command '%s'.", word), hint)
}

// resolveRepo applies -C / $DIFFSTUDY_REPO before a command runs.
func resolveRepo(cmd *cobra.Command) error {
	command := topLevelName(cmd)
	explicit := repoFlag
	repoFlag = ""
	given := explicit
	if given == "" {
		given = os.Getenv("DIFFSTUDY_REPO")
	}
	if noRepoCommands[command] {
		if given != "" {
			if dir, err := git.ResolveRepoDir(given); err == nil {
				_ = os.Chdir(dir)
			}
		}
		return nil
	}
	dir, _ := os.Getwd()
	fail := func(err error) error {
		return git.ToUserError(err, git.ErrorContext{Repo: dir, Surface: git.SurfaceCLI})
	}
	if given != "" {
		resolved, err := git.ResolveRepoDir(given)
		if err != nil {
			return fail(err)
		}
		dir = resolved
		if err := git.AssertGitRepository(dir); err != nil {
			return fail(err)
		}
		if err := os.Chdir(dir); err != nil {
			return fail(err)
		}
		os.Setenv("DIFFSTUDY_REPO", dir)
		if explicit != "" {
			repoFlag = dir
		}
	} else if !optionalRepoCommands[command] {
		if err := git.AssertGitRepository(dir); err != nil {
			return fail(err)
		}
	}
	return nil
}

func NewRootCmd() *cobra.Command {
	root := &cobra.Command{
		Use:           "diffstudy",
		Short:         "Understand and check code changes: explanations, study guides, diagrams, quizzes, and pre-merge checks.",
		Version:       update.Version,
		Args:          cobra.ArbitraryArgs,
		SilenceErrors: true,
		SilenceUsage:  true,
		PersistentPreRunE: func(cmd *cobra.Command, args []string) error {
			if !cmd.HasParent() && len(args) > 0 {
				return nil
			}
			return resolveRepo(cmd)
		},
	}
	root.RunE = func(cmd *cobra.Command, args []string) error {
		if len(args) > 0 {
			return unknownCommandError(root, args)
		}
		if !interactive() {
			return needsTerminal("diffstudy (the dashboard)", "Run `diffstudy --help` to see the one-shot commands.")
		}
		return RunDashboard(".")
	}
	// Commands are listed in the order they are added, like the TypeScript CLI.
	cobra.EnableCommandSorting = false
	// -V, like the TypeScript CLI (cobra would otherwise add -v).
	root.Flags().BoolP("version", "V", false, "Print the version")
	root.PersistentFlags().StringVarP(&repoFlag, "repo", "C", "", "Git repository to use (default: $DIFFSTUDY_REPO or the current directory)")
	root.CompletionOptions.DisableDefaultCmd = true
	root.SetVersionTemplate("{{.Version}}\n")
	root.SetUsageTemplate(root.UsageTemplate() + `{{with index .Annotations "after"}}{{.}}{{"\n"}}{{end}}`)
	afterHelp(root, rootAfterHelp)
	for _, g := range helpGroups {
		root.AddGroup(&cobra.Group{ID: g.id, Title: g.title})
	}
	root.SetHelpCommandGroupID("setup")

	add := func(group string, cmds ...*cobra.Command) {
		for _, c := range cmds {
			c.GroupID = group
			root.AddCommand(c)
		}
	}
	add("view", viewCmd(), historyCmd(), exportCmd(), webCmd())
	add("understand", explainCmd(), studyCmd(), diagramCmd(), quizCmd(), askCmd(), summaryCmd())
	add("check", checkCmd(), reviewCmd(), auditCmd("security-check"), auditCmd("state-check"))
	add("library", libraryCmd(), saveCmd())
	add("apps", briefCmd(), suggestCmd(), skillsCmd(), serveCmd())
	add("setup", configCmd(), updateCmd(), harnessCmd())

	root.SetFlagErrorFunc(func(cmd *cobra.Command, err error) error {
		return cliError(err.Error(), fmt.Sprintf("See the options: %s --help", cmd.CommandPath()))
	})
	return root
}

// Execute runs the CLI and returns the process exit code.
func Execute() int {
	err := NewRootCmd().Execute()
	if err == nil {
		return 0
	}
	var code exitCode
	if errors.As(err, &code) {
		return int(code)
	}
	printError(err)
	return 1
}

// PrintErrAndExit reports an error the way every command does, then exits 1.
func PrintErrAndExit(err error) {
	printError(err)
	os.Exit(1)
}

// ---------------------------------------------------------------------------
// View

func viewCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "view",
		Short: "Open the interactive dashboard on a diff (bare `diffstudy` does the same for local changes)",
		Args:  cobra.NoArgs,
	}
	flags := addTargetFlags(cmd, false)
	examples(cmd, "diffstudy view --staged", "diffstudy view --base main")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		target, err := flags.parse()
		if err != nil {
			return err
		}
		if !interactive() {
			return needsTerminal("diffstudy view", "For plain output use: "+cliCommand("export --format terminal", target))
		}
		switch target.Kind {
		case git.TargetCommit:
			if _, err := loadTarget(flags, true); err != nil {
				return err
			}
			return RunCommitView(".", target.Commit, target.Compare)
		case git.TargetBranch:
			if _, err := loadTarget(flags, true); err != nil {
				return err
			}
			head := target.Head
			if head == "" {
				head = "HEAD"
			}
			return RunBranchView(".", target.Base, head)
		}
		return RunDashboard(".")
	}
	return cmd
}

func historyCmd() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "history", Short: "List recent commits", Args: cobra.NoArgs}
	number := addCount(cmd, "number", "n", 10, 1, "How many commits")
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print JSON")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		commits, err := git.NewGitExtractor(".").GetCommitHistory(number.value)
		if err != nil {
			return err
		}
		if asJSON {
			data, _ := json.MarshalIndent(commits, "", "  ")
			stdout(string(data))
			return nil
		}
		for _, c := range commits {
			date := c.Date
			if t, err := time.Parse(time.RFC3339, c.Date); err == nil {
				date = t.Local().Format("1/2/2006")
			}
			subject := strings.SplitN(c.Message, "\n", 2)[0]
			hash := c.Hash
			if len(hash) > 7 {
				hash = hash[:7]
			}
			stdout(fmt.Sprintf("%s %s %s %s", yellow(hash), gray(date), subject, gray("("+c.Author+")")))
		}
		return nil
	}
	return cmd
}

func exportCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "export", Short: "Print a diff as Markdown, JSON, or terminal text", Args: cobra.NoArgs}
	flags := addTargetFlags(cmd, false)
	format := addChoice(cmd, "format", "f", "markdown", []string{"markdown", "json", "terminal"}, "Output format")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		loaded, err := loadTarget(flags, false)
		if err != nil {
			return err
		}
		switch format.value {
		case "json":
			stdout(formatter.ToJSON(loaded.diffs))
		case "terminal":
			stdout(formatter.ToTerminal(loaded.diffs, git.FormatterOptions{}))
		default:
			stdout(formatter.ToMarkdown(loaded.diffs))
		}
		return nil
	}
	return cmd
}

func parsePort(value string, fallback int) (int, error) {
	if strings.TrimSpace(value) == "" {
		return fallback, nil
	}
	port, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || port < 1 || port > 65535 {
		return 0, fmt.Errorf("Invalid port: %s. Expected an integer between 1 and 65535.", value)
	}
	return port, nil
}

func webCmd() *cobra.Command {
	var portFlag string
	cmd := &cobra.Command{Use: "web", Short: "Open the web UI in your browser", Args: cobra.NoArgs}
	cmd.Flags().StringVarP(&portFlag, "port", "p", "3000", "Port for the web server")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		port, err := parsePort(portFlag, 3000)
		if err != nil {
			return err
		}
		stderr(cyan("Starting the DiffStudy web UI..."))
		return api.StartAPIServerWith(port, "", func(url string) { install.OpenInBrowser(url) })
	}
	return cmd
}

func serveCmd() *cobra.Command {
	var useMCP, useMCPHTTP, useAPI bool
	var portFlag string
	cmd := &cobra.Command{Use: "serve", Short: "Run DiffStudy as an MCP server (stdio or HTTP) or a REST API server", Args: cobra.NoArgs}
	cmd.Flags().BoolVar(&useMCP, "mcp", false, "MCP server over stdio, for AI apps")
	cmd.Flags().BoolVar(&useMCPHTTP, "mcp-http", false, "Stateless Streamable-HTTP MCP server")
	cmd.Flags().BoolVar(&useAPI, "api", false, "REST API server (also serves the web UI)")
	cmd.Flags().StringVarP(&portFlag, "port", "p", "", "Port for --api (default 3000) or --mcp-http (default 3333)")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		switch {
		case useMCP:
			stderr(cyan("Starting the MCP server (stdio)..."))
			return mcp.Serve(mcp.Options{Repo: repoFlag})
		case useMCPHTTP:
			port, err := parsePort(portFlag, 3333)
			if err != nil {
				return err
			}
			return mcp.ServeHTTP(port, mcp.Options{Repo: repoFlag})
		case useAPI:
			port, err := parsePort(portFlag, 3000)
			if err != nil {
				return err
			}
			return api.StartAPIServer(port, "")
		}
		stderr(strings.Join([]string{
			"Choose a server:",
			"  diffstudy serve --mcp        MCP over stdio, for AI apps",
			"  diffstudy serve --mcp-http   Streamable-HTTP MCP",
			"  diffstudy serve --api        REST API and web UI",
		}, "\n"))
		return exitCode(1)
	}
	return cmd
}

// ---------------------------------------------------------------------------
// Setup

func describeProvider(cfg config.Config) string {
	switch cfg.ProviderSource {
	case "default":
		return "none yet"
	case "detected":
		return fmt.Sprintf("%s (from %s)", cfg.Provider, config.GetProviderEnvKey(cfg.Provider))
	}
	return string(cfg.Provider)
}

func configCmd() *cobra.Command {
	var status, refresh, asJSON bool
	var use string
	cmd := &cobra.Command{
		Use:   "config",
		Short: "Show the AI provider DiffStudy uses and every installed coding-agent CLI, or choose one with --use",
		Args:  cobra.NoArgs,
	}
	cmd.Flags().BoolVar(&status, "status", false, "Show the provider and every installed coding-agent CLI (the default here)")
	cmd.Flags().BoolVar(&refresh, "refresh", false, "With --status: re-check every CLI instead of using recent results")
	cmd.Flags().BoolVar(&asJSON, "json", false, "With --status: print JSON")
	cmd.Flags().StringVar(&use, "use", "", "Save a provider to ~/.diffstudy/config (e.g. codex, claude-code, ollama)")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		if use != "" {
			return useProvider(use)
		}
		cfg := config.LoadConfig()
		harnesses := harness.GetSnapshots(harness.GetOptions{Refresh: refresh})
		available := config.IsLLMAvailable(cfg)
		for _, s := range harnesses {
			if string(s.ID) == string(cfg.Provider) {
				available = s.Status != harness.StatusError
			}
		}
		if asJSON {
			stdout(jsonx.Indent(jsonx.Obj{
				{Key: "provider", Value: cfg.Provider},
				{Key: "providerSource", Value: cfg.ProviderSource},
				{Key: "model", Value: cfg.Model},
				{Key: "useCLI", Value: cfg.UseCLI},
				{Key: "llmAvailable", Value: available},
				{Key: "harnesses", Value: harnesses},
			}))
			return nil
		}

		stdout(cyan("DiffStudy configuration\n"))
		provider := yellow(describeProvider(cfg))
		if cfg.ProviderSource == "default" {
			provider = gray("none yet")
		}
		stdout("Provider: " + provider)
		if cfg.ProviderSource != "default" {
			stdout("Model:    " + gray(cfg.Model))
		}
		ready := red("no")
		if available {
			ready = green("yes")
		}
		stdout("Ready:    " + ready)

		if len(harnesses) > 0 {
			stdout(cyan("\nCoding-agent CLIs") + gray(fmt.Sprintf(" (checked %s; --refresh to re-check)", oldestAge(harnesses))))
			printHarnessTable(harnesses, string(cfg.Provider))
		}
		if !available {
			stdout("\n" + yellow(llm.FormatUnavailable(llm.NoticeFromSnapshots(harnesses, cfg), "cli", "", "")))
			stdout(gray("Briefs need no provider: your AI app does the work with `diffstudy brief <name>`."))
		} else if !cfg.UseCLI {
			for _, s := range harnesses {
				if s.Status == harness.StatusReady {
					stdout(gray(fmt.Sprintf("\nTo use one of the ready CLIs instead: diffstudy config --use %s", s.ID)))
					break
				}
			}
		}
		return nil
	}
	return cmd
}

// useProvider saves the provider to the config file. A CLI provider is checked
// first: a missing or blocked one is refused, and a signed-out one is saved with
// the command that signs it in.
func useProvider(name string) error {
	if msg := config.RemovedProviderMessage(name); msg != "" {
		return cliError(msg, "")
	}
	if !config.IsKnownProvider(name) {
		return cliError(fmt.Sprintf("Unknown provider '%s'.", name), "Use openai, anthropic, google, ollama, lmstudio, claude-code, codex, cursor-cli, antigravity, or pi.")
	}
	var snapshot *harness.Snapshot
	if config.IsCLIProvider(name) && harness.IsID(name) {
		s := harness.GetSnapshots(harness.GetOptions{Refresh: true, IDs: []harness.ID{harness.ID(name)}})[0]
		if !s.Installed || s.BlockedReason != "" {
			return cliError(s.Message, "")
		}
		snapshot = &s
	}
	file, err := config.UpdateConfigFile(map[string]string{"DIFFSTUDY_LLM_PROVIDER": name}, nil)
	if err != nil {
		return err
	}
	stdout(fmt.Sprintf("%s Saved DIFFSTUDY_LLM_PROVIDER=%s to %s", green("✅"), name, file))
	if snapshot != nil && snapshot.Status != harness.StatusReady && snapshot.Message != "" {
		stdout(yellow(snapshot.Message))
	}
	return nil
}

func oldestAge(snapshots []harness.Snapshot) string {
	oldest := time.Now()
	for _, s := range snapshots {
		if t, err := time.Parse(time.RFC3339Nano, s.CheckedAt); err == nil && t.Before(oldest) {
			oldest = t
		}
	}
	seconds := int(time.Since(oldest).Round(time.Second).Seconds())
	if seconds < 60 {
		return fmt.Sprintf("%ds ago", seconds)
	}
	return fmt.Sprintf("%dm ago", (seconds+30)/60)
}

func printHarnessTable(snapshots []harness.Snapshot, selected string) {
	nameWidth, versionWidth := 0, 7
	for _, s := range snapshots {
		nameWidth = max(nameWidth, runeLen(s.DisplayName))
		versionWidth = max(versionWidth, runeLen(s.VersionString()))
	}
	for _, s := range snapshots {
		icon, name := gray("○"), gray
		switch {
		case s.Status == harness.StatusReady:
			icon, name = green("✓"), fmt.Sprint
		case s.Status == harness.StatusWarning:
			icon, name = yellow("!"), yellow
		case s.Installed:
			icon, name = red("✗"), yellow
		}
		version := s.VersionString()
		if version == "" {
			version = "-"
		}
		marker := ""
		if string(s.ID) == selected {
			marker = cyan("  ← selected")
		}
		stdout(fmt.Sprintf("  %s %s  %s  %s%s", icon, name(padRight(s.DisplayName, nameWidth)), gray(padRight(version, versionWidth)), harness.DescribeAuth(s), marker))
		if s.Status != harness.StatusReady && s.Message != "" {
			stdout(gray("      " + s.Message))
		}
	}
}

func updateCmd() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "update", Short: "Check for a newer DiffStudy release", Args: cobra.NoArgs}
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print JSON")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		info, err := withSpinner("Checking for updates", update.CheckForUpdates)
		if err != nil || info == nil {
			return cliError(fmt.Sprintf("Could not check for updates (offline, or no releases yet). You have v%s.", update.Version), "Releases: "+update.ReleasesURL)
		}
		if asJSON {
			data, _ := json.MarshalIndent(info, "", "  ")
			stdout(string(data))
			return nil
		}
		stdout(update.FormatUpdateMessage(*info))
		return nil
	}
	return cmd
}
