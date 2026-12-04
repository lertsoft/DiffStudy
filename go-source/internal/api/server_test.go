package api

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/harness"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
)

func TestMain(m *testing.M) {
	// Tests must never read or write the developer's real ~/.diffstudy.
	home, err := os.MkdirTemp("", "diffstudy-test-home-")
	if err != nil {
		panic(err)
	}
	os.Setenv("DIFFSTUDY_HOME", home)
	os.Unsetenv("DIFFSTUDY_ARTIFACTS_DIR")
	os.Unsetenv("DIFFSTUDY_ALLOWED_REPO_ROOTS")
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

// fakeLLM answers by prompt content and counts calls.
type fakeLLM struct {
	mu    sync.Mutex
	calls int
	reply func(prompt string) string
}

func (f *fakeLLM) Chat(messages []llm.ChatMessage) (llm.LLMResponse, error) {
	f.mu.Lock()
	f.calls++
	f.mu.Unlock()
	prompt := messages[len(messages)-1].Content
	return llm.LLMResponse{Content: f.reply(prompt), Usage: map[string]any{"input_tokens": 1200.0, "output_tokens": 300.0}}, nil
}

func (f *fakeLLM) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// fixtureRepo is a repository with one commit on main, a `feature` branch,
// and an uncommitted change plus an untracked file.
func fixtureRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run(t, dir, "init", "-q", "-b", "main")
	run(t, dir, "config", "user.email", "test@example.com")
	run(t, dir, "config", "user.name", "Test")
	run(t, dir, "config", "commit.gpgsign", "false")
	write(t, filepath.Join(dir, "app.js"), "export function add(a, b) {\n  return a + b;\n}\n")
	run(t, dir, "add", ".")
	run(t, dir, "commit", "-q", "-m", "Add calculator")
	run(t, dir, "branch", "feature")
	write(t, filepath.Join(dir, "app.js"), "export function add(a, b) {\n  return a + b + 0;\n}\n")
	write(t, filepath.Join(dir, "notes.md"), "# Notes\n")
	return dir
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

var noProvider = func() config.Config {
	return config.Config{Provider: config.ProviderOpenAI, Model: "gpt-4o", ProviderSource: "default"}
}

var withProvider = func() config.Config {
	return config.Config{Provider: config.ProviderOpenAI, Model: "gpt-4o", APIKey: "test", ProviderSource: "chosen"}
}

func newTestHandler(t *testing.T, repo string, cfg func() config.Config, model *fakeLLM) http.Handler {
	t.Helper()
	options := Options{
		RepoPath:         repo,
		AllowedRepoRoots: []string{},
		Config:           cfg,
		Version:          "test",
		Harnesses: func(bool) []harness.Snapshot {
			version := "0.172.0"
			return []harness.Snapshot{{ID: harness.Codex, DisplayName: "Codex", Installed: true, Version: &version, Status: harness.StatusReady}}
		},
	}
	if model != nil {
		options.LLM = func(config.Config) skills.ChatCapable { return model }
	}
	return NewHandler(options)
}

type response struct {
	Code    int
	Header  http.Header
	Body    string
	Success bool            `json:"success"`
	Error   string          `json:"error"`
	Hint    string          `json:"hint"`
	ErrCode string          `json:"code"`
	Data    json.RawMessage `json:"data"`
	Preview json.RawMessage `json:"preview"`
}

func call(t *testing.T, h http.Handler, method, target string, payload any) response {
	t.Helper()
	var reader *strings.Reader
	if payload != nil {
		data, _ := json.Marshal(payload)
		reader = strings.NewReader(string(data))
	} else {
		reader = strings.NewReader("")
	}
	req := httptest.NewRequest(method, target, reader)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	out := response{Code: w.Code, Header: w.Header(), Body: w.Body.String()}
	if strings.Contains(w.Header().Get("Content-Type"), "application/json") {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("%s %s: invalid JSON %q", method, target, w.Body.String())
		}
	}
	return out
}

func decode[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatalf("decode %s: %v", raw, err)
	}
	return value
}

