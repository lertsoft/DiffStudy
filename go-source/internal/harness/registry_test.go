package harness

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	// Tests must never read or write the developer's real ~/.diffstudy.
	home, err := os.MkdirTemp("", "diffstudy-test-home-")
	if err != nil {
		panic(err)
	}
	os.Setenv("DIFFSTUDY_HOME", home)
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

func out(stdout string, code int, stderr string) CommandOutput {
	return CommandOutput{Code: code, Stdout: stdout, Stderr: stderr}
}

// Recorded on a developer machine; personal fields replaced.
const (
	claudeSignedOut    = `{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty","configDirectory":"/home/u/.claude"}`
	claudeAPIKey       = `{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}`
	claudeSubscription = `{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}`
	cursorSignedIn     = `{"status":"authenticated","isAuthenticated":true,"hasAccessToken":true,"userInfo":{"email":"person@example.com","userId":1,"teamName":"Team"}}`
)

func TestParseVersion(t *testing.T) {
	cases := map[string]string{
		"2.1.332 (Claude Code)": "2.1.332",
		"codex-cli 0.172.0":     "0.172.0",
		"2026.11.22-e9042b2":    "2026.11.22",
		"1.5.23":                "1.5.23",
		"v1.7.0":                "1.7.0",
		"no version here":       "",
	}
	for input, want := range cases {
		if got := ParseVersion(input); got != want {
			t.Errorf("ParseVersion(%q) = %q, want %q", input, got, want)
		}
	}
	if CompareVersions("2.1.332", "2.1.0") <= 0 || CompareVersions("0.99.0", "0.172.0") >= 0 || CompareVersions("1.7.0", "1.7.0") != 0 {
		t.Error("CompareVersions ordered versions wrongly")
	}
}

func TestParsers(t *testing.T) {
	if p := ParseClaudeAuth(out(claudeSignedOut, 1, ""), nil); p.Status != Unauthenticated {
		t.Errorf("claude signed out: %+v", p)
	}
	if p := ParseClaudeAuth(out(claudeSubscription, 0, ""), nil); p.Method != AuthSubscription {
		t.Errorf("claude subscription: %+v", p)
	}
	if p := ParseClaudeAuth(out(claudeAPIKey, 0, ""), nil); p.Method != AuthAPIKey || !strings.Contains(p.Warning, "ANTHROPIC_API_KEY") {
		t.Errorf("claude api key: %+v", p)
	}
	if p := ParseClaudeAuth(out(`{"loggedIn":true,"apiProvider":"bedrock"}`, 0, ""), nil); p.Method != AuthCustomEndpoint {
		t.Errorf("claude bedrock: %+v", p)
	}
	if p := ParseCodexLogin(out("Logged in using ChatGPT\n", 0, ""), nil); p.Label != "ChatGPT" || p.Method != AuthSubscription {
		t.Errorf("codex chatgpt: %+v", p)
	}
	if p := ParseCodexLogin(out("Logged in using an API key - sk-***\n", 0, ""), nil); p.Method != AuthAPIKey {
		t.Errorf("codex api key: %+v", p)
	}
	if p := ParseCodexLogin(out("Not logged in\n", 1, ""), nil); p.Status != Unauthenticated {
		t.Errorf("codex signed out: %+v", p)
	}
	probe, isCursor := ParseCursorStatus(out(cursorSignedIn, 0, ""), nil)
	if !isCursor || probe.Status != Authenticated {
		t.Errorf("cursor signed in: %+v", probe)
	}
	if b, _ := json.Marshal(probe); strings.Contains(string(b), "person@example.com") {
		t.Error("cursor probe kept the account email")
	}
	if _, isCursor := ParseCursorStatus(out("some other agent", 0, ""), nil); isCursor {
		t.Error("non-Cursor output recognized as Cursor")
	}
	if p := ParseAgyUsage(out("", 1, "Error: Please sign in to view account usage."), nil); p.Status != Unauthenticated {
		t.Errorf("agy signed out: %+v", p)
	}
	if p := ParsePiAuth(out(`{"status":"ready","provider":"ai-gw-logical","authType":"api_key"}`, 0, ""), nil); p.Label != "ai-gw-logical API key" {
		t.Errorf("pi api key: %+v", p)
	}
	if p := ParsePiAuth(out(`{"status":"ready","provider":"anthropic","authType":"oauth"}`, 0, ""), nil); !strings.Contains(p.BlockedReason, "Claude subscription") {
		t.Errorf("pi anthropic oauth should be blocked: %+v", p)
	}
}

