package install

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func targetsIn(t *testing.T) []SkillTarget {
	t.Helper()
	home := t.TempDir()
	return []SkillTarget{
		{ID: "agents", Label: "Agents", SkillsDir: filepath.Join(home, ".agents", "skills")},
		{ID: "claude", Label: "Claude Code", SkillsDir: filepath.Join(home, ".claude", "skills")},
	}
}

func TestRenderHarnessSkill(t *testing.T) {
	cli := RenderHarnessSkill(RenderOptions{Version: "9.9.9", CLICommand: "npx diffstudy"})
	if !strings.HasPrefix(cli, "---\nname: diffstudy\n") {
		t.Fatalf("frontmatter: %q", cli[:40])
	}
	for _, want := range []string{"Installed by DiffStudy v9.9.9", "Run it as `npx diffstudy`"} {
		if !strings.Contains(cli, want) {
			t.Fatalf("cli skill lacks %q", want)
		}
	}
	onPath := RenderHarnessSkill(RenderOptions{Version: "9.9.9", CLICommand: "diffstudy"})
	if strings.Contains(onPath, "not on PATH") {
		t.Fatal("note shown when diffstudy is on PATH")
	}
	mcp := RenderHarnessSkill(RenderOptions{Version: "9.9.9", Variant: "mcp"})
	if !strings.Contains(mcp, "skill for apps that use the DiffStudy MCP server") || mcp == cli {
		t.Fatal("mcp variant")
	}
}

func TestInstallLinksAndUninstalls(t *testing.T) {
	targets := targetsIn(t)
	content := RenderHarnessSkill(RenderOptions{Version: "1.0.0"})

	dry := InstallHarnessSkill(InstallOptions{Targets: targets, Content: content, DryRun: true})
	if dry[0].Action != "installed" || dry[1].Action != "linked" || pathExists(dry[0].Path) {
		t.Fatalf("dry run: %+v", dry)
	}

	first := InstallHarnessSkill(InstallOptions{Targets: targets, Content: content})
	if first[0].Action != "installed" || first[1].Action != "linked" {
		t.Fatalf("install: %+v", first)
	}
	if !isLink(first[1].Path) || GetSkillStatus(targets[1].SkillsDir, content) != "current" {
		t.Fatal("second target is not a current link")
	}
	again := InstallHarnessSkill(InstallOptions{Targets: targets, Content: content})
	if again[0].Action != "unchanged" || again[1].Action != "unchanged" {
		t.Fatalf("reinstall: %+v", again)
	}

	newer := RenderHarnessSkill(RenderOptions{Version: "2.0.0"})
	if GetSkillStatus(targets[0].SkillsDir, newer) != "outdated" {
		t.Fatal("old install is not outdated")
	}
	if updated := InstallHarnessSkill(InstallOptions{Targets: targets, Content: newer}); updated[0].Action != "updated" {
		t.Fatalf("update: %+v", updated)
	}

	removed := UninstallHarnessSkill(targets, false)
	if removed[0].Target.ID != "claude" || removed[0].Action != "removed" || removed[1].Action != "removed" {
		t.Fatalf("uninstall order: %+v", removed)
	}
	if pathExists(first[0].Path) || pathExists(first[1].Path) {
		t.Fatal("skill left behind")
	}
	if missing := UninstallHarnessSkill(targets, false); missing[0].Action != "missing" {
		t.Fatalf("second uninstall: %+v", missing)
	}
}

