package mcp

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
)

func TestMain(m *testing.M) {
	// Tests must never read or write the developer's real ~/.diffstudy.
	home, err := os.MkdirTemp("", "diffstudy-mcp-home-")
	if err != nil {
		panic(err)
	}
	os.Setenv("DIFFSTUDY_HOME", home)
	os.Unsetenv("DIFFSTUDY_ARTIFACTS_DIR")
	os.Unsetenv("DIFFSTUDY_ALLOWED_REPO_ROOTS")
	os.Unsetenv("DIFFSTUDY_ALLOWED_ORIGINS")
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

const page = "<!doctype html><html><head><title>Guide</title></head><body><h1>Guide</h1></body></html>"

type fakeLLM struct {
	mu    sync.Mutex
	calls [][]llm.ChatMessage
}

func (f *fakeLLM) Chat(messages []llm.ChatMessage) (llm.LLMResponse, error) {
	f.mu.Lock()
	f.calls = append(f.calls, messages)
	f.mu.Unlock()
	prompt := messages[len(messages)-1].Content
	var content string
	switch {
	case strings.Contains(prompt, "Please review"):
		content = "Looks fine.\n\nVerdict: Ready to merge, small change."
	case strings.Contains(prompt, "User question"):
		content = "It adds zero."
	case strings.HasPrefix(prompt, "Please explain the following code changes"):
		content = "It changes add."
	case strings.Contains(messages[0].Content, "# Security Audit"), strings.Contains(messages[0].Content, "# Audit State Machines"):
		content = "No findings.\n\nVerdict: Ready to merge, nothing found."
	case strings.Contains(messages[0].Content, "# Socratic Tutor"):
		content = "Question 1: what does add return?"
	default:
		content = "Here is the page:\n\n```html\n" + page + "\n```"
	}
	return llm.LLMResponse{Content: content, Usage: map[string]any{"input_tokens": 1200.0, "output_tokens": 300.0}}, nil
}

func (f *fakeLLM) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// fixtureRepo has one commit on main and an uncommitted change plus an untracked file.
func fixtureRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	gitRun(t, dir, "init", "-q", "-b", "main")
	gitRun(t, dir, "config", "user.email", "test@example.com")
	gitRun(t, dir, "config", "user.name", "Ada")
	gitRun(t, dir, "config", "commit.gpgsign", "false")
	write(t, filepath.Join(dir, "app.js"), "export function add(a, b) {\n  return a + b;\n}\n")
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-q", "-m", "Add calculator")
	write(t, filepath.Join(dir, "app.js"), "export function add(a, b) {\n  return a + b + 0;\n}\n")
	write(t, filepath.Join(dir, "notes.md"), "# Notes\n")
	real, _ := filepath.EvalSymlinks(dir)
	return real
}

type harness struct {
	h      *Handlers
	model  *fakeLLM
	repo   string
	dir    string
	opened []string
}

func newHarness(t *testing.T, available bool, transport string) *harness {
	t.Helper()
	repo := fixtureRepo(t)
	th := &harness{model: &fakeLLM{}, repo: repo, dir: t.TempDir()}
	foundLine := "Found Codex (signed in)."
	th.h = NewHandlers(Options{
		Repo:             repo,
		Transport:        transport,
		AllowedRepoRoots: []string{},
		ArtifactsDir:     th.dir,
		LoadConfig: func() config.Config {
			return config.Config{Provider: config.ProviderOpenAI, Model: "gpt-4o", APIKey: "test", ProviderSource: "chosen"}
		},
		IsLLMAvailable: func(config.Config) bool { return available },
		NewLLM:         func(config.Config) skills.ChatCapable { return th.model },
		BuildNotice: func(config.Config) llm.UnavailableNotice {
			return llm.UnavailableNotice{
				Title:      "No AI provider is set up yet.",
				Found:      []llm.FoundHarness{{ID: "codex", Name: "Codex", Status: "signed in", Usable: true}},
				FoundLine:  &foundLine,
				Fix:        "Use one of them: diffstudy config",
				FixCommand: "diffstudy config",
			}
		},
		Cache: skills.NewResultCache[skills.SkillRunResult](20),
		Open:  func(target string) { th.opened = append(th.opened, target) },
	})
	return th
}

