package cli

import (
	"bufio"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/install"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
)

var formatter = git.NewDiffFormatter()

// modelOptions are the flags of the commands that call a model.
type modelOptions struct {
	target      *targetFlags
	printPrompt bool
	focus       string
	save        bool
	out         string
	open        bool
	format      *choiceFlag
	theme       *choiceFlag
	once        bool
	json        bool
	all         bool
}

func (o *modelOptions) formatValue() string {
	if o.format == nil {
		return ""
	}
	return o.format.value
}

func (o *modelOptions) themeValue() string {
	if o.theme == nil {
		return ""
	}
	return o.theme.value
}

func addModelFlags(cmd *cobra.Command) *modelOptions {
	o := &modelOptions{target: addTargetFlags(cmd, false)}
	cmd.Flags().BoolVar(&o.printPrompt, "print-prompt", false, "Print the prompt instead of calling a model (for any AI app)")
	return o
}

func libraryMetadata(loaded *loadedTarget, cfg config.Config, focus string) (string, *skills.ArtifactMetadata) {
	label := skills.BuildArtifactLabel(loaded.project, git.DescribeTarget(loaded.resolved).Slug, focus)
	return label, &skills.ArtifactMetadata{
		Repo:    loaded.repoDir,
		Project: loaded.project,
		Scope:   loaded.scope,
		Focus:   focus,
		Source:  "diffstudy",
		Model:   config.ModelLabel(cfg),
	}
}

// saveMarkdown saves a Markdown result when asked, with the same message as every other save.
func saveMarkdown(skillID, content string, loaded *loadedTarget, cfg config.Config, o *modelOptions, focus string) error {
	if !o.save && o.out == "" {
		return nil
	}
	label, metadata := libraryMetadata(loaded, cfg, focus)
	saved, err := skills.SaveSkillArtifact(skills.SaveOptions{SkillID: skillID, Content: content, Extension: "md", Label: label, OutPath: expandHome(o.out), Metadata: metadata})
	if err != nil {
		return err
	}
	stderr(formatSavedLines(saved, o.out == "")...)
	return nil
}

// ---------------------------------------------------------------------------
// Skills and check

type routeInfo struct{ matched string }

func skillFormat(entry *skills.SkillEntry, o *modelOptions) string {
	switch entry.ID {
	case skills.ExplainDiff:
		if f := o.formatValue(); f != "" {
			return f
		}
		return "html"
	case skills.VisualizeDiff:
		if o.formatValue() == "markdown" {
			return "markdown"
		}
		return "html"
	}
	return "markdown"
}

