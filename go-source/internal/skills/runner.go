package skills

import (
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/llm"
)

// ChatCapable is anything that can answer a chat (llm.Client, test fakes).
type ChatCapable interface {
	Chat(messages []llm.ChatMessage) (llm.LLMResponse, error)
}

func clientCacheIdentity(client ChatCapable) string {
	if identified, ok := client.(interface{ CacheIdentity() string }); ok {
		return identified.CacheIdentity()
	}
	return ""
}

// SkillRunResult is one model answer for a diff.
type SkillRunResult struct {
	SkillID  string          `json:"skillId"`
	Label    string          `json:"label"`
	Format   string          `json:"format"`
	Content  string          `json:"content"`
	HTML     string          `json:"html,omitempty"`
	DiffHash string          `json:"diffHash"`
	Focus    string          `json:"focus,omitempty"`
	Cached   bool            `json:"cached"`
	Usage    *llm.TokenUsage `json:"usage,omitempty"`
	// DurationMs is the model call's wall time; -1 when unknown.
	DurationMs int64     `json:"-"`
	CreatedAt  time.Time `json:"-"`
}

// RunOptions configures RunSkillOnDiffs.
type RunOptions struct {
	PromptOptions
	History []llm.ChatMessage
	Message string
	Cache   *ResultCache[SkillRunResult]
	Refresh bool
	// MaxDiffLines defaults to the model budget.
	MaxDiffLines int
	// Suffix is appended to the user prompt; cached apart under Variant.
	Suffix  string
	Variant string
}

// DefaultSkillCache is shared by every caller in the process.
var DefaultSkillCache = NewResultCache[SkillRunResult](50)

// ReviewID is the cache id of Check's code review.
const ReviewID = "review"

// CheckVerdictInstruction is the last line every Check review ends with.
const CheckVerdictInstruction = "End with one line on its own, exactly one of: `Verdict: Ready to merge`, `Verdict: Merge after small fixes`, or `Verdict: Needs changes before merge`, followed by a short reason."

// CheckAuditVerdictInstruction makes each audit inside Check give its own verdict.
const CheckAuditVerdictInstruction = "This audit is one part of a pre-merge check. " + CheckVerdictInstruction + " Judge only what this audit covers: any blocking finding means `Verdict: Needs changes before merge`."

// CheckCombinedVerdictInstruction is the brief wording for one verdict over every part.
const CheckCombinedVerdictInstruction = CheckVerdictInstruction + " The verdict covers every part: if any part needs changes, the verdict is Needs changes before merge; if a part could not be completed, say the check is incomplete instead of Ready to merge."

func cacheOf(c *ResultCache[SkillRunResult]) *ResultCache[SkillRunResult] {
	if c != nil {
		return c
	}
	return DefaultSkillCache
}

func budgetOf(n int) int {
	if n > 0 {
		return n
	}
	if n < 0 {
		return 0
	}
	return git.BudgetModel
}

func omittedForPrompt(omitted []git.OmittedFile) string {
	return git.FormatOmittedSection(omitted, git.OmittedOptions{Heading: "Files left out of this prompt"})
}

func joinNonEmpty(parts ...string) string {
	out := []string{}
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, "\n\n")
}

func defaultFormat(skillID, format string) string {
	if format != "" {
		return format
	}
	if e := GetSkillEntry(skillID); e != nil && e.Output == "html" {
		return "html"
	}
	return "markdown"
}

// PeekSkillResult returns the cached result for a skill and diff, without a model call.
func PeekSkillResult(skillID string, diffs []git.ParsedDiff, format, theme, focus string, cache *ResultCache[SkillRunResult]) (SkillRunResult, bool) {
	key := CacheKey{SkillID: skillID, DiffHash: HashDiffs(diffs), Format: defaultFormat(skillID, format), Theme: theme, Focus: focus}
	hit, ok := cacheOf(cache).Get(key.String())
	if ok {
		hit.Cached = true
	}
	return hit, ok
}