// call runs a tool and returns its result as plain JSON.
func (th *harness) call(t *testing.T, name string, args map[string]any) map[string]any {
	t.Helper()
	return th.callWith(t, name, args, CallContext{})
}

func (th *harness) callWith(t *testing.T, name string, args map[string]any, c CallContext) map[string]any {
	t.Helper()
	result, err := th.h.CallTool(name, args, c)
	if err != nil {
		t.Fatalf("%s: protocol error %v", name, err)
	}
	return roundTrip(t, result)
}

func roundTrip(t *testing.T, value any) map[string]any {
	t.Helper()
	data, err := jsonx.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]any{}
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func text(result map[string]any) string {
	parts := []string{}
	for _, item := range result["content"].([]any) {
		entry := item.(map[string]any)
		if entry["type"] == "text" {
			parts = append(parts, entry["text"].(string))
		}
	}
	return strings.Join(parts, "\n")
}

func structured(result map[string]any) map[string]any {
	out, _ := result["structuredContent"].(map[string]any)
	return out
}

// expectConforms checks a successful result has every required output property.
func expectConforms(t *testing.T, name string, result map[string]any) {
	t.Helper()
	if result["isError"] == true {
		t.Fatalf("%s failed: %s", name, text(result))
	}
	content := structured(result)
	if content == nil {
		t.Fatalf("%s has no structuredContent", name)
	}
	for _, tool := range roundTrip(t, ListToolsForTest())["tools"].([]any) {
		def := tool.(map[string]any)
		if def["name"] != name {
			continue
		}
		schema := def["outputSchema"].(map[string]any)
		required, _ := schema["required"].([]any)
		for _, key := range required {
			if _, ok := content[key.(string)]; !ok {
				t.Fatalf("%s structuredContent lacks required %q: %v", name, key, content)
			}
		}
		return
	}
	t.Fatalf("no tool %s", name)
}

func ListToolsForTest() jsonx.Obj { return (&Handlers{}).ListTools() }

func expectError(t *testing.T, result map[string]any, contains ...string) string {
	t.Helper()
	if result["isError"] != true {
		t.Fatalf("expected an error, got %s", text(result))
	}
	message := text(result)
	for _, want := range contains {
		if !strings.Contains(message, want) {
			t.Fatalf("error %q does not contain %q", message, want)
		}
	}
	if strings.Contains(message, "    at ") || strings.Contains(message, "goroutine") {
		t.Fatalf("error has a stack trace: %s", message)
	}
	return message
}

func TestCatalogHasTheThirteenTools(t *testing.T) {
	want := []string{"diffstudy_status", "get_diff", "list_commits", "suggest_skills", "get_skill", "get_skill_brief", "save_artifact", "list_artifacts", "open_artifact", "explain_changes", "run_skill", "run_check", "ask_about_diff"}
	if got := ToolNames(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("tools = %v", got)
	}
	for _, name := range want {
		if toolHandlers[name] == nil {
			t.Fatalf("no handler for %s", name)
		}
	}
	if !strings.Contains(Instructions(), "get_skill_brief") {
		t.Fatal("instructions do not mention get_skill_brief")
	}
}

func TestUnknownToolAndLegacyArguments(t *testing.T) {
	th := newHarness(t, true, "stdio")
	_, err := th.h.CallTool("nope", nil, CallContext{})
	var pe *ProtocolError
	if err == nil || !asProtocol(err, &pe) || pe.Code != InvalidParams {
		t.Fatalf("unknown tool: %v", err)
	}
	expectError(t, th.call(t, "get_diff", map[string]any{"commit1": "HEAD"}), "Unknown argument 'commit1'.", "Use commit instead")
}

func asProtocol(err error, target **ProtocolError) bool {
	pe, ok := err.(*ProtocolError)
	if ok {
		*target = pe
	}
	return ok
}

