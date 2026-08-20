package config

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// ConfigFileName is where DiffStudy keeps its settings; LegacyConfigFileName is
// the pre-rename location, still read so upgrading does not silently drop a
// user's provider, model, base URL, temperature, or token limit.
const (
	ConfigFileName       = ".diffstudy"
	LegacyConfigFileName = ".difflearn"

	currentEnvPrefix = "DIFFSTUDY_"
	legacyEnvPrefix  = "DIFFLEARN_"
)

var legacyNotice sync.Once

// noteLegacySetting prints one concise deprecation notice per process. Only
// names are printed: a value can be a path, an origin, or a credential.
func noteLegacySetting() {
	legacyNotice.Do(func() {
		fmt.Fprintln(os.Stderr,
			"Note: DiffStudy is reading deprecated DiffLearn settings. "+
				"Rename DIFFLEARN_* variables to DIFFSTUDY_* and ~/.difflearn to ~/.diffstudy; "+
				"the old names will stop working in a future release.")
	})
}

// getenvCompat reads a DIFFSTUDY_* variable, falling back to its DIFFLEARN_*
// alias. The new name always wins; an empty value counts as unset so that
// DIFFSTUDY_MODEL= does not mask a still-configured DIFFLEARN_MODEL.
func getenvCompat(name string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	if !strings.HasPrefix(name, currentEnvPrefix) {
		return ""
	}
	legacy := legacyEnvPrefix + strings.TrimPrefix(name, currentEnvPrefix)
	if v := os.Getenv(legacy); v != "" {
		noteLegacySetting()
		return v
	}
	return ""
}

// ConfigFilePaths returns the current and pre-rename config file locations.
func ConfigFilePaths() (current string, legacy string) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", ""
	}
	return filepath.Join(home, ConfigFileName), filepath.Join(home, LegacyConfigFileName)
}

// MigrateLegacyConfigFile copies ~/.difflearn to ~/.diffstudy when only the
// legacy file exists. The original is left in place so a downgrade keeps
// working, and the mode is carried over because the file can hold API keys.
func MigrateLegacyConfigFile() (bool, error) {
	current, legacy := ConfigFilePaths()
	if current == "" {
		return false, fmt.Errorf("could not determine home directory")
	}

	info, err := os.Stat(legacy)
	if err != nil {
		return false, nil
	}
	if _, err := os.Stat(current); err == nil {
		return false, nil
	}

	data, err := os.ReadFile(legacy)
	if err != nil {
		return false, err
	}
	if err := os.WriteFile(current, data, info.Mode().Perm()); err != nil {
		return false, err
	}
	return true, nil
}

type LLMProvider string

const (
	ProviderOpenAI    LLMProvider = "openai"
	ProviderAnthropic LLMProvider = "anthropic"
	ProviderGoogle    LLMProvider = "google"
	ProviderOllama    LLMProvider = "ollama"
	ProviderLMStudio  LLMProvider = "lmstudio"
	ProviderGeminiCLI LLMProvider = "gemini-cli"
	ProviderClaude    LLMProvider = "claude-code"
	ProviderCodex     LLMProvider = "codex"
	ProviderCursor    LLMProvider = "cursor-cli"
)

type Config struct {
	Provider    LLMProvider
	Model       string
	APIKey      string
	BaseURL     string
	Temperature float64
	MaxTokens   int
	UseCLI      bool
}

type providerDefaults struct {
	model     string
	envKey    string
	cli       bool
	command   string
	baseURL   string
	noAPIKey  bool
	authCmd   []string
	authHint  []string
	authCheck []string
}

var providerDefaultsMap = map[LLMProvider]providerDefaults{
	ProviderOpenAI:    {model: "gpt-4o", envKey: "OPENAI_API_KEY"},
	ProviderAnthropic: {model: "claude-sonnet-4-20250514", envKey: "ANTHROPIC_API_KEY"},
	ProviderGoogle:    {model: "gemini-2.0-flash", envKey: "GOOGLE_AI_API_KEY"},
	ProviderOllama:    {model: "llama3.2", noAPIKey: true, baseURL: "http://localhost:11434/v1"},
	ProviderLMStudio:  {model: "local-model", noAPIKey: true, baseURL: "http://localhost:1234/v1"},
	ProviderGeminiCLI: {model: "gemini", cli: true, command: "gemini", authCmd: []string{"gemini"}},
	ProviderClaude:    {model: "claude", cli: true, command: "claude", authCmd: []string{"claude"}},
	ProviderCodex:     {model: "codex", cli: true, command: "codex", authCmd: []string{"codex", "login"}, authCheck: []string{"codex", "login", "status"}},
	ProviderCursor:    {model: "cursor", cli: true, command: "agent", authCmd: []string{"agent", "login"}, authCheck: []string{"agent", "status"}},
}

func parseConfigFile(path string) map[string]string {
	f, err := os.Open(path)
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

// loadConfigFromFile reads ~/.diffstudy, falling back per key to ~/.difflearn.
//
// Both files are merged rather than taking only the first one found: a fresh
// wizard run writes only the settings it asked about, so a user with both files
// would otherwise lose whichever keys live only in the legacy file.
func loadConfigFromFile() map[string]string {
	current, legacy := ConfigFilePaths()
	if current == "" {
		return map[string]string{}
	}

	legacyValues := parseConfigFile(legacy)
	currentValues := parseConfigFile(current)

	usedLegacy := false
	out := map[string]string{}
	for k, v := range legacyValues {
		out[k] = v
		if _, ok := currentValues[k]; !ok {
			usedLegacy = true
		}
	}
	for k, v := range currentValues {
		out[k] = v
	}

	if usedLegacy {
		noteLegacySetting()
	}
	return out
}

func LoadConfig() Config {
	fileCfg := loadConfigFromFile()
	for k, v := range fileCfg {
		if os.Getenv(k) == "" {
			_ = os.Setenv(k, v)
		}
	}

	provider := LLMProvider(getenvCompat("DIFFSTUDY_LLM_PROVIDER"))
	if provider == "" {
		provider = DetectProvider()
	}
	if provider == "" {
		provider = ProviderOpenAI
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

	temp, _ := strconv.ParseFloat(defaultStr(getenvCompat("DIFFSTUDY_TEMPERATURE"), "0.3"), 64)
	maxTokens, _ := strconv.Atoi(defaultStr(getenvCompat("DIFFSTUDY_MAX_TOKENS"), "4096"))
	baseURL := getenvCompat("DIFFSTUDY_BASE_URL")
	if baseURL == "" {
		baseURL = d.baseURL
	}

	return Config{
		Provider:    provider,
		Model:       defaultStr(getenvCompat("DIFFSTUDY_MODEL"), d.model),
		APIKey:      apiKey,
		BaseURL:     baseURL,
		Temperature: temp,
		MaxTokens:   maxTokens,
		UseCLI:      d.cli,
	}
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

func DetectCLIProvider() LLMProvider {
	if IsCLIAvailable("gemini") {
		return ProviderGeminiCLI
	}
	if IsCLIAvailable("claude") {
		return ProviderClaude
	}
	if IsCLIAvailable("codex") {
		return ProviderCodex
	}
	if IsCursorAgentAvailable() {
		return ProviderCursor
	}
	return ""
}

func IsCLIAvailable(command string) bool {
	_, err := exec.LookPath(command)
	return err == nil
}

func IsCursorAgentAvailable() bool {
	if !IsCLIAvailable("agent") {
		return false
	}
	cmd := exec.Command("agent", "--version")
	b, err := cmd.CombinedOutput()
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(b)), "cursor")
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