type reply struct {
	code   int
	stdout string
	stderr string
	hang   bool
}

// fakeDeps answers "<binary base> <args>" from replies; unknown commands exit 127.
func fakeDeps(replies map[string]reply, installed map[string]string) ProbeDeps {
	return ProbeDeps{
		Run: func(ctx context.Context, binary string, args []string, env []string, dir string) CommandOutput {
			r, ok := replies[filepath.Base(binary)+" "+strings.Join(args, " ")]
			if !ok {
				return CommandOutput{Code: 127, Stderr: "not found"}
			}
			if r.hang {
				<-ctx.Done()
				return CommandOutput{Code: -1, TimedOut: true}
			}
			return CommandOutput{Code: r.code, Stdout: r.stdout, Stderr: r.stderr}
		},
		Env:            []string{},
		Find:           func(command string) string { return installed[command] },
		Realpath:       func(file string) string { return file },
		VersionTimeout: 50 * time.Millisecond,
		AuthTimeout:    50 * time.Millisecond,
	}
}

func TestProbePipeline(t *testing.T) {
	missing := Probe(ClaudeCode, fakeDeps(nil, nil))
	if missing.Installed || missing.Status != StatusError || !strings.Contains(missing.Message, "code.claude.com") {
		t.Errorf("missing: %+v", missing)
	}

	failing := Probe(Codex, fakeDeps(map[string]reply{"codex --version": {code: 1, stderr: "segfault\nmore"}}, map[string]string{"codex": "/bin/codex"}))
	if !failing.Installed || failing.Status != StatusError || !strings.Contains(failing.Message, "segfault") {
		t.Errorf("failing: %+v", failing)
	}

	hanging := Probe(Codex, fakeDeps(map[string]reply{"codex --version": {hang: true}}, map[string]string{"codex": "/bin/codex"}))
	if !hanging.Installed || !strings.Contains(hanging.Message, "timed out") {
		t.Errorf("hanging: %+v", hanging)
	}

	signedOut := Probe(ClaudeCode, fakeDeps(map[string]reply{
		"claude --version":          {stdout: "2.1.332 (Claude Code)"},
		"claude auth status --json": {code: 1, stdout: claudeSignedOut},
	}, map[string]string{"claude": "/bin/claude"}))
	if signedOut.Status != StatusError || signedOut.VersionString() != "2.1.332" || !strings.Contains(signedOut.Message, "claude auth login") {
		t.Errorf("signed out: %+v", signedOut)
	}

	ready := Probe(Codex, fakeDeps(map[string]reply{
		"codex --version":    {stdout: "codex-cli 0.172.0"},
		"codex login status": {stdout: "Logged in using ChatGPT"},
	}, map[string]string{"codex": "/bin/codex"}))
	if ready.Status != StatusReady || ready.Compatibility != "supported" || ready.Auth.Label != "ChatGPT" || ready.Message != "" {
		t.Errorf("ready: %+v", ready)
	}

	outdated := Probe(Codex, fakeDeps(map[string]reply{
		"codex --version":    {stdout: "codex-cli 0.90.0"},
		"codex login status": {stdout: "Logged in using ChatGPT"},
	}, map[string]string{"codex": "/bin/codex"}))
	if outdated.Status != StatusWarning || outdated.Compatibility != "outdated" {
		t.Errorf("outdated: %+v", outdated)
	}

	unknown := Probe(Antigravity, fakeDeps(map[string]reply{"agy --version": {stdout: "1.5.23"}, "agy usage": {hang: true}}, map[string]string{"agy": "/bin/agy"}))
	if unknown.Status != StatusWarning || unknown.Auth.Status != AuthUnknown {
		t.Errorf("auth timeout: %+v", unknown)
	}

	override := fakeDeps(nil, nil)
	override.Env = []string{"DIFFSTUDY_CLAUDE_PATH=/opt/nope/claude"}
	if s := Probe(ClaudeCode, override); !strings.Contains(s.Message, "DIFFSTUDY_CLAUDE_PATH") {
		t.Errorf("override: %+v", s)
	}
}