func TestNoProviderPointsAtTheBrief(t *testing.T) {
	th := newHarness(t, false, "stdio")
	message := expectError(t, th.call(t, "explain_changes", map[string]any{"focus": "math"}), "No AI provider is set up yet.", "get_skill_brief with", `"skill":"study"`, `"focus":"math"`)
	if strings.Contains(message, "Matched") {
		t.Fatal("explain_changes should not say Matched")
	}
	expectError(t, th.call(t, "ask_about_diff", map[string]any{"question": "Can this race?"}), "Matched State & workflow check, not run.", `"skill":"state-check"`)
	expectError(t, th.call(t, "ask_about_diff", map[string]any{"question": "What does add do?"}), "call get_diff with")
	expectError(t, th.call(t, "run_check", map[string]any{"include": []any{"security-check"}}), `"include":["security-check"]`)
	if th.model.count() != 0 {
		t.Fatal("a model ran without a provider")
	}
}

func TestGetDiff(t *testing.T) {
	th := newHarness(t, true, "stdio")
	result := th.call(t, "get_diff", map[string]any{})
	expectConforms(t, "get_diff", result)
	if !strings.HasPrefix(text(result), "# Local changes\n\n2 file(s), +2 -1") {
		t.Fatalf("markdown: %s", text(result))
	}
	stat := th.call(t, "get_diff", map[string]any{"stat": true})
	if !strings.Contains(text(stat), "- `notes.md` (added) +1 -0") || structured(stat)["format"] != "stat" {
		t.Fatalf("stat: %s", text(stat))
	}
	narrowed := th.call(t, "get_diff", map[string]any{"files": []any{"./app.js"}})
	if structured(narrowed)["fileCount"] != 1.0 {
		t.Fatalf("files: %v", structured(narrowed))
	}
	expectError(t, th.call(t, "get_diff", map[string]any{"files": []any{"nope.go"}}), "None of nope.go changed in local changes.")
	expectError(t, th.call(t, "get_diff", map[string]any{"project": true}), "needs a diff, not the whole project")
	expectError(t, th.call(t, "get_diff", map[string]any{"staged": true}), "No changes", "Ask the user whether they mean", `commit: "HEAD"`)
	expectError(t, th.call(t, "get_diff", map[string]any{"commit": "nope"}))
	expectError(t, th.call(t, "get_diff", map[string]any{"repo": filepath.Join(th.dir, "missing")}))
}

func TestHugeDiffStaysUnderTheResultLimit(t *testing.T) {
	th := newHarness(t, true, "stdio")
	var big strings.Builder
	for i := 0; i < 6000; i++ {
		big.WriteString("const value")
		big.WriteString(strings.Repeat("x", 40))
		big.WriteString(" = 1;\n")
	}
	write(t, filepath.Join(th.repo, "big.js"), big.String())
	result := th.call(t, "get_diff", map[string]any{"maxDiffLines": 100000})
	if len(text(result)) > MaxResultBytes+200 {
		t.Fatalf("result is %d bytes", len(text(result)))
	}
}

func TestLocalTools(t *testing.T) {
	th := newHarness(t, true, "stdio")
	status := th.call(t, "diffstudy_status", map[string]any{})
	expectConforms(t, "diffstudy_status", status)
	if !strings.Contains(text(status), "- Repository: "+th.repo+" (branch main)") || structured(status)["available"] != true {
		t.Fatalf("status: %s", text(status))
	}
	commits := th.call(t, "list_commits", map[string]any{"limit": 5.0})
	expectConforms(t, "list_commits", commits)
	if !strings.Contains(text(commits), "Add calculator (Ada)") {
		t.Fatalf("commits: %s", text(commits))
	}
	suggest := th.call(t, "suggest_skills", map[string]any{})
	expectConforms(t, "suggest_skills", suggest)
	if !strings.Contains(text(suggest), `get_skill_brief with {"skill":"check","repo":"`+th.repo+`"}`) {
		t.Fatalf("suggest: %s", text(suggest))
	}
	list := th.call(t, "get_skill", map[string]any{})
	expectConforms(t, "get_skill", list)
	one := th.call(t, "get_skill", map[string]any{"skill": "study"})
	if !strings.Contains(text(one), "# Study guide (`study`, id `explain-diff`)") {
		t.Fatalf("skill: %s", text(one)[:200])
	}
	expectError(t, th.call(t, "get_skill", map[string]any{"skill": "nope"}), "Unknown skill 'nope'.")
}