func TestRejectsCrossOriginRequests(t *testing.T) {
	handler := NewHandler(Options{RepoPath: "../..", AllowedOrigins: []string{}, Harnesses: func(bool) []harness.Snapshot { return nil }})

	for _, origin := range []string{"https://evil.example", "http://rebind.evil.example:3000"} {
		req := httptest.NewRequest("POST", "/explain", strings.NewReader(`{}`))
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 403 {
			t.Errorf("origin %s: expected 403, got %d", origin, w.Code)
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Errorf("origin %s: must not get CORS headers, got %q", origin, got)
		}
	}

	req := httptest.NewRequest("GET", "/harnesses", nil)
	req.Header.Set("Origin", "http://localhost:3000")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != "http://localhost:3000" {
		t.Errorf("loopback origin: code %d, CORS %q", w.Code, w.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestHarnessesRoutes(t *testing.T) {
	var calls []bool
	handler := NewHandler(Options{RepoPath: "../..", Config: noProvider, Harnesses: func(refresh bool) []harness.Snapshot {
		calls = append(calls, refresh)
		version := "0.172.0"
		return []harness.Snapshot{{ID: harness.Codex, DisplayName: "Codex", Installed: true, Version: &version, Status: harness.StatusReady}}
	}})

	listed := call(t, handler, "GET", "/harnesses", nil)
	data := decode[struct {
		Provider  string             `json:"provider"`
		Harnesses []harness.Snapshot `json:"harnesses"`
	}](t, listed.Data)
	if !listed.Success || data.Provider != "openai" || len(data.Harnesses) != 1 || data.Harnesses[0].ID != harness.Codex {
		t.Fatalf("GET /harnesses: %s", listed.Body)
	}
	if got := call(t, handler, "GET", "/harnesses/refresh", nil); got.Code == 200 {
		t.Errorf("GET /harnesses/refresh must not refresh, got %d", got.Code)
	}
	if got := call(t, handler, "POST", "/harnesses/refresh", nil); got.Code != 200 || len(calls) != 2 || calls[0] || !calls[1] {
		t.Errorf("POST /harnesses/refresh: code %d, calls %v", got.Code, calls)
	}
}

func TestServesEmbeddedWebUI(t *testing.T) {
	handler := newTestHandler(t, "../..", noProvider, nil)
	cases := map[string]string{
		"/":                        "text/html",
		"/guide":                   "text/html",
		"/app.js":                  "application/javascript",
		"/js/api.js":               "application/javascript",
		"/js/station.js":           "application/javascript",
		"/js/resize.js":            "application/javascript",
		"/styles.css":              "text/css",
		"/guide/guide-data.js":     "application/javascript",
		"/guide/demo-fixture.json": "application/json",
		"/guide/visuals/01-architecture-isometric.svg": "image/svg+xml",
	}
	for target, contentType := range cases {
		got := call(t, handler, "GET", target, nil)
		if got.Code != 200 || !strings.Contains(got.Header.Get("Content-Type"), contentType) || got.Body == "" {
			t.Errorf("GET %s: %d %q", target, got.Code, got.Header.Get("Content-Type"))
		}
	}
	for _, target := range []string{"/guide/../app.js", "/js/../../go.mod", "/assets.go", "/nope.js"} {
		if got := call(t, handler, "GET", target, nil); got.Code == 200 {
			t.Errorf("GET %s: expected a refusal, got 200", target)
		}
	}
}

func TestStatusWithoutProvider(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, noProvider, nil)
	got := call(t, handler, "GET", "/status", nil)
	data := decode[struct {
		Version  string `json:"version"`
		Repo     string `json:"repo"`
		RepoName string `json:"repoName"`
		LLM      struct {
			Available      bool   `json:"available"`
			Provider       string `json:"provider"`
			ProviderSource string `json:"providerSource"`
		} `json:"llm"`
		Notice *llm.UnavailableNotice `json:"notice"`
	}](t, got.Data)
	if !got.Success || data.Version != "test" || data.RepoName != filepath.Base(repo) || data.LLM.Available || data.LLM.ProviderSource != "default" {
		t.Fatalf("GET /status: %s", got.Body)
	}
	if data.Notice == nil || data.Notice.Title != "No AI provider is set up yet." || len(data.Notice.Found) != 1 {
		t.Fatalf("GET /status notice: %s", got.Body)
	}
}

func TestRepoOutsideAllowedRoots(t *testing.T) {
	handler := newTestHandler(t, fixtureRepo(t), noProvider, nil)
	got := call(t, handler, "GET", "/status?repo="+t.TempDir(), nil)
	if got.Code != 403 || got.ErrCode != "repo-not-allowed" {
		t.Fatalf("expected 403 repo-not-allowed, got %d %s", got.Code, got.Body)
	}
}

func TestDiffHistoryAndBranches(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, noProvider, nil)

	got := call(t, handler, "GET", "/diff", nil)
	data := decode[struct {
		Target map[string]any `json:"target"`
		Scope  string         `json:"scope"`
		Files  []struct {
			NewFile   string `json:"newFile"`
			Untracked bool   `json:"untracked"`
		} `json:"files"`
		Stats map[string]int `json:"stats"`
	}](t, got.Data)
	if !got.Success || data.Target["kind"] != "local" || data.Scope != "Local changes" || len(data.Files) != 2 || data.Stats["files"] != 2 {
		t.Fatalf("GET /diff: %s", got.Body)
	}
	if data.Files[1].NewFile != "notes.md" || !data.Files[1].Untracked {
		t.Errorf("GET /diff: expected the untracked file, got %+v", data.Files)
	}

	markdown := call(t, handler, "GET", "/diff?format=markdown", nil)
	if !strings.Contains(markdown.Header.Get("Content-Type"), "text/markdown") || !strings.Contains(markdown.Body, "# Git Diff Summary") {
		t.Errorf("GET /diff?format=markdown: %q", markdown.Body)
	}

	head := run(t, repo, "rev-parse", "HEAD")
	commit := call(t, handler, "GET", "/diff?commit="+head, nil)
	if !commit.Success || !strings.Contains(string(commit.Data), `"commitSubject":"Add calculator"`) {
		t.Errorf("GET /diff?commit: %s", commit.Body)
	}

	missing := call(t, handler, "GET", "/diff?commit=nope123", nil)
	if missing.Code != 404 || missing.ErrCode != "ref-not-found" || missing.Hint == "" {
		t.Errorf("GET /diff?commit=nope123: %d %s", missing.Code, missing.Body)
	}

	both := call(t, handler, "GET", "/diff?staged=true&commit="+head, nil)
	if both.Code != 400 || both.Success {
		t.Errorf("GET /diff with two targets: %d %s", both.Code, both.Body)
	}

	history := call(t, handler, "GET", "/history?limit=5", nil)
	if !history.Success || !strings.Contains(string(history.Data), "Add calculator") {
		t.Errorf("GET /history: %s", history.Body)
	}

	branches := call(t, handler, "GET", "/branches", nil)
	if !branches.Success || !strings.Contains(string(branches.Data), `"currentBranch":"main"`) || !strings.Contains(string(branches.Data), `"feature"`) {
		t.Errorf("GET /branches: %s", branches.Body)
	}
}

func TestBranchSwitchNeedsPreviewToken(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, noProvider, nil)

	preview := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "feature"})
	if preview.Code != 409 || preview.ErrCode != "confirm-required" {
		t.Fatalf("preview: %d %s", preview.Code, preview.Body)
	}
	p := decode[switchPreview](t, preview.Preview)
	if p.Branch != "feature" || p.CurrentBranch != "main" || !p.WouldStash || p.ChangedFiles != 2 || len(p.Token) != 32 {
		t.Fatalf("preview payload: %s", preview.Body)
	}

	noToken := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "feature", "confirm": true})
	if noToken.Code != 409 || noToken.ErrCode != "preview-changed" || !strings.Contains(noToken.Error, "needs the token") {
		t.Fatalf("confirm without token: %d %s", noToken.Code, noToken.Body)
	}

	status := run(t, repo, "status", "--porcelain")
	write(t, filepath.Join(repo, "notes.md"), "# Edited since preview\n")
	if run(t, repo, "status", "--porcelain") != status {
		t.Fatal("a content-only edit changed git status")
	}
	stale := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "feature", "confirm": true, "expect": p.Token})
	if stale.Code != 409 || stale.ErrCode != "preview-changed" || !strings.Contains(stale.Error, "changed since the preview") {
		t.Fatalf("stale token: %d %s", stale.Code, stale.Body)
	}
	if current := run(t, repo, "branch", "--show-current"); current != "main" {
		t.Fatalf("a stale token switched branches to %s", current)
	}

	fresh := decode[switchPreview](t, stale.Preview)
	switched := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "feature", "confirm": true, "expect": fresh.Token})
	if !switched.Success || !strings.Contains(string(switched.Data), `"currentBranch":"feature"`) {
		t.Fatalf("switch: %d %s", switched.Code, switched.Body)
	}
	if current := run(t, repo, "branch", "--show-current"); current != "feature" {
		t.Fatalf("expected feature, on %s", current)
	}

	unknown := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "nope"})
	if unknown.Code != 404 || unknown.ErrCode != "ref-not-found" {
		t.Errorf("unknown branch: %d %s", unknown.Code, unknown.Body)
	}
}

