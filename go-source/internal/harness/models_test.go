package harness

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"diffstudy-go/internal/config"
)

func TestParseCursorModels(t *testing.T) {
	out := "Available models\n\nauto - Auto (default)\ncomposer-2.5 - Composer 2.5\ngrok-4.7-low-fast - Grok 4.7 Low Fast\u200b\u200b\n"
	want := []ModelOption{
		{ID: "auto", Label: "Auto", Default: true},
		{ID: "composer-2.5", Label: "Composer 2.5"},
		{ID: "grok-4.7-low-fast", Label: "Grok 4.7 Low Fast"},
	}
	if got := ParseCursorModels(out); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

func TestParseCodexModels(t *testing.T) {
	out := `{"models":[
		{"slug":"gpt-b","display_name":"B","visibility":"list","priority":2,"supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]},
		{"slug":"hidden","visibility":"hide","priority":0},
		{"slug":"gpt-a","display_name":"A","visibility":"list","priority":1}]}`
	want := []ModelOption{
		{ID: "gpt-a", Label: "A", Default: true},
		{ID: "gpt-b", Label: "B", Efforts: []string{"low", "high"}},
	}
	if got := ParseCodexModels(out, ""); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
	if got := ParseCodexModels(out, "gpt-b"); !got[1].Default || got[0].Default {
		t.Errorf("config.toml's model is the default: %+v", got)
	}
	if got := ParseCodexModels("not json", ""); len(got) != 0 {
		t.Errorf("bad JSON: %+v", got)
	}
}

func TestParsePiModels(t *testing.T) {
	out := "provider   model                 context\nai-gw      anthropic/claude-x    1M\nlocal      glm-5                 1M\n"
	want := []ModelOption{
		{ID: "ai-gw/anthropic/claude-x", Label: "anthropic/claude-x (ai-gw)"},
		{ID: "local/glm-5", Label: "glm-5 (local)", Default: true},
	}
	if got := ParsePiModels(out, "local", "glm-5"); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

func TestParseAgyModels(t *testing.T) {
	want := []ModelOption{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}, {ID: "gemini-4-argon"}}
	if got := ParseAgyModels("Fetching available models...\n- gemini-4-neon - Gemini 4 Neon\ngemini-4-argon\n"); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

func TestParseAPIModelLists(t *testing.T) {
	openai := `{"data":[{"id":"gpt-4o","created":100},{"id":"text-embedding-3-large","created":300},{"id":"gpt-5.2","created":200},{"id":"gpt-5.2-pro","created":250},{"id":"whisper-1"}]}`
	if got := ids(ParseOpenAIModels([]byte(openai), config.ProviderOpenAI)); got != "gpt-5.2,gpt-4o" {
		t.Fatalf("openai = %s", got)
	}
	if got := ids(ParseOpenAIModels([]byte(`{"data":[{"id":"qwen3:8b"},{"id":"nomic-embed-text"},{"id":"llama3.2"}]}`), config.ProviderOllama)); got != "qwen3:8b,llama3.2" {
		t.Fatalf("ollama = %s", got)
	}
	if got := ParseAnthropicModels([]byte(`{"data":[{"id":"claude-opus-5","display_name":"Claude Opus 5"},{"id":"claude-sonnet-4"}]}`)); ids(got) != "claude-opus-5,claude-sonnet-4" || got[0].Label != "Claude Opus 5" {
		t.Fatalf("anthropic = %+v", got)
	}
	google := `{"models":[{"name":"models/gemini-3-pro-preview","supportedGenerationMethods":["generateContent"]},{"name":"models/gemini-2.5-pro","supportedGenerationMethods":["generateContent"]},{"name":"models/text-embedding-004","supportedGenerationMethods":["embedContent"]},{"name":"models/gemini-2.5-flash-image","supportedGenerationMethods":["generateContent"]}]}`
	if got := ids(ParseGoogleModels([]byte(google))); got != "gemini-2.5-pro,gemini-3-pro-preview" {
		t.Fatalf("google = %s", got)
	}
}

func TestListAPIModelsMarksTheFirstDefaultAndExplainsFailures(t *testing.T) {
	body := `{"data":[{"id":"qwen3:8b"},{"id":"llama3.2"}]}`
	status := http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
	defer server.Close()
	local := config.Config{Provider: config.ProviderOllama, APIKey: "local", BaseURL: server.URL + "/v1"}

	list := ListAPIModels(local, nil)
	if list.Source != "api" || ids(list.Models) != "qwen3:8b,llama3.2" || !list.Models[0].Default || list.Models[1].Default {
		t.Fatalf("list = %+v", list)
	}
	body = `{"data":[]}`
	if list := ListAPIModels(local, nil); !strings.Contains(list.Error, "ollama pull") {
		t.Fatalf("empty = %+v", list)
	}
	if _, err := ResolveDefaultModel(config.Config{Provider: config.ProviderLMStudio, APIKey: "local", BaseURL: server.URL + "/empty"}, nil); err == nil || !strings.Contains(err.Error(), "DIFFSTUDY_MODEL") {
		t.Fatalf("resolve with no models: %v", err)
	}
	status, body = http.StatusUnauthorized, `{"error":{"message":"Incorrect API key"}}`
	t.Setenv("OPENAI_BASE_URL", server.URL)
	if list := ListAPIModels(config.Config{Provider: config.ProviderOpenAI, APIKey: "sk-bad"}, nil); list.Error != "OpenAI API answered 401 Incorrect API key." {
		t.Fatalf("refused = %+v", list)
	}
	if list := ListAPIModels(config.Config{Provider: config.ProviderAnthropic}, nil); !strings.Contains(list.Error, "ANTHROPIC_API_KEY") {
		t.Fatalf("no key = %+v", list)
	}
	server.Close()
	if list := ListAPIModels(local, nil); list.Error != "Ollama is not running at "+local.BaseURL+"." {
		t.Fatalf("down = %+v", list)
	}
}

func TestResolveDefaultModelFollowsAReload(t *testing.T) {
	model := "old-model"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"data":[{"id":%q}]}`, model)
	}))
	defer server.Close()
	cfg := config.Config{Provider: config.ProviderLMStudio, APIKey: "local", BaseURL: server.URL}

	if got, err := ResolveDefaultModel(cfg, nil); err != nil || got != "old-model" {
		t.Fatalf("first resolve = %q, %v", got, err)
	}
	identity := config.ModelCacheIdentity(cfg)
	model = "new-model"
	if list := ListAPIModels(cfg, nil); list.Models[0].ID != "new-model" {
		t.Fatalf("reload = %+v", list)
	}
	if got, err := ResolveDefaultModel(cfg, nil); err != nil || got != "new-model" {
		t.Errorf("resolve after a reload = %q, %v", got, err)
	}
	if config.ModelCacheIdentity(cfg) == identity {
		t.Error("the cache identity should follow the reloaded default")
	}
}

func TestResolveDefaultModelSharesOneLookupPerServer(t *testing.T) {
	release := make(chan struct{})
	var mu sync.Mutex
	hits := 0
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		<-release
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer slow.Close()
	fast := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"data":[{"id":"fast-model"}]}`)
	}))
	defer fast.Close()
	slowCfg := config.Config{Provider: config.ProviderLMStudio, APIKey: "local", BaseURL: slow.URL}

	errs := make([]error, 3)
	var callers sync.WaitGroup
	for i := range errs {
		callers.Add(1)
		go func(i int) {
			defer callers.Done()
			_, errs[i] = ResolveDefaultModel(slowCfg, nil)
		}(i)
	}
	for started := false; !started; {
		time.Sleep(5 * time.Millisecond)
		mu.Lock()
		started = hits > 0
		mu.Unlock()
	}

	done := make(chan string, 1)
	go func() {
		model, _ := ResolveDefaultModel(config.Config{Provider: config.ProviderOllama, APIKey: "local", BaseURL: fast.URL}, nil)
		done <- model
	}()
	select {
	case model := <-done:
		if model != "fast-model" {
			t.Errorf("other server = %q", model)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a lookup on another server waited for the slow one")
	}

	time.Sleep(50 * time.Millisecond)
	close(release)
	callers.Wait()
	for i, err := range errs {
		if err == nil || !strings.Contains(err.Error(), "503") {
			t.Errorf("caller %d: %v", i, err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if hits != 1 {
		t.Errorf("concurrent callers should share one failed lookup, server saw %d", hits)
	}
}

func ids(models []ModelOption) string {
	out := make([]string, len(models))
	for i, m := range models {
		out[i] = m.ID
	}
	return strings.Join(out, ",")
}
