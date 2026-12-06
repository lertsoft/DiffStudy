package git

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"diffstudy-go/internal/jsonx"
)

// TargetKind is which code a request is about.
type TargetKind string

const (
	TargetLocal   TargetKind = "local"
	TargetStaged  TargetKind = "staged"
	TargetCommit  TargetKind = "commit"
	TargetBranch  TargetKind = "branch"
	TargetProject TargetKind = "project"
)

// DiffTarget is one vocabulary for every surface: local changes, staged
// changes, a commit (optionally compared with another), a branch comparison,
// or the whole project.
type DiffTarget struct {
	Kind    TargetKind
	Commit  string
	Compare string
	Base    string
	Head    string
	Direct  bool
}

// MarshalJSON matches the TypeScript union: only the fields of the kind.
func (t DiffTarget) MarshalJSON() ([]byte, error) {
	switch t.Kind {
	case TargetCommit:
		if t.Compare != "" {
			return json.Marshal(map[string]any{"kind": t.Kind, "commit": t.Commit, "compare": t.Compare})
		}
		return json.Marshal(map[string]any{"kind": t.Kind, "commit": t.Commit})
	case TargetBranch:
		return json.Marshal(map[string]any{"kind": t.Kind, "base": t.Base, "head": t.Head, "direct": t.Direct})
	case "":
		return json.Marshal(map[string]any{"kind": TargetLocal})
	default:
		return json.Marshal(map[string]any{"kind": t.Kind})
	}
}

// TargetInput is loose input as it arrives from JSON bodies or query strings.
type TargetInput struct {
	Staged  any
	Commit  any
	Compare any
	Base    any
	Head    any
	Direct  any
	Project any
}

// TargetInputFrom reads the target fields from a decoded JSON object or query map.
func TargetInputFrom(values map[string]any) TargetInput {
	return TargetInput{
		Staged:  values["staged"],
		Commit:  values["commit"],
		Compare: values["compare"],
		Base:    values["base"],
		Head:    values["head"],
		Direct:  values["direct"],
		Project: values["project"],
	}
}

// Surface is where a message is shown; hints use its own words.
type Surface string

const (
	SurfaceCLI Surface = "cli"
	SurfaceMCP Surface = "mcp"
	SurfaceWeb Surface = "web"
)

// DiffStudyError is a user-facing failure: one sentence plus a next step.
type DiffStudyError struct {
	Code    string
	Message string
	Hint    string
}

func (e *DiffStudyError) Error() string { return e.Message }

// Text is the message and hint on one or two lines.
func (e *DiffStudyError) Text() string {
	if e.Hint != "" {
		return e.Message + "\n" + e.Hint
	}
	return e.Message
}

func asString(value any) string {
	s, ok := value.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func asFlag(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case float64:
		return v != 0
	case int:
		return v != 0
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "1", "true", "yes", "on":
			return true
		}
	}
	return false
}

var optionNames = map[Surface]map[string]string{
	SurfaceCLI: {"staged": "--staged", "commit": "--commit", "compare": "--compare", "base": "--base", "head": "--head", "direct": "--direct", "project": "--project"},
	SurfaceMCP: {"staged": "staged", "commit": "commit", "compare": "compare", "base": "base", "head": "head", "direct": "direct", "project": "project"},
	SurfaceWeb: {"staged": "staged", "commit": "commit", "compare": "compare", "base": "base", "head": "head", "direct": "direct", "project": "project"},
}