func TestSameBranchSwitchKeepsDirtyFiles(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, noProvider, nil)
	status := run(t, repo, "status", "--porcelain")
	preview := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "main"})
	p := decode[switchPreview](t, preview.Preview)
	got := call(t, handler, "POST", "/branches/switch", map[string]any{"branch": "main", "confirm": true, "expect": p.Token})
	if p.WouldStash || got.Code != 200 || !strings.Contains(string(got.Data), `"stashCreated":false`) || run(t, repo, "status", "--porcelain") != status {
		t.Fatalf("same branch confirmation: %s", got.Body)
	}
}

func TestSkillsRoutes(t *testing.T) {
	repo := fixtureRepo(t)
	write(t, filepath.Join(repo, "auth.js"), "const token = req.headers.authorization;\nconst password = process.env.SECRET;\n")
	handler := newTestHandler(t, repo, noProvider, nil)

	list := call(t, handler, "GET", "/skills", nil)
	if !list.Success || !strings.Contains(list.Body, `"backgroundMode"`) || !strings.Contains(string(list.Data), `"name":"study"`) {
		t.Fatalf("GET /skills: %s", list.Body)
	}
	study := call(t, handler, "GET", "/skills/study", nil)
	if !study.Success || !strings.Contains(string(study.Data), `"id":"explain-diff"`) || !strings.Contains(string(study.Data), `"body"`) {
		t.Fatalf("GET /skills/study: %s", study.Body)
	}
	if missing := call(t, handler, "GET", "/skills/nope", nil); missing.Code != 404 {
		t.Errorf("GET /skills/nope: %d %s", missing.Code, missing.Body)
	}

	suggest := call(t, handler, "GET", "/skills/suggest", nil)
	data := decode[struct {
		DiffHash     string `json:"diffHash"`
		LLMAvailable bool   `json:"llmAvailable"`
		Suggestions  []struct {
			SkillID      string   `json:"skillId"`
			Name         string   `json:"name"`
			Command      string   `json:"command"`
			BriefCommand string   `json:"briefCommand"`
			Evidence     []string `json:"evidence"`
		} `json:"suggestions"`
	}](t, suggest.Data)
	if !suggest.Success || len(data.DiffHash) != 16 || data.LLMAvailable {
		t.Fatalf("GET /skills/suggest: %s", suggest.Body)
	}
	found := false
	for _, s := range data.Suggestions {
		if s.SkillID == skills.SecurityAudit {
			found = s.Command == "diffstudy security-check" && s.BriefCommand == "diffstudy brief security-check" && len(s.Evidence) > 0
		}
	}
	if !found {
		t.Errorf("expected a security suggestion: %s", suggest.Body)
	}
}