func runSkillCommand(entry *skills.SkillEntry, o *modelOptions, focus string, route *routeInfo) error {
	loaded, err := loadTarget(o.target, false)
	if err != nil {
		return err
	}
	format := skillFormat(entry, o)
	theme := ""
	if entry.ID == skills.VisualizeDiff {
		theme = o.themeValue()
		if theme == "" {
			theme = "light"
		}
	}
	promptOptions := skills.PromptOptions{Format: format, Theme: theme, Scope: loaded.scope, Focus: focus}

	if o.printPrompt {
		fitted := git.FitDiffsToBudget(loaded.diffs, git.BudgetModel)
		promptOptions.OmittedNote = git.FormatOmittedSection(fitted.Omitted, git.OmittedOptions{Heading: "Files left out of this prompt"})
		built, err := skills.CreateSkillPrompt(entry.ID, fitted.Diffs, promptOptions)
		if err != nil {
			return err
		}
		printPrompt(built.SystemPrompt, built.UserPrompt)
		return nil
	}

	matched := ""
	if route != nil {
		matched = fmt.Sprintf("Matched %s, not run.", entry.Label)
	}
	cfg, err := requireProvider(skills.FormatBriefCommand(entry.ID, loaded.target, skills.BriefCommandOptions{
		RepoArg: repoFlag, Focus: focus, Format: o.formatValue(), Theme: o.themeValue(),
	}), matched)
	if err != nil {
		return err
	}
	if route != nil {
		stderr(gray(fmt.Sprintf("↳ Answered with %s (matched \"%s\")", entry.Label, route.matched)))
	}
	if entry.ID == skills.SocraticTutor {
		return runQuiz(loaded, cfg, o, focus)
	}

	result, err := withSpinner(fmt.Sprintf("%s on %s", entry.Label, loaded.subject), func() (skills.SkillRunResult, error) {
		return skills.RunSkillOnDiffs(llm.NewClient(cfg), entry.ID, loaded.diffs, skills.RunOptions{PromptOptions: promptOptions})
	})
	if err != nil {
		return err
	}

	if format != "html" {
		stdout(result.Content)
		if err := saveMarkdown(entry.ID, result.Content, loaded, cfg, o, focus); err != nil {
			return err
		}
		printResultProvenance(cfg, result)
		return nil
	}
	if result.HTML == "" {
		stdout(result.Content)
		printResultProvenance(cfg, result)
		return cliError("The model did not return an HTML document, so nothing was saved.", "Run it again, or try --format markdown.")
	}
	label, metadata := libraryMetadata(loaded, cfg, focus)
	saved, err := skills.SaveSkillArtifact(skills.SaveOptions{SkillID: entry.ID, Content: result.HTML, Extension: "html", Label: label, OutPath: expandHome(o.out), Metadata: metadata})
	if err != nil {
		return err
	}
	stdout(formatSavedLines(saved, o.out == "")...)
	printResultProvenance(cfg, result)
	if o.open {
		install.OpenInBrowser(saved)
	}
	return nil
}

func runQuiz(loaded *loadedTarget, cfg config.Config, o *modelOptions, focus string) error {
	client := llm.NewClient(cfg)
	history := []llm.ChatMessage{}
	turn := func(message string) error {
		result, err := withSpinner("Thinking", func() (skills.SkillRunResult, error) {
			return skills.RunSkillOnDiffs(client, skills.SocraticTutor, loaded.diffs, skills.RunOptions{
				PromptOptions: skills.PromptOptions{Format: "markdown", Scope: loaded.scope, Focus: focus},
				History:       append([]llm.ChatMessage{}, history...),
				Message:       message,
			})
		})
		if err != nil {
			return err
		}
		if message != "" {
			history = append(history, llm.ChatMessage{Role: "user", Content: message})
		}
		history = append(history, llm.ChatMessage{Role: "assistant", Content: result.Content})
		stdout(result.Content + "\n")
		printResultProvenance(cfg, result)
		return nil
	}

	stderr(cyan("🎓 Quiz me on " + loaded.subject))
	if err := turn(""); err != nil {
		return err
	}
	if o.once || !isTerminal(os.Stdin) {
		if o.once {
			stderr(gray("Ran one turn (--once)."))
		} else {
			stderr(gray(fmt.Sprintf("Ran one turn: there is no terminal to answer in. Run %s in a terminal to keep going.", cliCommand("quiz", loaded.target))))
		}
		return nil
	}

	stderr(gray("Answer in your own words. \"harder\", \"easier\", \"just tell me\" and \"show progress\" work too; \"exit\" stops.\n"))
	type readResult struct {
		line string
		err  error
	}
	lines := make(chan readResult)
	go func() {
		reader := bufio.NewReader(os.Stdin)
		for {
			line, err := reader.ReadString('\n')
			lines <- readResult{line, err}
			if err != nil {
				return
			}
		}
	}()
	for {
		fmt.Print(cyan("You > "))
		// Ctrl-C at the prompt stops the quiz with the usual 130 and Ctrl-D stops
		// it like "exit". While a turn runs, Ctrl-C keeps its default.
		interrupts := make(chan os.Signal, 1)
		signal.Notify(interrupts, os.Interrupt)
		var read readResult
		select {
		case read = <-lines:
			signal.Stop(interrupts)
		case <-interrupts:
			signal.Stop(interrupts)
			stdout("")
			return exitCode(130)
		}
		answer := strings.TrimSpace(read.line)
		if answer != "" {
			switch strings.ToLower(answer) {
			case "exit", "quit", "/exit", "q":
				return nil
			}
			stdout("")
			if err := turn(answer); err != nil {
				// One failed turn should not end the quiz: the answer was not added
				// to the history, so sending it again picks up from here.
				printError(err)
				stderr(gray("Your answer was not sent. Send it again, or \"exit\" to stop.\n"))
			}
		}
		if read.err != nil {
			stdout("")
			return nil
		}
	}
}

