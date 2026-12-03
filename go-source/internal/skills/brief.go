package skills

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"diffstudy-go/internal/git"
)

// CheckBriefID is the pre-merge check (review plus the audits the diff needs).
const CheckBriefID = "check"

// BriefOptions mirrors src/harness/brief.ts.
type BriefOptions struct {
	// SkillID is a skill id, command or label, or `check`.
	SkillID string
	RepoDir string
	Target  git.DiffTarget
	// Diffs is the diff to explain; nil (Project) for a whole-project brief.
	Diffs   []git.ParsedDiff
	Project bool
	Format  string
	Theme   string
	Focus   string
	// Include: Check only, audits to run even without a matching signal.
	Include       []string
	CommitSubject string
	// MaxDiffLines: rendered diff lines to inline; 0 means the brief budget.
	MaxDiffLines int
	// Delivery is cli (default) or mcp.
	Delivery string
	// Reserve: cli delivery only, reserve the destination now. The Web UI
	// leaves it off, since it builds briefs nobody may ever run.
	Reserve      bool
	ArtifactsDir string
	Platform     string
	Date         time.Time
}

// SkillBrief is what a calling agent reads to run a skill with its own model.
type SkillBrief struct {
	SkillID      string            `json:"skillId"`
	Title        string            `json:"title"`
	Label        string            `json:"label"`
	Scope        string            `json:"scope"`
	Format       string            `json:"format"`
	OutputPath   string            `json:"outputPath,omitempty"`
	OmittedFiles []git.OmittedFile `json:"omittedFiles"`
	Repo         string            `json:"repo"`
	Project      string            `json:"project"`
	Focus        string            `json:"focus,omitempty"`
	Include      []string          `json:"include,omitempty"`
	Text         string            `json:"text"`
}

func openCommand(platform, target string) string {
	switch platform {
	case "darwin":
		return fmt.Sprintf(`open "%s"`, target)
	case "windows", "win32":
		return fmt.Sprintf(`start "" "%s"`, target)
	}
	return fmt.Sprintf(`xdg-open "%s"`, target)
}

func resolveFormat(skillID, format string) string {
	switch skillID {
	case ExplainDiff:
		if format == "" {
			return "html"
		}
		return format
	case Anatomy:
		if format == "markdown" {
			return "markdown"
		}
		return "html"
	}
	return "markdown"
}

type deliveryContext struct {
	skillID, format, outputPath, label, repo, scope, focus, delivery, platform string
	project                                                                    bool
}

func jsonString(value string) string {
	data, _ := json.Marshal(value)
	return string(data)
}

func saveArgs(c deliveryContext, format string) string {
	args := []string{
		fmt.Sprintf(`skill: "%s"`, c.skillID),
		fmt.Sprintf(`label: "%s"`, c.label),
		fmt.Sprintf(`repo: "%s"`, c.repo),
		fmt.Sprintf(`scope: "%s"`, c.scope),
	}
	if c.focus != "" {
		args = append(args, "focus: "+jsonString(c.focus))
	}
	if format == "markdown" {
		args = append(args, `format: "markdown"`)
	}
	return strings.Join(args, ", ")
}

func deliverySection(c deliveryContext) string {
	research := "1. Read the code around the change (callers, tests, related modules) before writing."
	if c.project {
		research = "1. Read the project before writing: the README, the entry points, and the modules that matter for the focus."
	}
	if c.skillID == SocraticTutor {
		return "- Run the session in this chat. Ask exactly one question, then stop and wait for the answer.\n- Do not write files unless the user asks you to save the session state."
	}
	if c.format == "html" {
		var save, show string
		if c.delivery == "mcp" {
			save = q("2. Call ´save_artifact´ with " + saveArgs(c, "html") + ", and the complete HTML document as ´content´. It returns the saved path.")
			show = q("3. Show it. If you can render HTML artifacts, render the same document as an artifact. Otherwise call ´open_artifact´ with the path ´save_artifact´ returned.")
		} else {
			save = q("2. Write the complete HTML document to:\n   ´" + c.outputPath + "´\n   If a file already exists there, add -2, -3… before ´.html´ instead of overwriting it. If a sandbox blocks that path, write it to the system temp directory instead and tell the user where it is. Never write it inside the repository.")
			show = q("3. Show it. If you can render HTML in this app (an artifact, canvas, or preview tool), render that file. Otherwise run ´" + openCommand(c.platform, c.outputPath) + "´.")
		}
		return strings.Join([]string{research, save, show, "4. Reply with two or three sentences on what the explainer covers, and the file path. Do not paste the HTML into chat."}, "\n")
	}
	keep := q("If the report is long or the user wants to keep it, also save it to ´" + c.outputPath + "´ (if that file exists, add -2, -3… before the extension; never overwrite one).")
	if c.delivery == "mcp" {
		keep = q("If the report is long or the user wants to keep it, also call ´save_artifact´ with " + saveArgs(c, "markdown") + ".")
	}
	return strings.Join([]string{research, "2. Reply with the result in Markdown in this chat.", "3. " + keep}, "\n")
}