func TestBriefs(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, noProvider, nil)

	got := call(t, handler, "POST", "/brief", map[string]any{"skill": "study", "focus": "the math"})
	data := decode[briefPayload](t, got.Data)
	if !got.Success || data.SkillID != skills.ExplainDiff || data.Title != "Study guide" || !strings.HasSuffix(data.OutputPath, ".html") {
		t.Fatalf("POST /brief: %s", got.Body)
	}
	if data.Command != "diffstudy brief study --focus 'the math'" || !strings.Contains(data.Text, "# DiffStudy brief: Study guide (`explain-diff`)") {
		t.Errorf("brief command/text: %q\n%s", data.Command, data.Text)
	}
	// Web briefs never reserve a name, since nobody may ever run them.
	if _, err := os.Stat(data.OutputPath + ".json"); err == nil {
		t.Errorf("a Web brief reserved %s", data.OutputPath)
	}

	check := call(t, handler, "POST", "/brief", map[string]any{"skill": "check", "include": []string{"security-check", "state-check"}})
	checkData := decode[briefPayload](t, check.Data)
	if !check.Success || checkData.Title != "Check" || checkData.Command != "diffstudy brief check --all" || !strings.Contains(checkData.Text, "Security check instructions") {
		t.Fatalf("POST /brief check: %s", check.Body)
	}

	project := call(t, handler, "POST", "/brief", map[string]any{"skill": "check", "project": true})
	if project.Code != 400 || project.ErrCode != "project-needs-diff" {
		t.Errorf("check brief for a project: %d %s", project.Code, project.Body)
	}
	if missing := call(t, handler, "POST", "/brief", map[string]any{}); missing.Code != 400 || missing.Hint == "" {
		t.Errorf("brief without skill: %d %s", missing.Code, missing.Body)
	}
	if unknown := call(t, handler, "POST", "/brief", map[string]any{"skill": "nope"}); unknown.Code != 400 || unknown.ErrCode != "unknown-skill" {
		t.Errorf("unknown skill: %d %s", unknown.Code, unknown.Body)
	}

	run(t, repo, "stash", "-u")
	empty := call(t, handler, "POST", "/brief", map[string]any{"skill": "study"})
	if empty.Code != 400 || empty.ErrCode != "empty-diff" {
		t.Errorf("brief for an empty diff: %d %s", empty.Code, empty.Body)
	}
}

