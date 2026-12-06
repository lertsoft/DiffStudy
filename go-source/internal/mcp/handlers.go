// Package mcp is DiffStudy's Model Context Protocol server: the tools,
// resources and prompts of the TypeScript build, over stdio or stateless HTTP.
package mcp

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/install"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
	"diffstudy-go/internal/update"
)

// Options configures the handlers. Zero values use the real config, model,
// library and browser.
type Options struct {
	// Repo is the repository used when a call omits `repo`.
	Repo string
	// Transport is "stdio" (default) or "http".
	Transport string
	// AllowedRepoRoots are extra roots an HTTP server may read.
	AllowedRepoRoots []string
	ArtifactsDir     string
	LoadConfig       func() config.Config
	IsLLMAvailable   func(config.Config) bool
	NewLLM           func(config.Config) skills.ChatCapable
	BuildNotice      func(config.Config) llm.UnavailableNotice
	Cache            *skills.ResultCache[skills.SkillRunResult]
	Open             func(target string)
	// ResolveGit picks the extractor for a call's repo ("" for the default).
	ResolveGit func(repo string) (*git.GitExtractor, error)
}

// CallContext carries progress reporting for long runs.
type CallContext struct {
	OnProgress func(progress, total int, message string)
}

// Handlers implement every MCP method.
type Handlers struct {
	opts      Options
	formatter *git.DiffFormatter
	mu        sync.Mutex
	savedRuns map[string]string
}

type args = map[string]any

type errorScope struct {
	repo   string
	target *git.DiffTarget
}

type resolvedTarget struct {
	git    *git.GitExtractor
	repo   string
	target git.DiffTarget
}

// NewHandlers builds the handlers with defaults filled in.
func NewHandlers(o Options) *Handlers {
	if o.Transport == "" {
		o.Transport = "stdio"
	}
	if o.LoadConfig == nil {
		o.LoadConfig = config.LoadConfig
	}
	if o.IsLLMAvailable == nil {
		o.IsLLMAvailable = config.IsLLMAvailable
	}
	if o.NewLLM == nil {
		o.NewLLM = func(cfg config.Config) skills.ChatCapable { return llm.NewClient(cfg) }
	}
	if o.BuildNotice == nil {
		o.BuildNotice = llm.BuildUnavailableNotice
	}
	if o.Cache == nil {
		o.Cache = skills.DefaultSkillCache
	}
	if o.Open == nil {
		o.Open = func(target string) { install.OpenInBrowser(target) }
	}
	if o.ResolveGit == nil {
		if o.Transport == "http" {
			o.ResolveGit = allowedRepoResolver(o.Repo, o.AllowedRepoRoots)
		} else {
			defaultRepo := o.Repo
			o.ResolveGit = func(repo string) (*git.GitExtractor, error) {
				if repo == "" {
					repo = defaultRepo
				}
				dir, err := git.ResolveRepoDir(repo)
				if err != nil {
					return nil, err
				}
				return git.NewGitExtractor(dir), nil
			}
		}
	}
	return &Handlers{opts: o, formatter: git.NewDiffFormatter(), savedRuns: map[string]string{}}
}

var refusedRepo = regexp.MustCompile(`^Repository path is not allowed: (.+?)\. Add its parent`)

// allowedRepoResolver keeps an HTTP caller inside the allowed roots. A refusal
// tells the model to involve the user, since only they can widen the list.
func allowedRepoResolver(defaultRepo string, roots []string) func(string) (*git.GitExtractor, error) {
	return func(repo string) (*git.GitExtractor, error) {
		dir, err := git.ResolveAllowedRepoDir(repo, defaultRepo, roots)
		if err != nil {
			if m := refusedRepo.FindStringSubmatch(err.Error()); m != nil {
				return nil, toolError(
					fmt.Sprintf("This DiffStudy server is not allowed to read %s.", m[1]),
					fmt.Sprintf("Ask the user to add %s to DIFFSTUDY_ALLOWED_REPO_ROOTS and restart the DiffStudy MCP server.", filepath.Dir(m[1])),
				)
			}
			return nil, err
		}
		return git.NewGitExtractor(dir), nil
	}
}

func (h *Handlers) artifactsDir() string {
	if h.opts.ArtifactsDir != "" {
		return h.opts.ArtifactsDir
	}
	return skills.DefaultArtifactDir()
}

func (h *Handlers) defaultRepoDir() string {
	repo := h.opts.Repo
	if repo == "" {
		repo = os.Getenv("DIFFSTUDY_REPO")
	}
	if repo == "" {
		repo, _ = os.Getwd()
	}
	abs, _ := filepath.Abs(git.ExpandHome(repo))
	return abs
}

// ---------------------------------------------------------------------------
// Argument helpers

func str(value any) string {
	s, _ := value.(string)
	return strings.TrimSpace(s)
}

func flag(value any) bool {
	return value == true || value == "true" || value == "1"
}

func num(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, !math.IsInf(v, 0) && !math.IsNaN(v)
	case string:
		if strings.TrimSpace(v) == "" {
			return 0, false
		}
		n, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		return n, err == nil && !math.IsInf(n, 0) && !math.IsNaN(n)
	}
	return 0, false
}

func numOr(value any, fallback int) int {
	if n, ok := num(value); ok {
		return int(n)
	}
	return fallback
}

