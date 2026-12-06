package harness

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"diffstudy-go/internal/config"

	"github.com/mattn/go-isatty"
)

// Workdir is the working directory for subscription harness runs. Every prompt
// carries the diff inline, so the harness never needs the repository. An empty
// directory keeps the repo's hooks, MCP servers and agent settings out of the
// run, and a stable one avoids a new per-directory entry in the harness's own
// state on every call.
func Workdir() string {
	dir := filepath.Join(os.TempDir(), "diffstudy-harness")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func isDir(dir string) bool {
	info, err := os.Stat(dir)
	return err == nil && info.IsDir()
}

// FallbackCLIDirs are install folders searched after PATH. A GUI launch (Finder,
// Claude Desktop starting the MCP server) gets a bare /usr/bin:/bin:/usr/sbin:/sbin,
// which misses where harness installers put their binaries.
func FallbackCLIDirs(home, goos string) []string {
	if goos == "windows" {
		return nil
	}
	brew := "/home/linuxbrew/.linuxbrew/bin"
	if goos == "darwin" {
		brew = "/opt/homebrew/bin"
	}
	var dirs []string
	for _, dir := range []string{
		brew,
		"/usr/local/bin",
		filepath.Join(home, ".local", "bin"),
		filepath.Join(home, ".volta", "bin"),
		filepath.Join(home, ".bun", "bin"),
	} {
		if isDir(dir) {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

// MergePathValues joins PATH values in order, dropping empty and repeated
// entries so earlier ones win.
func MergePathValues(values []string, sep string) string {
	seen := map[string]bool{}
	var merged []string
	for _, value := range values {
		for _, entry := range strings.Split(value, sep) {
			entry = strings.TrimSpace(entry)
			if entry == "" || seen[entry] {
				continue
			}
			seen[entry] = true
			merged = append(merged, entry)
		}
	}
	return strings.Join(merged, sep)
}

// LooksGUILaunched reports whether the process looks GUI-launched: no terminal
// on stdin and no PATH entry under the user's home, which a login shell almost
// always adds.
func LooksGUILaunched(pathValue, home string, stdinIsTerminal bool) bool {
	if stdinIsTerminal || runtime.GOOS == "windows" {
		return false
	}
	for _, entry := range filepath.SplitList(pathValue) {
		if home != "" && strings.HasPrefix(entry, home) {
			return false
		}
	}
	return true
}

const pathMarker = "__DIFFSTUDY_PATH__"

var (
	loginShellPathOnce  sync.Once
	loginShellPathValue string
	pathMarkerRe        = regexp.MustCompile(pathMarker + `([\s\S]*?)` + pathMarker)
)

// ReadLoginShellPath returns the user's login-shell PATH, read once per process
// (5 s limit). Interactive startup files are where version managers and
// installers add their folders.
func ReadLoginShellPath() string {
	loginShellPathOnce.Do(func() {
		if runtime.GOOS == "windows" {
			return
		}
		shell := os.Getenv("SHELL")
		if shell == "" {
			shell = "/bin/bash"
			if runtime.GOOS == "darwin" {
				shell = "/bin/zsh"
			}
		}
		name := filepath.Base(shell)
		if name == "nu" || name == "xonsh" {
			return
		}
		// fish keeps PATH as a list, which "$PATH" would join with spaces.
		print := "printf '" + pathMarker + "%s" + pathMarker + "' \"$PATH\""
		if name == "fish" {
			print = "printf '" + pathMarker + "%s" + pathMarker + "' (string join : $PATH)"
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, shell, "-ilc", print)
		cmd.WaitDelay = time.Second
		out, _ := cmd.Output()
		if m := pathMarkerRe.FindSubmatch(out); m != nil {
			loginShellPathValue = strings.TrimSpace(string(m[1]))
		}
	})
	return loginShellPathValue
}

// PathOptions overrides the inputs of HarnessPath (tests).
type PathOptions struct {
	Path           string
	Home           string
	GOOS           string
	GUILaunched    *bool
	LoginShellPath func() string
}

// HarnessPath is the PATH for finding and running harnesses: the inherited PATH,
// then the login shell's when the process looks GUI-launched, then common
// install folders. A binary the user chose earlier on PATH still wins.
func HarnessPath(opts PathOptions) string {
	pathValue := opts.Path
	if pathValue == "" {
		pathValue = os.Getenv("PATH")
	}
	home := opts.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	sep := string(os.PathListSeparator)
	if goos == "windows" {
		sep = ";"
	} else if opts.GOOS != "" {
		sep = ":"
	}
	gui := LooksGUILaunched(pathValue, home, stdinIsTerminal())
	if opts.GUILaunched != nil {
		gui = *opts.GUILaunched
	}
	login := ""
	if gui {
		if opts.LoginShellPath != nil {
			login = opts.LoginShellPath()
		} else {
			login = ReadLoginShellPath()
		}
	}
	return MergePathValues([]string{pathValue, login, strings.Join(FallbackCLIDirs(home, goos), sep)}, sep)
}

// ProcessEnv is the environment for a harness process: config.HarnessEnv (no
// API keys DiffStudy loaded from its config file) with the repaired PATH, which
// harnesses also need to start their own helpers.
func ProcessEnv() []string {
	env := config.HarnessEnv()
	repaired := "PATH=" + HarnessPath(PathOptions{})
	for i, kv := range env {
		if strings.HasPrefix(kv, "PATH=") {
			env[i] = repaired
			return env
		}
	}
	return append(env, repaired)
}

// FindOnHarnessPath returns the absolute path of command on the repaired PATH,
// or "". Absolute paths are checked as-is.
func FindOnHarnessPath(command string) string {
	if filepath.IsAbs(command) {
		info, err := os.Stat(command)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
			return ""
		}
		return command
	}
	for _, dir := range filepath.SplitList(HarnessPath(PathOptions{})) {
		candidate := filepath.Join(dir, command)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return candidate
		}
	}
	return ""
}

// stdinIsTerminal uses a real terminal check: /dev/null, which GUI apps attach
// to the MCP server's stdin, is also a character device.
func stdinIsTerminal() bool {
	fd := os.Stdin.Fd()
	return isatty.IsTerminal(fd) || isatty.IsCygwinTerminal(fd)
}

// envValue looks up key in a KEY=value environment list.
func envValue(env []string, key string) string {
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			return v
		}
	}
	return ""
}