func TestNoProviderReturnsNoticeAndBrief(t *testing.T) {
	handler := newTestHandler(t, fixtureRepo(t), noProvider, nil)

	got := call(t, handler, "POST", "/ask", map[string]any{"question": "Is this branch safe to merge?"})
	data := decode[struct {
		LLMAvailable bool                  `json:"llmAvailable"`
		Notice       llm.UnavailableNotice `json:"notice"`
		Route        *routePayload         `json:"route"`
		Matched      string                `json:"matched"`
		Brief        struct {
			SkillID string `json:"skillId"`
			Command string `json:"command"`
		} `json:"brief"`
	}](t, got.Data)
	if !got.Success || data.LLMAvailable || data.Route == nil || data.Route.Kind != "check" || data.Matched != "Matched Check, not run" {
		t.Fatalf("POST /ask: %s", got.Body)
	}
	if data.Brief.SkillID != "check" || data.Notice.BriefCommand != "diffstudy brief check" || data.Notice.Matched != data.Matched {
		t.Errorf("POST /ask brief: %s", got.Body)
	}

	check := call(t, handler, "POST", "/check", map[string]any{})
	if !check.Success || !strings.Contains(string(check.Data), `"plan":{"run":`) || !strings.Contains(string(check.Data), `"llmAvailable":false`) {
		t.Errorf("POST /check: %s", check.Body)
	}
	for _, endpoint := range []string{"/explain", "/review", "/summary"} {
		got := call(t, handler, "POST", endpoint, map[string]any{})
		if !got.Success || !strings.Contains(string(got.Data), `"notice"`) || strings.Contains(string(got.Data), `"route"`) {
			t.Errorf("POST %s: %s", endpoint, got.Body)
		}
	}
	if got := call(t, handler, "POST", "/run", map[string]any{"skill": "diagram"}); !strings.Contains(string(got.Data), `"skillId":"visualize-diff"`) {
		t.Errorf("POST /run without a provider: %s", got.Body)
	}
}

const page = "<!DOCTYPE html><html><head><title>Guide</title></head><body>Study</body></html>"

func reply(prompt string) string {
	switch {
	case strings.Contains(prompt, "Please review"):
		return "Looks fine.\n\nVerdict: Ready to merge, small change."
	case strings.Contains(prompt, "brief summary"):
		return "Adds zero."
	case strings.Contains(prompt, "User question"):
		return "It adds zero."
	case strings.HasPrefix(prompt, "Please explain the following code changes"):
		return "It changes add."
	}
	return "Here is the page:\n\n```html\n" + page + "\n```"
}

