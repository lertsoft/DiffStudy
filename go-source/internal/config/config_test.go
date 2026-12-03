package config

import (
	"os"
	"path/filepath"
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