// ParseTarget validates a target. Exactly one of staged / commit / base /
// project may be set; conflicts and half-specified targets are errors.
func ParseTarget(input TargetInput, surface Surface) (DiffTarget, error) {
	names := optionNames[surface]
	if names == nil {
		names = optionNames[SurfaceCLI]
	}
	staged := asFlag(input.Staged)
	project := asFlag(input.Project)
	direct := asFlag(input.Direct)
	commit := asString(input.Commit)
	compare := asString(input.Compare)
	base := asString(input.Base)
	head := asString(input.Head)

	chosen := make([]string, 0)
	if staged {
		chosen = append(chosen, names["staged"])
	}
	if commit != "" {
		chosen = append(chosen, names["commit"])
	}
	if base != "" {
		chosen = append(chosen, names["base"])
	}
	if project {
		chosen = append(chosen, names["project"])
	}
	if len(chosen) > 1 {
		return DiffTarget{}, &DiffStudyError{
			Code:    "target-conflict",
			Message: fmt.Sprintf("Choose one target, not %s.", strings.Join(chosen, " and ")),
			Hint:    fmt.Sprintf("Use one of %s, %s, %s or %s (or none for local changes).", names["staged"], names["commit"], names["base"], names["project"]),
		}
	}
	if compare != "" && commit == "" {
		example := `commit: "abc123", compare: "def456"`
		if surface == SurfaceCLI {
			example = "--commit abc123 --compare def456"
		}
		return DiffTarget{}, &DiffStudyError{Code: "target-incomplete", Message: fmt.Sprintf("%s needs %s.", names["compare"], names["commit"]), Hint: "Example: " + example}
	}
	if (head != "" || direct) && base == "" {
		which := names["direct"]
		if head != "" {
			which = names["head"]
		}
		example := `base: "main", head: "feature"`
		if surface == SurfaceCLI {
			example = "--base main --head feature"
		}
		return DiffTarget{}, &DiffStudyError{Code: "target-incomplete", Message: fmt.Sprintf("%s needs %s.", which, names["base"]), Hint: "Example: " + example}
	}

	switch {
	case staged:
		return DiffTarget{Kind: TargetStaged}, nil
	case project:
		return DiffTarget{Kind: TargetProject}, nil
	case commit != "":
		return DiffTarget{Kind: TargetCommit, Commit: commit, Compare: compare}, nil
	case base != "":
		if head == "" {
			head = "HEAD"
		}
		return DiffTarget{Kind: TargetBranch, Base: base, Head: head, Direct: direct}, nil
	}
	return DiffTarget{Kind: TargetLocal}, nil
}

// TargetDescription names a target for people, filenames and git.
type TargetDescription struct {
	// Scope is "Local changes", "Commit abc1234", "Branch main...feature".
	Scope string
	// Slug is filename-safe: local-changes, abc1234, main-feature.
	Slug string
	// GitCommand shows the same diff (empty for a project).
	GitCommand string
}

func short(value string, n int) string {
	if len(value) > n {
		return value[:n]
	}
	return value
}

func (t DiffTarget) branchRange() string {
	sep := "..."
	if t.Direct {
		sep = ".."
	}
	return t.Base + sep + t.Head
}

// DescribeTarget names a target.
func DescribeTarget(t DiffTarget) TargetDescription {
	switch t.Kind {
	case TargetStaged:
		return TargetDescription{Scope: "Staged changes", Slug: "staged-changes", GitCommand: "git diff --cached"}
	case TargetCommit:
		if t.Compare != "" {
			return TargetDescription{
				Scope:      fmt.Sprintf("Commits %s..%s", short(t.Commit, 12), short(t.Compare, 12)),
				Slug:       fmt.Sprintf("%s-%s", short(t.Commit, 7), short(t.Compare, 7)),
				GitCommand: fmt.Sprintf("git diff %s..%s", t.Commit, t.Compare),
			}
		}
		return TargetDescription{Scope: "Commit " + short(t.Commit, 12), Slug: short(t.Commit, 7), GitCommand: "git show -m --first-parent " + t.Commit}
	case TargetBranch:
		return TargetDescription{Scope: "Branch " + t.branchRange(), Slug: t.Base + "-" + t.Head, GitCommand: "git diff " + t.branchRange()}
	case TargetProject:
		return TargetDescription{Scope: "Whole project", Slug: "project", GitCommand: ""}
	}
	return TargetDescription{Scope: "Local changes", Slug: "local-changes", GitCommand: "git diff"}
}

// ResolveTargetRefs replaces commit refs with short SHAs so saved names stay stable.
func ResolveTargetRefs(g *GitExtractor, t DiffTarget) DiffTarget {
	if t.Kind != TargetCommit {
		return t
	}
	out := t
	if sha := g.ResolveShortRef(t.Commit); sha != "" {
		out.Commit = sha
	}
	if t.Compare != "" {
		if sha := g.ResolveShortRef(t.Compare); sha != "" {
			out.Compare = sha
		}
	}
	return out
}