func TestGetSkillBrief(t *testing.T) {
	th := newHarness(t, true, "stdio")
	brief := th.call(t, "get_skill_brief", map[string]any{"skill": "study", "commit": "HEAD"})
	expectConforms(t, "get_skill_brief", brief)
	if !strings.Contains(text(brief), "Commit message: Add calculator") {
		t.Fatalf("brief: %s", text(brief))
	}
	if structured(brief)["saveArgs"] == nil {
		t.Fatal("no saveArgs")
	}
	check := th.call(t, "get_skill_brief", map[string]any{"skill": "check", "include": []any{"security-check"}})
	expectConforms(t, "get_skill_brief", check)
	project := th.call(t, "get_skill_brief", map[string]any{"skill": "study", "project": true})
	if !strings.HasPrefix(structured(project)["scope"].(string), "Project ") {
		t.Fatalf("project: %v", structured(project))
	}
	expectError(t, th.call(t, "get_skill_brief", map[string]any{"skill": "check", "project": true}), "Check needs a diff")
	expectError(t, th.call(t, "get_skill_brief", map[string]any{"skill": "study", "staged": true}), "the whole project (project: true)")
	expectError(t, th.call(t, "get_skill_brief", map[string]any{"skill": "check", "include": []any{"security"}}), "'security' is not a check.")
}

func TestLibraryTools(t *testing.T) {
	th := newHarness(t, true, "stdio")
	saved := th.call(t, "save_artifact", map[string]any{"skill": "study", "content": "Here:\n```html\n" + page + "\n```", "repo": th.repo, "scope": "Local changes", "open": true})
	expectConforms(t, "save_artifact", saved)
	first := structured(saved)["path"].(string)
	if data, _ := os.ReadFile(first); string(data) != page {
		t.Fatalf("saved %q", data)
	}
	if len(th.opened) != 1 || th.opened[0] != first {
		t.Fatalf("opened %v", th.opened)
	}
	again := th.call(t, "save_artifact", map[string]any{"skill": "study", "content": page, "repo": th.repo, "scope": "Local changes"})
	if structured(again)["path"] == first {
		t.Fatal("save_artifact overwrote a result")
	}
	expectError(t, th.call(t, "save_artifact", map[string]any{"skill": "nope", "content": page}), "Unknown skill 'nope'.")
	expectError(t, th.call(t, "save_artifact", map[string]any{"skill": "study", "content": "  "}), "content is required.")

	list := th.call(t, "list_artifacts", map[string]any{})
	expectConforms(t, "list_artifacts", list)
	if n := len(structured(list)["artifacts"].([]any)); n != 2 {
		t.Fatalf("listed %d", n)
	}
	latest := th.call(t, "open_artifact", map[string]any{"read": true})
	expectConforms(t, "open_artifact", latest)
	if len(latest["content"].([]any)) != 3 {
		t.Fatalf("open read content: %v", latest["content"])
	}
	expectError(t, th.call(t, "open_artifact", map[string]any{"ref": "1"}), "is a list position")
	expectError(t, th.call(t, "open_artifact", map[string]any{"ref": "nothing-here.html"}), "No saved result matches")
	outside := filepath.Join(t.TempDir(), "notes.txt")
	write(t, outside, "secret")
	expectError(t, th.call(t, "open_artifact", map[string]any{"ref": outside}), "is not an HTML or Markdown file.")
}

func TestLibraryOverHTTP(t *testing.T) {
	th := newHarness(t, true, "http")
	saved := th.call(t, "save_artifact", map[string]any{"skill": "check", "content": "# Report", "open": true})
	if !strings.Contains(text(saved), "Not opened") || len(th.opened) != 0 {
		t.Fatalf("http save opened: %s", text(saved))
	}
	expectError(t, th.call(t, "open_artifact", map[string]any{"open": true}), "only works when DiffStudy runs locally over stdio")
	outside := filepath.Join(t.TempDir(), "page.html")
	write(t, outside, page)
	expectError(t, th.call(t, "open_artifact", map[string]any{"ref": outside}), "is not in the DiffStudy library.")
	expectError(t, th.call(t, "get_diff", map[string]any{"repo": t.TempDir()}), "This DiffStudy server is not allowed to read", "DIFFSTUDY_ALLOWED_REPO_ROOTS")
}

