package git

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Diff budgets, in rendered diff lines (context and headers included).
const (
	// BudgetBrief is for CLI briefs, written to a file the agent reads.
	BudgetBrief = 1500
	// BudgetMCP is for MCP tool results, prompts and resources.
	BudgetMCP = 800
	// BudgetModel is for prompts sent to DiffStudy's own model.
	BudgetModel = 3000
)

// OmittedFile is a file listed without its changes. Reason is budget,
// generated, binary, too-large or file-limit.
type OmittedFile struct {
	File      string `json:"file"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Reason    string `json:"reason"`
	// Untracked: new and untracked, so `git diff` shows nothing.
	Untracked bool `json:"untracked,omitempty"`
}

// FittedDiffs keeps the input's files and order; omitted files keep their
// header but no hunks.
type FittedDiffs struct {
	Diffs     []ParsedDiff
	Omitted   []OmittedFile
	UsedLines int
}

var neverInline = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(?:^|/)(?:bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|uv\.lock|flake\.lock)$`),
	regexp.MustCompile(`(?i)\.(?:min\.(?:js|css)|map|snap|lock)$`),
	regexp.MustCompile(`(?i)(?:^|/)(?:dist|build|out|vendor|node_modules|\.next|coverage)/`),
	regexp.MustCompile(`(?i)(?:\.generated\.|_pb\.|\.pb\.go$|\.g\.dart$)`),
}

var (
	testFilePattern    = regexp.MustCompile(`(?i)(?:^|/)(?:tests?|__tests__|spec|e2e)/|\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$`)
	docOrConfigPattern = regexp.MustCompile(`(?i)\.(?:md|mdx|rst|txt|adoc|json|ya?ml|toml|ini|cfg|conf|env(?:\.\w+)?|svg|csv|xml)$|(?:^|/)(?:LICENSE|CHANGELOG|README)[^/]*$|(?:^|/)\.[^/]+$`)
)

// FileOf is the path a diff is about.
func FileOf(diff ParsedDiff) string {
	if diff.NewFile != "" {
		return diff.NewFile
	}
	return diff.OldFile
}

// FileTier is 0 for source, 1 for tests, 2 for docs and config.
func FileTier(file string) int {
	if testFilePattern.MatchString(file) {
		return 1
	}
	if docOrConfigPattern.MatchString(file) {
		return 2
	}
	return 0
}

// NeverInlinedReason is why a file is never inlined, or "".
func NeverInlinedReason(diff ParsedDiff) string {
	if diff.ContentOmitted != "" {
		return diff.ContentOmitted
	}
	if diff.IsBinary {
		return "binary"
	}
	file := FileOf(diff)
	for _, pattern := range neverInline {
		if pattern.MatchString(file) {
			return "generated"
		}
	}
	return ""
}

// RenderedLineCount is how many lines a file takes as a unified diff.
func RenderedLineCount(diff ParsedDiff) int {
	n := 2
	for _, hunk := range diff.Hunks {
		n += 1 + len(hunk.Lines)
	}
	return n
}

// FitDiffsToBudget inlines files until the budget runs out, source before
// tests before docs. maxLines <= 0 disables the budget.
func FitDiffsToBudget(diffs []ParsedDiff, maxLines int) FittedDiffs {
	type item struct{ index, tier int }
	order := make([]item, len(diffs))
	for i, diff := range diffs {
		order[i] = item{i, FileTier(FileOf(diff))}
	}
	sort.SliceStable(order, func(a, b int) bool { return order[a].tier < order[b].tier })

	keep := map[int]bool{}
	reasons := map[int]string{}
	used := 0
	for _, it := range order {
		diff := diffs[it.index]
		if never := NeverInlinedReason(diff); never != "" {
			reasons[it.index] = never
			continue
		}
		lines := RenderedLineCount(diff)
		if maxLines <= 0 || used+lines <= maxLines {
			keep[it.index] = true
			used += lines
		} else {
			reasons[it.index] = "budget"
		}
	}

	fitted := make([]ParsedDiff, len(diffs))
	omitted := make([]OmittedFile, 0)
	for i, diff := range diffs {
		if keep[i] {
			fitted[i] = diff
			continue
		}
		reason := reasons[i]
		if reason == "" {
			reason = "budget"
		}
		omitted = append(omitted, OmittedFile{File: FileOf(diff), Additions: diff.Additions, Deletions: diff.Deletions, Reason: reason, Untracked: diff.Untracked})
		diff.Hunks = []ParsedHunk{}
		fitted[i] = diff
	}
	return FittedDiffs{Diffs: fitted, Omitted: omitted, UsedLines: used}
}

