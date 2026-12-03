package cli

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/fatih/color"
	"github.com/spf13/cobra"

	"diffstudy-go/internal/install"
	"diffstudy-go/internal/skills"
	"diffstudy-go/internal/update"
)

var doneVerbs = map[string]string{
	"installed":  "installed",
	"updated":    "updated",
	"linked":     "linked",
	"registered": "registered",
	"removed":    "removed",
	"unchanged":  "unchanged",
	"missing":    "not there",
	"not-found":  "not found",
	"skipped":    "skipped",
	"failed":     "failed",
}

var dryVerbs = map[string]string{
	"installed":  "would install",
	"updated":    "would update",
	"linked":     "would link",
	"registered": "would register",
	"removed":    "would remove",
}

var actionColors = map[string]func(a ...interface{}) string{
	"installed":  color.New(color.FgGreen).SprintFunc(),
	"updated":    color.New(color.FgGreen).SprintFunc(),
	"linked":     color.New(color.FgGreen).SprintFunc(),
	"registered": color.New(color.FgGreen).SprintFunc(),
	"removed":    color.New(color.FgYellow).SprintFunc(),
	"unchanged":  gray,
	"missing":    gray,
	"not-found":  gray,
	"skipped":    color.New(color.FgYellow).SprintFunc(),
	"failed":     color.New(color.FgRed).SprintFunc(),
}

func verbLabel(action string, dryRun bool) string {
	if dryRun {
		if label, ok := dryVerbs[action]; ok {
			return label
		}
	}
	if label, ok := doneVerbs[action]; ok {
		return label
	}
	return action
}

func verb(action string, dryRun bool) string {
	paint, ok := actionColors[action]
	if !ok {
		paint = color.New(color.FgWhite).SprintFunc()
	}
	return paint(verbLabel(action, dryRun))
}

func printSkillResults(results []install.SkillInstallResult, dryRun bool) {
	width := 9
	for _, r := range results {
		width = max(width, runeLen(verbLabel(r.Action, dryRun)))
	}
	for _, r := range results {
		detail := ""
		if r.Detail != "" {
			detail = gray(" " + r.Detail)
		}
		stdout(fmt.Sprintf("  %s%s %s: %s%s", verb(r.Action, dryRun), strings.Repeat(" ", width-runeLen(verbLabel(r.Action, dryRun))), r.Target.Label, r.Path, detail))
	}
}

func printMCPResults(results []install.MCPRegisterResult, dryRun bool) {
	width := 10
	for _, r := range results {
		width = max(width, runeLen(verbLabel(r.Action, dryRun)))
	}
	for _, r := range results {
		detail := ""
		if r.Detail != "" {
			detail = gray(" " + r.Detail)
		}
		stdout(fmt.Sprintf("  %s%s %s%s", verb(r.Action, dryRun), strings.Repeat(" ", width-runeLen(verbLabel(r.Action, dryRun))), r.Label, detail))
	}
}

func parseList(value string, allowed []string, what string) ([]string, error) {
	ids, unknown := []string{}, []string{}
	for _, part := range strings.Split(value, ",") {
		id := strings.TrimSpace(part)
		if id == "" {
			continue
		}
		ids = append(ids, id)
		if !contains(allowed, id) {
			unknown = append(unknown, id)
		}
	}
	if len(unknown) > 0 {
		return nil, cliError(fmt.Sprintf("Unknown %s: %s.", what, strings.Join(unknown, ", ")), fmt.Sprintf("Choose from %s.", strings.Join(allowed, ", ")))
	}
	return ids, nil
}

func chooseSkillTargets(target, dir string, all []install.SkillTarget, useDefaults bool) ([]install.SkillTarget, error) {
	var chosen []install.SkillTarget
	switch {
	case target != "":
		allowed := make([]string, len(all))
		for i, t := range all {
			allowed[i] = t.ID
		}
		ids, err := parseList(target, allowed, "target")
		if err != nil {
			return nil, err
		}
		for _, id := range ids {
			for _, t := range all {
				if t.ID == id {
					chosen = append(chosen, t)
				}
			}
		}
	case useDefaults:
		chosen = install.DefaultSkillTargets(all)
	default:
		chosen = append(chosen, all...)
	}
	if dir != "" {
		abs, _ := filepath.Abs(expandHome(dir))
		chosen = append(chosen, install.SkillTarget{ID: "custom", Label: "Custom directory", SkillsDir: abs, Detected: true})
	}
	return chosen, nil
}

func defaultPackPath() string {
	return filepath.Join(filepath.Dir(skills.DefaultArtifactDir()), "diffstudy-skill.zip")
}

func installedSkill() string {
	return install.RenderHarnessSkill(install.RenderOptions{Version: update.Version, CLICommand: install.ResolveCLICommand(install.ResolveLaunchCommand(), nil)})
}

func mcpOnlySkill() string {
	return install.RenderHarnessSkill(install.RenderOptions{Version: update.Version, Variant: "mcp"})
}

// mcpFlag is `--mcp [apps]`: a bare flag means every app.
type mcpFlag struct {
	set  bool
	apps string
}