func TestModelTools(t *testing.T) {
	th := newHarness(t, true, "stdio")
	explained := th.call(t, "explain_changes", map[string]any{})
	expectConforms(t, "explain_changes", explained)
	if body := text(explained); !strings.Contains(body, "It changes add.") || !strings.Contains(body, "## Go deeper") || !strings.Contains(body, "_DiffStudy") {
		t.Fatalf("explain: %s", body)
	}

	ran := th.call(t, "run_skill", map[string]any{"skill": "study"})
	expectConforms(t, "run_skill", ran)
	path, _ := structured(ran)["path"].(string)
	if path == "" {
		t.Fatalf("run_skill saved nothing: %s", text(ran))
	}
	if strings.Contains(text(ran), "<html") || !strings.HasPrefix(path, th.dir) {
		t.Fatalf("run_skill: %s", text(ran))
	}
	calls := th.model.count()
	cached := th.call(t, "run_skill", map[string]any{"skill": "study"})
	if structured(cached)["path"] != path || th.model.count() != calls {
		t.Fatalf("a cached run saved again or called the model: %v", structured(cached))
	}
	expectError(t, th.call(t, "run_skill", map[string]any{"skill": "check"}), "For the pre-merge check, call run_check.")
	expectError(t, th.call(t, "run_skill", map[string]any{}), "skill is required.")

	var progress []string
	checked := th.callWith(t, "run_check", map[string]any{"include": []any{"security-check"}}, CallContext{OnProgress: func(done, total int, message string) {
		progress = append(progress, message)
	}})
	expectConforms(t, "run_check", checked)
	if !strings.HasPrefix(text(checked), "**Verdict:** Ready to merge") {
		t.Fatalf("check: %s", text(checked))
	}
	if len(progress) != 3 || progress[0] != "Running 2 part(s)" {
		t.Fatalf("progress: %v", progress)
	}

	routed := th.call(t, "ask_about_diff", map[string]any{"question": "Is this branch safe to merge?"})
	expectConforms(t, "ask_about_diff", routed)
	if structured(routed)["answeredWith"] != "Check" {
		t.Fatalf("routed: %v", structured(routed))
	}
	plainAnswer := th.call(t, "ask_about_diff", map[string]any{"question": "What does add return?"})
	if structured(plainAnswer)["answeredWith"] != "Plain answer" || !strings.Contains(text(plainAnswer), "It adds zero.") {
		t.Fatalf("plain: %s", text(plainAnswer))
	}
	quiz := th.call(t, "ask_about_diff", map[string]any{"question": "a + b", "skill": "quiz", "history": []any{
		map[string]any{"role": "assistant", "content": "What does add return?"},
		map[string]any{"role": "system", "content": "ignored"},
	}})
	expectConforms(t, "ask_about_diff", quiz)
	if !strings.Contains(text(quiz), "To continue, call ask_about_diff") {
		t.Fatalf("quiz: %s", text(quiz))
	}
}

func TestResourcesAndPrompts(t *testing.T) {
	th := newHarness(t, true, "stdio")
	resources := roundTrip(t, th.h.ListResources())["resources"].([]any)
	if resources[0].(map[string]any)["uri"] != "diff://local" || len(resources) != 2+len(skills.SkillRegistry) {
		t.Fatalf("resources: %v", resources)
	}
	local, err := th.h.ReadResource("diff://local")
	if err != nil || !strings.Contains(jsonx.Stringify(local), "# Local changes") {
		t.Fatalf("diff://local: %v %v", err, local)
	}
	if _, err := th.h.ReadResource("skill://study/references/nope.md"); err == nil {
		t.Fatal("missing reference read")
	}
	_, err = th.h.ReadResource("artifact://nope.html")
	var pe *ProtocolError
	if !asProtocol(err, &pe) || pe.Code != ResourceNotFound || pe.Message != "Resource not found: artifact://nope.html" {
		t.Fatalf("not found: %v", err)
	}
	prompts := roundTrip(t, th.h.ListPrompts())["prompts"].([]any)
	if last := prompts[len(prompts)-1].(map[string]any); last["name"] != "check" {
		t.Fatalf("prompts: %v", prompts)
	}
	got, err := th.h.GetPrompt("study", map[string]any{"commit": "HEAD"})
	if err != nil || !strings.Contains(jsonx.Stringify(got), "DiffStudy brief: Study guide") {
		t.Fatalf("prompt: %v %v", err, got)
	}
	if _, err := th.h.GetPrompt("nope", nil); !asProtocol(err, &pe) || pe.Code != InvalidParams {
		t.Fatalf("unknown prompt: %v", err)
	}
}

