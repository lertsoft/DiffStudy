package harness

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"

	"diffstudy-go/internal/config"
)

var (
	// Models that cannot answer a chat request: embeddings, speech, images.
	notChat = regexp.MustCompile(`(?i)embed|whisper|tts|audio|realtime|transcribe|speech|image|dall-e|moderation|aqa|robotics`)
	// OpenAI models that Chat Completions does not serve.
	openAINotChat  = regexp.MustCompile(`(?i)search|computer-use|deep-research|codex|-pro\b|instruct`)
	openAIChat     = regexp.MustCompile(`(?i)^(gpt-|chatgpt-|o\d)`)
	geminiUnstable = regexp.MustCompile(`(?i)preview|exp|latest`)
)

// ParseOpenAIModels reads an OpenAI-compatible `GET /models`. OpenAI's own
// list is filtered to chat models, newest first; local servers keep their order.
func ParseOpenAIModels(body []byte, provider config.LLMProvider) []ModelOption {
	type openAIModel struct {
		ID      string  `json:"id"`
		Created float64 `json:"created"`
	}
	var parsed struct {
		Data []openAIModel `json:"data"`
	}
	models := []ModelOption{}
	if json.Unmarshal(body, &parsed) != nil {
		return models
	}
	listed := parsed.Data[:0]
	for _, m := range parsed.Data {
		if m.ID == "" || notChat.MatchString(m.ID) {
			continue
		}
		if provider == config.ProviderOpenAI && (!openAIChat.MatchString(m.ID) || openAINotChat.MatchString(m.ID)) {
			continue
		}
		listed = append(listed, m)
	}
	if provider == config.ProviderOpenAI {
		slices.SortStableFunc(listed, func(a, b openAIModel) int { return cmp.Compare(b.Created, a.Created) })
	}
	for _, m := range listed {
		models = append(models, ModelOption{ID: m.ID})
	}
	return models
}

// ParseAnthropicModels reads Anthropic's `GET /v1/models`, which lists the newest model first.
func ParseAnthropicModels(body []byte) []ModelOption {
	var parsed struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
		} `json:"data"`
	}
	models := []ModelOption{}
	if json.Unmarshal(body, &parsed) != nil {
		return models
	}
	for _, m := range parsed.Data {
		if m.ID != "" {
			models = append(models, ModelOption{ID: m.ID, Label: m.DisplayName})
		}
	}
	return models
}