func TestForeignSkillNeedsForce(t *testing.T) {
	targets := targetsIn(t)[:1]
	foreign := filepath.Join(targets[0].SkillsDir, HarnessSkillName)
	if err := os.MkdirAll(foreign, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(foreign, "SKILL.md"), []byte("---\nname: someone-else\n---\nHi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	content := RenderHarnessSkill(RenderOptions{Version: "1.0.0"})
	if GetSkillStatus(targets[0].SkillsDir, content) != "foreign" {
		t.Fatal("not foreign")
	}
	if skipped := InstallHarnessSkill(InstallOptions{Targets: targets, Content: content}); skipped[0].Action != "skipped" {
		t.Fatalf("install over foreign: %+v", skipped)
	}
	if kept := UninstallHarnessSkill(targets, false); kept[0].Action != "skipped" || !exists(foreign) {
		t.Fatalf("uninstall removed a foreign skill: %+v", kept)
	}
	if forced := InstallHarnessSkill(InstallOptions{Targets: targets, Content: content, Force: true}); forced[0].Action != "updated" {
		t.Fatalf("force: %+v", forced)
	}
}

func TestPackHarnessSkill(t *testing.T) {
	out := filepath.Join(t.TempDir(), "nested", "diffstudy.zip")
	content := RenderHarnessSkill(RenderOptions{Version: "1.0.0", Variant: "mcp"})
	path, err := PackHarnessSkill(out, content)
	if err != nil || path != out {
		t.Fatalf("pack: %v %s", err, path)
	}
	archive, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	if len(archive.File) != 1 || archive.File[0].Name != "diffstudy/SKILL.md" {
		t.Fatalf("entries: %v", archive.File)
	}
	reader, _ := archive.File[0].Open()
	data := make([]byte, len(content)+1)
	n, _ := reader.Read(data)
	for n < len(content) {
		m, err := reader.Read(data[n:])
		if err != nil {
			break
		}
		n += m
	}
	if string(data[:n]) != content {
		t.Fatal("zip content differs")
	}
}

func TestResolveCLICommand(t *testing.T) {
	onPath := func(string) string { return "/usr/local/bin/diffstudy" }
	nowhere := func(string) string { return "" }
	if got := ResolveCLICommand([]string{"/opt/ds"}, onPath); got != "diffstudy" {
		t.Fatalf("on PATH: %s", got)
	}
	if got := ResolveCLICommand([]string{"/opt/my tools/ds"}, nowhere); got != "'/opt/my tools/ds'" {
		t.Fatalf("quoted: %s", got)
	}
}

func fakeEnv(t *testing.T) MCPEnvironment {
	t.Helper()
	home := t.TempDir()
	return MCPEnvironment{
		Home:     home,
		Platform: "darwin",
		Which:    func(string) string { return "" },
		Run:      func([]string) CommandResult { return CommandResult{ExitCode: 1} },
	}
}

func TestRegisterMCPServerKeepsOtherEntries(t *testing.T) {
	env := fakeEnv(t)
	cursor := filepath.Join(env.Home, ".cursor", "mcp.json")
	if err := os.MkdirAll(filepath.Dir(cursor), 0o755); err != nil {
		t.Fatal(err)
	}
	original := "{\n  \"theme\": \"dark\",\n  \"mcpServers\": {\n    \"zeta\": {\n      \"command\": \"z\"\n    }\n  },\n  \"after\": 1\n}\n"
	if err := os.WriteFile(cursor, []byte(original), 0o644); err != nil {
		t.Fatal(err)
	}

	results := RegisterMCPServer(RegisterOptions{Launch: []string{"/bin/ds"}, Env: &env})
	byID := map[string]MCPRegisterResult{}
	for _, r := range results {
		byID[r.ID] = r
	}
	if byID["claude-code"].Action != "not-found" || byID["claude-desktop"].Action != "not-found" || byID["cursor"].Action != "registered" {
		t.Fatalf("register: %+v", results)
	}
	data, _ := os.ReadFile(cursor)
	text := string(data)
	order := []string{`"theme"`, `"zeta"`, `"diffstudy"`, `"serve"`, `"--mcp"`, `"after"`}
	last := -1
	for _, key := range order {
		at := strings.Index(text, key)
		if at <= last {
			t.Fatalf("key order lost at %s:\n%s", key, text)
		}
		last = at
	}

	status := GetMCPStatus(env, []string{"cursor"}, "files")
	if status[0].State != "registered" {
		t.Fatalf("status: %+v", status)
	}
	if again := RegisterMCPServer(RegisterOptions{Launch: []string{"/bin/ds"}, Targets: []string{"cursor"}, Env: &env}); again[0].Action != "unchanged" {
		t.Fatalf("reregister: %+v", again)
	}
	if moved := RegisterMCPServer(RegisterOptions{Launch: []string{"/bin/other"}, Targets: []string{"cursor"}, Env: &env}); moved[0].Action != "unchanged" || !strings.Contains(moved[0].Detail, "already has a diffstudy entry") {
		t.Fatalf("no force: %+v", moved)
	}
	if forced := RegisterMCPServer(RegisterOptions{Launch: []string{"/bin/other"}, Targets: []string{"cursor"}, Force: true, Env: &env}); forced[0].Action != "updated" {
		t.Fatalf("force: %+v", forced)
	}

	removed := UnregisterMCPServer(UnregisterOptions{Targets: []string{"cursor"}, Env: &env})
	if removed[0].Action != "removed" {
		t.Fatalf("unregister: %+v", removed)
	}
	data, _ = os.ReadFile(cursor)
	if strings.Contains(string(data), "diffstudy") || !strings.Contains(string(data), "zeta") {
		t.Fatalf("after unregister:\n%s", data)
	}
	if status := GetMCPStatus(env, []string{"cursor"}, "files"); status[0].State != "missing" {
		t.Fatalf("status after: %+v", status)
	}
}

func TestBrokenConfigIsReportedNotOverwritten(t *testing.T) {
	env := fakeEnv(t)
	cursor := filepath.Join(env.Home, ".cursor", "mcp.json")
	_ = os.MkdirAll(filepath.Dir(cursor), 0o755)
	_ = os.WriteFile(cursor, []byte("{ nope"), 0o644)
	results := RegisterMCPServer(RegisterOptions{Launch: []string{"/bin/ds"}, Targets: []string{"cursor"}, Env: &env})
	if results[0].Action != "failed" {
		t.Fatalf("register over broken JSON: %+v", results)
	}
	if data, _ := os.ReadFile(cursor); string(data) != "{ nope" {
		t.Fatal("broken config was overwritten")
	}
	if status := GetMCPStatus(env, []string{"cursor"}, "files"); status[0].State != "unknown" {
		t.Fatalf("status: %+v", status)
	}
}
