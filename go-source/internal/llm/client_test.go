package llm

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"diffstudy-go/internal/config"
)

func TestHarnessArgsCarryModelAndThinking(t *testing.T) {
	cases := []struct {
		cfg  config.Config
		want []string
	}{
		{config.Config{Provider: config.ProviderClaude, Model: "claude"}, []string{"-p", "--tools", "Read,Glob,Grep", "--no-session-persistence"}},
		{config.Config{Provider: config.ProviderClaude, Model: "opus", Effort: "high"}, []string{"-p", "--tools", "Read,Glob,Grep", "--no-session-persistence", "--model", "opus", "--effort", "high"}},
		{config.Config{Provider: config.ProviderCodex, Model: "gpt-6.2-sol", Effort: "low"}, []string{"exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--model", "gpt-6.2-sol", "-c", `model_reasoning_effort="low"`, "-"}},
		{config.Config{Provider: config.ProviderCursor, Model: "composer-2.5", Effort: "high"}, []string{"-p", "--trust", "--mode", "ask", "--model", "composer-2.5"}},
		{config.Config{Provider: config.ProviderCursor, Model: "--force"}, []string{"-p", "--trust", "--mode", "ask"}},
		{config.Config{Provider: config.ProviderAntigravity, Model: "gemini-4-neon", Effort: "turbo"}, []string{"--disable-slash-commands", "--output-format", "text", "--model", "gemini-4-neon"}},
	}
	for _, c := range cases {
		if got := harnessArgs(c.cfg); strings.Join(got, " ") != strings.Join(c.want, " ") {
			t.Errorf("%s %q/%q: got %q", c.cfg.Provider, c.cfg.Model, c.cfg.Effort, got)
		}
	}
}

func TestAPIErrorReadsTheProviderMessage(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   string
	}{
		{401, `{"error":{"message":"Incorrect API key provided: test.","type":"invalid_request_error"}}`, "401 Incorrect API key provided: test."},
		{429, `{"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}`, "429 Rate limited"},
		{500, "upstream exploded\n", "500 upstream exploded"},
		{503, "", "503 Service Unavailable"},
	}
	for _, c := range cases {
		if got := apiError(c.status, []byte(c.body)).Error(); got != c.want {
			t.Fatalf("apiError(%d, %q) = %q, want %q", c.status, c.body, got, c.want)
		}
	}
}

// The OpenAI and Anthropic providers honor OPENAI_BASE_URL and
// ANTHROPIC_BASE_URL, as the TypeScript SDKs do, so a proxy or gateway works
// with either build.
func TestProvidersUseTheSDKBaseURLVariables(t *testing.T) {
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path+" "+r.Header.Get("Authorization")+r.Header.Get("x-api-key"))
		if strings.HasSuffix(r.URL.Path, "/messages") {
			fmt.Fprint(w, `{"content":[{"text":"from anthropic"}]}`)
			return
		}
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"from openai"}}]}`)
	}))
	defer server.Close()

	t.Setenv("OPENAI_BASE_URL", " "+server.URL+"/proxy/v1/ ")
	t.Setenv("ANTHROPIC_BASE_URL", server.URL+"/gateway")
	messages := []ChatMessage{{Role: "user", Content: "hi"}}

	openai, err := NewClient(config.Config{Provider: config.ProviderOpenAI, APIKey: "sk-test", Model: "m"}).Chat(messages)
	if err != nil || openai.Content != "from openai" {
		t.Fatalf("openai: %+v, %v", openai, err)
	}
	anthropic, err := NewClient(config.Config{Provider: config.ProviderAnthropic, APIKey: "ak-test", Model: "m"}).Chat(messages)
	if err != nil || anthropic.Content != "from anthropic" {
		t.Fatalf("anthropic: %+v, %v", anthropic, err)
	}
	want := []string{"/proxy/v1/chat/completions Bearer sk-test", "/gateway/v1/messages ak-test"}
	if strings.Join(paths, "|") != strings.Join(want, "|") {
		t.Fatalf("requests = %q, want %q", paths, want)
	}
}

func TestSDKBaseURLFallsBackToThePublicAPI(t *testing.T) {
	t.Setenv("OPENAI_BASE_URL", "   ")
	if got := joinURL(sdkBaseURL("OPENAI_BASE_URL", "https://api.openai.com/v1"), "/chat/completions"); got != "https://api.openai.com/v1/chat/completions" {
		t.Fatalf("got %q", got)
	}
}

// Anthropic requests carry the configured temperature, as the TypeScript client sends.
func TestAnthropicSendsTemperature(t *testing.T) {
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		fmt.Fprint(w, `{"content":[{"text":"ok"}]}`)
	}))
	defer server.Close()
	t.Setenv("ANTHROPIC_BASE_URL", server.URL)
	cfg := config.Config{Provider: config.ProviderAnthropic, APIKey: "ak", Model: "m", Temperature: 0.3}
	if _, err := NewClient(cfg).Chat([]ChatMessage{{Role: "user", Content: "hi"}}); err != nil {
		t.Fatal(err)
	}
	if body["temperature"] != 0.3 {
		t.Fatalf("temperature = %v, want 0.3", body["temperature"])
	}
}

// With no model set, a local server's first listed model is used, and
// OpenAI's reasoning models get max_completion_tokens instead of
// temperature and max_tokens.
func TestAPIModelIsPickedFromTheListAndReasoningModelsSkipTemperature(t *testing.T) {
	var payloads []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			fmt.Fprint(w, `{"data":[{"id":"nomic-embed-text"},{"id":"qwen3:8b"},{"id":"llama3.2"}]}`)
			return
		}
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		payloads = append(payloads, payload)
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	defer server.Close()
	t.Setenv("OPENAI_BASE_URL", server.URL+"/v1")
	messages := []ChatMessage{{Role: "user", Content: "hi"}}

	local := config.Config{Provider: config.ProviderOllama, APIKey: "local", BaseURL: server.URL + "/v1", MaxTokens: 100}
	if _, err := NewClient(local).Chat(messages); err != nil {
		t.Fatal(err)
	}
	if payloads[0]["model"] != "qwen3:8b" || config.ModelLabel(local) != "ollama/qwen3:8b" {
		t.Fatalf("model = %v, label = %q", payloads[0]["model"], config.ModelLabel(local))
	}
	if _, err := NewClient(config.Config{Provider: config.ProviderOpenAI, APIKey: "sk", Model: "gpt-5.2", MaxTokens: 900, Temperature: 0.3}).Chat(messages); err != nil {
		t.Fatal(err)
	}
	if p := payloads[1]; p["max_completion_tokens"] != float64(900) || p["temperature"] != nil || p["max_tokens"] != nil {
		t.Fatalf("reasoning payload = %v", p)
	}
}
