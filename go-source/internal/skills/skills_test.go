package skills

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/llm"
)

func TestMain(m *testing.M) {
	// Never touch the developer's real ~/.diffstudy.
	home, err := os.MkdirTemp("", "diffstudy-skills-test-")
	if err != nil {
		panic(err)
	}
	os.Setenv("DIFFSTUDY_HOME", home)
	os.Unsetenv("DIFFSTUDY_ARTIFACTS_DIR")
	os.Unsetenv("DIFFSTUDY_SKILLS_DIR")
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

func diffOf(file string, added ...string) git.ParsedDiff {
	hunk := git.ParsedHunk{OldStart: 1, NewStart: 1, NewLines: len(added), Header: "@@ -1,0 +1," + string(rune('0'+len(added))) + " @@"}
	for _, line := range added {
		hunk.Lines = append(hunk.Lines, git.ParsedLine{Type: "add", Content: line})
	}
	return git.ParsedDiff{OldFile: file, NewFile: file, Additions: len(added), Hunks: []git.ParsedHunk{hunk}}
}

type stubLLM struct {
	mu      sync.Mutex
	prompts []string
	reply   func(prompt string) (string, error)
}

func (s *stubLLM) Chat(messages []llm.ChatMessage) (llm.LLMResponse, error) {
	prompt := messages[len(messages)-1].Content
	s.mu.Lock()
	s.prompts = append(s.prompts, prompt)
	s.mu.Unlock()
	text, err := s.reply(prompt)
	return llm.LLMResponse{Content: text}, err
}

func TestEmbeddedSkillsUnpack(t *testing.T) {
	embedded := ReadEmbeddedSkills()
	if len(embedded.Hash) != 12 || len(embedded.Files) == 0 {
		t.Fatalf("embedded skills: hash %q, %d files", embedded.Hash, len(embedded.Files))
	}
	dir, err := UnpackEmbeddedSkills(embedded, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range BuiltinSkillIDs {
		if _, err := os.Stat(filepath.Join(dir, id, "SKILL.md")); err != nil {
			t.Errorf("%s was not unpacked: %v", id, err)
		}
	}
	script := filepath.Join(dir, "audit-state-machines", "scripts", "verify_state_model.py")
	if info, err := os.Stat(script); err != nil || info.Mode()&0o111 == 0 {
		t.Errorf("scripts must stay executable: %v %v", info, err)
	}
	again, err := UnpackEmbeddedSkills(embedded, filepath.Dir(dir))
	if err != nil || again != dir {
		t.Errorf("a second unpack reuses the first: %q %v", again, err)
	}
}

func TestLoadAndResolveSkills(t *testing.T) {
	listed := ListSkills("")
	if len(listed) < len(BuiltinSkillIDs) {
		t.Fatalf("ListSkills: %+v", listed)
	}
	skill, err := LoadSkill(ExplainDiff, "")
	if err != nil || skill.Body == "" || skill.Description == "" {
		t.Fatalf("LoadSkill: %+v %v", skill, err)
	}
	if _, err := LoadSkill("../etc", ""); err == nil || !strings.HasPrefix(err.Error(), "Invalid skill name") {
		t.Errorf("path-like names: %v", err)
	}
	for input, want := range map[string]string{"study": ExplainDiff, "diagram": VisualizeDiff, "anatomy": VisualizeDiff, "quiz": SocraticTutor, "security-check": SecurityAudit, "state-check": AuditStateMachines, "Study guide": ExplainDiff} {
		if entry := ResolveSkill(input); entry == nil || entry.ID != want {
			t.Errorf("ResolveSkill(%q) = %+v", input, entry)
		}
	}
	if _, err := RequireSkill("nope"); err == nil || err.Error() != "Unknown skill 'nope'. Use one of: study, diagram, quiz, security-check, state-check." {
		t.Errorf("RequireSkill(nope) = %v", err)
	}
}

func TestAdvertisedRoutesRoute(t *testing.T) {
	for _, route := range AdvertisedRoutes {
		got := RouteQuestion(route.Phrase)
		if got == nil {
			t.Errorf("%q is advertised but does not route", route.Phrase)
			continue
		}
		target := got.SkillID
		if got.Kind == "check" {
			target = "check"
		}
		if target != route.Target {
			t.Errorf("%q routes to %s, want %s", route.Phrase, target, route.Target)
		}
	}
	for _, plain := range []string{"/quiz me", "Why does add return a + b?", ""} {
		if got := RouteQuestion(plain); got != nil {
			t.Errorf("%q should not route: %+v", plain, got)
		}
	}
}

func TestSignalsAndSuggestions(t *testing.T) {
	diffs := []git.ParsedDiff{
		diffOf("src/auth/session.ts", "const token = jwt.sign(payload, process.env.SECRET);"),
		diffOf("src/order.ts", "if (order.status === 'pending') order.status = 'paid';", "setStatus('shipped');"),
	}
	ids := map[string]bool{}
	for _, signal := range DetectDiffSignals(diffs) {
		ids[signal.SkillID] = true
		if len(signal.Evidence) == 0 {
			t.Errorf("%s has no evidence", signal.SkillID)
		}
	}
	if !ids[SecurityAudit] || !ids[AuditStateMachines] {
		t.Fatalf("signals: %v", ids)
	}
	if plan := PlanCheck(diffs, nil); strings.Join(plan.Run, ",") != SecurityAudit+","+AuditStateMachines || len(plan.Skipped) != 0 {
		t.Errorf("PlanCheck: %+v", plan)
	}
	quiet := []git.ParsedDiff{diffOf("README.md", "Hello")}
	if plan := PlanCheck(quiet, []string{SecurityAudit}); strings.Join(plan.Run, ",") != SecurityAudit || len(plan.Skipped) != 1 {
		t.Errorf("forced audit: %+v", plan)
	}
	if mode := ParseSkillsBackgroundMode("nonsense"); mode != ParseSkillsBackgroundMode("") {
		t.Errorf("unknown modes fall back to the default, got %q", mode)
	}
	if CountChangedLines(diffs) != 3 {
		t.Errorf("CountChangedLines = %d", CountChangedLines(diffs))
	}
}

func TestResultCache(t *testing.T) {
	cache := NewResultCache[int](2)
	cache.Set("a", 1)
	cache.Set("b", 2)
	cache.Get("a")
	cache.Set("c", 3)
	if cache.Has("b") || !cache.Has("a") || !cache.Has("c") || cache.Len() != 2 {
		t.Errorf("least recently used entry should go first")
	}
	key := CacheKey{SkillID: "x", DiffHash: "h", Format: "html"}.String()
	if key == (CacheKey{SkillID: "x", DiffHash: "h", Format: "markdown"}).String() {
		t.Error("format must be part of the key")
	}
	one := HashDiffs([]git.ParsedDiff{diffOf("a.go", "x")})
	if len(one) != 16 || one == HashDiffs([]git.ParsedDiff{diffOf("a.go", "y")}) {
		t.Errorf("HashDiffs: %q", one)
	}
}

func TestCombineCheckVerdict(t *testing.T) {
	review := CheckSection{ID: ReviewID, Label: "Code review", Verdict: "Ready to merge"}
	security := CheckSection{ID: SecurityAudit, Label: "Security check", Verdict: "Merge after small fixes"}
	blocking := CheckSection{ID: AuditStateMachines, Label: "State & workflow check", Verdict: "Needs changes before merge"}
	failed := CheckSection{ID: SecurityAudit, Label: "Security check", Error: true}
	silent := CheckSection{ID: AuditStateMachines, Label: "State & workflow check"}

	cases := []struct {
		name     string
		sections []CheckSection
		level    string
		verdict  string
	}{
		{"all ready", []CheckSection{review}, "ready", "Ready to merge"},
		{"most severe wins", []CheckSection{review, security}, "small-fixes", "Merge after small fixes (Security check)"},
		{"failed part", []CheckSection{review, failed}, "incomplete", "Incomplete: Security check failed"},
		{"silent part", []CheckSection{review, silent}, "incomplete", "State & workflow check gave no verdict"},
		{"needs changes beats incomplete", []CheckSection{review, failed, blocking}, "needs-changes", "Needs changes before merge (State & workflow check). Also: Security check failed."},
	}
	for _, c := range cases {
		got := CombineCheckVerdict(c.sections)
		if got.Level != c.level || !strings.Contains(got.Verdict, c.verdict) {
			t.Errorf("%s: %+v", c.name, got)
		}
	}
	if v := ExtractVerdict("Fine.\n\n**Verdict:** Ready to merge"); v != "Ready to merge" {
		t.Errorf("ExtractVerdict = %q", v)
	}
}

func TestRunCheckAndCache(t *testing.T) {
	diffs := []git.ParsedDiff{diffOf("src/auth.ts", "const password = req.body.password;")}
	stub := &stubLLM{reply: func(prompt string) (string, error) {
		return "Looks fine.\n\nVerdict: Ready to merge", nil
	}}
	DefaultSkillCache.Clear()
	result := RunCheck(stub, diffs, CheckOptions{Scope: "Local changes"})
	if result.Level != "ready" || len(result.Sections) != 2 || result.Sections[1].ID != SecurityAudit {
		t.Fatalf("RunCheck: %+v", result)
	}
	calls := len(stub.prompts)
	again := RunCheck(stub, diffs, CheckOptions{Scope: "Local changes"})
	if len(stub.prompts) != calls || !again.Sections[0].Cached {
		t.Errorf("a second check should come from the cache")
	}
	report := FormatCheckResult(again)
	if !strings.Contains(report, "**Verdict:** Ready to merge") {
		t.Errorf("FormatCheckResult:\n%s", report)
	}
	cached := ListCachedResults(result.DiffHash, nil)
	if len(cached) == 0 {
		t.Error("ListCachedResults found nothing")
	}
}

func TestRunSkillExtractsHTML(t *testing.T) {
	diffs := []git.ParsedDiff{diffOf("src/app.ts", "export const x = 1;")}
	page := "<!DOCTYPE html><html><body>Guide</body></html>"
	stub := &stubLLM{reply: func(string) (string, error) { return "Sure:\n```html\n" + page + "\n```", nil }}
	cache := NewResultCache[SkillRunResult](5)
	result, err := RunSkillOnDiffs(stub, ExplainDiff, diffs, RunOptions{PromptOptions: PromptOptions{Format: "html", Scope: "Local changes"}, Cache: cache})
	if err != nil || result.HTML != page || result.Cached {
		t.Fatalf("RunSkillOnDiffs: %+v %v", result, err)
	}
	if _, found := PeekSkillResult(ExplainDiff, diffs, "html", "", "", cache); !found {
		t.Error("PeekSkillResult should find the cached result")
	}
	if !strings.Contains(stub.prompts[0], "src/app.ts") {
		t.Errorf("the prompt should carry the diff:\n%s", stub.prompts[0])
	}
}

func TestArtifactLibrary(t *testing.T) {
	dir := t.TempDir()
	date := time.Date(2026, 3, 4, 10, 0, 0, 0, time.Local)
	label := BuildArtifactLabel("my-app", "abc1234", "auth flow")
	first, err := SaveSkillArtifact(SaveOptions{SkillID: ExplainDiff, Content: "<html>1</html>", Extension: "html", Label: label, Dir: dir, Date: date, Metadata: &ArtifactMetadata{Source: "diffstudy", Project: "my-app"}})
	if err != nil {
		t.Fatal(err)
	}
	second, err := SaveSkillArtifact(SaveOptions{SkillID: ExplainDiff, Content: "<html>2</html>", Extension: "html", Label: label, Dir: dir, Date: date})
	if err != nil || first == second {
		t.Fatalf("saves must not overwrite each other: %q %q %v", first, second, err)
	}
	if !strings.HasPrefix(filepath.Base(first), "2026-03-04-study-guide-") {
		t.Errorf("file name: %s", filepath.Base(first))
	}
	if meta := ReadArtifactMetadata(first); meta == nil || meta.Skill != ExplainDiff || meta.Project != "my-app" || meta.CreatedAt == "" {
		t.Errorf("metadata: %+v", meta)
	}

	entries := ListArtifacts(ListOptions{Dir: dir, Limit: 0})
	if len(entries) != 2 || !entries[0].InLibrary || entries[0].Kind == "" {
		t.Fatalf("ListArtifacts: %+v", entries)
	}
	if got := ResolveArtifact("artifact://"+filepath.Base(first), dir); got == nil || got.Path != first {
		t.Errorf("artifact:// refs resolve: %+v", got)
	}
	if got := ResolveArtifact("1", dir); got != nil {
		t.Errorf("list positions are not references: %+v", got)
	}

	outside := filepath.Join(t.TempDir(), "elsewhere.html")
	os.WriteFile(outside, []byte("<html>outside</html>"), 0o644)
	link := filepath.Join(dir, "2026-03-04-link.html")
	if err := os.Symlink(outside, link); err == nil {
		if IsLibraryFile(link, dir) {
			t.Error("a link out of the library is not a library file")
		}
		if _, err := ReadArtifact(ArtifactEntry{Path: link, Name: filepath.Base(link), InLibrary: true}, dir); err == nil {
			t.Error("ReadArtifact must refuse files outside the library")
		}
	}
	if content, err := ReadArtifact(entries[0], dir); err != nil || !strings.HasPrefix(content, "<html>") {
		t.Errorf("ReadArtifact: %q %v", content, err)
	}

	if doc := ExtractHTMLDocument("Here:\n```html\n<!doctype html><html></html>\n```\nDone"); doc != "<!doctype html><html></html>" {
		t.Errorf("ExtractHTMLDocument = %q", doc)
	}
}

func TestBriefs(t *testing.T) {
	diffs := []git.ParsedDiff{diffOf("src/auth.ts", "const token = req.headers.authorization;")}
	target := git.DiffTarget{Kind: git.TargetCommit, Commit: "abc1234"}
	dir := t.TempDir()

	brief, err := BuildSkillBrief(BriefOptions{SkillID: ExplainDiff, RepoDir: "/repo", Target: target, Diffs: diffs, Focus: "tokens", Delivery: "cli", Reserve: true, ArtifactsDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if brief.Title != "Study guide" || brief.Scope != "Commit abc1234" || !strings.HasSuffix(brief.OutputPath, ".html") || !strings.Contains(brief.Text, "src/auth.ts") {
		t.Fatalf("brief: %+v", brief)
	}
	if _, err := os.Stat(brief.OutputPath + ".json"); err != nil {
		t.Errorf("a CLI brief reserves its output: %v", err)
	}
	next, _ := BuildSkillBrief(BriefOptions{SkillID: ExplainDiff, RepoDir: "/repo", Target: target, Diffs: diffs, Focus: "tokens", Delivery: "cli", Reserve: true, ArtifactsDir: dir})
	if next.OutputPath == brief.OutputPath {
		t.Error("two briefs for the same diff must not share an output path")
	}

	check, err := BuildSkillBrief(BriefOptions{SkillID: CheckBriefID, RepoDir: "/repo", Target: target, Diffs: diffs, Delivery: "cli", ArtifactsDir: dir})
	if err != nil || check.Title != "Check" || !strings.Contains(check.Text, "Security check") {
		t.Fatalf("check brief: %+v %v", check, err)
	}
	if _, err := BuildSkillBrief(BriefOptions{SkillID: CheckBriefID, RepoDir: "/repo", Target: target, Project: true}); err == nil {
		t.Error("a check brief needs a diff")
	}

	if got := FormatBriefCommand(CheckBriefID, target, BriefCommandOptions{Include: CheckSkills}); got != "diffstudy brief check --commit abc1234 --all" {
		t.Errorf("FormatBriefCommand(all) = %q", got)
	}
	if got := FormatBriefCommand(CheckBriefID, target, BriefCommandOptions{Include: []string{AuditStateMachines}, RepoArg: "/my repo"}); got != "diffstudy -C '/my repo' brief check --commit abc1234 --include state-check" {
		t.Errorf("FormatBriefCommand(include) = %q", got)
	}
	if got := FormatBriefCommand(VisualizeDiff, git.DiffTarget{Kind: git.TargetLocal}, BriefCommandOptions{Focus: "the cache", Theme: "dark"}); got != "diffstudy brief diagram --theme dark --focus 'the cache'" {
		t.Errorf("FormatBriefCommand(diagram) = %q", got)
	}
}
