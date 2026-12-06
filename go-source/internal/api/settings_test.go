package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/harness"
)

func settingsHandler(hostname string, calls *[]config.LLMProvider) http.Handler {
	return NewHandler(Options{
		RepoPath:  "../..",
		Hostname:  hostname,
		Harnesses: func(bool) []harness.Snapshot { return nil },
		Models: func(provider config.LLMProvider) harness.ModelList {
			*calls = append(*calls, provider)
			return harness.ModelList{Models: []harness.ModelOption{{ID: "composer-2.5", Default: true}}, Source: "cli"}
		},
	})
}

type settingsReply struct {
	Warning   string `json:"warning"`
	Provider  string `json:"provider"`
	Model     string `json:"model"`
	Effort    string `json:"effort"`
	Editable  bool   `json:"editable"`
	Providers []struct {
		ID      string   `json:"id"`
		Kind    string   `json:"kind"`
		Efforts []string `json:"efforts"`
	} `json:"providers"`
}

func TestSettingsSaveAndApply(t *testing.T) {
	for _, key := range settingsKeys {
		t.Setenv(key, "")
		os.Unsetenv(key)
	}
	var calls []config.LLMProvider
	handler := settingsHandler("127.0.0.1", &calls)

	got := decode[settingsReply](t, call(t, handler, "GET", "/settings", nil).Data)
	if !got.Editable || len(got.Providers) != len(config.LLMProviders) {
		t.Fatalf("GET /settings: %+v", got)
	}
	for _, p := range got.Providers {
		if p.ID == "cursor-cli" && (p.Kind != "cli" || p.Efforts != nil) {
			t.Errorf("cursor takes no thinking level: %+v", p)
		}
	}

	saved := call(t, handler, "POST", "/settings", map[string]string{"provider": "claude-code", "model": "opus", "effort": "high"})
	reply := decode[settingsReply](t, saved.Data)
	if saved.Code != 200 || reply.Provider != "claude-code" || reply.Model != "opus" || reply.Effort != "high" {
		t.Fatalf("POST /settings: %s", saved.Body)
	}
	file, _ := os.ReadFile(filepath.Join(config.DiffStudyHome(), "config"))
	for _, want := range []string{"DIFFSTUDY_LLM_PROVIDER=claude-code", "DIFFSTUDY_MODEL=opus", "DIFFSTUDY_EFFORT=high"} {
		if !strings.Contains(string(file), want) {
			t.Errorf("config file lacks %s:\n%s", want, file)
		}
	}

	cleared := decode[settingsReply](t, call(t, handler, "POST", "/settings", map[string]string{"provider": "cursor-cli"}).Data)
	file, _ = os.ReadFile(filepath.Join(config.DiffStudyHome(), "config"))
	if cleared.Model != "" || cleared.Effort != "" || strings.Contains(string(file), "DIFFSTUDY_MODEL") || strings.Contains(string(file), "DIFFSTUDY_EFFORT") {
		t.Errorf("an empty model and effort go back to the defaults: %+v\n%s", cleared, file)
	}

	for _, bad := range []map[string]string{{"provider": "nope"}, {"provider": "codex", "model": "--yolo"}, {"provider": "cursor-cli", "effort": "high"}} {
		if got := call(t, handler, "POST", "/settings", bad); got.Code != 400 {
			t.Errorf("POST %v: code %d", bad, got.Code)
		}
	}
}

func TestSettingsLockedOffLoopback(t *testing.T) {
	var calls []config.LLMProvider
	handler := settingsHandler("0.0.0.0", &calls)
	if got := call(t, handler, "POST", "/settings", map[string]string{"provider": "claude-code"}); got.Code != 403 {
		t.Errorf("POST off loopback: code %d", got.Code)
	}
	if got := decode[settingsReply](t, call(t, handler, "GET", "/settings", nil).Data); got.Editable {
		t.Error("settings must not be editable off loopback")
	}
	if got := call(t, handler, "GET", "/models?provider=cursor-cli", nil); got.Code != 403 || len(calls) != 0 {
		t.Errorf("a subscription CLI catalog off loopback: code %d, calls %v", got.Code, calls)
	}
	if got := call(t, handler, "GET", "/models?provider=ollama", nil); got.Code != 200 || len(calls) != 1 {
		t.Errorf("a local model catalog off loopback: code %d, calls %v", got.Code, calls)
	}
}

