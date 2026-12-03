// Package install puts the diffstudy harness skill into AI apps and registers
// the MCP server with them. It mirrors src/harness/install.ts.
package install

import (
	_ "embed"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"

	"diffstudy-go/internal/harness"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/skills"
)

// HarnessSkillName is the skill's folder and frontmatter name.
const HarnessSkillName = "diffstudy"

// MCPServerName is the name DiffStudy registers its MCP server under.
const MCPServerName = "diffstudy"

//go:embed skill/SKILL.md
var skillSource string

// HarnessSkillSource is the harness skill exactly as shipped.
func HarnessSkillSource() string { return skillSource }

// SkillTarget is a harness skills directory; the skill lives at <SkillsDir>/diffstudy.
type SkillTarget struct {
	ID        string
	Label     string
	SkillsDir string
	Detected  bool
}

// SkillInstallResult is what happened at one target.
type SkillInstallResult struct {
	Target SkillTarget
	Path   string
	// Action is installed, updated, linked, unchanged, skipped, removed or missing.
	Action string
	Detail string
}

// ---------------------------------------------------------------------------
// Variants

var variantOpen = regexp.MustCompile(`(?m)^<!-- (cli|mcp)-only -->\n`)

// SelectSkillVariant keeps the blocks marked for variant (cli or mcp), drops
// the others, and removes the markers.
func SelectSkillVariant(body, variant string) string {
	text := strings.ReplaceAll(body, "\r\n", "\n")
	var out strings.Builder
	for {
		loc := variantOpen.FindStringSubmatchIndex(text)
		if loc == nil {
			out.WriteString(text)
			break
		}
		which := text[loc[2]:loc[3]]
		closing := "<!-- /" + which + "-only -->"
		rest := text[loc[1]:]
		end := findLineStart(rest, closing)
		if end < 0 {
			// No closing marker: leave the text as it is, like the TS regex.
			out.WriteString(text[:loc[1]])
			text = rest
			continue
		}
		out.WriteString(text[:loc[0]])
		if which == variant {
			out.WriteString(rest[:end])
		}
		after := rest[end+len(closing):]
		after = strings.TrimPrefix(after, "\n")
		text = after
	}
	collapsed := regexp.MustCompile(`\n{3,}`).ReplaceAllString(out.String(), "\n\n")
	return strings.TrimSpace(collapsed)
}

// findLineStart is the index of marker at the start of a line in text, or -1.
func findLineStart(text, marker string) int {
	from := 0
	for {
		i := strings.Index(text[from:], marker)
		if i < 0 {
			return -1
		}
		at := from + i
		if at == 0 || text[at-1] == '\n' {
			return at
		}
		from = at + 1
	}
}

var frontmatterBlock = regexp.MustCompile(`^---\n[\s\S]*?\n---\n`)

// RenderOptions shapes RenderHarnessSkill.
type RenderOptions struct {
	Version    string
	CLICommand string
	// Variant is cli (default) or mcp.
	Variant string
}

// RenderHarnessSkill adds the installed version and, for the CLI variant when
// DiffStudy is not on PATH, the command to run instead.
func RenderHarnessSkill(o RenderOptions) string {
	metadata, body := skills.ParseSkillFrontmatter(skillSource)
	if metadata["name"] != HarnessSkillName {
		panic("bundled harness skill is missing its frontmatter")
	}
	frontmatter := frontmatterBlock.FindString(strings.ReplaceAll(skillSource, "\r\n", "\n"))
	variant := o.Variant
	if variant == "" {
		variant = "cli"
	}
	var notes []string
	if variant == "mcp" {
		notes = []string{fmt.Sprintf("<!-- DiffStudy v%s skill for apps that use the DiffStudy MCP server. -->", o.Version)}
	} else {
		notes = []string{fmt.Sprintf("<!-- Installed by DiffStudy v%s. Update with `diffstudy harness install`. -->", o.Version)}
		if o.CLICommand != "" && o.CLICommand != "diffstudy" {
			notes = append(notes, fmt.Sprintf("> On this machine DiffStudy is not on PATH. Run it as `%s` wherever this skill says `diffstudy`.", o.CLICommand))
		}
	}
	return frontmatter + "\n" + strings.Join(notes, "\n\n") + "\n\n" + SelectSkillVariant(body, variant) + "\n"
}