func (m *mcpFlag) String() string { return m.apps }
func (m *mcpFlag) Type() string   { return "apps" }
func (m *mcpFlag) Set(raw string) error {
	m.set = true
	if raw != "true" {
		m.apps = raw
	}
	return nil
}

func addMCPFlag(cmd *cobra.Command, usage string) *mcpFlag {
	m := &mcpFlag{}
	cmd.Flags().Var(m, "mcp", usage)
	cmd.Flags().Lookup("mcp").NoOptDefVal = "true"
	return m
}

// args is the command's Args check. Like commander's `--mcp [apps]`, a bare
// --mcp takes the next word as its apps (`--mcp claude-desktop`); cobra only
// binds an optional value written as `--mcp=claude-desktop`.
func (m *mcpFlag) args(cmd *cobra.Command, args []string) error {
	if len(args) == 1 && m.set && m.apps == "" {
		m.apps = args[0]
		return nil
	}
	return cobra.NoArgs(cmd, args)
}

func (m *mcpFlag) targets() ([]string, error) {
	if m.apps == "" {
		return nil, nil
	}
	return parseList(m.apps, install.MCPTargetIDs, "MCP app")
}

func harnessCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "harness",
		Short: "Let Claude Code, Codex, Cursor, Claude Desktop and other AI apps use DiffStudy",
		Args:  cobra.NoArgs,
		RunE:  func(cmd *cobra.Command, args []string) error { return cmd.Help() },
	}
	cmd.AddCommand(harnessInstallCmd(), harnessStatusCmd(), harnessUninstallCmd(), harnessPackCmd())
	return cmd
}

func harnessInstallCmd() *cobra.Command {
	var target, dir string
	var copyFlag, force, dryRun bool
	cmd := &cobra.Command{
		Use:   "install",
		Short: "Install the diffstudy skill into your AI apps (and optionally register the MCP server)",
		Args:  cobra.NoArgs,
	}
	cmd.Flags().StringVarP(&target, "target", "t", "", "Skill targets, comma-separated: agents, claude-code, cursor (default: the apps found)")
	cmd.Flags().StringVar(&dir, "dir", "", "Also install into this skills directory, e.g. a project's .claude/skills")
	mcp := addMCPFlag(cmd, fmt.Sprintf("Also register the MCP server: %s (default: all found)", strings.Join(install.MCPTargetIDs, ", ")))
	cmd.Args = mcp.args
	cmd.Flags().BoolVar(&copyFlag, "copy", false, "Copy the skill into every target instead of symlinking to one copy")
	cmd.Flags().BoolVar(&force, "force", false, "Replace an existing skill or MCP entry named diffstudy")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "Show what would change without writing anything")
	examples(cmd, "diffstudy harness install --dry-run", "diffstudy harness install --mcp claude-desktop")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		launch := install.ResolveLaunchCommand()
		targets, err := chooseSkillTargets(target, dir, install.GetSkillTargets("", nil), true)
		if err != nil {
			return err
		}
		mcpTargets, err := mcp.targets()
		if err != nil {
			return err
		}
		heading := "Installing the diffstudy skill"
		if dryRun {
			heading = "Dry run: nothing is written"
		}
		stdout(cyan("🧩 " + heading + "\n"))
		results := install.InstallHarnessSkill(install.InstallOptions{Targets: targets, Content: installedSkill(), Force: force, DryRun: dryRun, Copy: copyFlag})
		printSkillResults(results, dryRun)
		allSkipped := len(results) > 0
		for _, r := range results {
			allSkipped = allSkipped && r.Action == "skipped"
		}

		if !dryRun && !allSkipped {
			zip, err := install.PackHarnessSkill(defaultPackPath(), mcpOnlySkill())
			if err != nil {
				return err
			}
			stdout(gray(fmt.Sprintf("\n  Claude Desktop / claude.ai: upload %s in Settings → Capabilities → Skills.", zip)))
		}

		var mcpResults []install.MCPRegisterResult
		if mcp.set {
			heading := "Registering the MCP server"
			if dryRun {
				heading = "MCP server (dry run)"
			}
			stdout(cyan(fmt.Sprintf("\n🔌 %s: %s\n", heading, strings.Join(append(append([]string{}, launch...), "serve", "--mcp"), " "))))
			mcpResults = install.RegisterMCPServer(install.RegisterOptions{Launch: launch, Targets: mcpTargets, Force: force, DryRun: dryRun})
			printMCPResults(mcpResults, dryRun)
			if !dryRun {
				stdout(gray("\n  Restart apps that were open so they pick up the new server."))
			}
		} else if !allSkipped {
			stdout(gray("  Apps without a shell (Claude Desktop) also need the MCP server: diffstudy harness install --mcp"))
		}

		mcpChanged := false
		for _, r := range mcpResults {
			mcpChanged = mcpChanged || r.Action == "registered" || r.Action == "updated" || r.Action == "unchanged"
		}
		if allSkipped && !mcpChanged {
			stderr(red("\nNothing was installed: every target already has a different skill named diffstudy."))
			stderr(gray("Replace it with --force, or pick other targets with --target or --dir."))
			return exitCode(1)
		}
		if dryRun {
			stdout(gray("\nRun it again without --dry-run to apply."))
			return nil
		}
		stdout(gray("\nTry it: ask your agent to \"use diffstudy to explain my changes\" or \"is this branch safe to merge?\"."))
		return nil
	}
	return cmd
}

func harnessStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show where the diffstudy skill and MCP server are installed",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			content := installedSkill()
			targets := install.GetSkillTargets("", nil)
			statuses := map[string]string{}
			for _, t := range targets {
				statuses[t.ID] = install.GetSkillStatus(t.SkillsDir, content)
			}
			claudeHasIt := statuses["claude-code"] == "current" || statuses["claude-code"] == "outdated"

			stdout(cyan("🧩 Skill\n"))
			anyOutdated := false
			for _, t := range targets {
				status := statuses[t.ID]
				paint := gray
				switch status {
				case "current":
					paint = green
				case "outdated":
					paint, anyOutdated = yellow, true
				}
				note := ""
				if t.ID == "cursor" && status == "missing" && claudeHasIt {
					note = gray(" (covered: Cursor also reads ~/.claude/skills)")
				} else if !t.Detected && status == "missing" {
					note = gray(" (app not found)")
				}
				stdout(fmt.Sprintf("  %s %s: %s%s", paint(padRight(status, 9)), t.Label, filepath.Join(t.SkillsDir, "diffstudy"), note))
			}
			if anyOutdated {
				stdout(gray("\n  Update with: diffstudy harness install"))
			}

			stdout(cyan("\n🔌 MCP server\n"))
			for _, s := range install.GetMCPStatus(install.DefaultMCPEnvironment(), nil, "files") {
				paint := gray
				if s.State == "registered" {
					paint = green
				}
				detail := ""
				if s.Detail != "" {
					detail = gray(" " + s.Detail)
				}
				stdout(fmt.Sprintf("  %s %s%s", paint(padRight(s.State, 10)), s.Label, detail))
			}
			stdout(gray("\nLibrary: " + skills.DefaultArtifactDir()))
			return nil
		},
	}
}

func harnessUninstallCmd() *cobra.Command {
	var target, dir string
	var dryRun bool
	cmd := &cobra.Command{
		Use:   "uninstall",
		Short: "Remove the diffstudy skill (and optionally the MCP server) from your AI apps",
		Args:  cobra.NoArgs,
	}
	cmd.Flags().StringVarP(&target, "target", "t", "", "Skill targets, comma-separated: agents, claude-code, cursor (default: all)")
	cmd.Flags().StringVar(&dir, "dir", "", "Also remove it from this skills directory")
	mcp := addMCPFlag(cmd, fmt.Sprintf("Also unregister the MCP server: %s (default: all)", strings.Join(install.MCPTargetIDs, ", ")))
	cmd.Args = mcp.args
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "Show what would change without writing anything")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		mcpTargets, err := mcp.targets()
		if err != nil {
			return err
		}
		if dryRun {
			stdout(cyan("🧩 Dry run: nothing is removed\n"))
		}
		targets, err := chooseSkillTargets(target, dir, install.GetSkillTargets("", nil), false)
		if err != nil {
			return err
		}
		results := install.UninstallHarnessSkill(targets, dryRun)
		printSkillResults(results, dryRun)
		if mcp.set {
			stdout("")
			printMCPResults(install.UnregisterMCPServer(install.UnregisterOptions{Targets: mcpTargets, DryRun: dryRun}), dryRun)
		}
		allMissing, noneRemoved := len(results) > 0, len(results) > 0
		for _, r := range results {
			allMissing = allMissing && r.Action == "missing"
			noneRemoved = noneRemoved && (r.Action == "skipped" || r.Action == "missing")
		}
		if allMissing {
			stdout(gray("\nThe diffstudy skill is not installed in any of these places."))
		} else if noneRemoved {
			stderr(red("\nNothing was removed: the skills named diffstudy here are not DiffStudy's."))
			return exitCode(1)
		}
		return nil
	}
	return cmd
}

func harnessPackCmd() *cobra.Command {
	var out string
	cmd := &cobra.Command{
		Use:   "pack",
		Short: "Write the skill as a zip for Claude Desktop or claude.ai (MCP-only: it reaches DiffStudy through the MCP server)",
		Args:  cobra.NoArgs,
	}
	cmd.Flags().StringVarP(&out, "out", "o", defaultPackPath(), "Where to write the zip")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		zip, err := install.PackHarnessSkill(expandHome(out), mcpOnlySkill())
		if err != nil {
			return err
		}
		stdout(zip)
		stderr(gray("Upload it in Claude Desktop or claude.ai under Settings → Capabilities → Skills."))
		stderr(gray("Then connect the MCP server so the skill can reach DiffStudy: diffstudy harness install --mcp claude-desktop"))
		return nil
	}
	return cmd
}