func printCheckPrompts(diffs []git.ParsedDiff, scope string, run []string) error {
	fitted := git.FitDiffsToBudget(diffs, git.BudgetModel)
	omittedNote := git.FormatOmittedSection(fitted.Omitted, git.OmittedOptions{Heading: "Files left out of this prompt"})
	review := []string{llm.CreateReviewPrompt(formatter, fitted.Diffs)}
	if omittedNote != "" {
		review = append(review, omittedNote)
	}
	review = append(review, skills.CheckVerdictInstruction)
	parts := []string{"# Code review\n\n" + llm.SystemPrompt + "\n\n---\n\n" + strings.Join(review, "\n\n")}
	for _, id := range run {
		built, err := skills.CreateSkillPrompt(id, fitted.Diffs, skills.PromptOptions{Format: "markdown", Scope: scope, OmittedNote: omittedNote})
		if err != nil {
			return err
		}
		label := id
		if e := skills.GetSkillEntry(id); e != nil {
			label = e.Label
		}
		parts = append(parts, "# "+label+"\n\n"+built.SystemPrompt+"\n\n---\n\n"+built.UserPrompt)
	}
	stdout(strings.Join(parts, "\n\n=====\n\n"))
	return nil
}

func runCheckCommand(o *modelOptions, route *routeInfo) error {
	loaded, err := loadTarget(o.target, false)
	if err != nil {
		return err
	}
	include := []string{}
	if o.all {
		include = append(include, skills.CheckSkills...)
	}
	plan := skills.PlanCheck(loaded.diffs, include)
	if o.printPrompt {
		return printCheckPrompts(loaded.diffs, loaded.scope, plan.Run)
	}

	matched := ""
	if route != nil {
		matched = "Matched Check, not run."
	}
	cfg, err := requireProvider(skills.FormatBriefCommand(skills.CheckBriefID, loaded.target, skills.BriefCommandOptions{RepoArg: repoFlag, Include: include}), matched)
	if err != nil {
		return err
	}
	if route != nil {
		stderr(gray(fmt.Sprintf("↳ Answered with Check (matched \"%s\")", route.matched)))
	}
	planned := []string{"Code review"}
	for _, id := range plan.Run {
		label := id
		if e := skills.GetSkillEntry(id); e != nil {
			label = e.Label
		}
		planned = append(planned, label)
	}
	stderr(cyan(fmt.Sprintf("Checking %s: %s", loaded.subject, strings.Join(planned, ", "))))
	for _, skipped := range plan.Skipped {
		stderr(gray(fmt.Sprintf("  Skipping %s: %s (--all runs it anyway)", skipped.Label, strings.ToLower(skipped.Reason))))
	}

	started := time.Now()
	parts := "parts"
	if len(planned) == 1 {
		parts = "part"
	}
	spin := newSpinner(fmt.Sprintf("Running %d %s", len(planned), parts))
	result := skills.RunCheck(llm.NewClient(cfg), loaded.diffs, skills.CheckOptions{
		Scope:   loaded.scope,
		Include: include,
		OnSectionDone: func(section skills.CheckSection, done, total int) {
			mark, failed, cached := green("✓"), "", ""
			if section.Error {
				mark, failed = red("✗"), " failed"
			}
			if section.Cached {
				cached = gray(" (cached)")
			}
			spin.log(fmt.Sprintf("  %s %s%s%s %s", mark, section.Label, failed, cached, gray(fmt.Sprintf("%d/%d", done, total))))
		},
	})
	spin.end()

	report := skills.FormatCheckResult(result)
	if o.json {
		var verdict, level any
		if result.Verdict != "" {
			verdict = result.Verdict
		} else {
			verdict = jsonx.Null{}
		}
		if result.Level != "" {
			level = result.Level
		} else {
			level = jsonx.Null{}
		}
		incomplete := result.Incomplete
		if incomplete == nil {
			incomplete = []string{}
		}
		stdout(jsonx.Indent(jsonx.Obj{
			{Key: "scope", Value: loaded.scope},
			{Key: "verdict", Value: verdict},
			{Key: "verdictLevel", Value: level},
			{Key: "incomplete", Value: incomplete},
			{Key: "sections", Value: result.Sections},
			{Key: "skipped", Value: result.Skipped},
		}))
	} else {
		stdout(report)
	}
	allCached, allFailed := true, true
	for _, s := range result.Sections {
		allCached = allCached && s.Cached
		allFailed = allFailed && s.Error
	}
	// A check where every part failed has nothing worth keeping (the Web UI agrees).
	if !allFailed {
		if err := saveMarkdown(skills.CheckBriefID, report, loaded, cfg, o, ""); err != nil {
			return err
		}
	} else if o.save || o.out != "" {
		stderr(yellow("Not saved: every part of the check failed."))
	}
	printProvenance(cfg, allCached, nil, time.Since(started).Milliseconds())
	if allFailed {
		return exitCode(1)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Commands

func explainCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "explain", Short: "Explain what changed and why, in the terminal"}
	o := addModelFlags(cmd)
	cmd.Flags().BoolVar(&o.save, "save", false, "Save the explanation to the library")
	cmd.Flags().StringVarP(&o.out, "out", "o", "", "Write the explanation to this file")
	examples(cmd, "diffstudy explain", "diffstudy explain --commit HEAD", "diffstudy explain --base main --print-prompt | pbcopy")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		loaded, err := loadTarget(o.target, false)
		if err != nil {
			return err
		}
		prompt := budgetedPrompt(loaded.diffs, func(d []git.ParsedDiff) string { return llm.CreateExplainPrompt(formatter, d) })
		if o.printPrompt {
			printPrompt(llm.SystemPrompt, prompt)
			return nil
		}
		cfg, err := requireProvider(cliCommand("brief study", loaded.target), "")
		if err != nil {
			return err
		}
		result, err := chatOnce(cfg, "Explaining "+loaded.subject, prompt)
		if err != nil {
			return err
		}
		stdout(result.content)
		if err := saveMarkdown("explain", result.content, loaded, cfg, o, ""); err != nil {
			return err
		}
		printProvenance(cfg, false, result.usage, result.durationMs)
		followUps := []string{}
		for _, entry := range skills.FollowUpSkills("") {
			followUps = append(followUps, cliCommand(entry.Name, loaded.target))
		}
		stderr(gray("\nGo deeper: " + strings.Join(followUps, " · ")))
		return nil
	}
	return cmd
}

