package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fatih/color"
	"github.com/mattn/go-isatty"
	"github.com/spf13/cobra"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
)

// CLIError is a user-facing failure with a next step, for problems that are not git errors.
type CLIError struct {
	Message string
	Hint    string
}

func (e *CLIError) Error() string { return e.Message }

func cliError(message, hint string) error { return &CLIError{Message: message, Hint: hint} }

// exitCode ends the process with a code; anything worth saying was already printed.
type exitCode int

func (e exitCode) Error() string { return fmt.Sprintf("exit %d", int(e)) }

var (
	gray   = color.New(color.FgHiBlack).SprintFunc()
	cyan   = color.New(color.FgCyan).SprintFunc()
	yellow = color.New(color.FgYellow).SprintFunc()
	red    = color.New(color.FgRed).SprintFunc()
	green  = color.New(color.FgGreen).SprintFunc()
	bold   = color.New(color.Bold).SprintFunc()
)

func stdout(lines ...string) {
	for _, line := range lines {
		fmt.Fprintln(os.Stdout, line)
	}
}

func stderr(lines ...string) {
	for _, line := range lines {
		fmt.Fprintln(os.Stderr, line)
	}
}

// printError writes one line plus an optional hint to stderr. Never a stack trace.
func printError(err error) {
	var pe *ParseError
	if errors.As(err, &pe) {
		stderr(red(pe.Message))
		stderr(gray(pe.Hint))
		return
	}
	err = git.ToUserError(err, git.ErrorContext{Surface: git.SurfaceCLI})
	message, hint := err.Error(), ""
	var de *git.DiffStudyError
	var ce *CLIError
	switch {
	case errors.As(err, &de):
		message, hint = de.Message, de.Hint
	case errors.As(err, &ce):
		message, hint = ce.Message, ce.Hint
	}
	stderr(red("Error: " + message))
	if hint != "" {
		stderr(gray(hint))
	}
}

func isTerminal(file *os.File) bool {
	return isatty.IsTerminal(file.Fd()) || isatty.IsCygwinTerminal(file.Fd())
}

func interactive() bool { return isTerminal(os.Stdin) && isTerminal(os.Stdout) }

func needsTerminal(what, instead string) error {
	stderr(yellow(fmt.Sprintf("%s is interactive and needs a terminal. %s", what, instead)))
	return exitCode(1)
}

// ---------------------------------------------------------------------------
// Repository flag

var repoFlag string

// cliCommand is `diffstudy [-C repo] <command> [target flags]`.
func cliCommand(command string, target git.DiffTarget) string {
	return git.FormatCLICommand(command, target, repoFlag)
}

func currentRepoDir() string {
	cwd, _ := os.Getwd()
	if root := git.FindGitRoot(cwd); root != "" {
		return root
	}
	return cwd
}

// ---------------------------------------------------------------------------
// Targets

type targetFlags struct {
	staged  bool
	commit  string
	compare string
	base    string
	head    string
	direct  bool
	project bool
}

// addTargetFlags adds the one set of target flags every diff-reading command takes.
func addTargetFlags(cmd *cobra.Command, withProject bool) *targetFlags {
	t := &targetFlags{}
	f := cmd.Flags()
	f.BoolVar(&t.staged, "staged", false, "Staged changes (index vs HEAD)")
	f.StringVar(&t.commit, "commit", "", "One commit")
	f.StringVar(&t.compare, "compare", "", "With --commit: a newer commit to compare against (commit..compare)")
	f.StringVar(&t.base, "base", "", "A branch or pull request: compare <ref>...HEAD from the merge base")
	f.StringVar(&t.head, "head", "", "With --base: the branch to compare (default HEAD)")
	f.BoolVar(&t.direct, "direct", false, "With --base: compare base..head directly instead of from the merge base")
	if withProject {
		f.BoolVar(&t.project, "project", false, "The whole project as it is today (no diff)")
	}
	return t
}