// ---------------------------------------------------------------------------
// Skill targets

func homeDir() string {
	home, _ := os.UserHomeDir()
	return home
}

// GetSkillTargets lists the skills directories DiffStudy knows. A target is
// detected when its CLI is installed or its app folder exists. home "" means
// the user's home; isInstalled nil looks commands up on the harness PATH.
func GetSkillTargets(home string, isInstalled func(command string) bool) []SkillTarget {
	if home == "" {
		home = homeDir()
	}
	if isInstalled == nil {
		isInstalled = func(command string) bool { return harness.FindOnHarnessPath(command) != "" }
	}
	exists := func(parts ...string) bool {
		_, err := os.Stat(filepath.Join(append([]string{home}, parts...)...))
		return err == nil
	}
	anyInstalled := func(commands ...string) bool {
		for _, c := range commands {
			if isInstalled(c) {
				return true
			}
		}
		return false
	}
	return []SkillTarget{
		{
			ID:        "agents",
			Label:     "Codex, Antigravity, Pi, OpenCode & other Agent Skills apps",
			SkillsDir: filepath.Join(home, ".agents", "skills"),
			Detected:  exists(".agents") || exists(".codex") || exists(".gemini") || exists(".config", "opencode") || anyInstalled("codex", "agy", "pi"),
		},
		{
			ID:        "claude-code",
			Label:     "Claude Code",
			SkillsDir: filepath.Join(home, ".claude", "skills"),
			Detected:  exists(".claude") || isInstalled("claude"),
		},
		{
			ID:        "cursor",
			Label:     "Cursor",
			SkillsDir: filepath.Join(home, ".cursor", "skills"),
			Detected:  exists(".cursor") || isInstalled("cursor-agent"),
		},
	}
}

// DefaultSkillTargets is every detected target, except Cursor when Claude Code
// is also selected (Cursor reads ~/.claude/skills). With none, agents.
func DefaultSkillTargets(targets []SkillTarget) []SkillTarget {
	hasClaude := false
	for _, t := range targets {
		if t.Detected && t.ID == "claude-code" {
			hasClaude = true
		}
	}
	chosen := []SkillTarget{}
	for _, t := range targets {
		if t.Detected && !(t.ID == "cursor" && hasClaude) {
			chosen = append(chosen, t)
		}
	}
	if len(chosen) > 0 {
		return chosen
	}
	for _, t := range targets {
		if t.ID == "agents" {
			chosen = append(chosen, t)
		}
	}
	return chosen
}

func readSkillName(skillDir string) string {
	raw, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if err != nil {
		return ""
	}
	metadata, _ := skills.ParseSkillFrontmatter(string(raw))
	return metadata["name"]
}