func skillCmd(name, short string, configure func(cmd *cobra.Command, o *modelOptions)) *cobra.Command {
	cmd := &cobra.Command{Use: name, Short: short}
	o := addModelFlags(cmd)
	configure(cmd, o)
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		entry, err := skills.RequireSkill(name)
		if err != nil {
			return err
		}
		return runSkillCommand(entry, o, o.focus, nil)
	}
	return cmd
}

func studyCmd() *cobra.Command {
	return skillCmd("study", "Study guide: walkthrough, examples, diagrams, and a short quiz (HTML, saved to the library)", func(cmd *cobra.Command, o *modelOptions) {
		o.format = addChoice(cmd, "format", "", "html", []string{"html", "markdown", "notion"}, "Output format")
		cmd.Flags().StringVar(&o.focus, "focus", "", "A question or area to center the guide on")
		cmd.Flags().BoolVar(&o.open, "open", false, "Open the guide when it is ready")
		cmd.Flags().BoolVar(&o.save, "save", false, "With --format markdown or notion: save to the library")
		cmd.Flags().StringVarP(&o.out, "out", "o", "", "Write to this file instead of the library")
		examples(cmd, "diffstudy study --open", `diffstudy study --base main --focus "the retry logic"`)
	})
}

func diagramCmd() *cobra.Command {
	return skillCmd("diagram", "Visual diagram: an interactive picture of how the change works (HTML, saved to the library)", func(cmd *cobra.Command, o *modelOptions) {
		o.theme = addChoice(cmd, "theme", "", "light", []string{"light", "dark"}, "Color theme")
		o.format = addChoice(cmd, "format", "", "html", []string{"html", "markdown"}, "Output format")
		cmd.Flags().StringVar(&o.focus, "focus", "", "A flow or question to center the diagram on")
		cmd.Flags().BoolVar(&o.open, "open", false, "Open the diagram when it is ready")
		cmd.Flags().BoolVar(&o.save, "save", false, "With --format markdown: save to the library")
		cmd.Flags().StringVarP(&o.out, "out", "o", "", "Write to this file instead of the library")
		examples(cmd, "diffstudy diagram --open", "diffstudy diagram --commit HEAD --theme dark")
	})
}