func TestModelEndpoints(t *testing.T) {
	repo := fixtureRepo(t)
	model := &fakeLLM{reply: reply}
	handler := newTestHandler(t, repo, withProvider, model)

	first := call(t, handler, "POST", "/run", map[string]any{"skill": "study"})
	data := decode[struct {
		SkillID    string         `json:"skillId"`
		HTML       string         `json:"html"`
		Cached     bool           `json:"cached"`
		Artifact   *artifactRef   `json:"artifact"`
		Provenance llm.Provenance `json:"provenance"`
	}](t, first.Data)
	if !first.Success || data.SkillID != skills.ExplainDiff || data.HTML != page || data.Cached || data.Artifact == nil {
		t.Fatalf("POST /run: %s", first.Body)
	}
	if data.Provenance.Usage == nil || data.Provenance.Usage.InputTokens != 1200 || !strings.Contains(data.Provenance.Text, "1.2k in") {
		t.Errorf("provenance: %+v", data.Provenance)
	}

	second := call(t, handler, "POST", "/run", map[string]any{"skill": "study"})
	again := decode[struct {
		Cached   bool         `json:"cached"`
		Artifact *artifactRef `json:"artifact"`
	}](t, second.Data)
	if !again.Cached || again.Artifact == nil || again.Artifact.Path != data.Artifact.Path || model.count() != 1 {
		t.Fatalf("cached /run: %s (calls %d)", second.Body, model.count())
	}

	cached := call(t, handler, "GET", "/skills/cached", nil)
	if !cached.Success || !strings.Contains(string(cached.Data), `"artifact":{"name":"`+data.Artifact.Name) {
		t.Errorf("GET /skills/cached: %s", cached.Body)
	}

	artifact := call(t, handler, "GET", data.Artifact.URL, nil)
	if artifact.Code != 200 || artifact.Body != page || !strings.Contains(artifact.Header.Get("Content-Security-Policy"), "sandbox allow-scripts") {
		t.Errorf("GET %s: %d %q", data.Artifact.URL, artifact.Code, artifact.Header.Get("Content-Security-Policy"))
	}
	latest := call(t, handler, "GET", "/artifacts/latest", nil)
	if latest.Code != 200 || latest.Body != page {
		t.Errorf("GET /artifacts/latest: %d", latest.Code)
	}
	meta := call(t, handler, "GET", data.Artifact.URL+"/meta", nil)
	if !meta.Success || !strings.Contains(string(meta.Data), `"source":"diffstudy"`) || !strings.Contains(string(meta.Data), `"inLibrary":true`) {
		t.Errorf("GET meta: %s", meta.Body)
	}
	listed := call(t, handler, "GET", "/artifacts", nil)
	if !listed.Success || !strings.Contains(string(listed.Data), `"url":"/artifacts/`) {
		t.Errorf("GET /artifacts: %s", listed.Body)
	}
	for _, name := range []string{"..%2Fsecret.html", ".hidden.html", "notes.txt"} {
		if got := call(t, handler, "GET", "/artifacts/"+name, nil); got.Code != 400 || got.ErrCode != "invalid-artifact-name" {
			t.Errorf("GET /artifacts/%s: %d %s", name, got.Code, got.Body)
		}
	}

	review := call(t, handler, "POST", "/review", map[string]any{})
	if !review.Success || !strings.Contains(string(review.Data), `"verdict":"Ready to merge, small change."`) {
		t.Errorf("POST /review: %s", review.Body)
	}
	check := call(t, handler, "POST", "/check", map[string]any{})
	checkData := decode[struct {
		Verdict  string                `json:"verdict"`
		Level    string                `json:"verdictLevel"`
		Sections []skills.CheckSection `json:"sections"`
		Artifact *artifactRef          `json:"artifact"`
	}](t, check.Data)
	if !check.Success || checkData.Verdict != "Ready to merge, small change." || checkData.Level != "ready" || len(checkData.Sections) == 0 || !checkData.Sections[0].Cached || checkData.Artifact == nil {
		t.Errorf("POST /check: %s", check.Body)
	}

	summary := call(t, handler, "POST", "/summary", map[string]any{})
	if !summary.Success || !strings.Contains(string(summary.Data), `"content":"Adds zero."`) {
		t.Errorf("POST /summary: %s", summary.Body)
	}
	explain := call(t, handler, "POST", "/explain", map[string]any{})
	if !explain.Success || !strings.Contains(string(explain.Data), `"followUps":[`) {
		t.Errorf("POST /explain: %s", explain.Body)
	}
	ask := call(t, handler, "POST", "/ask", map[string]any{"question": "Why add zero?", "route": false})
	if !ask.Success || !strings.Contains(string(ask.Data), `"route":null`) || !strings.Contains(string(ask.Data), "It adds zero.") {
		t.Errorf("POST /ask: %s", ask.Body)
	}
	routed := call(t, handler, "POST", "/ask", map[string]any{"question": "Is this branch safe to merge?"})
	if !routed.Success || !strings.Contains(string(routed.Data), `"check":{`) || !strings.Contains(string(routed.Data), `"kind":"check"`) {
		t.Errorf("POST /ask routed to check: %s", routed.Body)
	}

	project := call(t, handler, "POST", "/run", map[string]any{"skill": "study", "project": true})
	if project.Code != 400 || project.ErrCode != "project-needs-agent" {
		t.Errorf("POST /run for a project: %d %s", project.Code, project.Body)
	}
}

