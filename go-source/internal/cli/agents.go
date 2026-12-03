package cli

import (
	"fmt"
	"strings"

	"github.com/spf13/cobra"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/skills"
)

func briefCmd() *cobra.Command {
	var focus string
	var toStdout, all bool
	var include []string
	cmd := &cobra.Command{
		Use:   "brief <skill>",
		Short: "Write a brief so your AI app builds the result with its own model (DiffStudy calls no model)",
		Args:  cobra.ExactArgs(1),
	}
	target := addTargetFlags(cmd, true)
	format := addChoice(cmd, "format", "", "", []string{"html", "markdown", "notion"}, "study: html, markdown or notion; diagram: html or markdown")
	theme := addChoice(cmd, "theme", "", "", []string{"light", "dark"}, "diagram: light or dark")
	cmd.Flags().StringVar(&focus, "focus", "", "The question or area to center the result on")
	maxLines := addCount(cmd, "max-diff-lines", "", git.BudgetBrief, 0, "Diff lines to inline before leaving files out (0 = no limit)")
	cmd.Flags().BoolVar(&toStdout, "stdout", false, "Print the whole brief instead of writing it to a file")
	cmd.Flags().BoolVar(&all, "all", false, "check: include every audit, even when the diff shows no sign of needing it")
	cmd.Flags().StringArrayVar(&include, "include", nil, "check: audits to include anyway, comma-separated (security-check,state-check)")
	afterHelp(cmd, strings.Join([]string{
		"",
		fmt.Sprintf("Skills: %s, or check (review plus the audits the diff needs, with a verdict).", skills.DescribeSkillNames()),
		"",
		"Examples:",
		"  diffstudy brief study --base main",
		"  diffstudy brief check --staged",
		`  diffstudy brief diagram --project --focus "request routing"`,
	}, "\n"))
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		skill := args[0]
		isCheck := strings.ToLower(strings.TrimSpace(skill)) == skills.CheckBriefID
		if !isCheck && skills.ResolveSkill(skill) == nil {
			return cliError(fmt.Sprintf("Unknown skill '%s'.", skill), fmt.Sprintf("Use one of: %s, or check.", skills.DescribeSkillNames()))
		}
		requested := []string{}
		for _, value := range include {
			for _, part := range strings.Split(value, ",") {
				if part = strings.TrimSpace(part); part != "" {
					requested = append(requested, part)
				}
			}
		}
		if !isCheck && (all || len(requested) > 0) {
			parsed, err := target.parse()
			if err != nil {
				return err
			}
			return cliError("--all and --include only apply to brief check.", fmt.Sprintf("Try: %s --all", cliCommand("brief check", parsed)))
		}
		audits := []string{}
		if all {
			audits = append(audits, skills.CheckSkills...)
		} else {
			for _, value := range requested {
				entry := skills.ResolveSkill(value)
				if entry == nil || !contains(skills.CheckSkills, entry.ID) {
					return cliError(fmt.Sprintf("'%s' is not one of Check's audits.", value), "Use security-check or state-check, or --all for both.")
				}
				audits = append(audits, entry.ID)
			}
		}
		loaded, err := loadTarget(target, false)
		if err != nil {
			return err
		}
		commitSubject := ""
		if loaded.resolved.Kind == git.TargetCommit && loaded.resolved.Compare == "" {
			commitSubject = loaded.extractor.GetCommitSubject(loaded.resolved.Commit)
		}
		budget := maxLines.value
		if budget == 0 {
			budget = skills.NoLimit
		}
		var diffs []git.ParsedDiff
		if loaded.target.Kind != git.TargetProject {
			diffs = loaded.diffs
		}
		brief, err := skills.BuildSkillBrief(skills.BriefOptions{
			SkillID:       skill,
			RepoDir:       loaded.repoDir,
			Target:        loaded.resolved,
			Diffs:         diffs,
			Project:       loaded.target.Kind == git.TargetProject,
			Format:        format.value,
			Theme:         theme.value,
			Focus:         focus,
			CommitSubject: commitSubject,
			MaxDiffLines:  budget,
			Delivery:      "cli",
			Reserve:       true,
			Include:       audits,
		})
		if err != nil {
			return err
		}
		if toStdout {
			stdout(brief.Text)
			return nil
		}
		briefPath, err := skills.WriteBriefFile(brief, "")
		if err != nil {
			return err
		}
		stdout(skills.FormatBriefSummary(brief, briefPath, loaded.target, skills.BriefCommandOptions{
			RepoArg:      repoFlag,
			Format:       format.value,
			Theme:        theme.value,
			MaxDiffLines: budget,
		}))
		return nil
	}
	return cmd
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