func TestPiProbeBlocksClaudeSubscription(t *testing.T) {
	agentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(`{"defaultProvider":"anthropic"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	deps := fakeDeps(map[string]reply{
		"pi --version": {stdout: "1.7.0"},
		"pi auth check --provider anthropic --json --no-refresh": {stdout: `{"status":"ready","provider":"anthropic","authType":"oauth"}`},
	}, map[string]string{"pi": "/bin/pi"})
	deps.Env = []string{"PI_CODING_AGENT_DIR=" + agentDir}
	s := Probe(Pi, deps)
	if s.Status != StatusError || !strings.Contains(s.BlockedReason, "Claude subscription") {
		t.Errorf("pi blocked: %+v", s)
	}

	noDefault := fakeDeps(map[string]reply{"pi --version": {stdout: "1.7.0"}}, map[string]string{"pi": "/bin/pi"})
	noDefault.Env = []string{"PI_CODING_AGENT_DIR=/nonexistent"}
	if s := Probe(Pi, noDefault); s.Status != StatusWarning || !strings.Contains(s.Message, "/model") {
		t.Errorf("pi no default: %+v", s)
	}
}

func TestCursorIdentity(t *testing.T) {
	replies := map[string]reply{
		"agent --version":                   {stdout: "2026.11.22-e9042b2"},
		"agent status --format json":        {stdout: cursorSignedIn},
		"cursor-agent --version":            {stdout: "2026.11.22-e9042b2"},
		"cursor-agent status --format json": {stdout: cursorSignedIn},
	}

	linked := fakeDeps(replies, map[string]string{"agent": "/home/u/.local/bin/agent"})
	linked.Realpath = func(string) string { return "/home/u/.local/share/cursor-agent/versions/2026.11.22/cursor-agent" }
	s := Probe(CursorCLI, linked)
	if s.Status != StatusReady || s.Command != "agent" || s.VersionString() != "2026.11.22" {
		t.Errorf("linked agent: %+v", s)
	}
	if b, _ := json.Marshal(s); strings.Contains(string(b), "person@example.com") {
		t.Error("snapshot kept the account email")
	}

	if s := Probe(CursorCLI, fakeDeps(replies, map[string]string{"cursor-agent": "/usr/local/bin/cursor-agent"})); s.Status != StatusReady || s.Command != "cursor-agent" {
		t.Errorf("cursor-agent fallback: %+v", s)
	}

	other := fakeDeps(map[string]reply{
		"agent --version":            {stdout: "agent 1.0.0"},
		"agent status --format json": {code: 2, stderr: "unknown command status"},
	}, map[string]string{"agent": "/usr/bin/agent"})
	if s := Probe(CursorCLI, other); s.Installed || !strings.Contains(s.Message, "not the Cursor CLI") {
		t.Errorf("unrelated agent: %+v", s)
	}
}

func snapshot(id ID, status string, checked time.Time) Snapshot {
	version := "1.0.0"
	authStatus := Authenticated
	if status == StatusError {
		authStatus = Unauthenticated
	}
	return Snapshot{ID: id, DisplayName: string(id), Command: string(id), Installed: true, Version: &version,
		Status: status, Auth: SnapshotAuth{Status: authStatus}, Compatibility: "supported", CheckedAt: checked.UTC().Format(isoMillis)}
}

func TestCacheFreshnessAndRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	ago := func(minutes float64) time.Time { return now.Add(-time.Duration(minutes * float64(time.Minute))) }
	if !IsFresh(snapshot(Codex, StatusReady, ago(9)), now) || IsFresh(snapshot(Codex, StatusReady, ago(11)), now) {
		t.Error("ready snapshots should stay fresh for 10 minutes")
	}
	if !IsFresh(snapshot(Codex, StatusError, ago(0.5)), now) || IsFresh(snapshot(Codex, StatusError, ago(2)), now) {
		t.Error("other snapshots should stay fresh for 1 minute")
	}

	file := filepath.Join(t.TempDir(), "harnesses.json")
	codex := snapshot(Codex, StatusReady, time.Now())
	WriteCache(file, map[ID]Snapshot{Codex: codex})
	if got := ReadCache(file)[Codex]; got.CheckedAt != codex.CheckedAt || got.VersionString() != "1.0.0" {
		t.Errorf("round trip: %+v", got)
	}
	_ = os.WriteFile(file, []byte("{not json"), 0o600)
	if len(ReadCache(file)) != 0 {
		t.Error("a corrupt cache should read as empty")
	}
}

// The TypeScript CLI writes this shape; Go must read it, and vice versa.
func TestCacheIsSharedWithTypeScript(t *testing.T) {
	file := filepath.Join(t.TempDir(), "harnesses.json")
	ts := `{"version":1,"snapshots":[{"id":"codex","displayName":"Codex","command":"codex","binaryPath":"/bin/codex","installed":true,"version":"0.172.0","status":"ready","auth":{"status":"authenticated","method":"subscription","label":"ChatGPT"},"compatibility":"supported","checkedAt":"2026-12-03T17:00:00.123Z"},{"id":"pi","displayName":"Pi","command":"pi","binaryPath":null,"installed":false,"version":null,"status":"error","auth":{"status":"unknown"},"compatibility":"unknown","message":"missing","checkedAt":"2026-12-03T17:00:00.123Z"}]}`
	_ = os.WriteFile(file, []byte(ts), 0o600)
	cached := ReadCache(file)
	if cached[Codex].Auth.Label != "ChatGPT" || cached[Pi].BinaryPath != nil || cached[Pi].Version != nil {
		t.Fatalf("reading the TypeScript cache: %+v", cached)
	}
	WriteCache(file, cached)
	b, _ := os.ReadFile(file)
	if !strings.Contains(string(b), `"binaryPath": null`) || !strings.Contains(string(b), `"checkedAt": "2026-12-03T17:00:00.123Z"`) {
		t.Errorf("Go wrote a shape the TypeScript CLI would not read the same way:\n%s", b)
	}
	if got := snapshot(Codex, StatusReady, time.Now()).CheckedAt; !strings.HasSuffix(got, "Z") || len(got) != len("2026-12-03T17:00:00.123Z") {
		t.Errorf("checkedAt %q is not in toISOString form", got)
	}
}

func TestGetSnapshots(t *testing.T) {
	file := filepath.Join(t.TempDir(), "harnesses.json")
	WriteCache(file, map[ID]Snapshot{Codex: snapshot(Codex, StatusReady, time.Now())})
	calls := 0
	deps := fakeDeps(nil, nil)
	run := deps.Run
	deps.Run = func(ctx context.Context, binary string, args []string, env []string, dir string) CommandOutput {
		calls++
		return run(ctx, binary, args, env, dir)
	}

	got := GetSnapshots(GetOptions{CacheFile: file, Deps: deps, IDs: []ID{Codex, ClaudeCode}})
	if len(got) != 2 || got[0].VersionString() != "1.0.0" || got[1].Installed {
		t.Fatalf("cached + probed: %+v", got)
	}
	if _, ok := ReadCache(file)[ClaudeCode]; !ok {
		t.Error("probed snapshot was not cached")
	}
	if refreshed := GetSnapshots(GetOptions{CacheFile: file, Deps: deps, IDs: []ID{Codex}, Refresh: true}); refreshed[0].Installed {
		t.Errorf("refresh should re-probe: %+v", refreshed)
	}
	if calls != 0 {
		t.Errorf("missing binaries should not be run, got %d runs", calls)
	}

	old := time.Now().Add(-30 * time.Minute)
	WriteCache(file, map[ID]Snapshot{Codex: snapshot(Codex, StatusReady, old)})
	stale := GetSnapshots(GetOptions{CacheFile: file, Deps: deps, IDs: []ID{Codex}, StaleWhileRevalidate: true})
	if stale[0].CheckedAt != old.UTC().Format(isoMillis) {
		t.Errorf("stale-while-revalidate should answer from the cache: %+v", stale)
	}
	for i := 0; i < 100 && ReadCache(file)[Codex].Installed; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if ReadCache(file)[Codex].Installed {
		t.Error("background refresh did not update the cache")
	}
}

func TestDescribeFoundAndDiagnosis(t *testing.T) {
	file := filepath.Join(t.TempDir(), "harnesses.json")
	codex := snapshot(Codex, StatusReady, time.Now())
	codex.DisplayName, codex.Auth.Label = "Codex", "ChatGPT"
	claude := snapshot(ClaudeCode, StatusError, time.Now())
	claude.DisplayName = "Claude Code"
	pi := snapshot(Pi, StatusError, time.Now())
	pi.Installed = false
	WriteCache(file, map[ID]Snapshot{Codex: codex, ClaudeCode: claude, Pi: pi})

	line := DescribeFound(GetOptions{CacheFile: file, IDs: []ID{ClaudeCode, Codex, Pi}}, "Run it.")
	if line != "Found Claude Code (signed out) and Codex (signed in with ChatGPT). Run it." {
		t.Errorf("DescribeFound = %q", line)
	}

	diagnosis := DiagnoseFailure(Codex, "error: unexpected argument '--ephemeral' found", DiagnoseOptions{
		CacheFile: file,
		Deps: fakeDeps(map[string]reply{
			"codex --version":    {stdout: "codex-cli 0.50.0"},
			"codex login status": {stdout: "Logged in using ChatGPT"},
		}, map[string]string{"codex": "/bin/codex"}),
	})
	if !strings.Contains(diagnosis, "too old") || !strings.Contains(diagnosis, "0.50.0") {
		t.Errorf("diagnosis = %q", diagnosis)
	}
	if ReadCache(file)[Codex].VersionString() != "0.50.0" {
		t.Error("diagnosis did not refresh the cache")
	}
}

func TestHarnessPath(t *testing.T) {
	if got := MergePathValues([]string{"/a:/b", "/b:/c", "", ":/d:"}, ":"); got != "/a:/b:/c:/d" {
		t.Errorf("MergePathValues = %q", got)
	}

	home := t.TempDir()
	localBin := filepath.Join(home, ".local", "bin")
	_ = os.MkdirAll(localBin, 0o755)
	login := func() string { return "/opt/login/bin:/usr/bin" }
	no, yes := false, true

	terminal := strings.Split(HarnessPath(PathOptions{Path: "/usr/bin:/bin", Home: home, GOOS: "linux", GUILaunched: &no, LoginShellPath: login}), ":")
	if contains(terminal, "/opt/login/bin") || !contains(terminal, localBin) {
		t.Errorf("terminal PATH = %v", terminal)
	}
	gui := strings.Split(HarnessPath(PathOptions{Path: "/usr/bin:/bin", Home: home, GOOS: "linux", GUILaunched: &yes, LoginShellPath: login}), ":")
	if !(index(gui, "/usr/bin") < index(gui, "/opt/login/bin") && index(gui, "/opt/login/bin") < index(gui, localBin)) {
		t.Errorf("GUI PATH order = %v", gui)
	}
	if dirs := FallbackCLIDirs(t.TempDir(), "windows"); dirs != nil {
		t.Errorf("windows fallback dirs = %v", dirs)
	}
}

func contains(list []string, item string) bool { return index(list, item) >= 0 }

func index(list []string, item string) int {
	for i, v := range list {
		if v == item {
			return i
		}
	}
	return -1
}