// streamCall POSTs with Accept: application/x-ndjson over a real connection and
// returns the events, or nil when the answer was plain JSON.
func streamCall(t *testing.T, h http.Handler, target string, payload any) (*http.Response, []map[string]any, string) {
	t.Helper()
	server := httptest.NewServer(h)
	t.Cleanup(server.Close)
	data, _ := json.Marshal(payload)
	req, _ := http.NewRequest("POST", server.URL+target, strings.NewReader(string(data)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/x-ndjson, application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(resp.Header.Get("Content-Type"), "application/x-ndjson") {
		return resp, nil, string(body)
	}
	var events []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(string(body)), "\n") {
		var event map[string]any
		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("bad event line %q", line)
		}
		events = append(events, event)
	}
	return resp, events, string(body)
}

func TestCheckStreamsEachPart(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, withProvider, &fakeLLM{reply: reply})

	resp, events, body := streamCall(t, handler, "/check", map[string]any{"include": []string{"security-audit"}, "refresh": true})
	if events == nil || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("POST /check did not stream: %s", body)
	}
	var kinds []string
	for _, e := range events {
		kinds = append(kinds, e["event"].(string))
	}
	if strings.Join(kinds, ",") != "start,section,section,done" {
		t.Fatalf("events = %v", kinds)
	}
	start, _ := json.Marshal(events[0]["parts"])
	if string(start) != `[{"icon":"📋","id":"review","label":"Code review"},{"icon":"🛡️","id":"security-audit","label":"Security check"}]` {
		t.Errorf("parts = %s", start)
	}
	if events[1]["done"] != 1.0 || events[2]["done"] != 2.0 || events[2]["total"] != 2.0 {
		t.Errorf("progress: %v, %v", events[1], events[2])
	}
	done := events[3]
	data, _ := done["data"].(map[string]any)
	if done["success"] != true || data == nil || len(data["sections"].([]any)) != 2 || data["artifact"] == nil {
		t.Errorf("done = %v", done)
	}

	_, asked, _ := streamCall(t, handler, "/ask", map[string]any{"question": "Can we merge this?", "refresh": true})
	if asked == nil || asked[0]["event"] != "start" || asked[0]["route"].(map[string]any)["kind"] != "check" {
		t.Fatalf("a merge question should stream the check: %v", asked)
	}
	if last := asked[len(asked)-1]; last["event"] != "done" || last["data"].(map[string]any)["check"] == nil {
		t.Errorf("ask done = %v", last)
	}

	_, plain, text := streamCall(t, handler, "/ask", map[string]any{"question": "What changed?", "refresh": true})
	if plain != nil || !strings.Contains(text, `"success":true`) {
		t.Errorf("a plain question should stay JSON: %s", text)
	}
	_, bad, text := streamCall(t, handler, "/check", map[string]any{"commit": "deadbeef"})
	if bad != nil || !strings.Contains(text, `"success":false`) {
		t.Errorf("a bad ref should stay JSON: %s", text)
	}
}