func isLink(p string) bool {
	info, err := os.Lstat(p)
	return err == nil && info.Mode()&os.ModeSymlink != 0
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func pathExists(p string) bool { return isLink(p) || exists(p) }

// GetSkillStatus is current, outdated, missing or foreign.
func GetSkillStatus(skillsDir, rendered string) string {
	skillDir := filepath.Join(skillsDir, HarnessSkillName)
	if !pathExists(skillDir) {
		return "missing"
	}
	if isLink(skillDir) && !exists(skillDir) {
		return "outdated"
	}
	if readSkillName(skillDir) != HarnessSkillName {
		return "foreign"
	}
	current, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if err == nil && string(current) == rendered {
		return "current"
	}
	return "outdated"
}

// InstallOptions shapes InstallHarnessSkill.
type InstallOptions struct {
	Targets []SkillTarget
	Content string
	Force   bool
	DryRun  bool
	// Copy uses copies instead of symlinks for every target after the first.
	Copy bool
}

// InstallHarnessSkill writes the skill into the first target and links the
// others to it, so one update reaches every harness. It falls back to a copy
// where symlinks are not allowed.
func InstallHarnessSkill(o InstallOptions) []SkillInstallResult {
	results := []SkillInstallResult{}
	primary := ""
	for _, target := range o.Targets {
		skillDir := filepath.Join(target.SkillsDir, HarnessSkillName)
		status := GetSkillStatus(target.SkillsDir, o.Content)
		if status == "foreign" && !o.Force {
			results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: "skipped", Detail: "a different skill named diffstudy is already there (use --force to replace it)"})
			continue
		}
		linkTo := ""
		if !o.Copy && target.ID != "custom" {
			linkTo = primary
		}
		linkedCorrectly := false
		if linkTo != "" && isLink(skillDir) {
			if dest, err := os.Readlink(skillDir); err == nil {
				if !filepath.IsAbs(dest) {
					dest = filepath.Join(filepath.Dir(skillDir), dest)
				}
				abs, _ := filepath.Abs(linkTo)
				linkedCorrectly = filepath.Clean(dest) == abs
			}
		}
		if status == "current" && (linkTo == "" || linkedCorrectly || !isLink(skillDir)) {
			results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: "unchanged"})
			if primary == "" {
				primary = skillDir
			}
			continue
		}
		if o.DryRun {
			action := "updated"
			if status == "missing" {
				action = "installed"
				if linkTo != "" {
					action = "linked"
				}
			}
			results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: action})
			if primary == "" {
				primary = skillDir
			}
			continue
		}

		if pathExists(skillDir) {
			_ = os.RemoveAll(skillDir)
		}
		_ = os.MkdirAll(target.SkillsDir, 0o755)
		action := "updated"
		if status == "missing" {
			action = "installed"
		}
		linked := false
		if linkTo != "" {
			if err := os.Symlink(linkTo, skillDir); err == nil {
				linked = true
				action = "linked"
			}
		}
		if !linked {
			_ = os.MkdirAll(skillDir, 0o755)
			if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte(o.Content), 0o644); err != nil {
				results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: "failed", Detail: err.Error()})
				continue
			}
		}
		detail := ""
		if linked {
			detail = "→ " + linkTo
		}
		results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: action, Detail: detail})
		if primary == "" {
			primary = skillDir
		}
	}
	return results
}

// UninstallHarnessSkill removes the skill (or its link) from each target,
// leaving anything that is not DiffStudy's. Links go first, so removing a
// primary copy never leaves a dangling link behind.
func UninstallHarnessSkill(targets []SkillTarget, dryRun bool) []SkillInstallResult {
	ordered := []SkillTarget{}
	for _, t := range targets {
		if isLink(filepath.Join(t.SkillsDir, HarnessSkillName)) {
			ordered = append(ordered, t)
		}
	}
	for _, t := range targets {
		if !isLink(filepath.Join(t.SkillsDir, HarnessSkillName)) {
			ordered = append(ordered, t)
		}
	}
	results := []SkillInstallResult{}
	for _, target := range ordered {
		skillDir := filepath.Join(target.SkillsDir, HarnessSkillName)
		if !pathExists(skillDir) {
			results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: "missing"})
			continue
		}
		ours := (isLink(skillDir) && !exists(skillDir)) || readSkillName(skillDir) == HarnessSkillName
		if !ours {
			results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: "skipped", Detail: "not a DiffStudy skill"})
			continue
		}
		if !dryRun {
			_ = os.RemoveAll(skillDir)
		}
		results = append(results, SkillInstallResult{Target: target, Path: skillDir, Action: "removed"})
	}
	return results
}