// TargetToCLIArgs are the flags that select the same target.
func TargetToCLIArgs(t DiffTarget) []string {
	switch t.Kind {
	case TargetStaged:
		return []string{"--staged"}
	case TargetCommit:
		if t.Compare != "" {
			return []string{"--commit", t.Commit, "--compare", t.Compare}
		}
		return []string{"--commit", t.Commit}
	case TargetBranch:
		args := []string{"--base", t.Base}
		if t.Head != "HEAD" {
			args = append(args, "--head", t.Head)
		}
		if t.Direct {
			args = append(args, "--direct")
		}
		return args
	case TargetProject:
		return []string{"--project"}
	}
	return []string{}
}

var shellSafe = regexp.MustCompile(`^[\w@%+=:,./~-]+$`)

// ShellQuote quotes a value for a POSIX shell when it needs it.
func ShellQuote(value string) string {
	if shellSafe.MatchString(value) {
		return value
	}
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// FormatCLICommand is `diffstudy [-C repo] <command> [target flags]`.
func FormatCLICommand(command string, t DiffTarget, repo string) string {
	parts := []string{"diffstudy"}
	if repo != "" {
		parts = append(parts, "-C", ShellQuote(repo))
	}
	parts = append(parts, command)
	for _, arg := range TargetToCLIArgs(t) {
		parts = append(parts, ShellQuote(arg))
	}
	return strings.Join(parts, " ")
}

// ExpandHome expands a leading ~ so ~/code/api works from HTTP callers too.
func ExpandHome(input string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		return input
	}
	if input == "~" {
		return home
	}
	if strings.HasPrefix(input, "~/") || strings.HasPrefix(input, `~\`) {
		return filepath.Join(home, input[2:])
	}
	return input
}

var hints = map[string]map[Surface]string{
	"ref": {
		SurfaceCLI: "See recent commits with `diffstudy history`, or branches with `git branch -a`.",
		SurfaceMCP: "Call list_commits to see recent commits.",
		SurfaceWeb: "Pick a commit from History or a branch from Branches.",
	},
	"repo": {
		SurfaceCLI: "Run DiffStudy inside a git checkout, or pass one with --repo <path>.",
		SurfaceMCP: "Pass repo as the absolute path of a git checkout. If you do not know it, ask the user.",
		SurfaceWeb: "Start DiffStudy from inside a git checkout, or pass ?repo=<path>.",
	},
	"empty": {
		SurfaceCLI: "Try --commit HEAD for the last commit, --base main for a branch, or --project for the whole codebase.",
		SurfaceMCP: `Try commit: "HEAD" for the last commit, base: "main" for a branch, or project: true for the whole codebase.`,
		SurfaceWeb: "Pick a commit in History, compare branches, or switch to Staged.",
	},
}

// EmptyDiffError is "No changes in local changes." with a hint for the surface.
func EmptyDiffError(t DiffTarget, surface Surface) *DiffStudyError {
	return &DiffStudyError{Code: "empty-diff", Message: fmt.Sprintf("No changes in %s.", strings.ToLower(DescribeTarget(t).Scope)), Hint: hints["empty"][surface]}
}

func candidateRefs(t *DiffTarget) []string {
	if t == nil {
		return nil
	}
	switch t.Kind {
	case TargetCommit:
		if t.Compare != "" {
			return []string{t.Commit, t.Compare}
		}
		return []string{t.Commit}
	case TargetBranch:
		return []string{t.Base, t.Head}
	}
	return nil
}

var (
	notARepoPattern   = regexp.MustCompile(`(?i)not a git repository`)
	badRefPattern     = regexp.MustCompile(`(?i)unknown revision|bad revision|ambiguous argument|invalid object name|not a valid object name|needed a single revision|bad object`)
	argumentPattern   = regexp.MustCompile(`argument '([^'^.]+)`)
	branchNotFoundRef = regexp.MustCompile(`(?m)^Branch not found: (.+)$`)
)

// ErrorContext says where a raw failure happened.
type ErrorContext struct {
	Target  *DiffTarget
	Repo    string
	Surface Surface
}

// ToUserError turns a raw git or filesystem failure into a one-line
// DiffStudyError. Errors that are already user-facing pass through.
func ToUserError(err error, ctx ErrorContext) error {
	if err == nil {
		return nil
	}
	if de, ok := err.(*DiffStudyError); ok {
		if de.Hint == "" && (de.Code == "not-a-repo" || de.Code == "repo-not-found") {
			return &DiffStudyError{Code: de.Code, Message: de.Message, Hint: hints["repo"][ctx.Surface]}
		}
		return de
	}
	message := err.Error()
	where := ""
	if ctx.Repo != "" {
		where = " in " + ctx.Repo
	}

	if notARepoPattern.MatchString(message) {
		dir := ctx.Repo
		if dir == "" {
			dir, _ = os.Getwd()
		}
		return &DiffStudyError{Code: "not-a-repo", Message: dir + " is not a git repository.", Hint: hints["repo"][ctx.Surface]}
	}

	if badRefPattern.MatchString(message) {
		refs := candidateRefs(ctx.Target)
		ref := ""
		for _, candidate := range refs {
			if strings.Contains(message, candidate) {
				ref = candidate
				break
			}
		}
		if ref == "" {
			if m := argumentPattern.FindStringSubmatch(message); m != nil {
				ref = m[1]
			}
		}
		if ref == "" && len(refs) > 0 {
			ref = refs[0]
		}
		if ref == "" {
			ref = "that ref"
		}
		return &DiffStudyError{Code: "ref-not-found", Message: fmt.Sprintf("Commit or branch '%s' not found%s.", ref, where), Hint: hints["ref"][ctx.Surface]}
	}

	if branchNotFoundRef.MatchString(message) {
		ref := branchNotFoundRef.FindStringSubmatch(message)[1]
		return &DiffStudyError{Code: "ref-not-found", Message: fmt.Sprintf("Branch '%s' not found%s.", ref, where), Hint: hints["ref"][ctx.Surface]}
	}

	return err
}

// GetTargetDiffs loads the diffs for a target. Local changes include
// untracked files. A project target has no diff and returns an empty list.
func GetTargetDiffs(g *GitExtractor, t DiffTarget, surface Surface) ([]ParsedDiff, error) {
	var diffs []ParsedDiff
	var err error
	switch t.Kind {
	case TargetStaged:
		diffs, err = g.GetLocalDiff(DiffOptions{Staged: true})
	case TargetCommit:
		diffs, err = g.GetCommitDiff(t.Commit, t.Compare)
	case TargetBranch:
		mode := BranchModeTriple
		if t.Direct {
			mode = BranchModeDouble
		}
		diffs, err = g.GetBranchDiff(t.Base, t.Head, mode)
	case TargetProject:
		return []ParsedDiff{}, nil
	default:
		diffs, err = g.GetLocalDiff(DiffOptions{IncludeUntracked: true})
	}
	if err != nil {
		return nil, ToUserError(err, ErrorContext{Target: &t, Repo: g.RepoPath(), Surface: surface})
	}
	if diffs == nil {
		diffs = []ParsedDiff{}
	}
	return diffs, nil
}

// TargetToArgs is the target as MCP tool arguments, in the TypeScript key
// order: {} for local changes, {staged}, {commit[, compare]},
// {base, head[, direct]} or {project}.
func TargetToArgs(t DiffTarget) jsonx.Obj {
	args := jsonx.Obj{}
	switch t.Kind {
	case TargetStaged:
		args = args.Set("staged", true)
	case TargetCommit:
		args = args.Set("commit", t.Commit)
		if t.Compare != "" {
			args = args.Set("compare", t.Compare)
		}
	case TargetBranch:
		args = args.Set("base", t.Base).Set("head", t.Head)
		if t.Direct {
			args = args.Set("direct", true)
		}
	case TargetProject:
		args = args.Set("project", true)
	}
	return args
}