// ParseGoogleModels reads Google's `GET /v1beta/models`: Gemini models that
// generate content, previews and experiments last.
func ParseGoogleModels(body []byte) []ModelOption {
	var parsed struct {
		Models []struct {
			Name                       string   `json:"name"`
			DisplayName                string   `json:"displayName"`
			SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	var stable, unstable []ModelOption
	if json.Unmarshal(body, &parsed) != nil {
		return []ModelOption{}
	}
	for _, m := range parsed.Models {
		id := strings.TrimPrefix(m.Name, "models/")
		if !slices.Contains(m.SupportedGenerationMethods, "generateContent") || !strings.HasPrefix(strings.ToLower(id), "gemini-") || notChat.MatchString(id) {
			continue
		}
		option := ModelOption{ID: id, Label: m.DisplayName}
		if geminiUnstable.MatchString(id) {
			unstable = append(unstable, option)
		} else {
			stable = append(stable, option)
		}
	}
	return append(append([]ModelOption{}, stable...), unstable...)
}

func isLocalProvider(p config.LLMProvider) bool {
	return p == config.ProviderOllama || p == config.ProviderLMStudio
}

// modelListRequest says where to ask and how; the base URLs match what the chat client uses.
func modelListRequest(cfg config.Config) (string, map[string]string) {
	base := func(envKey, fallback string) string {
		if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
			fallback = v
		}
		return strings.TrimRight(fallback, "/")
	}
	switch cfg.Provider {
	case config.ProviderOpenAI:
		return base("OPENAI_BASE_URL", "https://api.openai.com/v1") + "/models", map[string]string{"Authorization": "Bearer " + cfg.APIKey}
	case config.ProviderAnthropic:
		return base("ANTHROPIC_BASE_URL", "https://api.anthropic.com") + "/v1/models?limit=100", map[string]string{"x-api-key": cfg.APIKey, "anthropic-version": "2023-06-01"}
	case config.ProviderGoogle:
		return "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=" + url.QueryEscape(cfg.APIKey), nil
	}
	return strings.TrimRight(cfg.BaseURL, "/") + "/models", nil
}

// ListAPIModels asks an API or local model server which models it has. The
// first one is marked default: it is what DiffStudy uses when no model is
// chosen. A nil client uses a default one with the model-list timeout.
func ListAPIModels(cfg config.Config, client *http.Client) ModelList {
	label := config.ProviderLabel(cfg.Provider)
	none := func(message string) ModelList {
		return ModelList{Models: []ModelOption{}, Source: "none", Error: message}
	}
	if cfg.APIKey == "" {
		return none(fmt.Sprintf("Set %s to list %s models.", config.GetProviderEnvKey(cfg.Provider), label))
	}
	if client == nil {
		client = &http.Client{Timeout: modelListTimeout}
	}
	target, headers := modelListRequest(cfg)
	req, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		return none(fmt.Sprintf("%s could not be reached.", label))
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		var timeout interface{ Timeout() bool }
		switch {
		case errors.As(err, &timeout) && timeout.Timeout():
			return none(label + " timed out.")
		case isLocalProvider(cfg.Provider):
			return none(fmt.Sprintf("%s is not running at %s.", label, cfg.BaseURL))
		}
		return none(label + " could not be reached.")
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		var parsed struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		message := http.StatusText(resp.StatusCode)
		if json.Unmarshal(body, &parsed) == nil && parsed.Error.Message != "" {
			message = parsed.Error.Message
		}
		return none(fmt.Sprintf("%s answered %d %s.", label, resp.StatusCode, message))
	}
	var models []ModelOption
	switch cfg.Provider {
	case config.ProviderAnthropic:
		models = ParseAnthropicModels(body)
	case config.ProviderGoogle:
		models = ParseGoogleModels(body)
	default:
		models = ParseOpenAIModels(body, cfg.Provider)
	}
	if len(models) == 0 {
		hint := ""
		switch cfg.Provider {
		case config.ProviderOllama:
			hint = " Pull one with `ollama pull <model>`."
		case config.ProviderLMStudio:
			hint = " Download or load one in LM Studio."
		}
		return none(fmt.Sprintf("%s has no chat models available.%s", label, hint))
	}
	models[0].Default = true
	// A reloaded list moves the default that runs with no model set, and the cache identity with it.
	config.RememberResolvedModel(cfg, models[0].ID)
	return ModelList{Models: models, Source: "api"}
}

type resolveCall struct {
	done  chan struct{}
	model string
	err   error
}

var (
	resolveMu    sync.Mutex
	resolveCalls = map[string]*resolveCall{}
)

// ResolveDefaultModel is the model to use for an API or local provider with
// none configured: the first one its list offers. It is remembered per
// provider, server and key, so config.EffectiveModel can name it afterwards.
// Concurrent callers for the same provider, server and key share one lookup,
// failed or not; other providers do not wait for it.
func ResolveDefaultModel(cfg config.Config, client *http.Client) (string, error) {
	if model := config.EffectiveModel(cfg); model != "" {
		return model, nil
	}
	key := config.ResolvedModelKey(cfg)
	resolveMu.Lock()
	call, inFlight := resolveCalls[key]
	if !inFlight {
		call = &resolveCall{done: make(chan struct{})}
		resolveCalls[key] = call
	}
	resolveMu.Unlock()
	if inFlight {
		<-call.done
		return call.model, call.err
	}

	defer func() {
		resolveMu.Lock()
		delete(resolveCalls, key)
		resolveMu.Unlock()
		close(call.done)
	}()
	list := ListAPIModels(cfg, client)
	if len(list.Models) == 0 {
		call.err = fmt.Errorf("%s Or set DIFFSTUDY_MODEL to a model id", list.Error)
	} else {
		call.model = list.Models[0].ID
	}
	return call.model, call.err
}

// apiConfigFor is the key and server LoadConfig would give provider.
func apiConfigFor(provider config.LLMProvider, env []string) config.Config {
	cfg := config.Config{Provider: provider, APIKey: "local", BaseURL: envValue(env, "DIFFSTUDY_BASE_URL")}
	if key := config.GetProviderEnvKey(provider); key != "" {
		cfg.APIKey = envValue(env, key)
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = config.ProviderBaseURL(provider)
	}
	return cfg
}
