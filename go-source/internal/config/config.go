package config

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
)

type LLMProvider string

const (
	ProviderOpenAI      LLMProvider = "openai"
	ProviderAnthropic   LLMProvider = "anthropic"
	ProviderGoogle      LLMProvider = "google"
	ProviderOllama      LLMProvider = "ollama"
	ProviderLMStudio    LLMProvider = "lmstudio"
	ProviderClaude      LLMProvider = "claude-code"
	ProviderCodex       LLMProvider = "codex"
	ProviderCursor      LLMProvider = "cursor-cli"
	ProviderAntigravity LLMProvider = "antigravity"
	ProviderPi          LLMProvider = "pi"
)

// removedProviders maps providers that no longer exist to what to use instead.
var removedProviders = map[LLMProvider]string{
	"gemini-cli": "'gemini-cli' was removed: Google's coding subscription now runs through the Antigravity CLI. Set DIFFSTUDY_LLM_PROVIDER=antigravity (or 'google' with an API key).",
}

type Config struct {
	// ProviderSource is "chosen" ($DIFFSTUDY_LLM_PROVIDER or the config file),
	// "detected" (an API key in the environment) or "default".
	ProviderSource string
	Provider       LLMProvider
	Model          string
	APIKey         string
	BaseURL        string
	Temperature    float64
	MaxTokens      int
	UseCLI         bool
}

type providerDefaults struct {
	model    string
	envKey   string
	cli      bool
	command  string
	baseURL  string
	noAPIKey bool
	authCmd  []string
	authHint []string
}

var providerDefaultsMap = map[LLMProvider]providerDefaults{
	ProviderOpenAI:      {model: "gpt-4o", envKey: "OPENAI_API_KEY"},
	ProviderAnthropic:   {model: "claude-sonnet-4-20250514", envKey: "ANTHROPIC_API_KEY"},
	ProviderGoogle:      {model: "gemini-2.0-flash", envKey: "GOOGLE_AI_API_KEY"},
	ProviderOllama:      {model: "llama3.2", noAPIKey: true, baseURL: "http://localhost:11434/v1"},
	ProviderLMStudio:    {model: "local-model", noAPIKey: true, baseURL: "http://localhost:1234/v1"},
	ProviderClaude:      {model: "claude", cli: true, command: "claude", authCmd: []string{"claude", "auth", "login"}, authHint: []string{"Complete the sign-in in your browser with your Claude account."}},
	ProviderCodex:       {model: "codex", cli: true, command: "codex", authCmd: []string{"codex", "login"}},
	ProviderCursor:      {model: "cursor", cli: true, command: "agent", authCmd: []string{"agent", "login"}, authHint: []string{"For scripts, you can set CURSOR_API_KEY."}},
	ProviderAntigravity: {model: "antigravity", cli: true, command: "agy", authCmd: []string{"agy"}, authHint: []string{"Sign in with your Google account when prompted, then exit agy."}},
	// Pi runs whichever model and account it is set up with; DIFFSTUDY_MODEL
	// (e.g. `openai/gpt-5`) overrides Pi's default model.
	ProviderPi: {model: "pi", cli: true, command: "pi", authCmd: []string{"pi"}, authHint: []string{"Run /login inside pi (or `pi auth login <provider>`), then exit pi."}},
}

// valuesLoadedFromConfigFile records what LoadConfig copied from the config file
// into the process environment.
var valuesLoadedFromConfigFile = map[string]string{}

// HarnessEnv is the environment for a subscription harness subprocess. API keys
// DiffStudy loaded from its config file for its own API providers are dropped: a
// harness may prefer an API key over the user's signed-in plan (`claude -p`
// always uses ANTHROPIC_API_KEY when set), which would silently bill the key.
// Keys the user exported in their own shell are passed through.
func HarnessEnv() []string {
	apiKeys := map[string]bool{}
	for _, d := range providerDefaultsMap {
		if d.envKey != "" {
			apiKeys[d.envKey] = true
		}
	}
	env := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		k, v, _ := strings.Cut(kv, "=")
		if loaded, ok := valuesLoadedFromConfigFile[k]; ok && apiKeys[k] && loaded == v {
			continue
		}
		env = append(env, kv)
	}
	return env
}