func labelFor(id, fallback string) string {
	if e := GetSkillEntry(id); e != nil {
		return e.Label
	}
	return fallback
}

// RunSkillOnDiffs runs a skill, reusing a cached result for the same diff.
// Tutor sessions and follow-up turns are never cached.
func RunSkillOnDiffs(client ChatCapable, skillID string, diffs []git.ParsedDiff, o RunOptions) (SkillRunResult, error) {
	fitted := git.FitDiffsToBudget(diffs, budgetOf(o.MaxDiffLines))
	prompt := o.PromptOptions
	if prompt.OmittedNote == "" {
		prompt.OmittedNote = omittedForPrompt(fitted.Omitted)
	}
	built, err := CreateSkillPrompt(skillID, fitted.Diffs, prompt)
	if err != nil {
		return SkillRunResult{}, err
	}
	id := built.Skill.ID
	diffHash := HashDiffs(diffs)
	cache := cacheOf(o.Cache)
	cacheable := id != SocraticTutor && len(o.History) == 0 && o.Message == ""
	key := func() string {
		return CacheKey{Model: clientCacheIdentity(client), SkillID: id, DiffHash: diffHash, Format: built.Format, Theme: o.Theme, Focus: o.Focus, Variant: o.Variant}.String()
	}
	if cacheable && !o.Refresh {
		if hit, ok := cache.Get(key()); ok {
			hit.Cached = true
			return hit, nil
		}
	}

	user := built.UserPrompt
	if o.Suffix != "" {
		user += "\n\n" + o.Suffix
	}
	messages := []llm.ChatMessage{{Role: "system", Content: built.SystemPrompt}, {Role: "user", Content: user}}
	messages = append(messages, o.History...)
	if o.Message != "" {
		messages = append(messages, llm.ChatMessage{Role: "user", Content: o.Message})
	}
	started := time.Now()
	response, err := client.Chat(messages)
	if err != nil {
		return SkillRunResult{}, err
	}
	result := SkillRunResult{
		SkillID:    id,
		Label:      labelFor(id, built.Skill.Name),
		Format:     built.Format,
		Content:    response.Content,
		DiffHash:   diffHash,
		Focus:      o.Focus,
		Usage:      response.Tokens(),
		DurationMs: time.Since(started).Milliseconds(),
		CreatedAt:  time.Now(),
	}
	if built.Format == "html" {
		result.HTML = ExtractHTMLDocument(response.Content)
	}
	if cacheable {
		cache.Set(key(), result)
	}
	return result, nil
}

// PromptRun is a budgeted, cached plain prompt (explain, summary, question).
type PromptRun struct {
	ID     string
	Label  string
	Prompt func(diffs []git.ParsedDiff) string
	// Suffix goes after the "left out" list, e.g. a focus line.
	Suffix       string
	Cache        *ResultCache[SkillRunResult]
	Focus        string
	Refresh      bool
	History      []llm.ChatMessage
	MaxDiffLines int
}

// RunPromptOnDiffs runs a plain prompt with the same budget and cache rules as skills.
func RunPromptOnDiffs(client ChatCapable, diffs []git.ParsedDiff, run PromptRun) (SkillRunResult, error) {
	cache := cacheOf(run.Cache)
	diffHash := HashDiffs(diffs)
	key := func() string {
		return CacheKey{Model: clientCacheIdentity(client), SkillID: run.ID, DiffHash: diffHash, Focus: run.Focus}.String()
	}
	cacheable := len(run.History) == 0
	if cacheable && !run.Refresh {
		if hit, ok := cache.Get(key()); ok {
			hit.Cached = true
			return hit, nil
		}
	}
	fitted := git.FitDiffsToBudget(diffs, budgetOf(run.MaxDiffLines))
	messages := []llm.ChatMessage{{Role: "system", Content: llm.SystemPrompt}}
	messages = append(messages, run.History...)
	messages = append(messages, llm.ChatMessage{Role: "user", Content: joinNonEmpty(run.Prompt(fitted.Diffs), omittedForPrompt(fitted.Omitted), run.Suffix)})
	started := time.Now()
	response, err := client.Chat(messages)
	if err != nil {
		return SkillRunResult{}, err
	}
	result := SkillRunResult{
		SkillID:    run.ID,
		Label:      run.Label,
		Format:     "markdown",
		Content:    response.Content,
		DiffHash:   diffHash,
		Focus:      run.Focus,
		Usage:      response.Tokens(),
		DurationMs: time.Since(started).Milliseconds(),
		CreatedAt:  time.Now(),
	}
	if cacheable {
		cache.Set(key(), result)
	}
	return result, nil
}