// PackHarnessSkill writes a zip with diffstudy/SKILL.md, the layout Claude
// Desktop and claude.ai accept for skill uploads. It returns the absolute path.
func PackHarnessSkill(outPath, content string) (string, error) {
	target, err := filepath.Abs(outPath)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return "", err
	}
	data, err := createZip([]zipEntry{{Name: HarnessSkillName + "/SKILL.md", Data: []byte(content)}})
	if err != nil {
		return "", err
	}
	return target, os.WriteFile(target, data, 0o644)
}

// ---------------------------------------------------------------------------
// Launch command

// ResolveLaunchCommand is the absolute argv that starts this DiffStudy, usable
// by GUI apps without a shell PATH. The Go build is always one binary.
func ResolveLaunchCommand() []string {
	exe, err := os.Executable()
	if err != nil {
		return []string{"diffstudy"}
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return []string{exe}
}

var plainArg = regexp.MustCompile(`^[\w@%+=:,./-]+$`)

func quoteArg(arg string) string {
	if plainArg.MatchString(arg) {
		return arg
	}
	return "'" + strings.ReplaceAll(arg, "'", `'\''`) + "'"
}

// ResolveCLICommand is what a harness should type in its shell: `diffstudy`
// when it is on PATH, else the absolute command. which nil uses exec.LookPath.
func ResolveCLICommand(launch []string, which func(bin string) string) string {
	if which == nil {
		which = func(bin string) string {
			found, err := exec.LookPath(bin)
			if err != nil {
				return ""
			}
			return found
		}
	}
	if which("diffstudy") != "" {
		return "diffstudy"
	}
	quoted := make([]string, len(launch))
	for i, a := range launch {
		quoted[i] = quoteArg(a)
	}
	return strings.Join(quoted, " ")
}

// ---------------------------------------------------------------------------
// MCP registration

// MCPTargetIDs are the apps DiffStudy can register its MCP server with.
var MCPTargetIDs = []string{"claude-code", "codex", "cursor", "claude-desktop"}

var mcpLabels = map[string]string{
	"claude-code":    "Claude Code",
	"codex":          "Codex",
	"cursor":         "Cursor",
	"claude-desktop": "Claude Desktop",
}

// CommandResult is one CLI run.
type CommandResult struct {
	ExitCode int
	Stdout   string
	Stderr   string
}

// MCPEnvironment is what registration touches, injectable for tests.
type MCPEnvironment struct {
	Home     string
	Platform string
	AppData  string
	// ClaudeConfigFile is Claude Code's user config (~/.claude.json, or under $CLAUDE_CONFIG_DIR).
	ClaudeConfigFile string
	// CodexConfigFile is Codex's config (~/.codex/config.toml, or under $CODEX_HOME).
	CodexConfigFile string
	Which           func(bin string) string
	Run             func(argv []string) CommandResult
}

// MCPRegisterResult is what happened in one app.
type MCPRegisterResult struct {
	ID    string
	Label string
	// Action is registered, updated, unchanged, removed, not-found or failed.
	Action string
	Detail string
}

// DefaultMCPEnvironment is the real machine.
func DefaultMCPEnvironment() MCPEnvironment {
	env := MCPEnvironment{
		Home:     homeDir(),
		Platform: platformName(),
		AppData:  os.Getenv("APPDATA"),
		Which:    harness.FindOnHarnessPath,
		Run: func(argv []string) CommandResult {
			cmd := exec.Command(argv[0], argv[1:]...)
			cmd.Env = harness.ProcessEnv()
			var stdout, stderr strings.Builder
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			err := cmd.Run()
			code := 0
			if err != nil {
				code = 1
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) {
					code = exitErr.ExitCode()
				}
			}
			return CommandResult{ExitCode: code, Stdout: stdout.String(), Stderr: stderr.String()}
		},
	}
	if dir := os.Getenv("CLAUDE_CONFIG_DIR"); dir != "" {
		env.ClaudeConfigFile = filepath.Join(dir, ".claude.json")
	}
	if dir := os.Getenv("CODEX_HOME"); dir != "" {
		env.CodexConfigFile = filepath.Join(dir, "config.toml")
	}
	return env
}

func platformName() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