func lines(t *testing.T, out string) map[string]map[string]any {
	t.Helper()
	byID := map[string]map[string]any{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		message := map[string]any{}
		if err := json.Unmarshal([]byte(line), &message); err != nil {
			t.Fatalf("bad line %q", line)
		}
		key := jsonx.Stringify(message["id"])
		if message["method"] == "notifications/progress" {
			key = "progress-" + jsonx.Stringify(message["params"].(map[string]any)["progress"])
		}
		byID[key] = message
	}
	return byID
}

func TestStdioTransport(t *testing.T) {
	th := newHarness(t, true, "stdio")
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`not json`,
		`{"jsonrpc":"2.0","id":"two","method":"initialize","params":{"protocolVersion":"1999-01-01"}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"run_check","arguments":{},"_meta":{"progressToken":"tok"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"bogus"}`,
		`{"jsonrpc":"2.0","id":5,"method":"resources/read","params":{"uri":"skill://nope"}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"nope"}}`,
	}, "\n") + "\n"
	var out bytes.Buffer
	if err := ServeStdio(th.h, strings.NewReader(input), &out); err != nil {
		t.Fatal(err)
	}
	got := lines(t, out.String())
	if v := got["1"]["result"].(map[string]any)["protocolVersion"]; v != "2025-06-18" {
		t.Fatalf("negotiated %v", v)
	}
	if v := got[`"two"`]["result"].(map[string]any)["protocolVersion"]; v != LatestProtocolVersion {
		t.Fatalf("fallback %v", v)
	}
	if got["4"]["error"].(map[string]any)["code"] != float64(MethodNotFound) {
		t.Fatalf("bogus: %v", got["4"])
	}
	if got["5"]["error"].(map[string]any)["code"] != float64(ResourceNotFound) {
		t.Fatalf("resource: %v", got["5"])
	}
	if got["6"]["error"].(map[string]any)["code"] != float64(InvalidParams) {
		t.Fatalf("tool: %v", got["6"])
	}
	if _, ok := got["progress-0"]; !ok {
		t.Fatalf("no progress notification: %s", out.String())
	}
	if got["3"]["result"].(map[string]any)["isError"] == true {
		t.Fatalf("run_check: %v", got["3"])
	}
	// Two requests, one notification, one bad line: the notification and bad line get nothing.
	if strings.Count(out.String(), `{"jsonrpc":"2.0","id":`) != 6 {
		t.Fatalf("responses: %s", out.String())
	}
}

func post(t *testing.T, server http.Handler, body string, headers map[string]string) (int, map[string]any, http.Header) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	server.ServeHTTP(rec, req)
	raw, _ := io.ReadAll(rec.Body)
	out := map[string]any{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("bad body %q", raw)
		}
	}
	return rec.Code, out, rec.Header()
}

func rpcHeaders(method, name string) map[string]string {
	h := map[string]string{"MCP-Protocol-Version": HTTPProtocolVersion, "Mcp-Method": method}
	if name != "" {
		h["Mcp-Name"] = name
	}
	return h
}

