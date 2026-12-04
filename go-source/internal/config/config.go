package config

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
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
	// Effort is the thinking level from $DIFFSTUDY_EFFORT; "" leaves the provider's default.
	Effort      string
	APIKey      string
	BaseURL     string
	Temperature float64
	MaxTokens   int
	UseCLI      bool
	// Err is set when the configured provider is removed or unknown, as the
	// TypeScript loadConfig() throws. The other fields then hold the openai
	// defaults. Check it before using the config.
	Err error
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

// API and local providers have no built-in model: with $DIFFSTUDY_MODEL unset,
// the client uses the first model the account or server lists (see
// harness.ResolveDefaultModel).
var providerDefaultsMap = map[LLMProvider]providerDefaults{
	ProviderOpenAI:      {envKey: "OPENAI_API_KEY"},
	ProviderAnthropic:   {envKey: "ANTHROPIC_API_KEY"},
	ProviderGoogle:      {envKey: "GOOGLE_AI_API_KEY"},
	ProviderOllama:      {noAPIKey: true, baseURL: "http://localhost:11434/v1"},
	ProviderLMStudio:    {noAPIKey: true, baseURL: "http://localhost:1234/v1"},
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
var configMu sync.Mutex
var providerOptionKeys = []string{"DIFFSTUDY_MODEL", "DIFFSTUDY_EFFORT"}

var valuesLoadedFromConfigFile = map[string]string{}

// HarnessEnv is the environment for a subscription harness subprocess. API keys
// DiffStudy loaded from its config file for its own API providers are dropped: a
// harness may prefer an API key over the user's signed-in plan (`claude -p`
// always uses ANTHROPIC_API_KEY when set), which would silently bill the key.
// Keys the user exported in their own shell are passed through.
func HarnessEnv() []string {
	configMu.Lock()
	defer configMu.Unlock()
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
	configMu.Lock()
	defer configMu.Unlock()
	return updateConfigFileLocked(set, remove)
}

// SaveProviderSelection keeps model options when the saved provider stays the same.
func SaveProviderSelection(name string) (string, error) {
	configMu.Lock()
	defer configMu.Unlock()
	saved := loadConfigFromFile()["DIFFSTUDY_LLM_PROVIDER"]
	if saved == "" {
		saved = string(loadConfigLocked().Provider)
	}
	var remove []string
	if name != saved {
		remove = providerOptionKeys
	}
	return updateConfigFileLocked(map[string]string{"DIFFSTUDY_LLM_PROVIDER": name}, remove)
}

// SaveModelSettings persists and applies one settings change while readers are locked out.
func SaveModelSettings(set map[string]string, remove []string) (Config, []string, error) {
	configMu.Lock()
	defer configMu.Unlock()
	loadConfigLocked()
	if _, err := updateConfigFileLocked(set, remove); err != nil {
		return Config{}, nil, err
	}
	overridden := applySavedConfigLocked(set, remove)
	return loadConfigLocked(), overridden, nil
}

func updateConfigFileLocked(set map[string]string, remove []string) (string, error) {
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
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		lines = append(lines, k+"="+set[k])
	}
	staged, err := os.CreateTemp(filepath.Dir(file), ".config-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(staged.Name())
	_, writeErr := staged.WriteString(strings.Join(lines, "\n") + "\n")
	if err := errors.Join(writeErr, staged.Close()); err != nil {
		return "", err
	}
	return file, os.Rename(staged.Name(), file)
}

// ShellOverrides lists keys just saved to the config file that the user's shell
// sets to something else. The shell wins over the config file, so the saved
// values do nothing until these are unset.
func ShellOverrides(saved map[string]string) []string {
	configMu.Lock()
	defer configMu.Unlock()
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
	configMu.Lock()
	defer configMu.Unlock()
	return loadConfigLocked()
}

func loadConfigLocked() Config {
	fileCfg := loadConfigFromFile()
	fileProvider := fileCfg["DIFFSTUDY_LLM_PROVIDER"]
	envProvider := os.Getenv("DIFFSTUDY_LLM_PROVIDER")
	otherProvider := fileProvider != "" && envProvider != "" && fileProvider != envProvider
	for k, v := range fileCfg {
		if otherProvider && slices.Contains(providerOptionKeys, k) {
			continue
		}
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

	var providerErr error
	if msg, removed := removedProviders[provider]; removed {
		providerErr = errors.New(msg)
	} else if _, known := providerDefaultsMap[provider]; !known {
		providerErr = fmt.Errorf("Unknown LLM provider: %s. Use 'openai', 'anthropic', 'google', 'ollama', 'lmstudio', 'claude-code', 'codex', 'cursor-cli', 'antigravity', or 'pi'.", provider)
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
	baseURL := ProviderBaseURL(provider)

	return Config{
		ProviderSource: source,
		Provider:       provider,
		Model:          defaultStr(os.Getenv("DIFFSTUDY_MODEL"), d.model),
		Effort:         strings.TrimSpace(os.Getenv("DIFFSTUDY_EFFORT")),
		APIKey:         apiKey,
		BaseURL:        baseURL,
		Temperature:    temp,
		MaxTokens:      maxTokens,
		UseCLI:         d.cli,
		Err:            providerErr,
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

// LLMProviders lists every provider, in the order the web settings show them.
var LLMProviders = []LLMProvider{
	ProviderOpenAI, ProviderAnthropic, ProviderGoogle, ProviderOllama, ProviderLMStudio,
	ProviderClaude, ProviderCodex, ProviderCursor, ProviderAntigravity, ProviderPi,
}

var providerLabels = map[LLMProvider]string{
	ProviderClaude:      "Claude Code",
	ProviderCodex:       "Codex",
	ProviderCursor:      "Cursor",
	ProviderAntigravity: "Antigravity",
	ProviderPi:          "Pi",
	ProviderOpenAI:      "OpenAI API",
	ProviderAnthropic:   "Anthropic API",
	ProviderGoogle:      "Google AI API",
	ProviderOllama:      "Ollama",
	ProviderLMStudio:    "LM Studio",
}

// ProviderLabel is the provider's name for people.
func ProviderLabel(p LLMProvider) string {
	return providerLabels[p]
}

// ProviderKind is "cli" (a signed-in subscription CLI), "api" (an API key) or
// "local" (a model server on this machine).
func ProviderKind(p LLMProvider) string {
	d := providerDefaultsMap[p]
	switch {
	case d.cli:
		return "cli"
	case d.noAPIKey:
		return "local"
	}
	return "api"
}

// ProviderDefaultModel is the model a provider uses when $DIFFSTUDY_MODEL is
// unset. For CLIs it is a placeholder for "the CLI's own default"; API and
// local providers have none.
func ProviderDefaultModel(p LLMProvider) string {
	return providerDefaultsMap[p].model
}

// ProviderBaseURL is $DIFFSTUDY_BASE_URL, else the provider's own (local servers only).
func ProviderBaseURL(p LLMProvider) string {
	if v := os.Getenv("DIFFSTUDY_BASE_URL"); v != "" {
		return v
	}
	return providerDefaultsMap[p].baseURL
}

// resolvedModels holds the models picked for API and local providers with no
// model set, by ResolvedModelKey.
var resolvedModels sync.Map

// ResolvedModelKey identifies a provider, server and key for RememberResolvedModel.
func ResolvedModelKey(c Config) string {
	return string(c.Provider) + "\x00" + c.BaseURL + "\x00" + c.APIKey
}

// RememberResolvedModel records the model picked for c, for EffectiveModel.
func RememberResolvedModel(c Config, model string) {
	resolvedModels.Store(ResolvedModelKey(c), model)
}

// EffectiveModel is the model a run uses: the configured one, else the one
// already picked from the provider's list, else "".
func EffectiveModel(c Config) string {
	if c.Model != "" {
		return c.Model
	}
	if v, ok := resolvedModels.Load(ResolvedModelKey(c)); ok {
		return v.(string)
	}
	return ""
}

// ModelLabel is provider/model, or just the provider before a model has been picked.
func ModelLabel(c Config) string {
	if model := EffectiveModel(c); model != "" {
		return string(c.Provider) + "/" + model
	}
	return string(c.Provider)
}

var safeModelName = regexp.MustCompile(`^[A-Za-z0-9][\w.:/@\-\[\]=,]{0,199}$`)

// IsSafeModelName reports whether model can be passed to a CLI as one
// argument: one that looks like a flag could change what the CLI does.
func IsSafeModelName(model string) bool {
	return safeModelName.MatchString(model)
}

// ExplicitCLIModel is the model to pass to a CLI, or "" to leave the CLI on
// its own default.
func ExplicitCLIModel(c Config) string {
	model := strings.TrimSpace(c.Model)
	if model == "" || model == providerDefaultsMap[c.Provider].model || !IsSafeModelName(model) {
		return ""
	}
	return model
}

// effortLevels are the thinking levels each provider accepts, in increasing
// order. Providers not listed take none: Cursor bakes it into the model id,
// and the API clients send a fixed temperature that reasoning models reject.
var effortLevels = map[LLMProvider][]string{
	ProviderClaude:      {"low", "medium", "high", "xhigh", "max"},
	ProviderCodex:       {"minimal", "low", "medium", "high", "xhigh", "ultra", "max"},
	ProviderAntigravity: {"low", "medium", "high", "xhigh", "max"},
	ProviderPi:          {"off", "minimal", "low", "medium", "high", "xhigh", "max"},
}

// EffortLevels lists the provider's thinking levels, or nil when it takes none.
func EffortLevels(p LLMProvider) []string {
	return effortLevels[p]
}

var codexEffortToken = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// ExplicitEffort is the thinking level to pass, or "" when unset or the
// provider cannot take it. Codex validates catalog levels itself.
func ExplicitEffort(c Config) string {
	effort := strings.TrimSpace(c.Effort)
	if (c.Provider == ProviderCodex && codexEffortToken.MatchString(effort)) || slices.Contains(effortLevels[c.Provider], effort) {
		return effort
	}
	return ""
}

// ModelCacheIdentity identifies the effective settings that can change an answer.
func ModelCacheIdentity(c Config) string {
	data, _ := json.Marshal([]any{c.Provider, EffectiveModel(c), ExplicitEffort(c), c.BaseURL, strconv.FormatFloat(c.Temperature, 'g', -1, 64), c.MaxTokens, c.APIKey})
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

// ShellOwnedKeys lists which of keys the user's shell sets.
func ShellOwnedKeys(keys []string) []string {
	configMu.Lock()
	defer configMu.Unlock()
	out := []string{}
	for _, k := range keys {
		if shellOwns(k) {
			out = append(out, k)
		}
	}
	return out
}

func shellOwns(key string) bool {
	current := os.Getenv(key)
	return current != "" && valuesLoadedFromConfigFile[key] != current
}

func applySavedConfigLocked(set map[string]string, remove []string) []string {
	provider := set["DIFFSTUDY_LLM_PROVIDER"]
	providerOverridden := provider != "" && shellOwns("DIFFSTUDY_LLM_PROVIDER") && os.Getenv("DIFFSTUDY_LLM_PROVIDER") != provider
	forOtherProvider := func(key string) bool {
		return providerOverridden && slices.Contains(providerOptionKeys, key)
	}
	overridden := []string{}
	for k, v := range set {
		if forOtherProvider(k) {
			continue
		}
		if shellOwns(k) {
			if os.Getenv(k) != v {
				overridden = append(overridden, k)
			}
			continue
		}
		_ = os.Setenv(k, v)
		valuesLoadedFromConfigFile[k] = v
	}
	for _, k := range remove {
		if forOtherProvider(k) {
			continue
		}
		if shellOwns(k) {
			overridden = append(overridden, k)
			continue
		}
		_ = os.Unsetenv(k)
		delete(valuesLoadedFromConfigFile, k)
	}
	sort.Strings(overridden)
	return overridden
}

func IsLLMAvailable(c Config) bool {
	if c.Err != nil {
		return false
	}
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
