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

// clearConfigEnv isolates a test from the ambient environment and from the
// variables LoadConfig exports out of a config file.
func clearConfigEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{
		"DIFFSTUDY_LLM_PROVIDER", "DIFFLEARN_LLM_PROVIDER",
		"DIFFSTUDY_MODEL", "DIFFLEARN_MODEL",
		"DIFFSTUDY_BASE_URL", "DIFFLEARN_BASE_URL",
		"DIFFSTUDY_TEMPERATURE", "DIFFLEARN_TEMPERATURE",
		"DIFFSTUDY_MAX_TOKENS", "DIFFLEARN_MAX_TOKENS",
		"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_AI_API_KEY",
	} {
		t.Setenv(name, "")
	}
}

// A DiffLearn user upgrading to DiffStudy keeps whatever they had configured;
// silently falling back to the built-in defaults would point them at a provider
// they never chose, or at a model they are not paying for.
func TestLegacyEnvVariablesStillApply(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("DIFFLEARN_LLM_PROVIDER", "ollama")
	t.Setenv("DIFFLEARN_MODEL", "llama-legacy")
	t.Setenv("DIFFLEARN_BASE_URL", "http://legacy.local/v1")
	t.Setenv("DIFFLEARN_TEMPERATURE", "0.9")
	t.Setenv("DIFFLEARN_MAX_TOKENS", "2048")

	cfg := LoadConfig()
	if cfg.Provider != ProviderOllama {
		t.Fatalf("expected provider ollama, got %s", cfg.Provider)
	}
	if cfg.Model != "llama-legacy" {
		t.Fatalf("expected model llama-legacy, got %s", cfg.Model)
	}
	if cfg.BaseURL != "http://legacy.local/v1" {
		t.Fatalf("expected legacy base url, got %s", cfg.BaseURL)
	}
	if cfg.Temperature != 0.9 {
		t.Fatalf("expected temperature 0.9, got %v", cfg.Temperature)
	}
	if cfg.MaxTokens != 2048 {
		t.Fatalf("expected max tokens 2048, got %d", cfg.MaxTokens)
	}
}

func TestCurrentEnvWinsOverLegacy(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("DIFFLEARN_MODEL", "old-model")
	t.Setenv("DIFFSTUDY_MODEL", "new-model")
	t.Setenv("DIFFLEARN_LLM_PROVIDER", "ollama")

	if cfg := LoadConfig(); cfg.Model != "new-model" {
		t.Fatalf("expected new-model, got %s", cfg.Model)
	}
}

// An exported-but-empty variable is a common shell accident. Treating it as set
// would mask a still-working legacy value.
func TestEmptyCurrentEnvDoesNotMaskLegacy(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("DIFFSTUDY_MODEL", "")
	t.Setenv("DIFFLEARN_MODEL", "legacy-model")
	t.Setenv("DIFFLEARN_LLM_PROVIDER", "ollama")

	if cfg := LoadConfig(); cfg.Model != "legacy-model" {
		t.Fatalf("expected legacy-model, got %s", cfg.Model)
	}
}

func TestLoadConfigFromLegacyDotfile(t *testing.T) {
	clearConfigEnv(t)
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)

	content := "DIFFLEARN_LLM_PROVIDER=ollama\nDIFFLEARN_MODEL=llama-from-legacy-file\n"
	if err := os.WriteFile(filepath.Join(tmpHome, LegacyConfigFileName), []byte(content), 0o600); err != nil {
		t.Fatalf("write legacy config: %v", err)
	}

	cfg := LoadConfig()
	if cfg.Provider != ProviderOllama {
		t.Fatalf("expected provider ollama, got %s", cfg.Provider)
	}
	if cfg.Model != "llama-from-legacy-file" {
		t.Fatalf("expected model from legacy file, got %s", cfg.Model)
	}
}