var (
	migratedHomesMu sync.Mutex
	migratedHomes   = map[string]bool{}
)

// DiffStudyHome is DiffStudy's folder: $DIFFSTUDY_HOME, else ~/.diffstudy. It
// holds the config file, saved artifacts, and caches.
//
// Earlier builds wrote the config as a plain file at ~/.diffstudy, which blocks
// the folder from existing; the first call moves such a file to
// ~/.diffstudy/config.
func DiffStudyHome() string {
	home := strings.TrimSpace(os.Getenv("DIFFSTUDY_HOME"))
	if home != "" {
		if abs, err := filepath.Abs(home); err == nil {
			home = abs
		}
	} else {
		userHome, err := os.UserHomeDir()
		if err != nil {
			userHome = "."
		}
		home = filepath.Join(userHome, ".diffstudy")
	}

	migratedHomesMu.Lock()
	defer migratedHomesMu.Unlock()
	if !migratedHomes[home] {
		migratedHomes[home] = true
		if info, err := os.Stat(home); err == nil && info.Mode().IsRegular() {
			moving := home + ".migrating"
			if os.Rename(home, moving) == nil && os.MkdirAll(home, 0o700) == nil {
				_ = os.Rename(moving, filepath.Join(home, "config"))
			}
		}
	}
	return home
}

// ConfigFilePath is the config file, ~/.diffstudy/config by default (KEY=value lines).
func ConfigFilePath() string {
	return filepath.Join(DiffStudyHome(), "config")
}

// UpdateConfigFile sets and removes keys in the config file, keeping every
// other line. The file is kept owner-only because it can hold API keys.
func UpdateConfigFile(set map[string]string, remove []string) (string, error) {
	file := ConfigFilePath()
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return "", err
	}
	drop := map[string]bool{}
	for k := range set {
		drop[k] = true
	}
	for _, k := range remove {
		drop[k] = true
	}
	var lines []string
	if existing, err := os.ReadFile(file); err == nil {
		for _, line := range strings.Split(string(existing), "\n") {
			key, _, _ := strings.Cut(line, "=")
			if strings.TrimSpace(line) == "" || drop[strings.TrimSpace(key)] {
				continue
			}
			lines = append(lines, line)
		}
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		lines = append(lines, k+"="+set[k])
	}
	if err := os.WriteFile(file, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		return "", err
	}
	// WriteFile's mode only applies when the file is created; tighten an older, looser file too.
	return file, os.Chmod(file, 0o600)
}