// ListCachedResults is the latest cached result per skill for a diff.
// Answers to specific questions (runs with a focus) are left out.
func ListCachedResults(diffHash string, cache *ResultCache[SkillRunResult]) []SkillRunResult {
	return ListCachedModelResults(diffHash, cache, "")
}

// ListCachedModelResults returns ready results for the effective model settings.
func ListCachedModelResults(diffHash string, cache *ResultCache[SkillRunResult], model string) []SkillRunResult {
	latest := map[string]SkillRunResult{}
	order := []string{}
	for _, r := range cacheOf(cache).ValuesMatching(func(key string) bool {
		parts := strings.SplitN(key, "|", 4)
		return len(parts) > 2 && parts[0] == model && parts[2] == diffHash
	}) {
		if GetSkillEntry(r.SkillID) == nil || r.Focus != "" {
			continue
		}
		previous, seen := latest[r.SkillID]
		if !seen {
			order = append(order, r.SkillID)
		}
		if !seen || !previous.CreatedAt.After(r.CreatedAt) {
			latest[r.SkillID] = r
		}
	}
	out := []SkillRunResult{}
	for _, id := range order {
		out = append(out, latest[id])
	}
	return out
}

// CheckSection is one part of a pre-merge check.
type CheckSection struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Icon    string `json:"icon"`
	Content string `json:"content"`
	Cached  bool   `json:"cached"`
	Error   bool   `json:"error,omitempty"`
	// Verdict is this section's own `Verdict:` line, when it gave one.
	Verdict string `json:"verdict,omitempty"`
}

// SkippedAudit is an audit Check did not run, and why.
type SkippedAudit struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Reason string `json:"reason"`
}

// CheckPlan is which audits a check runs.
type CheckPlan struct {
	Run     []string       `json:"run"`
	Skipped []SkippedAudit `json:"skipped"`
}

// CheckSkills are the audits Check can add to its code review.
var CheckSkills = []string{SecurityAudit, AuditStateMachines}

// PlanCheck runs an audit when the diff shows a matching signal or the caller forces it.
func PlanCheck(diffs []git.ParsedDiff, include []string) CheckPlan {
	signalled := map[string]bool{}
	for _, s := range DetectDiffSignals(diffs) {
		signalled[s.SkillID] = true
	}
	plan := CheckPlan{Run: []string{}, Skipped: []SkippedAudit{}}
	for _, id := range CheckSkills {
		if signalled[id] || contains(include, id) {
			plan.Run = append(plan.Run, id)
			continue
		}
		reason := "No state or workflow logic detected"
		if id == SecurityAudit {
			reason = "No security-sensitive code detected"
		}
		plan.Skipped = append(plan.Skipped, SkippedAudit{ID: id, Label: labelFor(id, id), Reason: reason})
	}
	return plan
}

// CheckOptions configures RunCheck.
type CheckOptions struct {
	Scope        string
	Include      []string
	Cache        *ResultCache[SkillRunResult]
	Refresh      bool
	MaxDiffLines int
	// OnSectionDone reports each part as it finishes (one call at a time).
	OnSectionDone func(section CheckSection, done, total int)
}

// CheckResult is a combined check.
type CheckResult struct {
	DiffHash string         `json:"diffHash"`
	Sections []CheckSection `json:"sections"`
	Skipped  []SkippedAudit `json:"skipped"`
	CheckVerdict
}

