package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

var binary string

// TestMain builds the CLI once; each test runs it like a user would, so exit
// codes, stdout and stderr are the real ones.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "diffstudy-cli-")
	if err != nil {
		panic(err)
	}
	binary = filepath.Join(dir, "diffstudy")
	build := exec.Command("go", "build", "-o", binary, "diffstudy-go/cmd/diffstudy")
	build.Stderr = os.Stderr
	if err := build.Run(); err != nil {
		panic(err)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

type run struct {
	code           int
	stdout, stderr string
}

// cli runs diffstudy in dir with a clean environment: no provider, no real home.
func cli(t *testing.T, dir string, args ...string) run {
	t.Helper()
	return cliEnv(t, dir, nil, args...)
}

// cliEnv is cli with extra environment variables; a later value wins.
func cliEnv(t *testing.T, dir string, env []string, args ...string) run {
	t.Helper()
	home := t.TempDir()
	gitPath, _ := exec.LookPath("git")
	cmd := exec.Command(binary, args...)
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + filepath.Dir(gitPath),
		"HOME=" + home,
		"DIFFSTUDY_HOME=" + filepath.Join(home, ".diffstudy"),
		"NO_COLOR=1",
		"TERM=dumb",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_CONFIG_SYSTEM=/dev/null",
	}
	cmd.Env = append(cmd.Env, env...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	result := run{code, out.String(), errOut.String()}
	if strings.Contains(result.stderr, "goroutine ") || strings.Contains(result.stderr, "panic:") {
		t.Fatalf("diffstudy %v crashed:\n%s", args, result.stderr)
	}
	return result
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

func fixtureRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	gitRun(t, dir, "init", "-q", "-b", "main")
	gitRun(t, dir, "config", "user.email", "test@example.com")
	gitRun(t, dir, "config", "user.name", "Ada")
	gitRun(t, dir, "config", "commit.gpgsign", "false")
	write := func(name, content string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("app.js", "export function add(a, b) {\n  return a + b;\n}\n")
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-q", "-m", "Add calculator")
	write("app.js", "export function add(a, b) {\n  return a + b + 0;\n}\n")
	real, _ := filepath.EvalSymlinks(dir)
	return real
}

func expect(t *testing.T, r run, code int, stream string, wants ...string) {
	t.Helper()
	if r.code != code {
		t.Fatalf("exit %d, want %d\nstdout: %s\nstderr: %s", r.code, code, r.stdout, r.stderr)
	}
	text := r.stdout
	if stream == "stderr" {
		text = r.stderr
	}
	for _, want := range wants {
		if !strings.Contains(text, want) {
			t.Fatalf("%s lacks %q:\n%s", stream, want, text)
		}
	}
}

func TestVersionAndHelp(t *testing.T) {
	repo := fixtureRepo(t)
	for _, flag := range []string{"-V", "--version"} {
		if r := cli(t, repo, flag); r.code != 0 || r.stdout != "0.4.0\n" {
			t.Fatalf("%s: %+v", flag, r)
		}
	}
	help := cli(t, repo, "--help")
	expect(t, help, 0, "stdout", "-C, --repo", "--commit HEAD")
	order := []string{"view", "explain", "check", "library", "brief", "config"}
	last := -1
	for _, name := range order {
		at := strings.Index(help.stdout, "\n  "+name+" ")
		if at <= last {
			t.Fatalf("help order lost at %s:\n%s", name, help.stdout)
		}
		last = at
	}
}

func TestUnknownCommandsPointSomewhere(t *testing.T) {
	repo := fixtureRepo(t)
	cases := []struct {
		args []string
		want []string
	}{
		{[]string{"histroy"}, []string{"Error: Unknown command 'histroy'.", "Did you mean `diffstudy history`?"}},
		{[]string{"local"}, []string{"Use `diffstudy view` instead."}},
		{[]string{"tutor"}, []string{"Use `diffstudy quiz` instead."}},
		{[]string{"what", "does", "this", "do?"}, []string{"To ask about your changes: diffstudy ask 'what does this do?'"}},
		{[]string{"zzzzzzzz"}, []string{"See every command: diffstudy --help"}},
	}
	for _, c := range cases {
		expect(t, cli(t, repo, c.args...), 1, "stderr", c.want...)
	}
	expect(t, cli(t, repo, "export", "--nope"), 1, "stderr", "error: unknown option '--nope'", "See the options: diffstudy export --help")
}

func TestRepositoryAndTargetErrors(t *testing.T) {
	repo := fixtureRepo(t)
	plain := t.TempDir()
	expect(t, cli(t, plain, "export"), 1, "stderr", "Run DiffStudy inside a git checkout, or pass one with --repo <path>.")
	expect(t, cli(t, repo, "export", "--commit", "nope"), 1, "stderr", "See recent commits with `diffstudy history`")
	expect(t, cli(t, repo, "export", "--staged", "--commit", "HEAD"), 1, "stderr", "Error:")
	expect(t, cli(t, repo, "export", "--staged"), 1, "stderr", "Try --commit HEAD for the last commit")
	// Commands that need no repository work anywhere.
	expect(t, cli(t, plain, "library"), 0, "stdout")
}

func TestRepoFlagFromAnotherDirectory(t *testing.T) {
	repo := fixtureRepo(t)
	r := cli(t, t.TempDir(), "-C", repo, "export", "-f", "json")
	expect(t, r, 0, "stdout")
	var parsed struct {
		Summary struct{ Files, Additions, Deletions int }
		Files   []json.RawMessage
	}
	if err := json.Unmarshal([]byte(r.stdout), &parsed); err != nil {
		t.Fatalf("json: %v\n%s", err, r.stdout)
	}
	if !strings.HasPrefix(r.stdout, `{"summary":{"files":1,"additions":1,"deletions":1},"files":[`) && !strings.HasPrefix(r.stdout, "{\n  \"summary\": {\n    \"files\": 1") {
		t.Fatalf("key order: %s", r.stdout[:80])
	}
	history := cli(t, repo, "history", "--json")
	expect(t, history, 0, "stdout", "Add calculator")
}

func TestInteractiveCommandsRefuseWithoutATerminal(t *testing.T) {
	repo := fixtureRepo(t)
	expect(t, cli(t, repo, "view", "--commit", "HEAD"), 1, "stderr", "needs a terminal", "diffstudy export --format terminal --commit HEAD")
	expect(t, cli(t, repo), 1, "stderr", "needs a terminal")
}

func TestModelCommandsWithoutAProvider(t *testing.T) {
	repo := fixtureRepo(t)
	r := cli(t, repo, "explain")
	expect(t, r, 78, "stderr", "No AI provider is set up yet.")
	if !strings.Contains(r.stderr, "diffstudy brief") {
		t.Fatalf("no brief fallback:\n%s", r.stderr)
	}
	expect(t, cli(t, repo, "check", "--commit", "HEAD"), 78, "stderr", "diffstudy brief check --commit HEAD")
}

func TestBriefNeedsNoProvider(t *testing.T) {
	repo := fixtureRepo(t)
	printed := cli(t, repo, "brief", "study", "--stdout")
	expect(t, printed, 0, "stdout", "Study guide", "app.js")

	saved := cli(t, repo, "brief", "study")
	if saved.code != 0 {
		t.Fatalf("brief: %+v", saved)
	}
	paths := []string{}
	for _, field := range strings.Fields(saved.stdout + " " + saved.stderr) {
		if strings.HasSuffix(field, ".md") && filepath.IsAbs(field) {
			paths = append(paths, field)
		}
	}
	if len(paths) == 0 {
		t.Fatalf("brief printed no path:\n%s%s", saved.stdout, saved.stderr)
	}
	expect(t, cli(t, repo, "brief", "nope"), 1, "stderr", "Unknown skill")
}

func TestMCPFlagTakesTheNextWord(t *testing.T) {
	repo := fixtureRepo(t)
	expect(t, cli(t, repo, "harness", "install", "--mcp", "nope", "--dry-run"), 1, "stderr", "Unknown MCP app: nope.", "Choose from claude-code, codex, cursor, claude-desktop.")
	expect(t, cli(t, repo, "harness", "install", "--mcp=nope", "--dry-run"), 1, "stderr", "Unknown MCP app: nope.")
	expect(t, cli(t, repo, "harness", "uninstall", "--mcp", "cursor", "--dry-run"), 0, "stdout", "Cursor")
	expect(t, cli(t, repo, "harness", "install", "extra", "--dry-run"), 1, "stderr", "error: too many arguments for 'install'. Expected 0 arguments but got 1.")
}

// A check where every part failed has nothing worth keeping, so --save skips
// it and says so, like the Web UI.
// The shell wins over the config file, so saving a provider the shell
// overrides says so instead of only reporting success.
func TestConfigUseWarnsWhenTheShellOverridesIt(t *testing.T) {
	dir := t.TempDir()
	plain := cli(t, dir, "config", "--use", "ollama")
	if plain.code != 0 || !strings.Contains(plain.stdout, "Saved DIFFSTUDY_LLM_PROVIDER=ollama") || strings.Contains(plain.stdout, "Your shell sets") {
		t.Fatalf("plain save: %+v", plain)
	}
	overridden := cliEnv(t, dir, []string{"DIFFSTUDY_LLM_PROVIDER=lmstudio"}, "config", "--use", "ollama")
	want := "Your shell sets DIFFSTUDY_LLM_PROVIDER, which wins over the config file. To use the saved setting, run: unset DIFFSTUDY_LLM_PROVIDER"
	if overridden.code != 0 || !strings.Contains(overridden.stdout, want) {
		t.Fatalf("overridden save: %+v", overridden)
	}
}

func TestCheckWhereEveryPartFailedIsNotSaved(t *testing.T) {
	repo := fixtureRepo(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"message":"Model not loaded"}}`))
	}))
	defer provider.Close()
	home := filepath.Join(t.TempDir(), ".diffstudy")
	r := cliEnv(t, repo, []string{
		"DIFFSTUDY_LLM_PROVIDER=ollama",
		"DIFFSTUDY_MODEL=fake-model",
		"DIFFSTUDY_BASE_URL=" + provider.URL + "/v1",
		"DIFFSTUDY_HOME=" + home,
	}, "check", "--save")
	expect(t, r, 1, "stderr", "Not saved: every part of the check failed.")
	if strings.Contains(r.stderr, "Saved to library") {
		t.Fatalf("a failed check was saved:\n%s", r.stderr)
	}
	expect(t, r, 1, "stdout", "Failed: 400 Model not loaded")
	if entries, _ := os.ReadDir(filepath.Join(home, "artifacts")); len(entries) != 0 {
		t.Fatalf("library has %d files, want none", len(entries))
	}
}