func TestHTTPTransport(t *testing.T) {
	th := newHarness(t, true, "http")
	server := NewHTTPHandler(HTTPOptions{Options: th.h.opts, AllowedOrigins: []string{}})

	status, discover, header := post(t, server, `{"jsonrpc":"2.0","id":1,"method":"server/discover"}`, rpcHeaders("server/discover", ""))
	result := discover["result"].(map[string]any)
	if status != 200 || result["protocolVersion"] != HTTPProtocolVersion || header.Get("MCP-Protocol-Version") != HTTPProtocolVersion {
		t.Fatalf("discover: %d %v", status, discover)
	}
	if result["_meta"].(map[string]any)[serverInfoMeta] == nil {
		t.Fatal("no serverInfo in _meta")
	}

	_, tools, _ := post(t, server, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`, rpcHeaders("tools/list", ""))
	listed := tools["result"].(map[string]any)
	names := []string{}
	for _, tool := range listed["tools"].([]any) {
		names = append(names, tool.(map[string]any)["name"].(string))
	}
	if names[0] != "ask_about_diff" || listed["cacheScope"] != "public" || listed["ttlMs"] != float64(catalogTTLMs) {
		t.Fatalf("tools/list: %v %v", names, listed["cacheScope"])
	}

	_, called, _ := post(t, server, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_diff","arguments":{"stat":true}}}`, rpcHeaders("tools/call", "=?base64?Z2V0X2RpZmY=?="))
	if !strings.Contains(jsonx.Stringify(called), "notes.md") {
		t.Fatalf("tools/call: %v", called)
	}
	_, read, _ := post(t, server, `{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"uri":"diff://local"}}`, rpcHeaders("resources/read", "diff://local"))
	if read["result"].(map[string]any)["cacheScope"] != "private" {
		t.Fatalf("diff read is cacheable: %v", read)
	}

	cases := []struct {
		body    string
		headers map[string]string
		status  int
		code    float64
	}{
		{`{"jsonrpc":"2.0","id":5,"method":"nope"}`, rpcHeaders("nope", ""), 404, MethodNotFound},
		{`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"get_diff"}}`, rpcHeaders("tools/call", "other"), 400, HeaderMismatch},
		{`{"jsonrpc":"2.0","id":7,"method":"ping"}`, rpcHeaders("tools/list", ""), 400, HeaderMismatch},
		{`{"jsonrpc":"2.0","id":8,"method":"ping"}`, map[string]string{"Mcp-Method": "ping"}, 400, HeaderMismatch},
		{`{"jsonrpc":"2.0","id":9,"method":"ping"}`, map[string]string{"MCP-Protocol-Version": "2025-06-18", "Mcp-Method": "ping"}, 400, UnsupportedProto},
		{`{"jsonrpc":"2.0","id":10,"method":"ping","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"x"}}}`, rpcHeaders("ping", ""), 400, HeaderMismatch},
		{`{nope`, nil, 400, ParseError},
		{`[1]`, nil, 400, InvalidRequest},
		{`{"jsonrpc":"1.0","id":1,"method":"ping"}`, nil, 400, InvalidRequest},
		{`{"jsonrpc":"2.0","id":11,"method":"resources/read","params":{"uri":"artifact://nope"}}`, rpcHeaders("resources/read", "artifact://nope"), 200, ResourceNotFound},
	}
	for _, c := range cases {
		status, body, _ := post(t, server, c.body, c.headers)
		errObj, _ := body["error"].(map[string]any)
		if status != c.status || errObj == nil || errObj["code"] != c.code {
			t.Fatalf("%s: %d %v", c.body, status, body)
		}
	}

	if status, body, _ := post(t, server, `{"jsonrpc":"2.0","method":"notifications/initialized"}`, nil); status != 202 || len(body) != 0 {
		t.Fatalf("notification: %d %v", status, body)
	}
	if status, _, _ := post(t, server, `{"jsonrpc":"2.0","id":12,"method":"ping"}`, map[string]string{"Origin": "https://evil.example", "MCP-Protocol-Version": HTTPProtocolVersion, "Mcp-Method": "ping"}); status != 403 {
		t.Fatalf("remote origin: %d", status)
	}
	rec := httptest.NewRecorder()
	server.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/mcp", nil))
	if rec.Code != 405 {
		t.Fatalf("GET /mcp: %d", rec.Code)
	}
}

// Keep the git import used by helpers that may grow.
var _ = git.SurfaceMCP