func (t *targetFlags) input() git.TargetInput {
	in := git.TargetInput{}
	if t.staged {
		in.Staged = true
	}
	if t.commit != "" {
		in.Commit = t.commit
	}
	if t.compare != "" {
		in.Compare = t.compare
	}
	if t.base != "" {
		in.Base = t.base
	}
	if t.head != "" {
		in.Head = t.head
	}
	if t.direct {
		in.Direct = true
	}
	if t.project {
		in.Project = true
	}
	return in
}

func (t *targetFlags) parse() (git.DiffTarget, error) {
	return git.ParseTarget(t.input(), git.SurfaceCLI)
}

type loadedTarget struct {
	// target is as the user typed it, for printing follow-up commands.
	target git.DiffTarget
	// resolved has refs resolved to short SHAs, for names and scopes.
	resolved  git.DiffTarget
	diffs     []git.ParsedDiff
	scope     string
	subject   string
	repoDir   string
	project   string
	extractor *git.GitExtractor
}

// loadTarget validates the target flags and loads the diff. Empty diffs are
// errors unless allowEmpty.
func loadTarget(flags *targetFlags, allowEmpty bool) (*loadedTarget, error) {
	target, err := flags.parse()
	if err != nil {
		return nil, err
	}
	repoDir := currentRepoDir()
	extractor := git.NewGitExtractor(repoDir)
	diffs, err := git.GetTargetDiffs(extractor, target, git.SurfaceCLI)
	if err != nil {
		return nil, git.ToUserError(err, git.ErrorContext{Target: &target, Repo: repoDir, Surface: git.SurfaceCLI})
	}
	if target.Kind != git.TargetProject && len(diffs) == 0 && !allowEmpty {
		return nil, git.EmptyDiffError(target, git.SurfaceCLI)
	}
	resolved := git.ResolveTargetRefs(extractor, target)
	scope := git.DescribeTarget(resolved).Scope
	project := filepath.Base(repoDir)
	if project == "" || project == "." || project == string(filepath.Separator) {
		project = "project"
	}
	return &loadedTarget{
		target:    target,
		resolved:  resolved,
		diffs:     diffs,
		scope:     scope,
		subject:   lowerFirst(scope),
		repoDir:   repoDir,
		project:   project,
		extractor: extractor,
	}, nil
}

func lowerFirst(text string) string {
	if text == "" {
		return text
	}
	return strings.ToLower(text[:1]) + text[1:]
}

// formatSavedLines are the "Saved to library" lines, identical wherever a result is saved.
func formatSavedLines(savedPath string, inLibrary bool) []string {
	if inLibrary {
		return []string{"Saved to library: " + savedPath, "Open it: diffstudy library --open latest"}
	}
	return []string{"Saved to " + savedPath}
}

// countFlag is an integer flag with a minimum, like the TS parseCount.
type countFlag struct {
	value int
	min   int
}

func (c *countFlag) String() string { return strconv.Itoa(c.value) }
func (c *countFlag) Type() string   { return "count" }
func (c *countFlag) Set(raw string) error {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < c.min {
		return fmt.Errorf("Use a whole number of %d or more.", c.min)
	}
	c.value = n
	return nil
}

// choiceFlag is a string flag limited to a few values.
type choiceFlag struct {
	value   string
	choices []string
}

func (c *choiceFlag) String() string { return c.value }
func (c *choiceFlag) Type() string   { return "string" }
func (c *choiceFlag) Set(raw string) error {
	for _, choice := range c.choices {
		if raw == choice {
			c.value = raw
			return nil
		}
	}
	return fmt.Errorf("Allowed choices are %s.", strings.Join(c.choices, ", "))
}

func addCount(cmd *cobra.Command, name, short string, def, min int, usage string) *countFlag {
	c := &countFlag{value: def, min: min}
	if short != "" {
		cmd.Flags().VarP(c, name, short, usage)
	} else {
		cmd.Flags().Var(c, name, usage)
	}
	return c
}

func addChoice(cmd *cobra.Command, name, short, def string, choices []string, usage string) *choiceFlag {
	c := &choiceFlag{value: def, choices: choices}
	if short != "" {
		cmd.Flags().VarP(c, name, short, usage)
	} else {
		cmd.Flags().Var(c, name, usage)
	}
	return c
}