func projectTask(skillID, repoDir, focus, format, theme string) string {
	subject := "Cover the project as a whole: what it does, its main components, and how a request or piece of data moves through them."
	if focus != "" {
		subject = "Focus on: " + focus
	}
	output := "Produce clean Markdown."
	switch {
	case skillID == SocraticTutor:
		output = "Break the project into concrete subskills and start with the first diagnostic question only."
	case format == "html":
		themed := ""
		if skillID == Anatomy {
			if theme == "" {
				theme = "light"
			}
			themed = " in the **" + theme + "** theme"
		}
		output = "Produce one complete, self-contained HTML document" + themed + "."
	}
	return strings.Join([]string{
		q("There is no diff for this brief. Apply the skill below to the current code of the project at ´" + repoDir + "´."),
		"",
		subject,
		"",
		`Wherever the skill talks about "the change" or "the diff", treat the code as it is today as the subject: explain how it works rather than what changed. Start from the README and entry points, then read the modules that matter for the focus. Cite real files and symbols.`,
		"",
		output,
	}, "\n")
}

func subjectLine(scope string, diffs []git.ParsedDiff, project bool) string {
	if project {
		return scope + " (whole codebase, no diff)"
	}
	additions, deletions, unread := 0, 0, 0
	for _, d := range diffs {
		additions += d.Additions
		deletions += d.Deletions
		if d.ContentOmitted != "" {
			unread++
		}
	}
	base := fmt.Sprintf("%s: %d file(s), +%d -%d", scope, len(diffs), additions, deletions)
	if unread > 0 {
		return fmt.Sprintf(`%s, plus %d untracked file(s) DiffStudy did not read (see "Files left out"). Line counts are incomplete; read those files before you judge the change.`, base, unread)
	}
	// Only renames and mode changes have no lines.
	metadataOnly := len(diffs) > 0 && additions+deletions == 0
	for _, d := range diffs {
		if d.IsNew || d.IsDeleted || d.IsBinary || d.Untracked {
			metadataOnly = false
		}
	}
	if metadataOnly {
		return base + ". Renames or mode changes only: there is no changed code, so say that rather than inventing an explanation."
	}
	return base
}

const overrideNote = "The Deliver section above overrides anything below about where to save, what format to return, or returning only a document."

// NormalizeInclude maps ids, commands or labels to Check audit ids, in a stable order.
func NormalizeInclude(include []string) []string {
	ids := map[string]bool{}
	for _, value := range include {
		if e := ResolveSkill(value); e != nil {
			ids[e.ID] = true
		} else {
			ids[value] = true
		}
	}
	out := []string{}
	for _, id := range CheckSkills {
		if ids[id] {
			out = append(out, id)
		}
	}
	return out
}

func destinationFor(o BriefOptions, filename string, m ArtifactMetadata) string {
	dir := o.ArtifactsDir
	if dir == "" {
		dir = DefaultArtifactDir()
	}
	target := filepath.Join(dir, filename)
	if (o.Delivery != "" && o.Delivery != "cli") || !o.Reserve {
		return UniqueArtifactPath(target)
	}
	m.Source = "agent"
	m.CreatedAt = ISOTime(o.Date)
	return ReserveArtifactPath(target, m)
}

func briefBudget(n int) int {
	if n > 0 {
		return n
	}
	return git.BudgetBrief
}