func suggestCmd() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "suggest", Short: "Which skills this diff calls for, with evidence (no model call)", Args: cobra.NoArgs}
	target := addTargetFlags(cmd, false)
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print JSON")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		loaded, err := loadTarget(target, false)
		if err != nil {
			return err
		}
		mode := skills.SkillsBackgroundMode()
		if mode == "off" {
			mode = "suggest"
		}
		type suggestion struct {
			skills.SkillSuggestion
			name, run, brief string
		}
		list := []suggestion{}
		for _, s := range skills.SuggestSkills(loaded.diffs, mode) {
			name := s.SkillID
			if e := skills.ResolveSkill(s.SkillID); e != nil {
				name = e.Name
			}
			list = append(list, suggestion{s, name, cliCommand(name, loaded.target), cliCommand("brief "+name, loaded.target)})
		}
		if asJSON {
			items := make([]jsonx.Obj, len(list))
			for i, s := range list {
				evidence := s.Evidence
				if evidence == nil {
					evidence = []string{}
				}
				items[i] = jsonx.Obj{
					{Key: "kind", Value: s.Kind},
					{Key: "skillId", Value: s.SkillID},
					{Key: "reason", Value: s.Reason},
					{Key: "evidence", Value: evidence},
					{Key: "label", Value: s.Label},
					{Key: "icon", Value: s.Icon},
					{Key: "autoRun", Value: s.AutoRun},
					{Key: "name", Value: s.name},
					{Key: "run", Value: s.run},
					{Key: "brief", Value: s.brief},
				}
			}
			stdout(jsonx.Indent(jsonx.Obj{{Key: "scope", Value: loaded.scope}, {Key: "suggestions", Value: items}}))
			return nil
		}
		if len(list) == 0 {
			stdout(
				fmt.Sprintf("Nothing in %s calls for a specific skill.", loaded.subject),
				"Explain it: "+cliCommand("explain", loaded.target),
				"For your AI app: "+cliCommand("brief study", loaded.target),
			)
			return nil
		}
		stdout(fmt.Sprintf("Suggested for %s:\n", loaded.subject))
		for _, s := range list {
			stdout(fmt.Sprintf("%s %s: %s", s.Icon, bold(s.Label), s.Reason))
			if len(s.Evidence) > 0 {
				stdout(gray("  Evidence: " + strings.Join(s.Evidence, ", ")))
			}
			stdout("  Run: "+s.run, "  For your AI app: "+s.brief)
		}
		return nil
	}
	return cmd
}

func describeSkillEntry(e skills.SkillEntry) jsonx.Obj {
	var kind any = jsonx.Null{}
	if e.ArtifactKind != nil {
		kind = *e.ArtifactKind
	}
	return jsonx.Obj{
		{Key: "id", Value: e.ID},
		{Key: "label", Value: e.Label},
		{Key: "icon", Value: e.Icon},
		{Key: "summary", Value: e.Summary},
		{Key: "name", Value: e.Name},
		{Key: "command", Value: e.Command},
		{Key: "artifactKind", Value: kind},
		{Key: "goal", Value: e.Goal},
		{Key: "output", Value: e.Output},
		{Key: "cost", Value: e.Cost},
		{Key: "background", Value: e.Background},
	}
}

func skillsCmd() *cobra.Command {
	var raw, asJSON bool
	cmd := &cobra.Command{Use: "skills [name]", Short: "List the skills, or show one", Args: cobra.MaximumNArgs(1)}
	cmd.Flags().BoolVar(&raw, "raw", false, "With a name: print the skill's SKILL.md")
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print JSON")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		if len(args) > 0 {
			entry, err := skills.RequireSkill(args[0])
			if err != nil {
				return err
			}
			skill, err := skills.LoadSkill(entry.ID, "")
			if err != nil {
				return err
			}
			if raw {
				stdout(skill.Raw)
				return nil
			}
			references := skill.References
			if references == nil {
				references = []string{}
			}
			if asJSON {
				stdout(jsonx.Indent(describeSkillEntry(*entry).Set("skillFile", skill.SkillFile).Set("references", references)))
				return nil
			}
			output := "conversation"
			if entry.Output == "html" {
				output = "HTML, saved to the library"
			} else if entry.ArtifactKind != nil {
				output = "Markdown"
			}
			stdout(
				fmt.Sprintf("%s %s", entry.Icon, bold(entry.Label)),
				entry.Summary,
				"",
				fmt.Sprintf("Run it:          diffstudy %s   (slash command: %s)", entry.Name, entry.Command),
				"For your AI app: diffstudy brief "+entry.Name,
				gray(fmt.Sprintf("Id: %s · Output: %s", entry.ID, output)),
				gray("Skill file: "+skill.SkillFile),
			)
			if len(references) > 0 {
				stdout(gray("References: " + strings.Join(references, ", ")))
			}
			return nil
		}
		if asJSON {
			list := make([]jsonx.Obj, len(skills.SkillRegistry))
			for i, e := range skills.SkillRegistry {
				list[i] = describeSkillEntry(e)
			}
			stdout(jsonx.Indent(list))
			return nil
		}
		header := []string{"Skill", "Command", "Id", "What you get"}
		rows := [][]string{}
		for _, e := range skills.SkillRegistry {
			rows = append(rows, []string{e.Label, "diffstudy " + e.Name, e.ID, e.Summary})
		}
		widths := make([]int, len(header))
		for c, title := range header {
			widths[c] = runeLen(title)
			for _, row := range rows {
				widths[c] = max(widths[c], runeLen(row[c]))
			}
		}
		line := func(cells []string) string {
			out := make([]string, len(cells))
			for c, cell := range cells {
				if c == len(cells)-1 {
					out[c] = cell
				} else {
					out[c] = padRight(cell, widths[c])
				}
			}
			return strings.Join(out, "  ")
		}
		stdout(gray(line(header)))
		for _, row := range rows {
			stdout(line(row))
		}
		stdout(
			gray("\nAlso: diffstudy check (review plus the checks the diff needs, with a verdict) and diffstudy ask \"<question>\"."),
			gray("Details: diffstudy skills <name> · For your AI app: diffstudy brief <name>"),
		)
		return nil
	}
	return cmd
}
