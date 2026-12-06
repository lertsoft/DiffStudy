package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// helpFixture is the TypeScript CLI's help and parse errors, captured by
// scripts/sync-go-help.ts.
type helpFixture struct {
	Help   map[string]string `json:"help"`
	Errors []struct {
		Args     []string `json:"args"`
		ExitCode int      `json:"exitCode"`
		Stdout   string   `json:"stdout"`
		Stderr   string   `json:"stderr"`
	} `json:"errors"`
}

// configEntry is the config line in the root help. The Go config command has
// no interactive setup; it shows the status, or saves a provider with --use.
var configEntry = regexp.MustCompile(`(?m)^  config \[options\] .*\n(?:  {20,}.*\n)*`)

func TestHelpMatchesTheTypeScriptCLI(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "help.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture helpFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	env := []string{"HOME=" + home, "DIFFSTUDY_HOME=" + filepath.Join(home, ".diffstudy")}
	normalize := func(text string) string {
		return configEntry.ReplaceAllString(strings.ReplaceAll(text, "<HOME>", home), "")
	}
	dir := t.TempDir()

	for path, want := range fixture.Help {
		if path == "config" {
			continue
		}
		args := append(strings.Fields(path), "--help")
		got := cliEnv(t, dir, env, args...)
		if got.code != 0 || normalize(got.stdout) != normalize(want) {
			t.Errorf("diffstudy %s --help (exit %d):\n--- want\n%s\n--- got\n%s%s", path, got.code, normalize(want), normalize(got.stdout), got.stderr)
		}
	}
	for _, c := range fixture.Errors {
		got := cliEnv(t, dir, env, c.Args...)
		if got.code != c.ExitCode || got.stdout != normalize(c.Stdout) || normalize(got.stderr) != normalize(c.Stderr) {
			t.Errorf("diffstudy %s: exit %d, want %d\n--- want stderr\n%s\n--- got stderr\n%s\n--- got stdout\n%s", strings.Join(c.Args, " "), got.code, c.ExitCode, normalize(c.Stderr), normalize(got.stderr), got.stdout)
		}
	}
}

func TestHelpCommandShowsACommandsHelp(t *testing.T) {
	dir := t.TempDir()
	expect(t, cli(t, dir, "help", "check"), 0, "stdout", "Usage: diffstudy check [options]")
	expect(t, cli(t, dir, "harness", "help", "install"), 0, "stdout", "Usage: diffstudy harness install [options]")
	expect(t, cli(t, dir, "help"), 0, "stdout", "Usage: diffstudy [options] [command]", "  help [command]  ")
}

// The expected values come from commander's own Help.wrap and suggestSimilar.
func TestWrapHelpMatchesCommander(t *testing.T) {
	cases := []struct {
		text          string
		width, indent int
		want          string
	}{
		{"short", 80, 0, "short"},
		{"one two three four five six seven eight nine ten eleven twelve", 40, 0, "one two three four five six seven eight\nnine ten eleven twelve"},
		{"--flag  a description long enough to wrap onto a second line here", 50, 8, "--flag  a description long enough to wrap onto a\n        second line here"},
		{"manual\n  indent stays", 20, 0, "manual\n  indent stays"},
		{"too narrow to wrap at all, so it stays on one line", 45, 10, "too narrow to wrap at all, so it stays on one line"},
	}
	for _, c := range cases {
		if got := wrapHelp(c.text, c.width, c.indent); got != c.want {
			t.Errorf("wrapHelp(%q, %d, %d) = %q, want %q", c.text, c.width, c.indent, got, c.want)
		}
	}
}

func TestSuggestSimilarMatchesCommander(t *testing.T) {
	options := []string{"--staged", "--stdout", "--help", "--repo"}
	cases := map[string]string{
		"--stagd":   "\n(Did you mean --staged?)",
		"--stdot":   "\n(Did you mean --stdout?)",
		"--zzzzzzz": "",
		"--rpeo":    "\n(Did you mean --repo?)",
	}
	for word, want := range cases {
		if got := suggestSimilar(word, options); got != want {
			t.Errorf("suggestSimilar(%q) = %q, want %q", word, got, want)
		}
	}
	if got := suggestSimilar("sta", []string{"stat", "star"}); got != "\n(Did you mean one of star, stat?)" {
		t.Errorf("tie = %q", got)
	}
}
