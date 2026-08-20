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