var reasonLabel = map[string]string{
	"budget":     "",
	"generated":  " (generated or lockfile)",
	"binary":     " (binary)",
	"too-large":  " (over 256 KB, contents not read)",
	"file-limit": " (contents not read: too many untracked files)",
}

func unread(reason string) bool { return reason == "too-large" || reason == "file-limit" }

func omittedLine(entry OmittedFile) string {
	counts := ""
	if !unread(entry.Reason) {
		counts = fmt.Sprintf(" +%d -%d", entry.Additions, entry.Deletions)
	}
	untracked := ""
	if entry.Untracked {
		untracked = " new, untracked"
	}
	return fmt.Sprintf("- `%s`%s%s%s", entry.File, untracked, counts, reasonLabel[entry.Reason])
}

// OmittedOptions configures FormatOmittedSection.
type OmittedOptions struct {
	GitCommand string
	Repo       string
	MaxListed  int
	Heading    string
}

// FormatOmittedSection is the Markdown "Files left out" section shared by
// briefs, MCP results and model prompts, or "" when nothing was left out.
func FormatOmittedSection(omitted []OmittedFile, opts OmittedOptions) string {
	if len(omitted) == 0 {
		return ""
	}
	maxListed := opts.MaxListed
	if maxListed == 0 {
		maxListed = 100
	}
	heading := opts.Heading
	if heading == "" {
		heading = "Files left out"
	}
	where := ""
	if opts.Repo != "" {
		where = " in `" + opts.Repo + "`"
	}
	untracked, notRead := 0, 0
	for _, entry := range omitted {
		if entry.Untracked {
			untracked++
		}
		if unread(entry.Reason) {
			notRead++
		}
	}
	tracked := len(omitted) - untracked
	how := make([]string, 0)
	if tracked > 0 {
		which := "them"
		if untracked > 0 {
			which = "the tracked ones"
		}
		if opts.GitCommand != "" {
			how = append(how, fmt.Sprintf("Read %s with `%s -- <file>`%s.", which, opts.GitCommand, where))
		} else {
			how = append(how, fmt.Sprintf("Read %s from the working tree.", which))
		}
	}
	if untracked > 0 {
		how = append(how, fmt.Sprintf("Files marked \"new, untracked\" are not in git yet, so `git diff` shows nothing for them: read the file itself%s; all of its lines are new.", where))
	}
	why := " to keep this short"
	if notRead > 0 {
		why = fmt.Sprintf("; DiffStudy did not read %d of them, so this input is incomplete", notRead)
	}
	lines := []string{
		"## " + heading,
		"",
		fmt.Sprintf("%d file(s) are listed without their changes%s. %s", len(omitted), why, strings.Join(how, " ")),
		"",
	}
	for i, entry := range omitted {
		if i >= maxListed {
			break
		}
		lines = append(lines, omittedLine(entry))
	}
	if len(omitted) > maxListed {
		commands := make([]string, 0)
		if tracked > 0 && opts.GitCommand != "" {
			commands = append(commands, "`"+opts.GitCommand+" --stat`")
		}
		if untracked > 0 {
			commands = append(commands, "`git status --short`")
		}
		more := ""
		if len(commands) > 0 {
			more = " (run " + strings.Join(commands, " and ") + ")"
		}
		lines = append(lines, fmt.Sprintf("- ...and %d more%s", len(omitted)-maxListed, more))
	}
	return strings.Join(lines, "\n")
}
