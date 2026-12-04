package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadConfigFromEnv(t *testing.T) {
	t.Setenv("DIFFSTUDY_LLM_PROVIDER", "openai")
	t.Setenv("OPENAI_API_KEY", "test-key")
	t.Setenv("DIFFSTUDY_MODEL", "gpt-test")
	t.Setenv("DIFFSTUDY_TEMPERATURE", "0.7")
	t.Setenv("DIFFSTUDY_MAX_TOKENS", "1024")

	cfg := LoadConfig()
	if cfg.Provider != ProviderOpenAI {
		t.Fatalf("expected provider openai, got %s", cfg.Provider)
	}
	if cfg.APIKey != "test-key" {
		t.Fatalf("expected api key from env")
	}
	if cfg.Model != "gpt-test" {
		t.Fatalf("expected model gpt-test, got %s", cfg.Model)
	}
	if !IsLLMAvailable(cfg) {
		t.Fatalf("expected llm to be available")
	}
}

func TestLoadConfigFromDotfile(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)
	t.Setenv("DIFFSTUDY_HOME", "")
	t.Setenv("DIFFSTUDY_LLM_PROVIDER", "")
	t.Setenv("OPENAI_API_KEY", "")
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("GOOGLE_AI_API_KEY", "")
	t.Setenv("DIFFSTUDY_MODEL", "")

	content := "DIFFSTUDY_LLM_PROVIDER=ollama\nDIFFSTUDY_MODEL=llama3.2\n"
	if err := os.WriteFile(filepath.Join(tmpHome, ".diffstudy"), []byte(content), 0o644); err != nil {
		t.Fatalf("write .diffstudy: %v", err)
	}

	cfg := LoadConfig()
	if cfg.Provider != ProviderOllama {
		t.Fatalf("expected provider ollama, got %s", cfg.Provider)
	}
	if cfg.Model != "llama3.2" {
		t.Fatalf("expected model from file, got %s", cfg.Model)
	}
	if !IsLLMAvailable(cfg) {
		t.Fatalf("expected ollama to be treated as available")
	}
}