// ClaudeDesktopConfigPath is claude_desktop_config.json for the platform.
func ClaudeDesktopConfigPath(env MCPEnvironment) string {
	switch env.Platform {
	case "darwin":
		return filepath.Join(env.Home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
	case "win32", "windows":
		appData := env.AppData
		if appData == "" {
			appData = filepath.Join(env.Home, "AppData", "Roaming")
		}
		return filepath.Join(appData, "Claude", "claude_desktop_config.json")
	}
	return filepath.Join(env.Home, ".config", "Claude", "claude_desktop_config.json")
}

// readJSONObject reads an ordered JSON object; a missing or blank file is {}.
func readJSONObject(file string) (jsonx.Obj, error) {
	raw, err := os.ReadFile(file)
	if err != nil {
		if os.IsNotExist(err) {
			return jsonx.Obj{}, nil
		}
		return nil, err
	}
	if strings.TrimSpace(string(raw)) == "" {
		return jsonx.Obj{}, nil
	}
	parsed, err := jsonx.DecodeOrdered(raw)
	if err != nil {
		return nil, err
	}
	obj, ok := parsed.(jsonx.Obj)
	if !ok {
		return nil, fmt.Errorf("%s is not a JSON object", file)
	}
	return obj, nil
}

func writeJSONObject(file string, obj jsonx.Obj) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	return os.WriteFile(file, []byte(jsonx.Indent(obj)+"\n"), 0o644)
}

func mcpServersOf(config jsonx.Obj) jsonx.Obj {
	if value, ok := config.Get("mcpServers"); ok {
		if servers, ok := value.(jsonx.Obj); ok {
			return servers
		}
	}
	return jsonx.Obj{}
}

// sameJSON compares two JSON values by their canonical encoding.
func sameJSON(a, b any) bool {
	var left, right any
	if jsonx.Unmarshal([]byte(jsonx.Stringify(a)), &left) != nil || jsonx.Unmarshal([]byte(jsonx.Stringify(b)), &right) != nil {
		return false
	}
	return reflect.DeepEqual(left, right)
}

// MergeMCPJSONConfig adds mcpServers.diffstudy to a JSON config file without
// touching other entries. It returns registered, updated or unchanged.
func MergeMCPJSONConfig(file string, server jsonx.Obj, force, dryRun bool) (string, error) {
	config, err := readJSONObject(file)
	if err != nil {
		return "", err
	}
	servers := mcpServersOf(config)
	existing, has := servers.Get(MCPServerName)
	if has && sameJSON(existing, server) {
		return "unchanged", nil
	}
	if has && !force {
		return "unchanged", nil
	}
	if !dryRun {
		next := append(jsonx.Obj{}, servers...).Set(MCPServerName, server)
		config = config.Set("mcpServers", next)
		if err := writeJSONObject(file, config); err != nil {
			return "", err
		}
	}
	if has {
		return "updated", nil
	}
	return "registered", nil
}

var codexServerHeader = regexp.MustCompile(`(?m)^\s*\[mcp_servers\.(?:` + MCPServerName + `|"` + MCPServerName + `")\]`)

// ReadCLIRegistration reports whether Claude Code or Codex lists the server,
// read from their config files (running `claude mcp get` can create state).
func ReadCLIRegistration(id string, env MCPEnvironment) bool {
	if id == "claude-code" {
		file := env.ClaudeConfigFile
		if file == "" {
			file = filepath.Join(env.Home, ".claude.json")
		}
		if !exists(file) {
			return false
		}
		config, err := readJSONObject(file)
		if err != nil {
			return false
		}
		value, ok := mcpServersOf(config).Get(MCPServerName)
		return ok && truthy(value)
	}
	file := env.CodexConfigFile
	if file == "" {
		file = filepath.Join(env.Home, ".codex", "config.toml")
	}
	raw, err := os.ReadFile(file)
	return err == nil && codexServerHeader.Match(raw)
}

