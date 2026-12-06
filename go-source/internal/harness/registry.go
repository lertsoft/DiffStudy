package harness

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"diffstudy-go/internal/config"
)

// ID names a supported harness; the values match config's CLI providers.
type ID string

const (
	ClaudeCode  ID = "claude-code"
	Codex       ID = "codex"
	CursorCLI   ID = "cursor-cli"
	Antigravity ID = "antigravity"
	Pi          ID = "pi"
)

// IDs lists every harness in display order.
var IDs = []ID{ClaudeCode, Codex, CursorCLI, Antigravity, Pi}

// IsID reports whether value names a supported harness.
func IsID(value string) bool {
	for _, id := range IDs {
		if string(id) == value {
			return true
		}
	}
	return false
}

// Status values of a snapshot.
const (
	StatusReady   = "ready"   // usable now
	StatusWarning = "warning" // usable, but something to fix
	StatusError   = "error"   // not usable
)

// SnapshotAuth is a harness's sign-in state. It never holds an email, id, or token.
type SnapshotAuth struct {
	Status AuthStatus `json:"status"`
	Method AuthMethod `json:"method,omitempty"`
	Label  string     `json:"label,omitempty"`
}

// Snapshot is what DiffStudy knows about one installed (or missing) harness.
// The JSON shape matches the TypeScript CLI, so both share one cache file.
type Snapshot struct {
	ID            ID           `json:"id"`
	DisplayName   string       `json:"displayName"`
	Command       string       `json:"command"`
	BinaryPath    *string      `json:"binaryPath"`
	Installed     bool         `json:"installed"`
	Version       *string      `json:"version"`
	Status        string       `json:"status"`
	Auth          SnapshotAuth `json:"auth"`
	Compatibility string       `json:"compatibility"`
	// CheckedAt comes before the optional fields, matching the TypeScript key order.
	CheckedAt     string `json:"checkedAt"`
	BlockedReason string `json:"blockedReason,omitempty"`
	// Message is one sentence for the user: what is wrong and the command that fixes it.
	Message string `json:"message,omitempty"`
}

// VersionString is the version, or "" when unknown.
func (s Snapshot) VersionString() string {
	if s.Version == nil {
		return ""
	}
	return *s.Version
}

type definition struct {
	displayName string
	command     string
	// envName is the suffix of DIFFSTUDY_<NAME>_PATH and DIFFSTUDY_<NAME>_PROBE_TIMEOUT_MS.
	envName    string
	installURL string
	// knownGood is the oldest version DiffStudy's flags are verified on; older ones get a warning.
	knownGood string
	// authArgs returns the auth check's arguments, or a reason it cannot run.
	authArgs  func(env []string) ([]string, string)
	parseAuth func(out CommandOutput, env []string) AuthProbe
}

var definitions = map[ID]definition{
	ClaudeCode: {
		displayName: "Claude Code", command: "claude", envName: "CLAUDE",
		installURL: "https://code.claude.com/docs/en/setup", knownGood: "2.1.0",
		authArgs:  func([]string) ([]string, string) { return []string{"auth", "status", "--json"}, "" },
		parseAuth: ParseClaudeAuth,
	},
	Codex: {
		displayName: "Codex", command: "codex", envName: "CODEX",
		installURL: "https://developers.openai.com/codex/cli", knownGood: "0.172.0",
		authArgs:  func([]string) ([]string, string) { return []string{"login", "status"}, "" },
		parseAuth: ParseCodexLogin,
	},
	CursorCLI: {
		displayName: "Cursor", command: "agent", envName: "CURSOR",
		installURL: "https://cursor.com/docs/cli/overview", knownGood: "2026.11.0",
		authArgs:  func([]string) ([]string, string) { return []string{"status", "--format", "json"}, "" },
		parseAuth: parseCursorAuth,
	},
	Antigravity: {
		displayName: "Antigravity", command: "agy", envName: "ANTIGRAVITY",
		installURL: "https://antigravity.google", knownGood: "1.5.0",
		authArgs:  func([]string) ([]string, string) { return []string{"usage"}, "" },
		parseAuth: ParseAgyUsage,
	},
	Pi: {
		displayName: "Pi", command: "pi", envName: "PI",
		installURL: "https://pi.dev", knownGood: "1.7.0",
		authArgs: func(env []string) ([]string, string) {
			var selector []string
			if model := envValue(env, "DIFFSTUDY_MODEL"); envValue(env, "DIFFSTUDY_LLM_PROVIDER") == "pi" && model != "" && model != "pi" {
				selector = []string{"--model", model}
			} else {
				selector = PiDefaultSelector(env)
			}
			if selector == nil {
				return nil, "pi has no default model, so its account cannot be checked. Pick one in pi with /model."
			}
			return append(append([]string{"auth", "check"}, selector...), "--json", "--no-refresh"), ""
		},
		parseAuth: ParsePiAuth,
	},
}