// ---------------------------------------------------------------------------
// Models

// spinner is a TTY-only spinner with elapsed time on stderr; log prints a line above it.
type spinner struct {
	label   string
	started time.Time
	mu      sync.Mutex
	stop    chan struct{}
	done    chan struct{}
	frame   int
}

func newSpinner(label string) *spinner {
	s := &spinner{label: label, started: time.Now()}
	if !isTerminal(os.Stderr) {
		return s
	}
	s.stop, s.done = make(chan struct{}), make(chan struct{})
	s.draw()
	go func() {
		defer close(s.done)
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-ticker.C:
				s.mu.Lock()
				s.draw()
				s.mu.Unlock()
			}
		}
	}()
	return s
}

func (s *spinner) draw() {
	frames := []rune("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏")
	seconds := int(time.Since(s.started).Seconds())
	fmt.Fprintf(os.Stderr, "\r\x1b[2K%s %s %s", cyan(string(frames[s.frame%len(frames)])), s.label, gray(fmt.Sprintf("%ds", seconds)))
	s.frame++
}

func (s *spinner) log(line string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stop != nil {
		fmt.Fprint(os.Stderr, "\r\x1b[2K")
	}
	stderr(line)
	if s.stop != nil {
		s.draw()
	}
}

func (s *spinner) end() {
	if s.stop == nil {
		return
	}
	close(s.stop)
	<-s.done
	s.stop = nil
	fmt.Fprint(os.Stderr, "\r\x1b[2K")
}

func withSpinner[T any](label string, run func() (T, error)) (T, error) {
	s := newSpinner(label)
	defer s.end()
	return run()
}

// requireProvider returns the configured provider, or prints the "no provider"
// notice and exits 78. fallback is the brief command that gets the same
// result from the user's AI app.
func requireProvider(fallback, matched string) (config.Config, error) {
	cfg := config.LoadConfig()
	if cfg.Err != nil {
		return cfg, cliError(cfg.Err.Error(), "")
	}
	if config.IsLLMAvailable(cfg) {
		return cfg, nil
	}
	notice := llm.BuildUnavailableNotice(cfg)
	stderr(yellow(llm.FormatUnavailable(notice, "cli", fallback, matched)))
	return cfg, exitCode(llm.ExitNotConfigured)
}

func printProvenance(cfg config.Config, cached bool, usage *llm.TokenUsage, durationMs int64) {
	stderr(gray(llm.FormatProvenance(llm.ProvenanceFrom(cfg, cached, usage, durationMs))))
}

func printResultProvenance(cfg config.Config, r skills.SkillRunResult) {
	printProvenance(cfg, r.Cached, r.Usage, r.DurationMs)
}

func printPrompt(system, user string) {
	stdout(system + "\n\n---\n\n" + user)
}

// budgetedPrompt is a prompt with the diff fitted to the model budget and a "left out" note.
func budgetedPrompt(diffs []git.ParsedDiff, build func([]git.ParsedDiff) string) string {
	fitted := git.FitDiffsToBudget(diffs, git.BudgetModel)
	parts := []string{build(fitted.Diffs)}
	if note := git.FormatOmittedSection(fitted.Omitted, git.OmittedOptions{Heading: "Files left out of this prompt"}); note != "" {
		parts = append(parts, note)
	}
	return strings.Join(parts, "\n\n")
}

type chatResult struct {
	content    string
	usage      *llm.TokenUsage
	durationMs int64
}

func chatOnce(cfg config.Config, label, prompt string) (chatResult, error) {
	client := llm.NewClient(cfg)
	started := time.Now()
	response, err := withSpinner(label, func() (llm.LLMResponse, error) {
		return client.Chat([]llm.ChatMessage{{Role: "system", Content: llm.SystemPrompt}, {Role: "user", Content: prompt}})
	})
	if err != nil {
		return chatResult{}, err
	}
	return chatResult{content: response.Content, usage: response.Tokens(), durationMs: time.Since(started).Milliseconds()}, nil
}

func expandHome(input string) string { return git.ExpandHome(input) }

func short(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