func truthy(value any) bool {
	switch v := value.(type) {
	case nil, jsonx.Null:
		return false
	case bool:
		return v
	case string:
		return v != ""
	}
	return true
}

func firstLine(text string) string {
	return strings.Split(strings.TrimSpace(text), "\n")[0]
}

func registerViaCLI(id, bin string, launch []string, env MCPEnvironment, force, dryRun bool) MCPRegisterResult {
	label := mcpLabels[id]
	if env.Which(bin) == "" {
		return MCPRegisterResult{ID: id, Label: label, Action: "not-found", Detail: "`" + bin + "` is not on PATH"}
	}
	scope := []string{}
	if id == "claude-code" {
		scope = []string{"--scope", "user"}
	}
	var registered bool
	if dryRun {
		registered = ReadCLIRegistration(id, env)
	} else {
		registered = env.Run([]string{bin, "mcp", "get", MCPServerName}).ExitCode == 0
	}
	if registered && !force {
		return MCPRegisterResult{ID: id, Label: label, Action: "unchanged", Detail: "already registered (use --force to replace it)"}
	}
	action := "registered"
	if registered {
		action = "updated"
	}
	if dryRun {
		return MCPRegisterResult{ID: id, Label: label, Action: action}
	}
	if registered {
		env.Run(append(append([]string{bin, "mcp", "remove"}, scope...), MCPServerName))
	}
	argv := append(append([]string{bin, "mcp", "add"}, scope...), MCPServerName, "--")
	added := env.Run(append(argv, launch...))
	if added.ExitCode != 0 {
		output := added.Stderr
		if output == "" {
			output = added.Stdout
		}
		return MCPRegisterResult{ID: id, Label: label, Action: "failed", Detail: firstLine(output)}
	}
	return MCPRegisterResult{ID: id, Label: label, Action: action}
}

func mcpConfigFile(id string, env MCPEnvironment) string {
	if id == "cursor" {
		return filepath.Join(env.Home, ".cursor", "mcp.json")
	}
	return ClaudeDesktopConfigPath(env)
}

// MCPStatus is where the server is registered.
type MCPStatus struct {
	ID    string
	Label string
	// State is registered, missing, not-found or unknown.
	State  string
	Detail string
}

// GetMCPStatus reads each app's config (probe "files", the default) or asks
// Claude Code and Codex through their CLIs (probe "cli").
func GetMCPStatus(env MCPEnvironment, targets []string, probe string) []MCPStatus {
	if targets == nil {
		targets = MCPTargetIDs
	}
	statuses := []MCPStatus{}
	for _, id := range targets {
		label := mcpLabels[id]
		if id == "claude-code" || id == "codex" {
			bin := "codex"
			if id == "claude-code" {
				bin = "claude"
			}
			if env.Which(bin) == "" {
				statuses = append(statuses, MCPStatus{ID: id, Label: label, State: "not-found"})
				continue
			}
			var registered bool
			if probe == "cli" {
				registered = env.Run([]string{bin, "mcp", "get", MCPServerName}).ExitCode == 0
			} else {
				registered = ReadCLIRegistration(id, env)
			}
			state := "missing"
			if registered {
				state = "registered"
			}
			statuses = append(statuses, MCPStatus{ID: id, Label: label, State: state})
			continue
		}
		file := mcpConfigFile(id, env)
		if !exists(filepath.Dir(file)) {
			statuses = append(statuses, MCPStatus{ID: id, Label: label, State: "not-found"})
			continue
		}
		config, err := readJSONObject(file)
		if err != nil {
			statuses = append(statuses, MCPStatus{ID: id, Label: label, State: "unknown", Detail: err.Error()})
			continue
		}
		state := "missing"
		if value, ok := mcpServersOf(config).Get(MCPServerName); ok && truthy(value) {
			state = "registered"
		}
		statuses = append(statuses, MCPStatus{ID: id, Label: label, State: state, Detail: file})
	}
	return statuses
}

// UnregisterOptions shapes UnregisterMCPServer.
type UnregisterOptions struct {
	Targets []string
	DryRun  bool
	Env     *MCPEnvironment
}