// CheckVerdict is one verdict over every section.
type CheckVerdict struct {
	Verdict string `json:"verdict,omitempty"`
	// Level is ready, small-fixes, needs-changes or incomplete.
	Level string `json:"verdictLevel,omitempty"`
	// Incomplete lists sections that failed or gave no verdict.
	Incomplete []string `json:"incomplete"`
}

func runReview(client ChatCapable, diffs []git.ParsedDiff, diffHash string, cache *ResultCache[SkillRunResult], refresh bool, maxDiffLines int) (SkillRunResult, error) {
	return RunPromptOnDiffs(client, diffs, PromptRun{
		ID:           ReviewID,
		Label:        "Code review",
		Prompt:       func(d []git.ParsedDiff) string { return llm.CreateReviewPrompt(formatter, d) },
		Suffix:       CheckVerdictInstruction,
		Cache:        cache,
		Refresh:      refresh,
		MaxDiffLines: maxDiffLines,
	})
}

// CheckPart is one part of a check, before it runs.
type CheckPart struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Icon  string `json:"icon"`
}

// CheckParts lists the parts a check runs, in order: the code review, then the
// planned audits.
func CheckParts(plan CheckPlan) []CheckPart {
	parts := []CheckPart{{ID: ReviewID, Label: "Code review", Icon: "📋"}}
	for _, id := range plan.Run {
		icon := "🧩"
		if e := GetSkillEntry(id); e != nil {
			icon = e.Icon
		}
		parts = append(parts, CheckPart{ID: id, Label: labelFor(id, id), Icon: icon})
	}
	return parts
}

type checkJob struct {
	id, label, icon string
	run             func() (SkillRunResult, error)
}

// RunCheck runs a code review plus the relevant audits in parallel.
func RunCheck(client ChatCapable, diffs []git.ParsedDiff, o CheckOptions) CheckResult {
	cache := cacheOf(o.Cache)
	diffHash := HashDiffs(diffs)
	plan := PlanCheck(diffs, o.Include)

	var jobs []checkJob
	for _, part := range CheckParts(plan) {
		id := part.ID
		job := checkJob{id: id, label: part.Label, icon: part.Icon, run: func() (SkillRunResult, error) {
			return RunSkillOnDiffs(client, id, diffs, RunOptions{
				PromptOptions: PromptOptions{Format: "markdown", Scope: o.Scope},
				Cache:         cache,
				Refresh:       o.Refresh,
				MaxDiffLines:  o.MaxDiffLines,
				Suffix:        CheckAuditVerdictInstruction,
				Variant:       "check",
			})
		}}
		if id == ReviewID {
			job.run = func() (SkillRunResult, error) {
				return runReview(client, diffs, diffHash, cache, o.Refresh, o.MaxDiffLines)
			}
		}
		jobs = append(jobs, job)
	}

	sections := make([]CheckSection, len(jobs))
	var wg sync.WaitGroup
	var progress sync.Mutex
	done := 0
	for i, job := range jobs {
		wg.Add(1)
		go func(i int, job checkJob) {
			defer wg.Done()
			section := CheckSection{ID: job.id, Label: job.label, Icon: job.icon}
			result, err := safeRun(job.run)
			if err != nil {
				section.Content = "Failed: " + err.Error()
				section.Error = true
			} else {
				section.Content = result.Content
				section.Cached = result.Cached
				section.Verdict = ExtractVerdict(result.Content)
			}
			sections[i] = section
			if o.OnSectionDone != nil {
				progress.Lock()
				done++
				o.OnSectionDone(section, done, len(jobs))
				progress.Unlock()
			}
		}(i, job)
	}
	wg.Wait()
	return CheckResult{DiffHash: diffHash, Sections: sections, Skipped: plan.Skipped, CheckVerdict: CombineCheckVerdict(sections)}
}

func safeRun(run func() (SkillRunResult, error)) (result SkillRunResult, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%v", r)
		}
	}()
	return run()
}