func stringList(value any) []string {
	list, _ := value.([]any)
	out := []string{}
	for _, item := range list {
		if s := str(item); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func joinOr(parts []string) string {
	if len(parts) <= 1 {
		return strings.Join(parts, "")
	}
	return strings.Join(parts[:len(parts)-1], ", ") + ", or " + parts[len(parts)-1]
}

func skillNamesHint(withCheck bool) string {
	suffix := ""
	if withCheck {
		suffix = ", or check"
	}
	return "Use one of: " + skills.DescribeSkillNames() + suffix + "."
}

func resolveFormat(value any) string {
	switch value {
	case "html", "markdown", "notion":
		return value.(string)
	}
	return ""
}

func resolveTheme(value any) string {
	if value == "light" || value == "dark" {
		return value.(string)
	}
	return ""
}

func sanitizeHistory(value any) []llm.ChatMessage {
	list, _ := value.([]any)
	out := []llm.ChatMessage{}
	for _, item := range list {
		entry, ok := item.(map[string]any)
		if !ok {
			continue
		}
		role, _ := entry["role"].(string)
		content, isString := entry["content"].(string)
		if (role == "user" || role == "assistant") && isString {
			out = append(out, llm.ChatMessage{Role: role, Content: content})
		}
	}
	return out
}

func matchesFile(file, wanted string) bool {
	normalized := strings.TrimRight(strings.TrimPrefix(wanted, "./"), "/")
	return file == normalized || strings.HasPrefix(file, normalized+"/")
}

func lowerFirst(s string) string { return strings.ToLower(s) }

var legacyArguments = []struct{ name, use string }{
	{"commit1", "commit"}, {"commit2", "compare"}, {"branch1", "base"}, {"branch2", "head"},
}

// emptyError is "No changes in local changes." plus a question for the user.
func emptyError(t git.DiffTarget, allowProject bool) error {
	base := git.EmptyDiffError(t, git.SurfaceMCP)
	options := []string{`a commit (commit: "HEAD" for the last one)`, `a branch (base: "main")`}
	if allowProject {
		options = append(options, "the whole project (project: true)")
	}
	return &git.DiffStudyError{Code: "empty-diff", Message: base.Message, Hint: "Ask the user whether they mean " + joinOr(options) + "."}
}

func (h *Handlers) requestedRepo(a args) string {
	if repo := str(a["repo"]); repo != "" {
		return git.ExpandHome(repo)
	}
	return ""
}

func (h *Handlers) resolveGit(repo string) (*git.GitExtractor, error) {
	g, err := h.opts.ResolveGit(repo)
	if err != nil {
		var te *ToolError
		if errors.As(err, &te) {
			return nil, err
		}
		return nil, git.ToUserError(err, git.ErrorContext{Repo: repo, Surface: git.SurfaceMCP})
	}
	return g, nil
}

func repoDirOf(g *git.GitExtractor) string {
	abs, _ := filepath.Abs(g.RepoPath())
	return abs
}

func (h *Handlers) resolveTargetFor(a args, scope *errorScope, allowProject bool) (resolvedTarget, error) {
	for _, legacy := range legacyArguments {
		if _, ok := a[legacy.name]; ok {
			return resolvedTarget{}, toolError(fmt.Sprintf("Unknown argument '%s'.", legacy.name), fmt.Sprintf("Use %s instead (commit/compare for commits, base/head for branches).", legacy.use))
		}
	}
	parsed, err := git.ParseTarget(git.TargetInputFrom(a), git.SurfaceMCP)
	if err != nil {
		return resolvedTarget{}, err
	}
	if parsed.Kind == git.TargetProject && !allowProject {
		return resolvedTarget{}, toolError("This tool needs a diff, not the whole project.", "For the whole project, call get_skill_brief with project: true.")
	}
	repoArg := h.requestedRepo(a)
	scope.repo = repoArg
	g, err := h.resolveGit(repoArg)
	if err != nil {
		return resolvedTarget{}, err
	}
	repo := repoDirOf(g)
	scope.repo = repo
	scope.target = &parsed
	target := git.ResolveTargetRefs(g, parsed)
	scope.target = &target
	return resolvedTarget{git: g, repo: repo, target: target}, nil
}

func (h *Handlers) loadDiffs(r resolvedTarget, allowProject bool) ([]git.ParsedDiff, error) {
	diffs, err := git.GetTargetDiffs(r.git, r.target, git.SurfaceMCP)
	if err != nil {
		return nil, err
	}
	if len(diffs) == 0 {
		return nil, emptyError(r.target, allowProject)
	}
	return diffs, nil
}

func targetArgs(r resolvedTarget) jsonx.Obj {
	return jsonx.Obj{{Key: "repo", Value: r.repo}}.Merge(git.TargetToArgs(r.target))
}

func withSkill(skill string, rest jsonx.Obj) jsonx.Obj {
	return jsonx.Obj{{Key: "skill", Value: skill}}.Merge(rest)
}

func briefFallback(a jsonx.Obj) string {
	return "call get_skill_brief with " + jsonx.Stringify(a)
}

// requireModel is DiffStudy's own model, or the no-provider notice as a tool error.
func (h *Handlers) requireModel(fallback, matched string) (config.Config, skills.ChatCapable, error) {
	cfg := h.opts.LoadConfig()
	if cfg.Err != nil {
		return cfg, nil, toolError(cfg.Err.Error(), "")
	}
	if !h.opts.IsLLMAvailable(cfg) {
		notice := h.opts.BuildNotice(cfg)
		return cfg, nil, toolError(llm.FormatUnavailable(notice, "mcp", fallback, matched), "")
	}
	return cfg, h.opts.NewLLM(cfg), nil
}

func (h *Handlers) saveToLibrary(skillID, body, extension string, m skills.ArtifactMetadata) (string, error) {
	return skills.SaveSkillArtifact(skills.SaveOptions{
		SkillID:   skillID,
		Content:   body,
		Extension: extension,
		Label:     m.Label,
		Dir:       h.artifactsDir(),
		Metadata:  &m,
	})
}

func (h *Handlers) entryForPath(savedPath string) skills.ArtifactEntry {
	if entry := skills.ResolveArtifact(savedPath, h.artifactsDir()); entry != nil {
		return *entry
	}
	format := "markdown"
	if strings.HasSuffix(savedPath, ".html") {
		format = "html"
	}
	return skills.ArtifactEntry{
		Path: savedPath, Name: filepath.Base(savedPath), Format: format, ModifiedAt: time.Now(),
		Kind: "result", Label: "Saved result", InLibrary: skills.IsLibraryFile(savedPath, h.artifactsDir()),
	}
}

type skillDelivery struct {
	lines      []string
	structured jsonx.Obj
	links      []jsonx.Obj
}

type deliveryContext struct {
	resolvedTarget
	scope, focus, theme string
	cfg                 config.Config
}

// deliverSkillRun saves HTML results to the library and describes them; text
// results are returned as they are.
func (h *Handlers) deliverSkillRun(entry skills.SkillEntry, result skills.SkillRunResult, c deliveryContext) (skillDelivery, error) {
	if result.HTML != "" {
		key := strings.Join([]string{entry.ID, result.DiffHash, result.Format, c.theme, c.focus, c.repo}, "|")
		h.mu.Lock()
		previous := h.savedRuns[key]
		h.mu.Unlock()
		savedPath := ""
		if result.Cached && previous != "" && skills.ResolveArtifact(previous, h.artifactsDir()) != nil {
			savedPath = previous
		} else {
			saved, err := h.saveToLibrary(entry.ID, result.HTML, "html", skills.ArtifactMetadata{
				Label:   skills.BuildArtifactLabel(filepath.Base(c.repo), git.DescribeTarget(c.target).Slug, c.focus),
				Repo:    c.repo,
				Project: filepath.Base(c.repo),
				Scope:   c.scope,
				Focus:   c.focus,
				Source:  "diffstudy",
				Model:   config.ModelLabel(c.cfg),
			})
			if err != nil {
				return skillDelivery{}, err
			}
			savedPath = saved
		}
		h.mu.Lock()
		h.savedRuns[key] = savedPath
		h.mu.Unlock()
		saved := h.entryForPath(savedPath)
		cached := ""
		if result.Cached {
			cached = " (cached)"
		}
		return skillDelivery{
			lines: []string{
				fmt.Sprintf("%s for %s is ready%s.", entry.Label, lowerFirst(c.scope), cached),
				"Saved to: " + savedPath,
				fmt.Sprintf(`Show it: render that file as an HTML artifact if you can, otherwise call open_artifact with {"ref":"%s","open":true}. Do not paste the HTML into chat.`, saved.Name),
			},
			structured: jsonx.Obj{{Key: "path", Value: savedPath}, {Key: "uri", Value: artifactURI(saved.Name)}},
			links:      []jsonx.Obj{artifactLink(saved)},
		}, nil
	}
	lines := []string{strings.TrimSpace(result.Content)}
	if entry.ID == skills.SocraticTutor {
		lines = append(lines, "---", `To continue, call ask_about_diff with skill: "quiz", the user's answer as question, the same target, and history: the earlier turns plus {"role":"assistant","content":<this reply>}.`)
	}
	return skillDelivery{lines: lines, structured: jsonx.Obj{}}, nil
}

// checkInclude is Check's forced audits as skill ids.
func checkInclude(value any) ([]string, error) {
	out := []string{}
	for _, item := range stringList(value) {
		entry := skills.ResolveSkill(item)
		if entry == nil || entry.Goal != "check" {
			return nil, toolError(fmt.Sprintf("'%s' is not a check.", item), "include accepts security-check and state-check.")
		}
		out = append(out, entry.ID)
	}
	return out, nil
}

func requireSkillArg(value any) (*skills.SkillEntry, error) {
	name := str(value)
	if name == "" {
		return nil, toolError("skill is required.", skillNamesHint(false))
	}
	entry := skills.ResolveSkill(name)
	if entry == nil {
		hint := skillNamesHint(false)
		if strings.EqualFold(name, "check") {
			hint = "For the pre-merge check, call run_check."
		}
		return nil, toolError(fmt.Sprintf("Unknown skill '%s'.", name), hint)
	}
	return entry, nil
}

func (h *Handlers) buildBrief(skillArg string, a args, scope *errorScope) (skills.SkillBrief, error) {
	if skillArg == "" {
		return skills.SkillBrief{}, toolError("skill is required.", skillNamesHint(true))
	}
	isCheck := strings.EqualFold(skillArg, "check")
	var entry *skills.SkillEntry
	if !isCheck {
		if entry = skills.ResolveSkill(skillArg); entry == nil {
			return skills.SkillBrief{}, toolError(fmt.Sprintf("Unknown skill '%s'.", skillArg), skillNamesHint(true))
		}
	}
	resolved, err := h.resolveTargetFor(a, scope, true)
	if err != nil {
		return skills.SkillBrief{}, err
	}
	project := resolved.target.Kind == git.TargetProject
	if isCheck && project {
		return skills.SkillBrief{}, toolError("Check needs a diff, not the whole project.", "Choose local changes (no target), staged: true, commit, or base.")
	}
	var diffs []git.ParsedDiff
	if !project {
		if diffs, err = h.loadDiffs(resolved, true); err != nil {
			return skills.SkillBrief{}, err
		}
	}
	subject := ""
	if resolved.target.Kind == git.TargetCommit && resolved.target.Compare == "" {
		subject = resolved.git.GetCommitSubject(resolved.target.Commit)
	}
	var include []string
	if isCheck {
		if include, err = checkInclude(a["include"]); err != nil {
			return skills.SkillBrief{}, err
		}
	}
	skillID := skills.CheckBriefID
	if !isCheck {
		skillID = entry.ID
	}
	return skills.BuildSkillBrief(skills.BriefOptions{
		SkillID:       skillID,
		RepoDir:       resolved.repo,
		Target:        resolved.target,
		Diffs:         diffs,
		Project:       project,
		Format:        resolveFormat(a["format"]),
		Theme:         resolveTheme(a["theme"]),
		Focus:         str(a["focus"]),
		CommitSubject: subject,
		MaxDiffLines:  numOr(a["maxDiffLines"], git.BudgetMCP),
		Delivery:      "mcp",
		ArtifactsDir:  h.opts.ArtifactsDir,
		Include:       include,
	})
}

func (h *Handlers) provenance(cfg config.Config, result skills.SkillRunResult) llm.Provenance {
	return llm.ProvenanceFrom(cfg, result.Cached, result.Usage, result.DurationMs)
}

func entryName(id string) string {
	if entry := skills.ResolveSkill(id); entry != nil {
		return entry.Name
	}
	return id
}

// ---------------------------------------------------------------------------
// Dispatch

type toolHandler func(h *Handlers, a args, scope *errorScope, c CallContext) (jsonx.Obj, error)

var toolHandlers = map[string]toolHandler{
	"diffstudy_status": (*Handlers).diffstudyStatus,
	"get_diff":         (*Handlers).getDiff,
	"list_commits":     (*Handlers).listCommits,
	"suggest_skills":   (*Handlers).suggestSkills,
	"get_skill":        (*Handlers).getSkill,
	"get_skill_brief":  (*Handlers).getSkillBrief,
	"save_artifact":    (*Handlers).saveArtifact,
	"list_artifacts":   (*Handlers).listArtifacts,
	"open_artifact":    (*Handlers).openArtifact,
	"explain_changes":  (*Handlers).explainChanges,
	"run_skill":        (*Handlers).runSkill,
	"run_check":        (*Handlers).runCheck,
	"ask_about_diff":   (*Handlers).askAboutDiff,
}

// ListTools is the tool catalog.
func (h *Handlers) ListTools() jsonx.Obj {
	return jsonx.Obj{{Key: "tools", Value: catalog.tools}}
}

// CallTool runs a tool. Failures come back as isError results with one line
// plus a hint; only an unknown tool is a protocol error.
func (h *Handlers) CallTool(name string, rawArgs any, c CallContext) (jsonx.Obj, error) {
	handler, ok := toolHandlers[name]
	if !ok {
		return nil, protocolError(InvalidParams, fmt.Sprintf("Unknown tool: %s. Call tools/list to see the available tools.", name))
	}
	a, _ := plain(rawArgs).(map[string]any)
	if a == nil {
		a = map[string]any{}
	}
	scope := &errorScope{}
	result, err := handler(h, a, scope, c)
	if err != nil {
		var pe *ProtocolError
		if errors.As(err, &pe) {
			return nil, err
		}
		return errorResult(FormatToolError(git.ToUserError(err, git.ErrorContext{Target: scope.target, Repo: scope.repo, Surface: git.SurfaceMCP}))), nil
	}
	return result, nil
}

// plain turns DecodeOrdered values into plain Go JSON values.
func plain(value any) any {
	switch v := value.(type) {
	case jsonx.Obj:
		out := map[string]any{}
		for _, field := range v {
			out[field.Key] = plain(field.Value)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = plain(item)
		}
		return out
	case jsonx.Null:
		return nil
	case interface{ Float64() (float64, error) }:
		f, _ := v.Float64()
		return f
	}
	return value
}

// ---------------------------------------------------------------------------
// Tools

func (h *Handlers) diffstudyStatus(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	cfg := h.opts.LoadConfig()
	if cfg.Err != nil {
		return nil, toolError(cfg.Err.Error(), "")
	}
	available := h.opts.IsLLMAvailable(cfg)
	notice := h.opts.BuildNotice(cfg)

	repoArg := h.requestedRepo(a)
	scope.repo = repoArg
	var repo jsonx.Obj
	repoLine := ""
	if g, err := h.resolveGit(repoArg); err == nil {
		repoPath := repoDirOf(g)
		isGitRepo := g.IsRepo()
		branch := ""
		if isGitRepo {
			branch, _ = g.GetCurrentBranch()
		}
		repo = jsonx.Obj{{Key: "path", Value: repoPath}, {Key: "isGitRepo", Value: isGitRepo}}.Opt("branch", branch)
		repoLine = "- Repository: " + repoPath
		switch {
		case !isGitRepo:
			repoLine += " (not a git repository)"
		case branch != "":
			repoLine += " (branch " + branch + ")"
		}
	} else if repoArg != "" {
		return nil, err
	}

	var allowed []string
	allowedLine := "any local path (stdio)"
	if h.opts.Transport == "http" {
		allowed = []string{h.defaultRepoDir()}
		roots := h.opts.AllowedRepoRoots
		if roots == nil {
			for _, root := range filepath.SplitList(os.Getenv("DIFFSTUDY_ALLOWED_REPO_ROOTS")) {
				if root = strings.TrimSpace(root); root != "" {
					roots = append(roots, root)
				}
			}
		}
		allowed = append(allowed, roots...)
		allowedLine = strings.Join(allowed, ", ")
	}
	agents := "none found"
	if len(notice.Found) > 0 {
		names := []string{}
		for _, found := range notice.Found {
			names = append(names, fmt.Sprintf("%s (%s)", found.Name, found.Status))
		}
		agents = strings.Join(names, ", ")
	}
	providerLine := config.ModelLabel(cfg)
	if available {
		providerLine += " (ready)"
	} else {
		providerLine += " (not set up)"
	}
	if cfg.ProviderSource != "" {
		providerLine += ", " + cfg.ProviderSource
	}
	lines := []string{
		"# DiffStudy status",
		"",
		"- Version: " + update.Version,
		"- AI provider: " + providerLine,
		"- Coding-agent CLIs: " + agents,
	}
	if repoLine != "" {
		lines = append(lines, repoLine)
	}
	lines = append(lines,
		"- Library: "+h.artifactsDir(),
		"- Allowed repositories: "+allowedLine,
		fmt.Sprintf("- Diff budgets: %d lines in MCP results, %d in CLI briefs, %d for DiffStudy's model", git.BudgetMCP, git.BudgetBrief, git.BudgetModel),
		"- Transport: "+h.opts.Transport,
		"",
	)
	if available {
		lines = append(lines, "DiffStudy can run its own model (explain_changes, run_skill, run_check, ask_about_diff). Use those only when the user asks; get_skill_brief lets your model do the work.")
	} else {
		lines = append(lines, "DiffStudy's own model is not set up, so use get_skill_brief and do the work with your model. The user can set one up with `diffstudy config`.")
	}

	agentsList := []jsonx.Obj{}
	for _, found := range notice.Found {
		agentsList = append(agentsList, jsonx.Obj{{Key: "id", Value: found.ID}, {Key: "name", Value: found.Name}, {Key: "status", Value: found.Status}, {Key: "usable", Value: found.Usable}})
	}
	structured := jsonx.Obj{
		{Key: "version", Value: update.Version},
		{Key: "provider", Value: string(cfg.Provider)},
		{Key: "model", Value: config.EffectiveModel(cfg)},
		{Key: "available", Value: available},
	}.Opt("providerSource", cfg.ProviderSource).
		Set("codingAgents", agentsList).
		Set("transport", h.opts.Transport).
		Set("defaultRepo", h.defaultRepoDir())
	if repo != nil {
		structured = structured.Set("repo", repo)
	}
	structured = structured.Set("artifactsDir", h.artifactsDir())
	if allowed != nil {
		structured = structured.Set("allowedRepoRoots", allowed)
	}
	structured = structured.Set("budgets", jsonx.Obj{{Key: "brief", Value: git.BudgetBrief}, {Key: "mcp", Value: git.BudgetMCP}, {Key: "model", Value: git.BudgetModel}})
	return textResult(strings.Join(lines, "\n"), structured), nil
}

func (h *Handlers) getDiff(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	resolved, err := h.resolveTargetFor(a, scope, false)
	if err != nil {
		return nil, err
	}
	described := git.DescribeTarget(resolved.target)
	label, gitCommand := described.Scope, described.GitCommand
	diffs, err := h.loadDiffs(resolved, false)
	if err != nil {
		return nil, err
	}
	if wanted := stringList(a["files"]); len(wanted) > 0 {
		kept := []git.ParsedDiff{}
		for _, diff := range diffs {
			for _, file := range wanted {
				if matchesFile(git.FileOf(diff), file) {
					kept = append(kept, diff)
					break
				}
			}
		}
		if len(kept) == 0 {
			return nil, toolError(fmt.Sprintf("None of %s changed in %s.", strings.Join(wanted, ", "), lowerFirst(label)), "Call get_diff with stat: true to see the changed files.")
		}
		diffs = kept
	}

	additions, deletions := totals(diffs)
	stats := fileStats(diffs)
	listed := stats
	if len(listed) > MaxListedFiles {
		listed = listed[:MaxListedFiles]
	}
	base := jsonx.Obj{
		{Key: "scope", Value: label},
		{Key: "repo", Value: resolved.repo},
		{Key: "files", Value: listed},
		{Key: "fileCount", Value: len(stats)},
		{Key: "additions", Value: additions},
		{Key: "deletions", Value: deletions},
	}.Opt("gitCommand", gitCommand)

	if flag(a["stat"]) {
		lines := []string{"# " + label, "", fmt.Sprintf("%d file(s), +%d -%d", len(stats), additions, deletions), ""}
		for _, s := range listed {
			file, _ := s.Get("file")
			status, _ := s.Get("status")
			add, _ := s.Get("additions")
			del, _ := s.Get("deletions")
			lines = append(lines, fmt.Sprintf("- `%s` (%s) +%d -%d", file, status, add, del))
		}
		if len(stats) > len(listed) {
			lines = append(lines, fmt.Sprintf("- ...and %d more (run `%s --stat`)", len(stats)-len(listed), gitCommand))
		}
		return textResult(strings.Join(lines, "\n"), base.Set("format", "stat")), nil
	}

	format := "markdown"
	if f := a["format"]; f == "json" || f == "raw" {
		format = f.(string)
	}
	rendered := renderBudgetedDiff(diffs, numOr(a["maxDiffLines"], git.BudgetMCP), format, renderContext{scope: label, gitCommand: gitCommand, repo: resolved.repo})
	omitted := rendered.omitted
	if len(omitted) > MaxListedFiles {
		omitted = omitted[:MaxListedFiles]
	}
	if omitted == nil {
		omitted = []git.OmittedFile{}
	}
	return textResult(rendered.text, base.Set("format", format).Set("omitted", omitted)), nil
}

func (h *Handlers) listCommits(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	repoArg := h.requestedRepo(a)
	scope.repo = repoArg
	g, err := h.resolveGit(repoArg)
	if err != nil {
		return nil, err
	}
	repo := repoDirOf(g)
	scope.repo = repo
	limit := 10
	if n, ok := num(a["limit"]); ok {
		limit = int(math.Floor(n))
	}
	limit = min(maxCommits, max(1, limit))
	history, err := g.GetCommitHistory(limit)
	if err != nil {
		return nil, err
	}
	commits := []jsonx.Obj{}
	lines := []string{}
	for _, commit := range history {
		date := commit.Date
		if t, err := time.Parse(time.RFC3339, commit.Date); err == nil {
			date = skills.ISOTime(t)
		}
		subject := strings.SplitN(commit.Message, "\n", 2)[0]
		shortSha := commit.Hash
		if len(shortSha) > 7 {
			shortSha = shortSha[:7]
		}
		commits = append(commits, jsonx.Obj{{Key: "sha", Value: commit.Hash}, {Key: "shortSha", Value: shortSha}, {Key: "date", Value: date}, {Key: "subject", Value: subject}, {Key: "author", Value: commit.Author}})
		author := ""
		if commit.Author != "" {
			author = " (" + commit.Author + ")"
		}
		day := date
		if len(day) > 10 {
			day = day[:10]
		}
		lines = append(lines, fmt.Sprintf("- `%s` %s %s%s", shortSha, day, subject, author))
	}
	if len(commits) == 0 {
		return textResult(fmt.Sprintf("No commits yet in %s.", repo), jsonx.Obj{{Key: "repo", Value: repo}, {Key: "commits", Value: commits}}), nil
	}
	text := fmt.Sprintf("# Recent commits in %s\n\n%s\n\nPass a SHA as `commit` to get_diff, get_skill_brief, or the other tools.", repo, strings.Join(lines, "\n"))
	return textResult(text, jsonx.Obj{{Key: "repo", Value: repo}, {Key: "commits", Value: commits}}), nil
}

func (h *Handlers) suggestSkills(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	resolved, err := h.resolveTargetFor(a, scope, false)
	if err != nil {
		return nil, err
	}
	diffs, err := h.loadDiffs(resolved, false)
	if err != nil {
		return nil, err
	}
	label := git.DescribeTarget(resolved.target).Scope
	base := targetArgs(resolved)
	// The agent asked explicitly, so report signals even when background hints are off.
	mode := skills.SkillsBackgroundMode()
	if mode == "off" {
		mode = "suggest"
	}
	suggestions := []jsonx.Obj{}
	blocks := []string{}
	for _, s := range skills.SuggestSkills(diffs, mode) {
		entry := skills.ResolveSkill(s.SkillID)
		evidence := s.Evidence
		if evidence == nil {
			evidence = []string{}
		}
		briefArgs := withSkill(entry.Name, base)
		suggestions = append(suggestions, jsonx.Obj{
			{Key: "skill", Value: entry.Name}, {Key: "id", Value: entry.ID}, {Key: "label", Value: entry.Label},
			{Key: "reason", Value: s.Reason}, {Key: "evidence", Value: evidence}, {Key: "briefArgs", Value: briefArgs},
		})
		block := []string{fmt.Sprintf("- **%s** (`%s`): %s", entry.Label, entry.Name, s.Reason)}
		if len(evidence) > 0 {
			quoted := []string{}
			for _, e := range evidence {
				quoted = append(quoted, "`"+e+"`")
			}
			block = append(block, "  Evidence: "+strings.Join(quoted, ", "))
		}
		block = append(block, "  Build it: get_skill_brief with "+jsonx.Stringify(briefArgs))
		blocks = append(blocks, strings.Join(block, "\n"))
	}
	checkArgs := withSkill("check", base)
	var lines []string
	if len(suggestions) > 0 {
		lines = append([]string{fmt.Sprintf("# Suggested skills for %s", lowerFirst(label)), ""}, blocks...)
	} else {
		lines = []string{fmt.Sprintf("No skill signals in %s. A plain explanation is probably enough; for a guided walkthrough use get_skill_brief with %s.", lowerFirst(label), jsonx.Stringify(withSkill("study", base)))}
	}
	lines = append(lines, "", "Before merging, the full check: get_skill_brief with "+jsonx.Stringify(checkArgs)+".")
	return textResult(strings.Join(lines, "\n"), jsonx.Obj{{Key: "scope", Value: label}, {Key: "suggestions", Value: suggestions}, {Key: "checkArgs", Value: checkArgs}}), nil
}

func (h *Handlers) getSkill(a args, _ *errorScope, _ CallContext) (jsonx.Obj, error) {
	name := str(a["skill"])
	if name == "" {
		list := []jsonx.Obj{}
		lines := []string{}
		for _, e := range skills.SkillRegistry {
			list = append(list, jsonx.Obj{
				{Key: "id", Value: e.ID}, {Key: "name", Value: e.Name}, {Key: "label", Value: e.Label},
				{Key: "goal", Value: e.Goal}, {Key: "output", Value: e.Output}, {Key: "cost", Value: e.Cost}, {Key: "summary", Value: e.Summary},
			})
			lines = append(lines, fmt.Sprintf("- **%s** (`%s`, id `%s`): %s. Goal: %s; output: %s; cost: %s.", e.Label, e.Name, e.ID, e.Summary, e.Goal, e.Output, e.Cost))
		}
		text := "# DiffStudy skills\n\n" + strings.Join(lines, "\n") + "\n\nPlus `check`: a code review with the checks the diff needs, ending with a verdict.\n\nTo run one with your own model, call get_skill_brief with the skill name."
		return textResult(text, jsonx.Obj{{Key: "skills", Value: list}}), nil
	}
	entry := skills.ResolveSkill(name)
	if entry == nil {
		return nil, toolError(fmt.Sprintf("Unknown skill '%s'.", name), skillNamesHint(false))
	}
	if reference := str(a["reference"]); reference != "" {
		text, err := skills.LoadSkillReference(entry.ID, reference, "")
		if err != nil {
			return nil, err
		}
		return textResult(text, jsonx.Obj{{Key: "id", Value: entry.ID}, {Key: "name", Value: entry.Name}, {Key: "label", Value: entry.Label}, {Key: "reference", Value: reference}}), nil
	}
	skill, err := skills.LoadSkill(entry.ID, "")
	if err != nil {
		return nil, err
	}
	meta := []string{fmt.Sprintf("# %s (`%s`, id `%s`)", entry.Label, entry.Name, entry.ID), "- Directory: `" + skill.Dir + "`"}
	if skill.KitDir != "" {
		meta = append(meta, "- Kit: `"+skill.KitDir+"`")
	}
	if skill.ScriptsDir != "" {
		meta = append(meta, "- Scripts: `"+skill.ScriptsDir+"`")
	}
	if skill.ExamplesDir != "" {
		meta = append(meta, "- Examples: `"+skill.ExamplesDir+"`")
	}
	references := skill.References
	if references == nil {
		references = []string{}
	}
	if len(references) > 0 {
		meta = append(meta, "- References (read with `reference`): "+strings.Join(references, ", "))
	}
	return textResult(strings.Join(meta, "\n")+"\n\n---\n\n"+skill.Body, jsonx.Obj{
		{Key: "id", Value: entry.ID}, {Key: "name", Value: entry.Name}, {Key: "label", Value: entry.Label},
		{Key: "references", Value: references}, {Key: "dir", Value: skill.Dir},
	}), nil
}

func (h *Handlers) getSkillBrief(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	brief, err := h.buildBrief(str(a["skill"]), a, scope)
	if err != nil {
		return nil, err
	}
	name := entryName(brief.SkillID)
	var saveArgs jsonx.Obj
	if brief.OutputPath != "" {
		format := "markdown"
		if brief.Format == "html" {
			format = "html"
		}
		saveArgs = jsonx.Obj{{Key: "skill", Value: brief.SkillID}, {Key: "label", Value: brief.Label}, {Key: "repo", Value: brief.Repo}, {Key: "scope", Value: brief.Scope}}.
			Opt("focus", brief.Focus).Set("format", format)
	}
	omitted := brief.OmittedFiles
	if omitted == nil {
		omitted = []git.OmittedFile{}
	}
	structured := jsonx.Obj{
		{Key: "skill", Value: name}, {Key: "title", Value: brief.Title}, {Key: "label", Value: brief.Label},
		{Key: "scope", Value: brief.Scope}, {Key: "format", Value: brief.Format},
	}.Opt("outputPath", brief.OutputPath).
		Set("omittedFiles", omitted).
		Set("repo", brief.Repo).
		Set("project", brief.Project).
		Opt("focus", brief.Focus)
	if saveArgs != nil {
		structured = structured.Set("saveArgs", saveArgs)
	}
	return textResult(brief.Text, structured), nil
}

func libraryskill(skillArg string) string {
	if entry := skills.ResolveSkill(skillArg); entry != nil {
		return entry.ID
	}
	if lowered := strings.ToLower(skillArg); lowered == "check" || lowered == "review" {
		return lowered
	}
	return ""
}

func (h *Handlers) saveArtifact(a args, _ *errorScope, _ CallContext) (jsonx.Obj, error) {
	skillArg := str(a["skill"])
	if skillArg == "" {
		return nil, toolError("skill is required.", skillNamesHint(true))
	}
	skillID := libraryskill(skillArg)
	if skillID == "" {
		return nil, toolError(fmt.Sprintf("Unknown skill '%s'.", skillArg), skillNamesHint(true))
	}
	content, _ := a["content"].(string)
	if strings.TrimSpace(content) == "" {
		return nil, toolError("content is required.", "Pass the complete HTML document or Markdown report as content.")
	}
	if len(content) > maxArtifactBytes {
		return nil, toolError(fmt.Sprintf("content is larger than %d MB.", maxArtifactBytes/(1024*1024)), "Save a shorter document.")
	}
	html := skills.ExtractHTMLDocument(content)
	isHTML := a["format"] == "html" || (a["format"] != "markdown" && html != "")
	repo, project := "", ""
	if repoArg := h.requestedRepo(a); repoArg != "" {
		repo, _ = filepath.Abs(repoArg)
		project = filepath.Base(repo)
	}
	scopeArg := str(a["scope"])
	focus := str(a["focus"])
	label := str(a["label"])
	if label == "" && project != "" {
		subject := scopeArg
		if subject == "" {
			subject = "changes"
		}
		label = skills.BuildArtifactLabel(project, skills.Slugify(subject, "changes"), focus)
	}
	body, extension, kind := content, "md", "Markdown"
	if isHTML {
		extension, kind = "html", "HTML"
		if html != "" {
			body = html
		}
	}
	savedPath, err := h.saveToLibrary(skillID, body, extension, skills.ArtifactMetadata{
		Label: label, Repo: repo, Project: project, Scope: scopeArg, Focus: focus, Source: "agent",
	})
	if err != nil {
		return nil, err
	}
	saved := h.entryForPath(savedPath)

	opened := false
	note := ""
	if flag(a["open"]) {
		if h.opts.Transport == "http" {
			note = "Not opened: this DiffStudy server runs over HTTP and cannot open a browser for the user. Give them the path instead."
		} else {
			h.opts.Open(savedPath)
			opened = true
		}
	}
	openedText := ""
	if opened {
		openedText = " and opened it in the browser"
	}
	lines := []string{fmt.Sprintf("Saved %s (%s) to %s%s.", saved.Label, kind, savedPath, openedText), "Link: " + artifactURI(saved.Name)}
	if note != "" {
		lines = append(lines, note)
	}
	return textResult(strings.Join(lines, "\n"), describeArtifactEntry(saved).Set("opened", opened), artifactLink(saved)), nil
}

func (h *Handlers) listArtifacts(a args, _ *errorScope, _ CallContext) (jsonx.Obj, error) {
	skillArg := str(a["skill"])
	if skillArg != "" && libraryskill(skillArg) == "" {
		return nil, toolError(fmt.Sprintf("Unknown skill '%s'.", skillArg), skillNamesHint(true))
	}
	limit := 20
	if n, ok := num(a["limit"]); ok {
		limit = max(0, int(math.Floor(n)))
	}
	dir := h.artifactsDir()
	project := str(a["project"])
	entries := skills.ListArtifacts(skills.ListOptions{Dir: dir, Limit: limit, Skill: skillArg, Project: project})
	artifacts := []jsonx.Obj{}
	for _, entry := range entries {
		artifacts = append(artifacts, describeArtifactEntry(entry))
	}
	if len(entries) == 0 {
		filtered := ""
		if skillArg != "" || project != "" {
			filtered = " matching that filter"
		}
		return textResult(fmt.Sprintf("No saved results%s yet in %s.", filtered, dir), jsonx.Obj{{Key: "dir", Value: dir}, {Key: "artifacts", Value: artifacts}}), nil
	}
	lines := []string{"# Library (" + dir + ")", "", "| Saved | Kind | Project | Subject | File |", "|---|---|---|---|---|"}
	for _, entry := range entries {
		date := entry.ModifiedAt.UTC().Format("2006-01-02 15:04")
		lines = append(lines, fmt.Sprintf("| %s | %s | %s | %s | `%s` |", date, entry.Label, entry.Project, entry.Scope, entry.Name))
	}
	lines = append(lines, "", `Open one with open_artifact (ref: the file name, its artifact:// link, or "latest").`)
	return textResult(strings.Join(lines, "\n"), jsonx.Obj{{Key: "dir", Value: dir}, {Key: "artifacts", Value: artifacts}}), nil
}

var (
	positionRef  = regexp.MustCompile(`^\d+$`)
	viewableFile = regexp.MustCompile(`(?i)\.(?:html?|md)$`)
)

func (h *Handlers) openArtifact(a args, _ *errorScope, _ CallContext) (jsonx.Obj, error) {
	rawRef := str(a["ref"])
	if rawRef == "" {
		rawRef = "latest"
	}
	ref := rawRef
	if strings.HasPrefix(rawRef, "artifact://") {
		if decoded, err := url.PathUnescape(strings.TrimPrefix(rawRef, "artifact://")); err == nil {
			ref = decoded
		} else {
			ref = strings.TrimPrefix(rawRef, "artifact://")
		}
	}
	if positionRef.MatchString(strings.TrimSpace(ref)) {
		// Positions shift as results are saved and depend on list filters; names do not.
		return nil, toolError(fmt.Sprintf("'%s' is a list position, not a saved result.", ref), `Pass the file name or artifact:// link from list_artifacts, or "latest".`)
	}
	notFound := toolError(fmt.Sprintf("No saved result matches '%s'.", rawRef), "Call list_artifacts to see what is saved.")
	entry := skills.ResolveArtifact(ref, h.artifactsDir())
	if entry == nil {
		return nil, notFound
	}
	if !entry.InLibrary {
		if h.opts.Transport == "http" {
			return nil, toolError(fmt.Sprintf("'%s' is not in the DiffStudy library.", rawRef), "Over HTTP only saved results can be opened. Call list_artifacts to see them.")
		}
		real, err := filepath.EvalSymlinks(entry.Path)
		if err != nil {
			return nil, notFound
		}
		if !viewableFile.MatchString(entry.Path) || !viewableFile.MatchString(real) {
			return nil, toolError(fmt.Sprintf("'%s' is not an HTML or Markdown file.", rawRef), "Pass a saved result: latest, or a file name from list_artifacts.")
		}
	}

	opened := false
	if flag(a["open"]) {
		if h.opts.Transport == "http" {
			return nil, toolError("Opening a browser only works when DiffStudy runs locally over stdio.", "Use read: true to get the content, or give the user the path: "+entry.Path)
		}
		h.opts.Open(entry.Path)
		opened = true
	}

	uri := artifactURI(entry.Name)
	extra := []jsonx.Obj{artifactLink(*entry)}
	read := flag(a["read"])
	if read {
		text, err := skills.ReadArtifact(*entry, h.artifactsDir())
		if err != nil {
			return nil, err
		}
		extra = append(extra, jsonx.Obj{{Key: "type", Value: "resource"}, {Key: "resource", Value: jsonx.Obj{{Key: "uri", Value: uri}, {Key: "mimeType", Value: artifactMimeType(entry.Format)}, {Key: "text", Value: text}}}})
	}
	openedText := ""
	if opened {
		openedText = " (opened in the browser)"
	}
	lines := []string{fmt.Sprintf("%s: %s%s", entry.Label, entry.Path, openedText)}
	if entry.Scope != "" {
		lines = append(lines, "Subject: "+entry.Scope)
	}
	lines = append(lines, "Link: "+uri)
	if read {
		lines = append(lines, "The content is attached as a resource.")
	}
	return textResult(strings.Join(lines, "\n"), describeArtifactEntry(*entry).Set("opened", opened), extra...), nil
}

func (h *Handlers) explainChanges(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	resolved, err := h.resolveTargetFor(a, scope, false)
	if err != nil {
		return nil, err
	}
	focus := str(a["focus"])
	cfg, client, err := h.requireModel(briefFallback(withSkill("study", targetArgs(resolved)).Opt("focus", focus)), "")
	if err != nil {
		return nil, err
	}
	diffs, err := h.loadDiffs(resolved, false)
	if err != nil {
		return nil, err
	}
	label := git.DescribeTarget(resolved.target).Scope
	suffix := ""
	if focus != "" {
		suffix = "Focus the explanation on: " + focus
	}
	result, err := skills.RunPromptOnDiffs(client, diffs, skills.PromptRun{
		ID:     "explain",
		Label:  "Explanation",
		Prompt: func(fitted []git.ParsedDiff) string { return llm.CreateExplainPrompt(h.formatter, fitted) },
		Suffix: suffix,
		Focus:  focus,
		Cache:  h.opts.Cache,
	})
	if err != nil {
		return nil, err
	}
	provenance := h.provenance(cfg, result)
	followUps := []jsonx.Obj{}
	deeper := []string{"## Go deeper", ""}
	for _, entry := range skills.FollowUpSkills("") {
		followArgs := withSkill(entry.Name, targetArgs(resolved)).Opt("focus", focus)
		followUps = append(followUps, jsonx.Obj{{Key: "skill", Value: entry.Name}, {Key: "label", Value: entry.Label}, {Key: "args", Value: followArgs}})
		deeper = append(deeper, fmt.Sprintf("- %s: run_skill with %s", entry.Label, jsonx.Stringify(followArgs)))
	}
	deeper = append(deeper, "", "Or build any of them with your own model: get_skill_brief with the same arguments.")
	text := strings.Join([]string{"# " + label, strings.TrimSpace(result.Content), strings.Join(deeper, "\n"), provenanceFooter(provenance)}, "\n\n")
	return textResult(text, jsonx.Obj{{Key: "scope", Value: label}, {Key: "followUps", Value: followUps}, {Key: "provenance", Value: provenance}}), nil
}

func (h *Handlers) runSkill(a args, scope *errorScope, _ CallContext) (jsonx.Obj, error) {
	entry, err := requireSkillArg(a["skill"])
	if err != nil {
		return nil, err
	}
	resolved, err := h.resolveTargetFor(a, scope, false)
	if err != nil {
		return nil, err
	}
	focus := str(a["focus"])
	theme := ""
	if entry.ID == skills.VisualizeDiff {
		if theme = resolveTheme(a["theme"]); theme == "" {
			theme = "light"
		}
	}
	format := "markdown"
	if entry.Output == "html" {
		if format = resolveFormat(a["format"]); format == "" {
			format = "html"
		}
	}
	fallback := withSkill(entry.Name, targetArgs(resolved)).Opt("focus", focus)
	if a["format"] != nil && a["format"] != "" && a["format"] != false {
		fallback = fallback.Set("format", format)
	}
	if theme != "" && a["theme"] != nil && a["theme"] != "" && a["theme"] != false {
		fallback = fallback.Set("theme", theme)
	}
	cfg, client, err := h.requireModel(briefFallback(fallback), "")
	if err != nil {
		return nil, err
	}
	diffs, err := h.loadDiffs(resolved, false)
	if err != nil {
		return nil, err
	}
	label := git.DescribeTarget(resolved.target).Scope
	result, err := skills.RunSkillOnDiffs(client, entry.ID, diffs, skills.RunOptions{
		PromptOptions: skills.PromptOptions{Format: format, Theme: theme, Scope: label, Focus: focus},
		Refresh:       flag(a["refresh"]),
		Cache:         h.opts.Cache,
	})
	if err != nil {
		return nil, err
	}
	provenance := h.provenance(cfg, result)
	delivered, err := h.deliverSkillRun(*entry, result, deliveryContext{resolvedTarget: resolved, scope: label, focus: focus, theme: theme, cfg: cfg})
	if err != nil {
		return nil, err
	}
	structured := jsonx.Obj{
		{Key: "skill", Value: entry.Name}, {Key: "id", Value: entry.ID}, {Key: "label", Value: entry.Label},
		{Key: "scope", Value: label}, {Key: "format", Value: result.Format},
	}.Merge(delivered.structured).Set("provenance", provenance)
	text := strings.Join(append(delivered.lines, provenanceFooter(provenance)), "\n\n")
	return textResult(text, structured, delivered.links...), nil
}

func checkSections(sections []skills.CheckSection) []jsonx.Obj {
	out := []jsonx.Obj{}
	for _, s := range sections {
		section := jsonx.Obj{{Key: "id", Value: s.ID}, {Key: "label", Value: s.Label}, {Key: "cached", Value: s.Cached}}
		if s.Error {
			section = section.Set("error", true)
		}
		out = append(out, section.Opt("verdict", s.Verdict))
	}
	return out
}

func allCached(sections []skills.CheckSection) bool {
	for _, s := range sections {
		if !s.Cached {
			return false
		}
	}
	return true
}

func (h *Handlers) runCheck(a args, scope *errorScope, c CallContext) (jsonx.Obj, error) {
	include, err := checkInclude(a["include"])
	if err != nil {
		return nil, err
	}
	resolved, err := h.resolveTargetFor(a, scope, false)
	if err != nil {
		return nil, err
	}
	// The fallback brief keeps the forced audits, so the agent runs what was asked for.
	fallback := withSkill("check", targetArgs(resolved))
	if len(include) > 0 {
		names := []string{}
		for _, id := range include {
			names = append(names, entryName(id))
		}
		fallback = fallback.Set("include", names)
	}
	cfg, client, err := h.requireModel(briefFallback(fallback), "")
	if err != nil {
		return nil, err
	}
	diffs, err := h.loadDiffs(resolved, false)
	if err != nil {
		return nil, err
	}
	label := git.DescribeTarget(resolved.target).Scope
	total := 1 + len(skills.PlanCheck(diffs, include).Run)
	report := func(progress int, message string) {
		if c.OnProgress != nil {
			c.OnProgress(progress, total, message)
		}
	}
	report(0, fmt.Sprintf("Running %d part(s)", total))
	started := time.Now()
	result := skills.RunCheck(client, diffs, skills.CheckOptions{
		Scope:   label,
		Include: include,
		Refresh: flag(a["refresh"]),
		Cache:   h.opts.Cache,
		OnSectionDone: func(section skills.CheckSection, done, _ int) {
			state := "done"
			if section.Error {
				state = "failed"
			}
			report(done, section.Label+" "+state)
		},
	})
	provenance := llm.ProvenanceFrom(cfg, allCached(result.Sections), nil, time.Since(started).Milliseconds())
	verdict := result.Verdict
	if verdict == "" {
		verdict = "none given (no part ended with a verdict line)"
	}
	withoutVerdict := result
	withoutVerdict.Verdict = ""
	text := strings.Join([]string{"**Verdict:** " + verdict, "# Check: " + label, skills.FormatCheckResult(withoutVerdict), provenanceFooter(provenance)}, "\n\n")
	skipped := result.Skipped
	if skipped == nil {
		skipped = []skills.SkippedAudit{}
	}
	incomplete := result.Incomplete
	if incomplete == nil {
		incomplete = []string{}
	}
	structured := jsonx.Obj{{Key: "scope", Value: label}}.
		Opt("verdict", result.Verdict).
		Opt("verdictLevel", result.Level).
		Set("incomplete", incomplete).
		Set("sections", checkSections(result.Sections)).
		Set("skipped", skipped).
		Set("provenance", provenance)
	return textResult(text, structured), nil
}

func (h *Handlers) askAboutDiff(a args, scope *errorScope, c CallContext) (jsonx.Obj, error) {
	question := str(a["question"])
	if question == "" {
		return nil, toolError("question is required.", "Pass the user's question, or their answer when continuing a quiz.")
	}
	forcedName := str(a["skill"])
	history := sanitizeHistory(a["history"])

	type route struct {
		check              bool
		entry              *skills.SkillEntry
		matched, requested string
	}
	var r *route
	if forcedName != "" {
		if strings.EqualFold(forcedName, "check") {
			r = &route{check: true, requested: "check"}
		} else {
			entry, err := requireSkillArg(forcedName)
			if err != nil {
				return nil, err
			}
			r = &route{entry: entry, requested: forcedName}
		}
	} else if a["route"] != false && a["route"] != "false" {
		if routed := skills.RouteQuestion(question); routed != nil {
			if routed.Kind == "check" {
				r = &route{check: true, matched: routed.Matched}
			} else {
				r = &route{entry: routed.Entry, matched: routed.Matched}
			}
		}
	}

	resolved, err := h.resolveTargetFor(a, scope, false)
	if err != nil {
		return nil, err
	}
	routeLabel := "Plain answer"
	fallback := "call get_diff with " + jsonx.Stringify(targetArgs(resolved)) + " and answer from it"
	matchedNote := ""
	if r != nil {
		name := "check"
		routeLabel = "Check"
		if !r.check {
			name, routeLabel = r.entry.Name, r.entry.Label
		}
		args := withSkill(name, targetArgs(resolved))
		if !r.check && r.entry.ID != skills.SocraticTutor {
			args = args.Set("focus", question)
		}
		fallback = briefFallback(args)
		matchedNote = fmt.Sprintf("Matched %s, not run.", routeLabel)
	}
	cfg, client, err := h.requireModel(fallback, matchedNote)
	if err != nil {
		return nil, err
	}
	diffs, err := h.loadDiffs(resolved, false)
	if err != nil {
		return nil, err
	}
	label := git.DescribeTarget(resolved.target).Scope
	header := ""
	if r != nil {
		why := "asked for " + r.requested
		if r.matched != "" {
			why = fmt.Sprintf(`matched "%s"`, r.matched)
		}
		header = fmt.Sprintf("_Answered with %s (%s)._", routeLabel, why)
	}
	base := func(skill string) jsonx.Obj {
		return jsonx.Obj{{Key: "scope", Value: label}, {Key: "answeredWith", Value: routeLabel}, {Key: "skill", Value: skill}}.Opt("matched", r.matched)
	}

	if r != nil && r.check {
		started := time.Now()
		result := skills.RunCheck(client, diffs, skills.CheckOptions{
			Scope: label,
			Cache: h.opts.Cache,
			OnSectionDone: func(section skills.CheckSection, done, total int) {
				if c.OnProgress != nil {
					c.OnProgress(done, total, section.Label+" done")
				}
			},
		})
		provenance := llm.ProvenanceFrom(cfg, allCached(result.Sections), nil, time.Since(started).Milliseconds())
		text := joinNonEmpty("\n\n", header, skills.FormatCheckResult(result), provenanceFooter(provenance))
		return textResult(text, base("check").Opt("verdict", result.Verdict).Opt("verdictLevel", result.Level).Set("provenance", provenance)), nil
	}

	if r != nil {
		entry := r.entry
		isTutor := entry.ID == skills.SocraticTutor
		format := "markdown"
		if entry.Output == "html" {
			format = "html"
		}
		theme := ""
		if entry.ID == skills.VisualizeDiff {
			theme = "light"
		}
		options := skills.RunOptions{
			PromptOptions: skills.PromptOptions{Format: format, Theme: theme, Scope: label},
			Cache:         h.opts.Cache,
		}
		focus := ""
		if isTutor {
			options.History = history
			options.Message = question
		} else {
			options.PromptOptions.Focus = question
			focus = question
		}
		result, err := skills.RunSkillOnDiffs(client, entry.ID, diffs, options)
		if err != nil {
			return nil, err
		}
		provenance := h.provenance(cfg, result)
		delivered, err := h.deliverSkillRun(*entry, result, deliveryContext{resolvedTarget: resolved, scope: label, focus: focus, cfg: cfg})
		if err != nil {
			return nil, err
		}
		parts := append([]string{header}, delivered.lines...)
		text := joinNonEmpty("\n\n", append(parts, provenanceFooter(provenance))...)
		return textResult(text, base(entry.Name).Merge(delivered.structured).Set("provenance", provenance), delivered.links...), nil
	}

	result, err := skills.RunPromptOnDiffs(client, diffs, skills.PromptRun{
		ID:      "question",
		Label:   "Answer",
		Prompt:  func(fitted []git.ParsedDiff) string { return llm.CreateQuestionPrompt(h.formatter, fitted, question) },
		Focus:   question,
		History: history,
		Cache:   h.opts.Cache,
	})
	if err != nil {
		return nil, err
	}
	provenance := h.provenance(cfg, result)
	text := strings.TrimSpace(result.Content) + "\n\n" + provenanceFooter(provenance)
	return textResult(text, jsonx.Obj{{Key: "scope", Value: label}, {Key: "answeredWith", Value: routeLabel}, {Key: "provenance", Value: provenance}}), nil
}