// UnregisterMCPServer removes the server from each app where it is registered.
func UnregisterMCPServer(o UnregisterOptions) []MCPRegisterResult {
	env := DefaultMCPEnvironment()
	if o.Env != nil {
		env = *o.Env
	}
	probe := "cli"
	if o.DryRun {
		probe = "files"
	}
	results := []MCPRegisterResult{}
	for _, status := range GetMCPStatus(env, o.Targets, probe) {
		id, label := status.ID, status.Label
		switch {
		case status.State == "not-found":
			results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "not-found"})
			continue
		case status.State != "registered":
			results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "unchanged", Detail: status.Detail})
			continue
		case o.DryRun:
			results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "removed", Detail: status.Detail})
			continue
		}
		if id == "claude-code" || id == "codex" {
			bin, scope := "codex", []string{}
			if id == "claude-code" {
				bin, scope = "claude", []string{"--scope", "user"}
			}
			removed := env.Run(append(append([]string{bin, "mcp", "remove"}, scope...), MCPServerName))
			if removed.ExitCode == 0 {
				results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "removed"})
			} else {
				output := removed.Stderr
				if output == "" {
					output = removed.Stdout
				}
				results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "failed", Detail: firstLine(output)})
			}
			continue
		}
		file := mcpConfigFile(id, env)
		config, err := readJSONObject(file)
		if err == nil {
			config = config.Set("mcpServers", mcpServersOf(config).Delete(MCPServerName))
			err = writeJSONObject(file, config)
		}
		if err != nil {
			results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "failed", Detail: err.Error()})
			continue
		}
		results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "removed", Detail: file})
	}
	return results
}

// RegisterOptions shapes RegisterMCPServer.
type RegisterOptions struct {
	Launch  []string
	Targets []string
	Force   bool
	DryRun  bool
	Env     *MCPEnvironment
}

// RegisterMCPServer registers the stdio MCP server with each app, through its
// own CLI where it has one (Claude Code, Codex) and its JSON config otherwise.
func RegisterMCPServer(o RegisterOptions) []MCPRegisterResult {
	env := DefaultMCPEnvironment()
	if o.Env != nil {
		env = *o.Env
	}
	launch := append(append([]string{}, o.Launch...), "serve", "--mcp")
	server := jsonx.Obj{{Key: "command", Value: launch[0]}, {Key: "args", Value: launch[1:]}}
	targets := o.Targets
	if targets == nil {
		targets = MCPTargetIDs
	}
	results := []MCPRegisterResult{}
	for _, id := range targets {
		label := mcpLabels[id]
		switch id {
		case "claude-code":
			results = append(results, registerViaCLI(id, "claude", launch, env, o.Force, o.DryRun))
			continue
		case "codex":
			results = append(results, registerViaCLI(id, "codex", launch, env, o.Force, o.DryRun))
			continue
		}
		file := mcpConfigFile(id, env)
		if !exists(filepath.Dir(file)) {
			results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "not-found", Detail: filepath.Dir(file) + " does not exist"})
			continue
		}
		action, err := MergeMCPJSONConfig(file, server, o.Force, o.DryRun)
		if err != nil {
			results = append(results, MCPRegisterResult{ID: id, Label: label, Action: "failed", Detail: err.Error()})
			continue
		}
		detail := file
		if action == "unchanged" && !o.Force {
			detail = file + " (already has a diffstudy entry)"
		}
		results = append(results, MCPRegisterResult{ID: id, Label: label, Action: action, Detail: detail})
	}
	return results
}

// OpenInBrowser opens a file or URL with the platform's opener, in the background.
func OpenInBrowser(target string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", target)
	case "windows":
		cmd = exec.Command("cmd", "/c", "start", "", target)
	default:
		cmd = exec.Command("xdg-open", target)
	}
	if err := cmd.Start(); err == nil {
		go func() { _ = cmd.Wait() }()
	}
}