// An older build wrote the config as a plain ~/.diffstudy file; it must move
// into the folder (as ~/.diffstudy/config) and still load.
func TestMigratesLegacyConfigFile(t *testing.T) {
	home := filepath.Join(t.TempDir(), ".diffstudy")
	if err := os.WriteFile(home, []byte("DIFFSTUDY_LLM_PROVIDER=codex\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DIFFSTUDY_HOME", home)
	if got := DiffStudyHome(); got != home {
		t.Fatalf("DiffStudyHome() = %q", got)
	}
	if info, err := os.Stat(home); err != nil || !info.IsDir() {
		t.Fatalf("%s should now be a folder", home)
	}
	b, err := os.ReadFile(filepath.Join(home, "config"))
	if err != nil || string(b) != "DIFFSTUDY_LLM_PROVIDER=codex\n" {
		t.Fatalf("migrated config = %q (%v)", b, err)
	}
}

func TestShellOverridesNamesOnlyKeysTheShellSetsDifferently(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOME", t.TempDir())
	t.Setenv("OPENAI_API_KEY", "sk-from-shell")
	t.Setenv("DIFFSTUDY_MODEL", "llama3.2")
	t.Setenv("DIFFSTUDY_LLM_PROVIDER", "codex")
	valuesLoadedFromConfigFile["DIFFSTUDY_LLM_PROVIDER"] = "codex" // as if LoadConfig read it from the file
	t.Cleanup(func() { delete(valuesLoadedFromConfigFile, "DIFFSTUDY_LLM_PROVIDER") })

	got := ShellOverrides(map[string]string{"DIFFSTUDY_LLM_PROVIDER": "ollama", "OPENAI_API_KEY": "sk-new", "DIFFSTUDY_MODEL": "llama3.2"})
	if strings.Join(got, ",") != "OPENAI_API_KEY" {
		t.Fatalf("ShellOverrides = %v", got)
	}
	if want := "Your shell sets OPENAI_API_KEY, which wins over the config file. To use the saved setting, run: unset OPENAI_API_KEY"; FormatShellOverrides(got) != want {
		t.Errorf("FormatShellOverrides = %q", FormatShellOverrides(got))
	}
	if want := "Your shell sets DIFFSTUDY_MODEL, DIFFSTUDY_LLM_PROVIDER and OPENAI_API_KEY, which win over the config file. To use the saved settings, run: unset DIFFSTUDY_MODEL DIFFSTUDY_LLM_PROVIDER OPENAI_API_KEY"; FormatShellOverrides([]string{"DIFFSTUDY_MODEL", "DIFFSTUDY_LLM_PROVIDER", "OPENAI_API_KEY"}) != want {
		t.Error("FormatShellOverrides for three keys is wrong")
	}
	if FormatShellOverrides(nil) != "" {
		t.Error("no overrides should mean no warning")
	}
}

func TestUpdateConfigFileKeepsOtherLinesAndIsOwnerOnly(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOME", t.TempDir())
	file := ConfigFilePath()
	if err := os.WriteFile(file, []byte("# mine\nOPENAI_API_KEY=sk-1\nDIFFSTUDY_LLM_PROVIDER=openai\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := UpdateConfigFile(map[string]string{"DIFFSTUDY_LLM_PROVIDER": "codex"}, []string{"OPENAI_API_KEY"}); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(file)
	if string(b) != "# mine\nDIFFSTUDY_LLM_PROVIDER=codex\n" {
		t.Errorf("config = %q", b)
	}
	if info, _ := os.Stat(file); info.Mode().Perm() != 0o600 {
		t.Errorf("config mode = %v, want 0600", info.Mode().Perm())
	}
	if !IsKnownProvider("pi") || IsKnownProvider("gemini-cli") || !IsCLIProvider("codex") || IsCLIProvider("openai") {
		t.Error("provider lookups are wrong")
	}
}

func TestSaveProviderSelectionPreservesOptionsForSameProvider(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOME", t.TempDir())
	if _, err := UpdateConfigFile(map[string]string{
		"DIFFSTUDY_LLM_PROVIDER": "codex", "DIFFSTUDY_MODEL": "gpt-6.2-sol", "DIFFSTUDY_EFFORT": "ultra",
	}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := SaveProviderSelection("codex"); err != nil {
		t.Fatal(err)
	}
	saved := loadConfigFromFile()
	if saved["DIFFSTUDY_MODEL"] != "gpt-6.2-sol" || saved["DIFFSTUDY_EFFORT"] != "ultra" {
		t.Fatalf("reselecting Codex cleared its settings: %v", saved)
	}
	if _, err := SaveProviderSelection("claude-code"); err != nil {
		t.Fatal(err)
	}
	saved = loadConfigFromFile()
	if saved["DIFFSTUDY_LLM_PROVIDER"] != "claude-code" || saved["DIFFSTUDY_MODEL"] != "" || saved["DIFFSTUDY_EFFORT"] != "" {
		t.Fatalf("switching providers retained Codex settings: %v", saved)
	}
}

// An unknown or removed provider is an error, as the TypeScript loadConfig() throws.
func TestLoadConfigRejectsUnknownAndRemovedProviders(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("DIFFSTUDY_HOME", "")
	for provider, want := range map[string]string{
		"gemini-cli": "was removed",
		"typo-ai":    "Unknown LLM provider: typo-ai",
	} {
		t.Setenv("DIFFSTUDY_LLM_PROVIDER", provider)
		cfg := LoadConfig()
		if cfg.Err == nil || !strings.Contains(cfg.Err.Error(), want) {
			t.Errorf("%s: Err = %v, want it to contain %q", provider, cfg.Err, want)
		}
		if IsLLMAvailable(cfg) {
			t.Errorf("%s: a config with an error must not be available", provider)
		}
	}
	t.Setenv("DIFFSTUDY_LLM_PROVIDER", "ollama")
	if cfg := LoadConfig(); cfg.Err != nil {
		t.Errorf("ollama: unexpected error %v", cfg.Err)
	}
}