func quizCmd() *cobra.Command {
	return skillCmd("quiz", "Quiz me: one question at a time until you know the change", func(cmd *cobra.Command, o *modelOptions) {
		cmd.Flags().StringVar(&o.focus, "focus", "", "A topic or learning goal")
		cmd.Flags().BoolVar(&o.once, "once", false, "Ask the first question and stop")
	})
}

func auditCmd(name string) *cobra.Command {
	entry, _ := skills.RequireSkill(name)
	focusHelp := "A workflow or invariant to focus on"
	if entry.ID == skills.SecurityAudit {
		focusHelp = "A boundary or concern to focus on"
	}
	return skillCmd(entry.Name, entry.Label+": "+lowerFirst(entry.Summary), func(cmd *cobra.Command, o *modelOptions) {
		cmd.Flags().StringVar(&o.focus, "focus", "", focusHelp)
		cmd.Flags().BoolVar(&o.save, "save", false, "Save the report to the library")
		cmd.Flags().StringVarP(&o.out, "out", "o", "", "Write the report to this file")
	})
}

func askCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:         "ask <question...>",
		Short:       "Ask about a diff; questions like \"is this safe?\" or \"quiz me\" run the matching skill",
		Annotations: map[string]string{annArgs: "question\tYour question, in your own words"},
	}
	o := addModelFlags(cmd)
	cmd.Flags().BoolVar(&o.save, "save", false, "Save a Markdown answer to the library")
	cmd.Flags().BoolVar(&o.open, "open", false, "Open an HTML result when it is ready")
	examples(cmd, `diffstudy ask "why was the cache key changed?"`, `diffstudy ask "is this safe to merge?" --base main`, `diffstudy ask "draw how this works" --commit HEAD`)
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		question := strings.TrimSpace(strings.Join(args, " "))
		if route := skills.RouteQuestion(question); route != nil {
			if route.Kind == "check" {
				return runCheckCommand(o, &routeInfo{matched: route.Matched})
			}
			return runSkillCommand(route.Entry, o, question, &routeInfo{matched: route.Matched})
		}
		loaded, err := loadTarget(o.target, false)
		if err != nil {
			return err
		}
		prompt := budgetedPrompt(loaded.diffs, func(d []git.ParsedDiff) string { return llm.CreateQuestionPrompt(formatter, d, question) })
		if o.printPrompt {
			printPrompt(llm.SystemPrompt, prompt)
			return nil
		}
		cfg, err := requireProvider(skills.FormatBriefCommand(skills.ExplainDiff, loaded.target, skills.BriefCommandOptions{RepoArg: repoFlag, Focus: question}), "")
		if err != nil {
			return err
		}
		result, err := chatOnce(cfg, "Thinking", prompt)
		if err != nil {
			return err
		}
		stdout(result.content)
		if err := saveMarkdown("explain", result.content, loaded, cfg, o, question); err != nil {
			return err
		}
		printProvenance(cfg, false, result.usage, result.durationMs)
		return nil
	}
	return cmd
}

func summaryCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "summary", Short: "Two or three sentences on what changed"}
	o := addModelFlags(cmd)
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		loaded, err := loadTarget(o.target, false)
		if err != nil {
			return err
		}
		prompt := budgetedPrompt(loaded.diffs, func(d []git.ParsedDiff) string { return llm.CreateSummaryPrompt(formatter, d) })
		if o.printPrompt {
			printPrompt(llm.SystemPrompt, prompt)
			return nil
		}
		cfg, err := requireProvider("", "")
		if err != nil {
			return err
		}
		result, err := chatOnce(cfg, "Summarizing "+loaded.subject, prompt)
		if err != nil {
			return err
		}
		stdout(result.content)
		printProvenance(cfg, false, result.usage, result.durationMs)
		return nil
	}
	return cmd
}

func checkCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "check", Short: "Pre-merge check: code review plus the security and state checks the diff needs, ending with a verdict"}
	o := addModelFlags(cmd)
	cmd.Flags().BoolVar(&o.all, "all", false, "Run every check even when the diff shows no sign of needing it")
	cmd.Flags().BoolVar(&o.save, "save", false, "Save the report to the library")
	cmd.Flags().StringVarP(&o.out, "out", "o", "", "Write the report to this file")
	cmd.Flags().BoolVar(&o.json, "json", false, "Print JSON")
	examples(cmd, "diffstudy check", "diffstudy check --base main --save", "diffstudy check --staged --json")
	cmd.RunE = func(cmd *cobra.Command, args []string) error { return runCheckCommand(o, nil) }
	return cmd
}

func reviewCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "review", Short: "Code review only, by severity"}
	o := addModelFlags(cmd)
	cmd.Flags().BoolVar(&o.save, "save", false, "Save the review to the library")
	cmd.Flags().StringVarP(&o.out, "out", "o", "", "Write the review to this file")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		loaded, err := loadTarget(o.target, false)
		if err != nil {
			return err
		}
		prompt := budgetedPrompt(loaded.diffs, func(d []git.ParsedDiff) string { return llm.CreateReviewPrompt(formatter, d) })
		if o.printPrompt {
			printPrompt(llm.SystemPrompt, prompt)
			return nil
		}
		cfg, err := requireProvider(cliCommand("brief check", loaded.target), "")
		if err != nil {
			return err
		}
		result, err := chatOnce(cfg, "Reviewing "+loaded.subject, prompt)
		if err != nil {
			return err
		}
		stdout(result.content)
		if err := saveMarkdown("review", result.content, loaded, cfg, o, ""); err != nil {
			return err
		}
		printProvenance(cfg, false, result.usage, result.durationMs)
		return nil
	}
	return cmd
}

// examples adds an "Examples:" block after a command's help.
func examples(cmd *cobra.Command, lines ...string) {
	text := "\nExamples:"
	for _, line := range lines {
		text += "\n  " + line
	}
	afterHelp(cmd, text)
}

func afterHelp(cmd *cobra.Command, text string) {
	if cmd.Annotations == nil {
		cmd.Annotations = map[string]string{}
	}
	cmd.Annotations["after"] += text
}