func buildCheckBrief(o BriefOptions, base SkillBrief, header []string) (SkillBrief, error) {
	include := NormalizeInclude(o.Include)
	plan := PlanCheck(o.Diffs, include)
	type audit struct {
		entry *SkillEntry
		skill *SkillDefinition
	}
	audits := []audit{}
	for _, id := range plan.Run {
		skill, err := LoadSkill(id, "")
		if err != nil {
			return SkillBrief{}, err
		}
		audits = append(audits, audit{GetSkillEntry(id), skill})
	}
	outputPath := destinationFor(o, BuildArtifactFilename(CheckBriefID, base.Label, o.Date, "md"), ArtifactMetadata{
		Skill: CheckBriefID, Label: base.Label, Repo: base.Repo, Project: base.Project, Scope: base.Scope, Focus: base.Focus,
	})
	fitted := git.FitDiffsToBudget(o.Diffs, briefBudget(o.MaxDiffLines))
	target := git.DescribeTarget(o.Target)

	parts := "Code review"
	for _, a := range audits {
		parts += ", " + a.entry.Label
	}
	steps := []string{
		"1. Read the code around the change (callers, tests, related modules) before judging it.",
		q("2. Do a code review: correctness, edge cases, error handling, tests, and readability. Cite ´path:line´ for every finding."),
	}
	for i, a := range audits {
		steps = append(steps, fmt.Sprintf(`%d. Run the %s as described in "%s instructions" below, on this diff only.`, i+3, a.entry.Label, a.entry.Label))
	}
	steps = append(steps, fmt.Sprintf("%d. Reply in this chat with one section per part (%s). %s", len(audits)+3, parts, CheckCombinedVerdictInstruction))
	if o.Delivery == "mcp" {
		steps = append(steps, q(fmt.Sprintf(`%d. If the user wants to keep it, call ´save_artifact´ with skill: "check", label: "%s", repo: "%s", scope: "%s", format: "markdown".`, len(audits)+4, base.Label, base.Repo, base.Scope)))
	} else {
		steps = append(steps, q(fmt.Sprintf("%d. If the user wants to keep it, save the report to ´%s´.", len(audits)+4, outputPath)))
	}
	deliver := "## Deliver\n\n" + strings.Join(steps, "\n")
	if len(plan.Skipped) > 0 {
		skipped := make([]string, len(plan.Skipped))
		for i, s := range plan.Skipped {
			skipped[i] = fmt.Sprintf("%s (%s)", s.Label, strings.ToLower(s.Reason))
		}
		deliver += "\n\nSkipped, because the diff shows no sign of needing them: " + strings.Join(skipped, "; ") + ". Run them anyway only if the user asks."
	}

	sections := []string{
		strings.Join(append(append([]string{"# DiffStudy brief: Check (pre-merge)", ""}, header...), q("- Save to: ´"+outputPath+"´")), "\n"),
		deliver,
		git.FormatOmittedSection(fitted.Omitted, git.OmittedOptions{GitCommand: target.GitCommand, Repo: base.Repo, Heading: "Files left out of this brief"}),
	}
	for _, a := range audits {
		sections = append(sections, fmt.Sprintf("## %s instructions\n\n%s\n\n%s", a.entry.Label, overrideNote, a.skill.Body))
	}
	sections = append(sections, "## Diff\n\n"+formatter.ToMarkdown(fitted.Diffs))

	brief := base
	brief.SkillID, brief.Title, brief.Format, brief.OutputPath = CheckBriefID, "Check", "markdown", outputPath
	brief.OmittedFiles = nonNilOmitted(fitted.Omitted)
	brief.Include = include
	brief.Text = joinNonEmpty(sections...)
	return brief, nil
}

func nonNilOmitted(list []git.OmittedFile) []git.OmittedFile {
	if list == nil {
		return []git.OmittedFile{}
	}
	return list
}

// ErrCheckNeedsDiff is returned for a whole-project Check brief.
var ErrCheckNeedsDiff = errors.New("Check needs a diff. Choose local changes, --staged, --commit, or --base.")