// ShellOverrides lists keys just saved to the config file that the user's shell
// sets to something else. The shell wins over the config file, so the saved
// values do nothing until these are unset.
func ShellOverrides(saved map[string]string) []string {
	keys := make([]string, 0, len(saved))
	for k := range saved {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var out []string
	for _, k := range keys {
		current := os.Getenv(k)
		if loaded, ok := valuesLoadedFromConfigFile[k]; current != "" && current != saved[k] && !(ok && loaded == current) {
			out = append(out, k)
		}
	}
	return out
}

// FormatShellOverrides is the warning for ShellOverrides, or "" when there is
// none. It names the variables, never their values (they can be API keys).
func FormatShellOverrides(keys []string) string {
	if len(keys) == 0 {
		return ""
	}
	one := len(keys) == 1
	names := keys[0]
	if !one {
		names = strings.Join(keys[:len(keys)-1], ", ") + " and " + keys[len(keys)-1]
	}
	verb, noun := "win", "settings"
	if one {
		verb, noun = "wins", "setting"
	}
	return fmt.Sprintf("Your shell sets %s, which %s over the config file. To use the saved %s, run: unset %s", names, verb, noun, strings.Join(keys, " "))
}

func loadConfigFromFile() map[string]string {
	f, err := os.Open(ConfigFilePath())
	if err != nil {
		return map[string]string{}
	}
	defer f.Close()

	out := map[string]string{}
	s := bufio.NewScanner(f)
	for s.Scan() {
		line := strings.TrimSpace(s.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) == 2 {
			out[strings.TrimSpace(parts[0])] = strings.TrimSpace(parts[1])
		}
	}
	return out
}

func LoadConfig() Config {
	fileCfg := loadConfigFromFile()
	for k, v := range fileCfg {
		if os.Getenv(k) == "" {
			_ = os.Setenv(k, v)
			valuesLoadedFromConfigFile[k] = v
		}
	}

	provider := LLMProvider(os.Getenv("DIFFSTUDY_LLM_PROVIDER"))
	source := "chosen"
	if provider == "" {
		provider = DetectProvider()
		source = "detected"
	}
	if provider == "" {
		provider = ProviderOpenAI
		source = "default"
	}

	if msg, removed := removedProviders[provider]; removed {
		fmt.Fprintln(os.Stderr, "Warning: "+msg)
	}

	d, ok := providerDefaultsMap[provider]
	if !ok {
		provider = ProviderOpenAI
		d = providerDefaultsMap[provider]
	}

	needsAPIKey := !d.cli && !d.noAPIKey
	apiKey := "local"
	if needsAPIKey {
		apiKey = os.Getenv(d.envKey)
	}

	temp, _ := strconv.ParseFloat(defaultStr(os.Getenv("DIFFSTUDY_TEMPERATURE"), "0.3"), 64)
	maxTokens, _ := strconv.Atoi(defaultStr(os.Getenv("DIFFSTUDY_MAX_TOKENS"), "4096"))
	baseURL := os.Getenv("DIFFSTUDY_BASE_URL")
	if baseURL == "" {
		baseURL = d.baseURL
	}

	return Config{
		ProviderSource: source,
		Provider:       provider,
		Model:          defaultStr(os.Getenv("DIFFSTUDY_MODEL"), d.model),
		APIKey:         apiKey,
		BaseURL:        baseURL,
		Temperature:    temp,
		MaxTokens:      maxTokens,
		UseCLI:         d.cli,
	}
}

// GetProviderEnvKey is the environment variable holding the provider's API
// key, or "" for CLI and local providers.
func GetProviderEnvKey(provider LLMProvider) string {
	d, ok := providerDefaultsMap[provider]
	if !ok || d.cli || d.noAPIKey {
		return ""
	}
	return d.envKey
}

// RemovedProviderMessage says what to use instead of a removed provider, or "".
func RemovedProviderMessage(name string) string {
	return removedProviders[LLMProvider(name)]
}

// IsKnownProvider reports whether name is a supported provider.
func IsKnownProvider(name string) bool {
	_, ok := providerDefaultsMap[LLMProvider(name)]
	return ok
}

// IsCLIProvider reports whether the provider runs the user's own coding-agent CLI.
func IsCLIProvider(name string) bool {
	return providerDefaultsMap[LLMProvider(name)].cli
}

func IsLLMAvailable(c Config) bool {
	if c.UseCLI || c.Provider == ProviderOllama || c.Provider == ProviderLMStudio {
		return true
	}
	return strings.TrimSpace(c.APIKey) != ""
}

func DetectProvider() LLMProvider {
	if os.Getenv("OPENAI_API_KEY") != "" {
		return ProviderOpenAI
	}
	if os.Getenv("ANTHROPIC_API_KEY") != "" {
		return ProviderAnthropic
	}
	if os.Getenv("GOOGLE_AI_API_KEY") != "" {
		return ProviderGoogle
	}
	return ""
}

func IsCLIAvailable(command string) bool {
	_, err := exec.LookPath(command)
	return err == nil
}

func GetCLIAuthCommand(provider LLMProvider) []string {
	return providerDefaultsMap[provider].authCmd
}

func GetCLIAuthHint(provider LLMProvider) []string {
	return providerDefaultsMap[provider].authHint
}

func defaultStr(v, d string) string {
	if strings.TrimSpace(v) == "" {
		return d
	}
	return v
}