// The in-app Guide plays demo videos; browsers seek them with Range requests.
func TestGuideAssetsAnswerRangeRequests(t *testing.T) {
	handler := newTestHandler(t, "../..", noProvider, nil)
	req := httptest.NewRequest("GET", "/guide/demos/demo-premerge-check.webm", nil)
	req.Header.Set("Range", "bytes=0-99")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusPartialContent || w.Body.Len() != 100 || w.Header().Get("Content-Type") != "video/webm" {
		t.Fatalf("range: %d %q len=%d", w.Code, w.Header().Get("Content-Type"), w.Body.Len())
	}
	if !strings.HasPrefix(w.Header().Get("Content-Range"), "bytes 0-99/") {
		t.Errorf("Content-Range = %q", w.Header().Get("Content-Range"))
	}
}

func TestPreflightReflectsRequestedHeaders(t *testing.T) {
	handler := newTestHandler(t, "../..", noProvider, nil)
	for requested, want := range map[string]string{"": "Content-Type", "content-type, x-trace": "content-type, x-trace"} {
		req := httptest.NewRequest("OPTIONS", "/status", nil)
		req.Header.Set("Origin", "http://localhost:3433")
		if requested != "" {
			req.Header.Set("Access-Control-Request-Headers", requested)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Headers") != want {
			t.Errorf("preflight %q: %d %q", requested, w.Code, w.Header().Get("Access-Control-Allow-Headers"))
		}
	}
}

func TestBrowserHost(t *testing.T) {
	for host, want := range map[string]string{"127.0.0.1": "localhost", "0.0.0.0": "localhost", "::": "localhost", "::1": "::1", "10.0.0.5": "10.0.0.5"} {
		if got := browserHost(host); got != want {
			t.Errorf("browserHost(%q) = %q, want %q", host, got, want)
		}
	}
	if got := net.JoinHostPort(browserHost("::1"), "3433"); got != "[::1]:3433" {
		t.Errorf("IPv6 loopback URL host = %q", got)
	}
}

func TestFoldersRoute(t *testing.T) {
	repo := fixtureRepo(t)
	handler := newTestHandler(t, repo, noProvider, nil)
	got := call(t, handler, "GET", "/folders", nil)
	if !got.Success {
		t.Fatalf("GET /folders: %s", got.Body)
	}
	outside := call(t, handler, "GET", "/folders?path="+t.TempDir(), nil)
	if outside.Code != 403 || outside.ErrCode != "repo-not-allowed" {
		t.Errorf("GET /folders outside the roots: %d %s", outside.Code, outside.Body)
	}
}

func TestHistoryIncludesParent(t *testing.T) {
	repo := fixtureRepo(t)
	first := run(t, repo, "rev-parse", "HEAD")
	write(t, filepath.Join(repo, "second.md"), "second\n")
	run(t, repo, "add", "second.md")
	run(t, repo, "commit", "-m", "Second")
	handler := newTestHandler(t, repo, noProvider, nil)
	got := call(t, handler, "GET", "/history", nil)
	commits := decode[[]struct {
		Hash   string `json:"hash"`
		Parent string `json:"parent"`
	}](t, got.Data)
	if !got.Success || len(commits) != 2 || commits[0].Parent != first || commits[1].Parent != "" {
		t.Fatalf("GET /history should carry each commit's parent: %s", got.Body)
	}
}

func TestUnknownProviderIsAnError(t *testing.T) {
	bad := func() config.Config {
		return config.Config{Err: errors.New("Unknown LLM provider: typo-ai. Use 'openai'.")}
	}
	handler := newTestHandler(t, fixtureRepo(t), bad, nil)
	for _, target := range []string{"/status", "/harnesses"} {
		got := call(t, handler, "GET", target, nil)
		if got.Code != 500 || !strings.Contains(got.Error, "Unknown LLM provider: typo-ai") {
			t.Errorf("GET %s: %d %s", target, got.Code, got.Body)
		}
	}

	// The dialog must still open, so the bad saved provider can be replaced.
	got := call(t, handler, "GET", "/settings", nil)
	settings := decode[struct {
		Provider      string `json:"provider"`
		ProviderError string `json:"providerError"`
		Editable      bool   `json:"editable"`
		Providers     []any  `json:"providers"`
	}](t, got.Data)
	if got.Code != 200 || settings.Provider != "" || !strings.Contains(settings.ProviderError, "typo-ai") || !settings.Editable || len(settings.Providers) != len(config.LLMProviders) {
		t.Errorf("GET /settings with a bad provider: %d %s", got.Code, got.Body)
	}
}