func TestModelsAreListedAndCached(t *testing.T) {
	var calls []config.LLMProvider
	handler := settingsHandler("127.0.0.1", &calls)
	list := decode[harness.ModelList](t, call(t, handler, "GET", "/models?provider=cursor-cli", nil).Data)
	if len(list.Models) != 1 || list.Models[0].ID != "composer-2.5" || !list.Models[0].Default {
		t.Fatalf("GET /models: %+v", list)
	}
	call(t, handler, "GET", "/models?provider=cursor-cli", nil)
	if len(calls) != 1 {
		t.Errorf("a second request should be cached: %v", calls)
	}
	call(t, handler, "GET", "/models?provider=cursor-cli&refresh=1", nil)
	if len(calls) != 2 {
		t.Errorf("refresh=1 lists again: %v", calls)
	}
	if got := call(t, handler, "GET", "/models?provider=nope", nil); got.Code != 400 {
		t.Errorf("unknown provider: code %d", got.Code)
	}
}

func TestModelsReadKeysSavedInTheConfigFile(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOME", t.TempDir())
	t.Setenv("OPENAI_API_KEY", "")
	os.Unsetenv("OPENAI_API_KEY")
	var auth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		w.Write([]byte(`{"data":[{"id":"gpt-5.2","created":1}]}`))
	}))
	defer server.Close()
	t.Setenv("OPENAI_BASE_URL", server.URL)
	if err := os.WriteFile(config.ConfigFilePath(), []byte("OPENAI_API_KEY=sk-from-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	handler := NewHandler(Options{RepoPath: "../..", Hostname: "127.0.0.1", Harnesses: func(bool) []harness.Snapshot { return nil }})
	list := decode[harness.ModelList](t, call(t, handler, "GET", "/models?provider=openai", nil).Data)
	if list.Error != "" || len(list.Models) != 1 || auth != "Bearer sk-from-file" {
		t.Errorf("the first /models should use the saved key: %+v, auth %q", list, auth)
	}
}

func TestSettingsRespectPinnedProviderAndSupportUltra(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOME", t.TempDir())
	t.Setenv("DIFFSTUDY_LLM_PROVIDER", "codex")
	t.Setenv("DIFFSTUDY_MODEL", "")
	t.Setenv("DIFFSTUDY_EFFORT", "")
	var calls []config.LLMProvider
	handler := settingsHandler("127.0.0.1", &calls)
	saved := call(t, handler, "POST", "/settings", map[string]string{"provider": "claude-code", "model": "opus", "effort": "max"})
	reply := decode[settingsReply](t, saved.Data)
	if reply.Provider != "codex" || reply.Model != "" || reply.Effort != "" || !strings.Contains(reply.Warning, "DIFFSTUDY_LLM_PROVIDER") {
		t.Fatalf("pinned provider: %s", saved.Body)
	}
	data, err := os.ReadFile(config.ConfigFilePath())
	if err != nil || !strings.Contains(string(data), "DIFFSTUDY_MODEL=opus") {
		t.Fatalf("saved model for Claude: %s %v", data, err)
	}

	saved = call(t, handler, "POST", "/settings", map[string]string{"provider": "codex", "model": "gpt-6.2-sol", "effort": "ultra"})
	reply = decode[settingsReply](t, saved.Data)
	if reply.Provider != "codex" || reply.Model != "gpt-6.2-sol" || reply.Effort != "ultra" || config.ExplicitEffort(config.LoadConfig()) != "ultra" {
		t.Fatalf("Codex ultra: %s", saved.Body)
	}
}

func TestConcurrentSettingsSavesAndReads(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOME", t.TempDir())
	for _, key := range settingsKeys {
		t.Setenv(key, "")
	}
	var calls []config.LLMProvider
	handler := settingsHandler("127.0.0.1", &calls)

	var workers sync.WaitGroup
	for _, values := range []map[string]string{
		{"provider": "codex", "model": "codex-custom", "effort": "ultra"},
		{"provider": "claude-code", "model": "opus", "effort": "max"},
	} {
		workers.Add(1)
		go func(values map[string]string) {
			defer workers.Done()
			for i := 0; i < 12; i++ {
				got := call(t, handler, "POST", "/settings", values)
				reply := decode[settingsReply](t, got.Data)
				if got.Code != 200 || reply.Provider != values["provider"] || reply.Model != values["model"] || reply.Effort != values["effort"] {
					t.Errorf("concurrent POST: %s", got.Body)
				}
				config.HarnessEnv()
				call(t, handler, "GET", "/status", nil)
			}
		}(values)
	}
	workers.Wait()
	effective := config.LoadConfig()
	data, err := os.ReadFile(config.ConfigFilePath())
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"DIFFSTUDY_LLM_PROVIDER=" + string(effective.Provider), "DIFFSTUDY_MODEL=" + effective.Model, "DIFFSTUDY_EFFORT=" + effective.Effort} {
		if !strings.Contains(string(data), want+"\n") {
			t.Errorf("saved config and running config disagree: need %q in %s", want, data)
		}
	}
}