// DisplayName is the harness's human name, e.g. "Claude Code".
func DisplayName(id ID) string { return definitions[id].displayName }

// isoMillis matches JavaScript's toISOString, so the TypeScript CLI reads Go's cache entries.
const isoMillis = "2006-01-02T15:04:05.000Z07:00"

// Default probe step timeouts.
const (
	VersionProbeTimeout = 4 * time.Second
	AuthProbeTimeout    = 10 * time.Second
	probeForceKillAfter = time.Second
	maxProbeOutput      = 1 << 20
)

// Runner runs one probe command. It never fails: a missing binary, a timeout,
// and a non-zero exit are all reported in the result.
type Runner func(ctx context.Context, binary string, args []string, env []string, dir string) CommandOutput

// ProbeDeps overrides how probes find and run harnesses (tests).
type ProbeDeps struct {
	Run      Runner
	Env      []string
	Find     func(command string) string
	Realpath func(file string) string
	Now      func() time.Time
	// VersionTimeout and AuthTimeout replace the defaults outright when non-zero.
	VersionTimeout time.Duration
	AuthTimeout    time.Duration
}

func (d ProbeDeps) withDefaults() ProbeDeps {
	if d.Run == nil {
		d.Run = runCommand
	}
	if d.Env == nil {
		d.Env = append(ProcessEnv(), "MISE_OFFLINE=1")
	}
	if d.Find == nil {
		d.Find = FindOnHarnessPath
	}
	if d.Realpath == nil {
		d.Realpath = realpath
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	return d
}

type limitedBuffer struct{ bytes.Buffer }

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := maxProbeOutput - b.Len(); room > 0 {
		if len(p) > room {
			b.Buffer.Write(p[:room])
		} else {
			b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

func runCommand(ctx context.Context, binary string, args []string, env []string, dir string) CommandOutput {
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Env = env
	cmd.Dir = dir
	// A probe that ignores SIGTERM-style cancellation is abandoned after this.
	cmd.WaitDelay = probeForceKillAfter
	var stdout, stderr limitedBuffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	out := CommandOutput{Code: -1, Stdout: stdout.String(), Stderr: stderr.String()}
	if ctx.Err() == context.DeadlineExceeded {
		out.TimedOut = true
		return out
	}
	var pathErr *fs.PathError
	if errors.Is(err, exec.ErrNotFound) || errors.As(err, &pathErr) {
		out.NotFound = true
		return out
	}
	if cmd.ProcessState != nil {
		out.Code = cmd.ProcessState.ExitCode()
	}
	return out
}

func realpath(file string) string {
	if resolved, err := filepath.EvalSymlinks(file); err == nil {
		return resolved
	}
	return file
}

func probeTimeout(def definition, fallback, exact time.Duration, env []string) time.Duration {
	if exact > 0 {
		return exact
	}
	// The override can only extend the default.
	if ms, err := strconv.Atoi(envValue(env, "DIFFSTUDY_"+def.envName+"_PROBE_TIMEOUT_MS")); err == nil {
		if override := time.Duration(ms) * time.Millisecond; override > fallback {
			return override
		}
	}
	return fallback
}

func runProbe(deps ProbeDeps, binary string, args []string, timeout time.Duration) CommandOutput {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return deps.Run(ctx, binary, args, deps.Env, Workdir())
}

// resolveCursor finds the Cursor CLI. `agent` is a generic name, so it only
// counts as Cursor's when it resolves into a cursor-agent install; otherwise
// the cursor-agent binary is used, and an unverified `agent` is checked later
// from the shape of its status output.
func resolveCursor(deps ProbeDeps) (binary string, verified bool) {
	if override := strings.TrimSpace(envValue(deps.Env, "DIFFSTUDY_CURSOR_PATH")); override != "" {
		return deps.Find(override), true
	}
	agent := deps.Find("agent")
	if agent != "" && strings.Contains(deps.Realpath(agent), "cursor-agent") {
		return agent, true
	}
	if cursorAgent := deps.Find("cursor-agent"); cursorAgent != "" {
		return cursorAgent, true
	}
	return agent, false
}

// Command is what DiffStudy should run for a harness: DIFFSTUDY_<NAME>_PATH when
// set, otherwise the usual name (for Cursor, whichever of agent and cursor-agent
// is the real Cursor CLI). Names resolve on the repaired PATH (see ProcessEnv).
func Command(id ID) string {
	def := definitions[id]
	if override := strings.TrimSpace(os.Getenv("DIFFSTUDY_" + def.envName + "_PATH")); override != "" {
		return override
	}
	if id == CursorCLI {
		if agent := FindOnHarnessPath("agent"); agent != "" && strings.Contains(realpath(agent), "cursor-agent") {
			return "agent"
		}
		if FindOnHarnessPath("cursor-agent") != "" {
			return "cursor-agent"
		}
	}
	return def.command
}

func firstLine(text string) string {
	for _, line := range strings.Split(text, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			return line
		}
	}
	return ""
}

func ptr(s string) *string { return &s }

// Probe checks one harness: find it, read its version, then ask it whether it
// is signed in.
func Probe(id ID, deps ProbeDeps) Snapshot {
	deps = deps.withDefaults()
	def := definitions[id]
	login := def.command
	if cmd := config.GetCLIAuthCommand(config.LLMProvider(id)); len(cmd) > 0 {
		login = strings.Join(cmd, " ")
	}
	base := Snapshot{
		ID:            id,
		DisplayName:   def.displayName,
		Command:       def.command,
		Status:        StatusError,
		Auth:          SnapshotAuth{Status: AuthUnknown},
		Compatibility: "unknown",
		CheckedAt:     deps.Now().UTC().Format(isoMillis),
	}

	override := strings.TrimSpace(envValue(deps.Env, "DIFFSTUDY_"+def.envName+"_PATH"))
	var binary string
	verified := true
	if id == CursorCLI {
		binary, verified = resolveCursor(deps)
	} else if override != "" {
		binary = deps.Find(override)
	} else {
		binary = deps.Find(def.command)
	}

	notInstalled := func() Snapshot {
		s := base
		if override != "" {
			s.Message = fmt.Sprintf("DIFFSTUDY_%s_PATH is set to %s, which is not an executable.", def.envName, override)
		} else {
			s.Message = fmt.Sprintf("`%s` was not found on PATH. Install %s: %s", def.command, def.displayName, def.installURL)
		}
		return s
	}
	if binary == "" {
		return notInstalled()
	}

	located := base
	located.BinaryPath = ptr(binary)
	if id == CursorCLI {
		located.Command = filepath.Base(binary)
	}

	version := runProbe(deps, binary, []string{"--version"}, probeTimeout(def, VersionProbeTimeout, deps.VersionTimeout, deps.Env))
	if version.NotFound {
		return notInstalled()
	}
	located.Installed = true
	if version.TimedOut {
		located.Message = fmt.Sprintf("`%s` is installed but timed out while running `--version`.", located.Command)
		return located
	}
	if version.Code != 0 {
		located.Message = fmt.Sprintf("`%s` is installed but failed to run.", located.Command)
		if detail := firstLine(version.Stderr + "\n" + version.Stdout); detail != "" {
			located.Message = fmt.Sprintf("`%s` is installed but failed to run: %s", located.Command, detail)
		}
		return located
	}

	snapshot := located
	if parsed := ParseVersion(version.combined()); parsed != "" {
		snapshot.Version = ptr(parsed)
		snapshot.Compatibility = "supported"
		if CompareVersions(parsed, def.knownGood) < 0 {
			snapshot.Compatibility = "outdated"
		}
	}

	var auth AuthProbe
	if args, unavailable := def.authArgs(deps.Env); args != nil {
		out := runProbe(deps, binary, args, probeTimeout(def, AuthProbeTimeout, deps.AuthTimeout, deps.Env))
		if id == CursorCLI && !verified {
			if _, isCursor := ParseCursorStatus(out, deps.Env); !isCursor {
				s := base
				s.Message = fmt.Sprintf("The `agent` command on PATH (%s) is not the Cursor CLI. Install Cursor's CLI: %s", binary, def.installURL)
				return s
			}
		}
		if out.TimedOut {
			auth = AuthProbe{Status: AuthUnknown, Message: fmt.Sprintf("Timed out checking whether %s is signed in.", def.displayName)}
		} else {
			auth = def.parseAuth(out, deps.Env)
		}
	} else {
		auth = AuthProbe{Status: AuthUnknown, Message: unavailable}
	}

	snapshot.Auth = SnapshotAuth{Status: auth.Status, Method: auth.Method, Label: auth.Label}
	snapshot.BlockedReason = auth.BlockedReason

	switch {
	case auth.BlockedReason != "":
		snapshot.Status, snapshot.Message = StatusError, auth.BlockedReason
	case auth.Status == Unauthenticated:
		reason := ""
		if auth.Message != "" {
			reason = auth.Message + " "
		}
		snapshot.Status, snapshot.Message = StatusError, fmt.Sprintf("%sSigned out: run `%s` to sign in.", reason, login)
	case snapshot.Compatibility == "outdated":
		snapshot.Status = StatusWarning
		snapshot.Message = fmt.Sprintf("Update %s: %s found; DiffStudy is tested with %s or newer.", def.displayName, snapshot.VersionString(), def.knownGood)
	case auth.Status == AuthUnknown:
		snapshot.Status, snapshot.Message = StatusWarning, auth.Message
		if snapshot.Message == "" {
			snapshot.Message = fmt.Sprintf("Could not check whether %s is signed in.", def.displayName)
		}
	case auth.Warning != "":
		snapshot.Status, snapshot.Message = StatusWarning, auth.Warning
	default:
		snapshot.Status = StatusReady
	}
	return snapshot
}

// ProbeAll probes the given harnesses (all when ids is empty) in parallel; total
// time is about the slowest one.
func ProbeAll(deps ProbeDeps, ids ...ID) []Snapshot {
	if len(ids) == 0 {
		ids = IDs
	}
	deps = deps.withDefaults()
	snapshots := make([]Snapshot, len(ids))
	var wg sync.WaitGroup
	for i, id := range ids {
		wg.Add(1)
		go func(i int, id ID) {
			defer wg.Done()
			snapshots[i] = Probe(id, deps)
		}(i, id)
	}
	wg.Wait()
	return snapshots
}

// Usable reports whether DiffStudy can run the harness as configured.
func (s Snapshot) Usable() bool { return s.Status != StatusError }

// ---------------------------------------------------------------------------
// Cache

const (
	readyFresh = 10 * time.Minute
	otherFresh = time.Minute
)

// CacheFile is where snapshots are cached, shared with the TypeScript CLI.
func CacheFile() string {
	return filepath.Join(config.DiffStudyHome(), "cache", "harnesses.json")
}

// IsFresh reports whether a snapshot is recent enough to reuse: 10 minutes when
// ready, 1 minute otherwise.
func IsFresh(s Snapshot, now time.Time) bool {
	checked, err := time.Parse(time.RFC3339Nano, s.CheckedAt)
	if err != nil {
		return false
	}
	age := now.Sub(checked)
	limit := otherFresh
	if s.Status == StatusReady {
		limit = readyFresh
	}
	return age >= 0 && age < limit
}

type cacheFile struct {
	Version   int        `json:"version"`
	Snapshots []Snapshot `json:"snapshots"`
}

var cacheMu sync.Mutex

// ReadCache returns the cached snapshots by harness; a missing or corrupt file is empty.
func ReadCache(file string) map[ID]Snapshot {
	result := map[ID]Snapshot{}
	b, err := os.ReadFile(file)
	if err != nil {
		return result
	}
	var parsed cacheFile
	if json.Unmarshal(b, &parsed) != nil || parsed.Version != 1 {
		return result
	}
	for _, s := range parsed.Snapshots {
		if IsID(string(s.ID)) && s.CheckedAt != "" {
			result[s.ID] = s
		}
	}
	return result
}

// WriteCache writes snapshots atomically. A failure is ignored: the cache only saves time.
func WriteCache(file string, snapshots map[ID]Snapshot) {
	if os.MkdirAll(filepath.Dir(file), 0o700) != nil {
		return
	}
	out := cacheFile{Version: 1}
	for _, id := range IDs {
		if s, ok := snapshots[id]; ok {
			out.Snapshots = append(out.Snapshots, s)
		}
	}
	b, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return
	}
	temp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if os.WriteFile(temp, append(b, '\n'), 0o600) == nil {
		_ = os.Rename(temp, file)
	}
}

func updateCache(file string, snapshots []Snapshot) {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	latest := ReadCache(file)
	for _, s := range snapshots {
		latest[s.ID] = s
	}
	WriteCache(file, latest)
}

// Invalidate drops one harness from the cache.
func Invalidate(id ID, file string) {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	latest := ReadCache(file)
	if _, ok := latest[id]; !ok {
		return
	}
	delete(latest, id)
	WriteCache(file, latest)
}

// GetOptions controls GetSnapshots.
type GetOptions struct {
	// Refresh probes everything now, ignoring the cache.
	Refresh bool
	// StaleWhileRevalidate returns stale cached snapshots at once and refreshes
	// them in the background (for long-running servers). Harnesses with no
	// cached snapshot are probed now.
	StaleWhileRevalidate bool
	IDs                  []ID
	Deps                 ProbeDeps
	CacheFile            string
}

var (
	backgroundMu      sync.Mutex
	backgroundRunning = map[string]bool{}
)

// GetSnapshots returns snapshots for every harness, from the cache when fresh,
// otherwise probed and cached.
func GetSnapshots(opts GetOptions) []Snapshot {
	ids := opts.IDs
	if len(ids) == 0 {
		ids = IDs
	}
	file := opts.CacheFile
	if file == "" {
		file = CacheFile()
	}
	cached := map[ID]Snapshot{}
	if !opts.Refresh {
		cached = ReadCache(file)
	}
	now := time.Now()
	if opts.Deps.Now != nil {
		now = opts.Deps.Now()
	}

	var probeNow, revalidate []ID
	for _, id := range ids {
		s, ok := cached[id]
		switch {
		case ok && IsFresh(s, now):
		case ok && opts.StaleWhileRevalidate:
			revalidate = append(revalidate, id)
		default:
			probeNow = append(probeNow, id)
		}
	}

	result := map[ID]Snapshot{}
	for id, s := range cached {
		result[id] = s
	}
	if len(probeNow) > 0 {
		probed := ProbeAll(opts.Deps, probeNow...)
		for _, s := range probed {
			result[s.ID] = s
		}
		updateCache(file, probed)
	}

	if len(revalidate) > 0 {
		backgroundMu.Lock()
		if !backgroundRunning[file] {
			backgroundRunning[file] = true
			go func() {
				defer func() {
					backgroundMu.Lock()
					delete(backgroundRunning, file)
					backgroundMu.Unlock()
				}()
				updateCache(file, ProbeAll(opts.Deps, revalidate...))
			}()
		}
		backgroundMu.Unlock()
	}

	snapshots := make([]Snapshot, 0, len(ids))
	for _, id := range ids {
		if s, ok := result[id]; ok {
			snapshots = append(snapshots, s)
		}
	}
	return snapshots
}

// ---------------------------------------------------------------------------
// Messages

// DescribeAuth is "signed in (ChatGPT)", "signed out", ... for one snapshot.
func DescribeAuth(s Snapshot) string {
	switch {
	case !s.Installed:
		return "not installed"
	case s.BlockedReason != "":
		return "blocked"
	case s.Auth.Status == Authenticated && s.Auth.Label != "":
		return "signed in (" + s.Auth.Label + ")"
	case s.Auth.Status == Authenticated:
		return "signed in"
	case s.Auth.Status == Unauthenticated:
		return "signed out"
	default:
		return "sign-in unknown"
	}
}

// DescribeFound names the harnesses found, for when no provider is configured,
// e.g. "Found Codex (signed in with ChatGPT) and Claude Code (signed out)."
// followed by nextStep. It never selects one: choosing a subscription stays the
// user's decision. Returns "" when none is installed.
func DescribeFound(opts GetOptions, nextStep string) string {
	var parts []string
	for _, s := range GetSnapshots(opts) {
		if !s.Installed {
			continue
		}
		phrase := DescribeAuth(s)
		if s.Auth.Status == Authenticated && s.BlockedReason == "" && s.Auth.Label != "" {
			phrase = "signed in with " + s.Auth.Label
		}
		parts = append(parts, fmt.Sprintf("%s (%s)", s.DisplayName, phrase))
	}
	if len(parts) == 0 {
		return ""
	}
	list := parts[0]
	if len(parts) > 1 {
		list = strings.Join(parts[:len(parts)-1], ", ") + " and " + parts[len(parts)-1]
	}
	return strings.TrimSpace("Found " + list + ". " + nextStep)
}

var oldFlagError = regexp.MustCompile(`(?i)unknown (?:option|argument|flag)|unrecognized (?:option|argument)|unexpected argument|invalid option`)

// DiagnoseOptions controls DiagnoseFailure.
type DiagnoseOptions struct {
	Deps      ProbeDeps
	CacheFile string
	// SkipSignIn avoids repeating a login hint the caller already printed.
	SkipSignIn bool
}

// DiagnoseFailure explains a failed harness run: it re-checks the harness
// (refreshing its cached snapshot) and returns what is wrong, or "" when the
// check finds nothing.
func DiagnoseFailure(id ID, errorOutput string, opts DiagnoseOptions) string {
	file := opts.CacheFile
	if file == "" {
		file = CacheFile()
	}
	Invalidate(id, file)
	s := Probe(id, opts.Deps)
	updateCache(file, []Snapshot{s})

	var lines []string
	if oldFlagError.MatchString(errorOutput) {
		version := s.VersionString()
		if version == "" {
			version = "unknown version"
		}
		lines = append(lines, fmt.Sprintf("%s may be too old for the flags DiffStudy uses (%s found). Update it and try again.", s.DisplayName, version))
	}
	signInHint := s.Installed && s.Auth.Status == Unauthenticated && s.BlockedReason == ""
	if s.Status != StatusReady && s.Message != "" && !(signInHint && opts.SkipSignIn) {
		lines = append(lines, s.Message)
	}
	return strings.Join(lines, "\n")
}