// The wizard writes only the settings it asked about, so a user who reconfigures
// one value under the new name must not lose the rest of the legacy file.
func TestConfigFilesAreMergedPerKey(t *testing.T) {
	clearConfigEnv(t)
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)

	legacy := "DIFFSTUDY_LLM_PROVIDER=ollama\nDIFFSTUDY_MODEL=old-model\nDIFFSTUDY_MAX_TOKENS=2048\n"
	if err := os.WriteFile(filepath.Join(tmpHome, LegacyConfigFileName), []byte(legacy), 0o600); err != nil {
		t.Fatalf("write legacy config: %v", err)
	}
	current := "DIFFSTUDY_MODEL=new-model\n"
	if err := os.WriteFile(filepath.Join(tmpHome, ConfigFileName), []byte(current), 0o600); err != nil {
		t.Fatalf("write current config: %v", err)
	}

	cfg := LoadConfig()
	if cfg.Model != "new-model" {
		t.Fatalf("expected the current file to win, got %s", cfg.Model)
	}
	if cfg.Provider != ProviderOllama {
		t.Fatalf("expected provider from the legacy file, got %s", cfg.Provider)
	}
	if cfg.MaxTokens != 2048 {
		t.Fatalf("expected max tokens from the legacy file, got %d", cfg.MaxTokens)
	}
}

func TestMigrateLegacyConfigFile(t *testing.T) {
	t.Run("copies the legacy file and keeps its mode", func(t *testing.T) {
		tmpHome := t.TempDir()
		t.Setenv("HOME", tmpHome)
		legacyPath := filepath.Join(tmpHome, LegacyConfigFileName)
		content := "DIFFSTUDY_LLM_PROVIDER=openai\n"
		if err := os.WriteFile(legacyPath, []byte(content), 0o600); err != nil {
			t.Fatalf("write legacy config: %v", err)
		}

		migrated, err := MigrateLegacyConfigFile()
		if err != nil {
			t.Fatalf("migrate: %v", err)
		}
		if !migrated {
			t.Fatalf("expected a migration to happen")
		}

		info, err := os.Stat(filepath.Join(tmpHome, ConfigFileName))
		if err != nil {
			t.Fatalf("stat migrated config: %v", err)
		}
		// The file can hold an API key, so it must not widen to 0644.
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected mode 0600, got %v", perm)
		}
		data, err := os.ReadFile(filepath.Join(tmpHome, ConfigFileName))
		if err != nil {
			t.Fatalf("read migrated config: %v", err)
		}
		if string(data) != content {
			t.Fatalf("expected the contents to be copied verbatim, got %q", string(data))
		}
		// Left in place so downgrading keeps working.
		if _, err := os.Stat(legacyPath); err != nil {
			t.Fatalf("expected the legacy file to remain: %v", err)
		}
	})

	t.Run("leaves an existing config untouched", func(t *testing.T) {
		tmpHome := t.TempDir()
		t.Setenv("HOME", tmpHome)
		if err := os.WriteFile(filepath.Join(tmpHome, LegacyConfigFileName), []byte("DIFFSTUDY_MODEL=old\n"), 0o600); err != nil {
			t.Fatalf("write legacy config: %v", err)
		}
		if err := os.WriteFile(filepath.Join(tmpHome, ConfigFileName), []byte("DIFFSTUDY_MODEL=new\n"), 0o600); err != nil {
			t.Fatalf("write current config: %v", err)
		}

		migrated, err := MigrateLegacyConfigFile()
		if err != nil {
			t.Fatalf("migrate: %v", err)
		}
		if migrated {
			t.Fatalf("expected no migration when a config already exists")
		}

		data, err := os.ReadFile(filepath.Join(tmpHome, ConfigFileName))
		if err != nil {
			t.Fatalf("read config: %v", err)
		}
		if string(data) != "DIFFSTUDY_MODEL=new\n" {
			t.Fatalf("expected the existing config to be untouched, got %q", string(data))
		}
	})

	t.Run("is a no-op for a fresh install", func(t *testing.T) {
		tmpHome := t.TempDir()
		t.Setenv("HOME", tmpHome)

		migrated, err := MigrateLegacyConfigFile()
		if err != nil {
			t.Fatalf("migrate: %v", err)
		}
		if migrated {
			t.Fatalf("expected no migration with nothing to migrate")
		}
		if _, err := os.Stat(filepath.Join(tmpHome, ConfigFileName)); !os.IsNotExist(err) {
			t.Fatalf("expected no config file to be created")
		}
	})
}