// BuildSkillBrief builds a brief that lets a calling agent run a skill, or
// the pre-merge check, with its own model. No model call is made.
func BuildSkillBrief(o BriefOptions) (SkillBrief, error) {
	isCheck := strings.ToLower(strings.TrimSpace(o.SkillID)) == CheckBriefID
	var entry *SkillEntry
	if !isCheck {
		e, err := RequireSkill(o.SkillID)
		if err != nil {
			return SkillBrief{}, err
		}
		entry = e
	}
	if o.Delivery == "" {
		o.Delivery = "cli"
	}
	if o.Platform == "" {
		o.Platform = runtime.GOOS
	}
	if o.Date.IsZero() {
		o.Date = time.Now()
	}
	repo, _ := filepath.Abs(o.RepoDir)
	projectName := filepath.Base(repo)
	if projectName == "" || projectName == "." || projectName == string(filepath.Separator) {
		projectName = "project"
	}
	if isCheck && o.Project {
		return SkillBrief{}, ErrCheckNeedsDiff
	}

	target := git.TargetDescription{Scope: "Project " + projectName, Slug: "project"}
	if !o.Project {
		target = git.DescribeTarget(o.Target)
	}
	label := BuildArtifactLabel(projectName, target.Slug, o.Focus)
	header := []string{
		"DiffStudy prepared this brief without calling a model. You, the agent reading it, do the work with your own model and tools, then deliver it as described below.",
		"",
		q("- Repository: ´" + repo + "´"),
		"- Subject: " + subjectLine(target.Scope, o.Diffs, o.Project),
	}
	if o.CommitSubject != "" {
		header = append(header, "- Commit message: "+o.CommitSubject)
	}
	if o.Focus != "" {
		header = append(header, "- Focus: "+o.Focus)
	}
	base := SkillBrief{Label: label, Scope: target.Scope, OmittedFiles: []git.OmittedFile{}, Repo: repo, Project: projectName, Focus: o.Focus}
	if isCheck {
		return buildCheckBrief(o, base, header)
	}

	skillID := entry.ID
	format := resolveFormat(skillID, o.Format)
	theme := ""
	if skillID == Anatomy {
		theme = o.Theme
		if theme == "" {
			theme = "light"
		}
	}
	fitted := git.FitDiffsToBudget(o.Diffs, briefBudget(o.MaxDiffLines))
	omittedNote := git.FormatOmittedSection(fitted.Omitted, git.OmittedOptions{GitCommand: target.GitCommand, Repo: repo, Heading: "Files left out of this brief"})
	built, err := CreateSkillPrompt(skillID, fitted.Diffs, PromptOptions{Format: format, Theme: theme, Scope: target.Scope, Focus: o.Focus, Audience: "agent"})
	if err != nil {
		return SkillBrief{}, err
	}

	outputPath := ""
	if skillID != SocraticTutor {
		ext := "md"
		if format == "html" {
			ext = "html"
		}
		outputPath = destinationFor(o, BuildArtifactFilename(skillID, label, o.Date, ext), ArtifactMetadata{
			Skill: skillID, Label: label, Repo: repo, Project: projectName, Scope: target.Scope, Focus: o.Focus,
		})
	}
	outputLine := "Conversation in chat"
	if skillID != SocraticTutor {
		outputLine = "Markdown"
		if format == "html" {
			outputLine = "Self-contained HTML"
		}
		if theme != "" {
			outputLine += ", " + theme + " theme"
		}
	}

	context := deliveryContext{skillID: skillID, format: format, outputPath: outputPath, label: label, repo: repo, scope: target.Scope, focus: o.Focus, delivery: o.Delivery, platform: o.Platform, project: o.Project}
	task := built.UserPrompt
	if o.Project {
		task = projectTask(skillID, repo, o.Focus, format, theme)
	}
	head := append(append([]string{q("# DiffStudy brief: " + entry.Label + " (´" + skillID + "´)"), ""}, header...), "- Output: "+outputLine)
	if outputPath != "" {
		head = append(head, q("- Save to: ´"+outputPath+"´"))
	}
	text := joinNonEmpty(
		strings.Join(head, "\n"),
		"## Deliver\n\n"+deliverySection(context),
		omittedNote,
		"## Skill instructions\n\n"+overrideNote+"\n\n"+built.SystemPrompt,
		"## Task\n\n"+task,
	)

	brief := base
	brief.SkillID, brief.Title, brief.Format, brief.OutputPath = skillID, entry.Label, format, outputPath
	brief.OmittedFiles = nonNilOmitted(fitted.Omitted)
	brief.Text = text
	return brief, nil
}

// BriefCommandOptions shapes FormatBriefCommand.
type BriefCommandOptions struct {
	RepoArg      string
	Focus        string
	Format       string
	Theme        string
	Include      []string
	MaxDiffLines int
}

// FormatBriefCommand is `diffstudy [-C repo] brief <skill> [target] [options]`.
func FormatBriefCommand(skill string, target git.DiffTarget, o BriefCommandOptions) string {
	isCheck := strings.ToLower(strings.TrimSpace(skill)) == CheckBriefID
	name := skill
	if isCheck {
		name = CheckBriefID
	} else if e := ResolveSkill(skill); e != nil {
		name = e.Name
	}
	include := []string{}
	if isCheck {
		include = NormalizeInclude(o.Include)
	}
	parts := []string{git.FormatCLICommand("brief "+name, target, o.RepoArg)}
	if len(include) == len(CheckSkills) {
		parts = append(parts, "--all")
	} else if len(include) > 0 {
		names := make([]string, len(include))
		for i, id := range include {
			names[i] = id
			if e := GetSkillEntry(id); e != nil {
				names[i] = e.Name
			}
		}
		parts = append(parts, "--include "+strings.Join(names, ","))
	}
	if o.Format != "" {
		parts = append(parts, "--format "+o.Format)
	}
	if o.Theme != "" {
		parts = append(parts, "--theme "+o.Theme)
	}
	if o.MaxDiffLines > 0 && o.MaxDiffLines != git.BudgetBrief {
		parts = append(parts, fmt.Sprintf("--max-diff-lines %d", o.MaxDiffLines))
	}
	if o.Focus != "" {
		parts = append(parts, "--focus "+git.ShellQuote(o.Focus))
	}
	return strings.Join(parts, " ")
}