var levelRank = map[string]int{"ready": 0, "small-fixes": 1, "needs-changes": 2}

// VerdictLevel is ready, small-fixes or needs-changes, or "" when the text is none of them.
func VerdictLevel(verdict string) string {
	text := strings.ToLower(strings.TrimSpace(verdict))
	switch {
	case strings.HasPrefix(text, "ready to merge"):
		return "ready"
	case strings.HasPrefix(text, "merge after small fixes"):
		return "small-fixes"
	case strings.HasPrefix(text, "needs changes"):
		return "needs-changes"
	}
	return ""
}

// CombineCheckVerdict: the most severe section wins; a failed or silent
// section makes the check incomplete, so it is never Ready unless every part agrees.
func CombineCheckVerdict(sections []CheckSection) CheckVerdict {
	failed, silent := []string{}, []string{}
	for _, s := range sections {
		if s.Error {
			failed = append(failed, s.Label)
		} else if VerdictLevel(s.Verdict) == "" {
			silent = append(silent, s.Label)
		}
	}
	incomplete := append(append([]string{}, failed...), silent...)

	var worst *CheckSection
	worstLevel := ""
	for i := range sections {
		s := &sections[i]
		if s.Error {
			continue
		}
		level := VerdictLevel(s.Verdict)
		if level != "" && (worst == nil || levelRank[level] > levelRank[worstLevel]) {
			worst, worstLevel = s, level
		}
	}
	fromText := func(s *CheckSection) string {
		if s.ID == ReviewID {
			return s.Verdict
		}
		return fmt.Sprintf("%s (%s)", s.Verdict, s.Label)
	}
	missingParts := []string{}
	if len(failed) > 0 {
		missingParts = append(missingParts, joinList(failed)+" failed")
	}
	if len(silent) > 0 {
		missingParts = append(missingParts, joinList(silent)+" gave no verdict")
	}
	missing := strings.Join(missingParts, "; ")

	if worstLevel == "needs-changes" {
		verdict := fromText(worst)
		if missing != "" {
			verdict += ". Also: " + missing + "."
		}
		return CheckVerdict{Verdict: verdict, Level: "needs-changes", Incomplete: incomplete}
	}
	if len(incomplete) > 0 {
		return CheckVerdict{
			Verdict:    "Incomplete: " + missing + ", so this check cannot call the change ready to merge. Read those sections, or run the check again.",
			Level:      "incomplete",
			Incomplete: incomplete,
		}
	}
	if worst != nil {
		return CheckVerdict{Verdict: fromText(worst), Level: worstLevel, Incomplete: incomplete}
	}
	return CheckVerdict{Incomplete: incomplete}
}

var (
	verdictLine   = regexp.MustCompile(`(?i)^\s*Verdict:\s*(.+?)\s*$`)
	verdictMarkup = regexp.MustCompile("[*_`]")
)

// ExtractVerdict reads the last `Verdict:` line of a review.
func ExtractVerdict(content string) string {
	lines := strings.Split(strings.TrimSpace(content), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if m := verdictLine.FindStringSubmatch(verdictMarkup.ReplaceAllString(lines[i], "")); m != nil {
			return m[1]
		}
	}
	return ""
}

// FormatCheckResult renders a check for terminals and MCP clients.
func FormatCheckResult(r CheckResult) string {
	parts := []string{}
	if r.Verdict != "" {
		parts = append(parts, "**Verdict:** "+r.Verdict)
	}
	for _, s := range r.Sections {
		parts = append(parts, fmt.Sprintf("## %s %s\n\n%s", s.Icon, s.Label, s.Content))
	}
	if len(r.Skipped) > 0 {
		skipped := make([]string, len(r.Skipped))
		for i, s := range r.Skipped {
			skipped[i] = fmt.Sprintf("%s (%s)", s.Label, strings.ToLower(s.Reason))
		}
		parts = append(parts, "---\nSkipped: "+strings.Join(skipped, "; "))
	}
	return strings.Join(parts, "\n\n")
}
